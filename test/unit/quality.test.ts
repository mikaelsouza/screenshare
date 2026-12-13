import { describe, expect, it, vi } from "vitest";
import {
  applyVideoEncoding,
  DEFAULT_START_BITRATE_KBPS,
  mungeOpusSdp,
  mungeVideoSdp,
} from "@src/quality";

/** Minimal but realistic audio m-line, matching what Chrome actually emits. */
function sdpWith(fmtp: string | null, pt = "111"): string {
  const lines = [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "m=audio 9 UDP/TLS/RTP/SAVPF " + pt,
    `a=rtpmap:${pt} opus/48000/2`,
  ];
  if (fmtp !== null) lines.push(`a=fmtp:${pt} ${fmtp}`);
  lines.push("a=rtcp-fb:" + pt + " transport-cc");
  return lines.join("\r\n") + "\r\n";
}

function fmtpOf(sdp: string, pt = "111"): string | null {
  return new RegExp(`^a=fmtp:${pt} (.*)$`, "m").exec(sdp)?.[1] ?? null;
}

describe("mungeOpusSdp", () => {
  it("inserts an fmtp line when none exists", () => {
    const out = mungeOpusSdp(sdpWith(null));
    const fmtp = fmtpOf(out);
    expect(fmtp).toContain("stereo=1");
    expect(fmtp).toContain("sprop-stereo=1");
    expect(fmtp).toContain("maxaveragebitrate=256000");
    expect(fmtp).toContain("usedtx=0");
  });

  it("keeps the inserted line attached to the opus rtpmap", () => {
    const out = mungeOpusSdp(sdpWith(null));
    expect(out).toMatch(/a=rtpmap:111 opus\/48000\/2\r\na=fmtp:111 /);
  });

  it("overrides conflicting values the browser chose", () => {
    // Chrome defaults to mono with DTX on, which gates out quiet game audio.
    const out = mungeOpusSdp(sdpWith("minptime=10;stereo=0;usedtx=1;maxaveragebitrate=32000"));
    const fmtp = fmtpOf(out) ?? "";
    expect(fmtp).toContain("stereo=1");
    expect(fmtp).toContain("usedtx=0");
    expect(fmtp).toContain("maxaveragebitrate=256000");
    expect(fmtp).not.toContain("stereo=0");
    expect(fmtp).not.toContain("usedtx=1");
    expect(fmtp).not.toContain("maxaveragebitrate=32000");
  });

  it("preserves unrelated fmtp parameters", () => {
    const out = mungeOpusSdp(sdpWith("minptime=10;useinbandfec=1"));
    const fmtp = fmtpOf(out) ?? "";
    expect(fmtp).toContain("minptime=10");
    expect(fmtp).toContain("useinbandfec=1");
  });

  it("does not confuse sprop-stereo with stereo when stripping", () => {
    const out = mungeOpusSdp(sdpWith("stereo=0;sprop-stereo=0"));
    const fmtp = fmtpOf(out) ?? "";
    expect(fmtp.split(";").filter((p) => p.startsWith("stereo="))).toEqual(["stereo=1"]);
    expect(fmtp.split(";").filter((p) => p.startsWith("sprop-stereo="))).toEqual(["sprop-stereo=1"]);
  });

  it("honours a non-default payload type", () => {
    const out = mungeOpusSdp(sdpWith(null, "96"));
    expect(fmtpOf(out, "96")).toContain("stereo=1");
  });

  it("leaves SDP without an opus track untouched, including non-line-start rtpmap tokens", () => {
    const videoOnly = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\na=note: a=rtpmap:111 opus/48000/2\r\n";
    expect(mungeOpusSdp(videoOnly)).toBe(videoOnly);
  });

  it("trims whitespace around fmtp tokens and only strips exact key prefixes", () => {
    const out = mungeOpusSdp(sdpWith("minptime=10 ; stereo=0 ; custom_stereo=1"));
    const fmtp = fmtpOf(out) ?? "";
    expect(fmtp).toBe(
      "minptime=10;custom_stereo=1;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );
  });

  it("is idempotent", () => {
    const once = mungeOpusSdp(sdpWith("minptime=10"));
    expect(mungeOpusSdp(once)).toBe(once);
  });

  it("munges every m=audio section independently in mutual-share SDPs (same PT, mixed fmtp, and distinct PTs)", () => {
    const mutual = [
      "v=0",
      "o=- 1 2 IN IP4 127.0.0.1",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=rtpmap:96 H264/90000",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=sendonly",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=rtpmap:96 H264/90000",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=recvonly",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "",
    ].join("\r\n");

    const out = mungeOpusSdp(mutual);
    const audioSections = out.split(/(?=^m=)/m).filter((s) => s.startsWith("m=audio"));
    expect(audioSections).toHaveLength(2);
    for (const sec of audioSections) {
      const fmtp = fmtpOf(sec, "111") ?? "";
      expect(fmtp).toContain("minptime=10");
      expect(fmtp).toContain("useinbandfec=1");
      expect(fmtp).toContain("stereo=1");
      expect(fmtp).toContain("sprop-stereo=1");
      expect(fmtp).toContain("maxaveragebitrate=256000");
      expect(fmtp).toContain("maxplaybackrate=48000");
      expect(fmtp).toContain("usedtx=0");
    }
    expect(mungeOpusSdp(out)).toBe(out);

    // Mixed: first m=audio has fmtp, second m=audio has none (and uppercase OPUS + distinct PT).
    const mixed = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;Stereo=0;USEDTX=1",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=rtpmap:111 OPUS/48000/2",
      "m=audio 9 UDP/TLS/RTP/SAVPF 112 128",
      "a=rtpmap:112 opus/48000/2",
      "a=rtpmap:128 opus/48000/2",
      "",
    ].join("\r\n");
    const mixedOut = mungeOpusSdp(mixed);
    const mixedSections = mixedOut.split(/(?=^m=)/m).filter((s) => s.startsWith("m=audio"));
    expect(mixedSections).toHaveLength(3);
    expect(fmtpOf(mixedSections[0]!, "111")).toBe(
      "minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );
    expect(fmtpOf(mixedSections[1]!, "111")).toBe(
      "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );
    expect(fmtpOf(mixedSections[2]!, "112")).toBe(
      "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );
    expect(fmtpOf(mixedSections[2]!, "128")).toBeNull();
    expect(mungeOpusSdp(mixedOut)).toBe(mixedOut);
  });

  it("ignores leading-zero PTs, non-canonical trailing rtpmap tokens, and uppercase attribute prefixes; handles empty fmtp, LF endings, and spaced keys", () => {
    const leadingZero = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 0111 111",
      "a=rtpmap:0111 opus/48000/2",
      "a=rtpmap:111 red/48000/2",
      "a=fmtp:111 111/111",
      "A=RTPMAP:112 OPUS/48000/2",
      "a=rtpmap:113 opus/48000/2/3",
      "a=rtpmap:114 opus/48000/2-custom",
      "a=rtpmap:115 opus/48000/2 extra",
      "",
    ].join("\r\n");
    expect(mungeOpusSdp(leadingZero)).toBe(leadingZero);

    // Empty a=fmtp:111 without trailing space updates in place instead of inserting a duplicate.
    const emptyFmtp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111\r\n";
    const emptyOut = mungeOpusSdp(emptyFmtp);
    expect(emptyOut.match(/^a=fmtp:111\b/gm)).toHaveLength(1);
    expect(fmtpOf(emptyOut, "111")).toBe(
      "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );

    // Spaces around '=' in fmtp keys are stripped cleanly.
    const spaced = sdpWith("stereo = 0; minptime=10; usedtx = 1");
    expect(fmtpOf(mungeOpusSdp(spaced), "111")).toBe(
      "minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0",
    );

    // Pure LF SDP keeps LF line endings (no injected \r\n).
    const lfSdp = "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 111\na=rtpmap:111 opus/48000/2\na=sendonly\n";
    const lfOut = mungeOpusSdp(lfSdp);
    expect(lfOut).not.toContain("\r\n");
    expect(lfOut).toContain("a=rtpmap:111 opus/48000/2\na=fmtp:111 stereo=1;");
    expect(mungeOpusSdp(lfOut)).toBe(lfOut);
  });
});

describe("mungeVideoSdp", () => {
  const multiCodecVideoSdp = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 102 45 46",
    "a=rtpmap:96 VP8/90000",
    "a=rtpmap:97 rtx/90000",
    "a=fmtp:97 apt=96",
    "a=rtpmap:98 VP9/90000",
    "a=fmtp:98 profile-id=0",
    "a=rtpmap:102 H264/90000",
    "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    "a=rtpmap:45 AV1/90000",
    "a=fmtp:45 level-idx=5;profile=0;tier=0",
    "a=rtpmap:46 red/90000",
    "",
  ].join("\r\n");

  it("inserts x-google-start-bitrate on video codecs without an existing fmtp line", () => {
    const out = mungeVideoSdp(multiCodecVideoSdp);
    expect(fmtpOf(out, "96")).toBe(`x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`);
    expect(out).toMatch(
      new RegExp(`a=rtpmap:96 VP8\\/90000\\r\\na=fmtp:96 x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`),
    );
  });

  it("appends x-google-start-bitrate to existing VP9, H264, and AV1 fmtp lines while preserving parameters", () => {
    const out = mungeVideoSdp(multiCodecVideoSdp);
    expect(fmtpOf(out, "98")).toBe(`profile-id=0;x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`);
    expect(fmtpOf(out, "102")).toBe(
      `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`,
    );
    expect(fmtpOf(out, "45")).toBe(
      `level-idx=5;profile=0;tier=0;x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`,
    );
  });

  it("does not munge auxiliary payload types (rtx, red, ulpfec), audio tracks, or mid-line rtpmap text", () => {
    const out = mungeVideoSdp(multiCodecVideoSdp);
    expect(fmtpOf(out, "97")).toBe("apt=96");
    expect(fmtpOf(out, "46")).toBeNull();
    const audioOnly = sdpWith("minptime=10") + "a=note: a=rtpmap:96 VP8/90000\r\n";
    expect(mungeVideoSdp(audioOnly)).toBe(audioOnly);
  });

  it("does not inject x-google-min-bitrate so congestion control can still adapt downward", () => {
    const out = mungeVideoSdp(multiCodecVideoSdp);
    expect(out).not.toContain("x-google-min-bitrate");
  });

  it("overrides an existing x-google-start-bitrate value, trims whitespace, preserves prefixed keys, and is idempotent", () => {
    const withOldStart = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 45",
      "a=rtpmap:45 AV1/90000",
      "a=fmtp:45 level-idx=5 ; x-google-start-bitrate=300 ; my-x-google-start-bitrate=999 ; profile=0",
      "",
    ].join("\r\n");
    const once = mungeVideoSdp(withOldStart, 5000);
    expect(fmtpOf(once, "45")).toBe(
      "level-idx=5;my-x-google-start-bitrate=999;profile=0;x-google-start-bitrate=5000",
    );
    expect(mungeVideoSdp(once, 5000)).toBe(once);
  });

  it("bounds processed payload types to 0-127 and deduplicates repeated or leading-zero payload numbers", () => {
    const sdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 0 96 127 128 999",
      "a=rtpmap:0 VP8/90000",
      "a=rtpmap:96 VP8/90000",
      "a=rtpmap:96 VP8/90000",
      "a=rtpmap:0127 AV1/90000",
      "a=rtpmap:127 AV1/90000",
      "a=fmtp:127 profile=0",
      "a=rtpmap:128 H264/90000",
      "a=rtpmap:999 VP9/90000",
      "",
    ].join("\r\n");
    const out = mungeVideoSdp(sdp);
    expect(fmtpOf(out, "0")).toBe(`x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`);
    expect(out.match(/^a=fmtp:96 /gm)).toHaveLength(2);
    expect(fmtpOf(out, "127")).toBe(`profile=0;x-google-start-bitrate=${DEFAULT_START_BITRATE_KBPS}`);
    expect(fmtpOf(out, "128")).toBeNull();
    expect(fmtpOf(out, "999")).toBeNull();
  });

  it("munges every m=video section independently even when one section has fmtp and another does not", () => {
    const mutual = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=rtpmap:96 VP8/90000",
      "a=fmtp:96 x-google-start-bitrate=300",
      "m=audio 9 UDP/TLS/RTP/SAVPF 96",
      "a=rtpmap:96 opus/48000/2",
      "a=fmtp:96 minptime=10",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "a=rtpmap:96 VP8/90000",
      "",
    ].join("\r\n");
    const out = mungeVideoSdp(mutual, 5000);
    const sections = out.split(/(?=^m=)/m);
    const videoSections = sections.filter((s) => s.startsWith("m=video"));
    const audioSections = sections.filter((s) => s.startsWith("m=audio"));
    expect(videoSections).toHaveLength(2);
    expect(fmtpOf(videoSections[0]!, "96")).toBe("x-google-start-bitrate=5000");
    expect(fmtpOf(videoSections[1]!, "96")).toBe("x-google-start-bitrate=5000");
    // Audio section sharing PT 96 must stay untouched by video munging.
    expect(fmtpOf(audioSections[0]!, "96")).toBe("minptime=10");
    expect(mungeVideoSdp(out, 5000)).toBe(out);
  });

  it("validates startBitrateKbps and rejects leading-zero PTs, trailing rtpmap tokens, and empty fmtp duplicates", () => {
    const badRtpmaps = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 096 96 97 98 99 100",
      "a=rtpmap:096 VP8/90000",
      "a=rtpmap:96 rtx/90000",
      "a=fmtp:96 apt=100",
      "a=rtpmap:97 VP8/90000/2",
      "a=rtpmap:98 H264/90000-ext",
      "a=rtpmap:99 AV1/90000.5",
      "a=rtpmap:100 VP9/90000 foo",
      "",
    ].join("\r\n");
    expect(mungeVideoSdp(badRtpmaps)).toBe(badRtpmaps);

    const basic = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\na=fmtp:96\r\n";
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -500, 0, 0.4, 1e21, Number.MAX_VALUE]) {
      expect(mungeVideoSdp(basic, invalid)).toBe(basic);
    }
    const rounded = mungeVideoSdp(basic, 4000.7);
    expect(rounded.match(/^a=fmtp:96\b/gm)).toHaveLength(1);
    expect(fmtpOf(rounded, "96")).toBe("x-google-start-bitrate=4001");

    const spacedAndLf = "v=0\nm=video 9 UDP/TLS/RTP/SAVPF 45\na=rtpmap:45 AV1/90000\na=fmtp:45 profile=0;x-google-start-bitrate = 300\n";
    const outSpaced = mungeVideoSdp(spacedAndLf, 4500);
    expect(outSpaced).not.toContain("\r\n");
    expect(fmtpOf(outSpaced, "45")).toBe("profile=0;x-google-start-bitrate=4500");
  });
});

/** Minimal RTCRtpSender double that records what setParameters received. */
function fakeSender(initial: Record<string, unknown>) {
  let params: Record<string, unknown> = { encodings: [{ ...initial }] };
  return {
    sender: {
      getParameters: () => structuredClone(params),
      setParameters: async (p: Record<string, unknown>) => { params = structuredClone(p); },
    } as unknown as RTCRtpSender,
    current: (): Record<string, unknown> => {
      const encodings = params["encodings"] as Array<Record<string, unknown>>;
      const first = encodings[0];
      if (!first) throw new Error("sender has no encodings");
      return first;
    },
  };
}

const PRESET = { label: "720p 60fps", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 };

describe("applyVideoEncoding", () => {
  it("applies the preset's bitrate, framerate, and default clarity degradationPreference", async () => {
    const f = fakeSender({ active: true });
    await applyVideoEncoding(f.sender, PRESET);
    expect(f.current()["maxBitrate"]).toBe(6_000_000);
    expect(f.current()["maxFramerate"]).toBe(60);
    expect(f.current()["scaleResolutionDownBy"]).toBe(1);
    expect(f.sender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");
  });

  it("applies every defined QUALITY_PRESETS ceiling accurately", async () => {
    const { QUALITY_PRESETS } = await import("@src/capture");
    for (const preset of Object.values(QUALITY_PRESETS)) {
      const f = fakeSender({ active: true });
      await applyVideoEncoding(f.sender, preset);
      expect(f.current()["maxBitrate"]).toBe(preset.maxBitrate);
      expect(f.current()["maxFramerate"]).toBe(preset.frameRate);
      expect(f.current()["scaleResolutionDownBy"]).toBe(1);
    }
  });

  // Regression: this used to set `active = true` unconditionally, so a live preset
  // change silently resumed a sender that send-side pausing had switched off — quietly
  // uploading video nobody was watching and defeating the main bandwidth lever.
  it("does not resurrect a sender that send-side pausing disabled", async () => {
    const f = fakeSender({ active: false });
    await applyVideoEncoding(f.sender, PRESET);
    expect(f.current()["active"]).toBe(false);
    expect(f.current()["maxBitrate"]).toBe(6_000_000);
  });

  it("leaves an active sender active", async () => {
    const f = fakeSender({ active: true });
    await applyVideoEncoding(f.sender, PRESET);
    expect(f.current()["active"]).toBe(true);
  });

  it("handles missing or empty encodings array gracefully", async () => {
    for (const initial of [{ encodings: [] }, {}]) {
      let params: Record<string, unknown> = structuredClone(initial);
      const sender = {
        getParameters: () => structuredClone(params),
        setParameters: async (p: Record<string, unknown>) => { params = structuredClone(p); },
      } as unknown as RTCRtpSender;

      await applyVideoEncoding(sender, PRESET);
      const enc = (params["encodings"] as Array<Record<string, unknown>>)[0];
      expect(enc?.["maxBitrate"]).toBe(6_000_000);
      expect(enc?.["maxFramerate"]).toBe(60);
      expect(enc?.["scaleResolutionDownBy"]).toBe(1);
    }
  });

  it("sets maintain-framerate-and-resolution in clarity mode and falls back through maintain-resolution to maintain-framerate with fresh transaction IDs", async () => {
    const { DEFAULT_DEGRADATION_MODE } = await import("@src/quality");
    expect(DEFAULT_DEGRADATION_MODE).toBe("clarity");

    const fClarity = fakeSender({ active: true });
    await applyVideoEncoding(fClarity.sender, PRESET, "clarity");
    expect(fClarity.sender.getParameters().degradationPreference).toBe(
      "maintain-framerate-and-resolution",
    );

    const makeRejectingSender = (rejectPrefs: ReadonlySet<unknown>) => {
      let params: Record<string, unknown> = { encodings: [{ active: true }] };
      let nextTxId = 1;
      let activeTxId: number | null = null;
      const seenPreferences: unknown[] = [];
      const sender = {
        getParameters: () => {
          activeTxId = nextTxId++;
          return { ...structuredClone(params), transactionId: String(activeTxId) };
        },
        setParameters: async (p: Record<string, unknown>) => {
          // Per W3C WebRTC 1.0 § 5.2, setParameters validates and consumes [[LastReturnedParameters]].
          const expectedTx = activeTxId !== null ? String(activeTxId) : null;
          activeTxId = null;
          if (expectedTx === null || p["transactionId"] !== expectedTx) {
            throw new DOMException(
              "getParameters() needs to be called before setParameters().",
              "InvalidStateError",
            );
          }
          seenPreferences.push(p["degradationPreference"]);
          if (rejectPrefs.has(p["degradationPreference"])) {
            throw new TypeError("Failed to execute 'setParameters': invalid enum value");
          }
          params = structuredClone(p);
        },
      } as unknown as RTCRtpSender;
      return { sender, seenPreferences, getParams: () => params };
    };

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Reject only maintain-framerate-and-resolution -> falls back to maintain-resolution
      const s1 = makeRejectingSender(new Set(["maintain-framerate-and-resolution"]));
      await applyVideoEncoding(s1.sender, PRESET, "clarity");
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[quality] Focus Clarity (maintain-framerate-and-resolution) was rejected; " +
          "falling back to maintain-resolution.",
        expect.any(TypeError),
      );
      expect(s1.seenPreferences).toEqual([
        "maintain-framerate-and-resolution",
        "maintain-resolution",
      ]);
      expect(s1.getParams()["degradationPreference"]).toBe("maintain-resolution");
      expect((s1.getParams()["encodings"] as Array<Record<string, unknown>>)[0]?.["maxBitrate"]).toBe(
        PRESET.maxBitrate,
      );

      // 2. Reject both maintain-framerate-and-resolution and maintain-resolution -> falls back to maintain-framerate
      errorSpy.mockClear();
      const s2 = makeRejectingSender(
        new Set(["maintain-framerate-and-resolution", "maintain-resolution"]),
      );
      await applyVideoEncoding(s2.sender, PRESET, "clarity");
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenNthCalledWith(
        1,
        "[quality] Focus Clarity (maintain-framerate-and-resolution) was rejected; " +
          "falling back to maintain-resolution.",
        expect.any(TypeError),
      );
      expect(errorSpy).toHaveBeenNthCalledWith(
        2,
        "[quality] Focus Clarity (maintain-resolution) was rejected; " +
          "falling back to maintain-framerate.",
        expect.any(TypeError),
      );
      expect(s2.seenPreferences).toEqual([
        "maintain-framerate-and-resolution",
        "maintain-resolution",
        "maintain-framerate",
      ]);
      expect(s2.getParams()["degradationPreference"]).toBe("maintain-framerate");
      expect((s2.getParams()["encodings"] as Array<Record<string, unknown>>)[0]?.["maxBitrate"]).toBe(
        PRESET.maxBitrate,
      );

      // 3. A browser that accepts Focus Clarity logs nothing.
      errorSpy.mockClear();
      await applyVideoEncoding(fakeSender({ active: true }).sender, PRESET, "clarity");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("applyAudioEncoding", () => {
  it("enables audio, sets high-fidelity bitrate ceiling, and preserves existing encoding fields", async () => {
    const f = fakeSender({ active: false, rid: "audio-0" });
    await (await import("@src/quality")).applyAudioEncoding(f.sender);
    expect(f.current()["active"]).toBe(true);
    expect(f.current()["maxBitrate"]).toBe(256_000);
    expect(f.current()["rid"]).toBe("audio-0");
  });

  it("handles missing or empty encodings array on audio sender", async () => {
    for (const initial of [{ encodings: [] }, {}]) {
      let params: Record<string, unknown> = structuredClone(initial);
      const sender = {
        getParameters: () => structuredClone(params),
        setParameters: async (p: Record<string, unknown>) => { params = structuredClone(p); },
      } as unknown as RTCRtpSender;

      await (await import("@src/quality")).applyAudioEncoding(sender);
      const enc = (params["encodings"] as Array<Record<string, unknown>>)[0];
      expect(enc?.["active"]).toBe(true);
      expect(enc?.["maxBitrate"]).toBe(256_000);
    }
  });
});

describe("preferCodec", () => {
  it("exports h264 as DEFAULT_CODEC", async () => {
    const { DEFAULT_CODEC } = await import("@src/quality");
    expect(DEFAULT_CODEC).toBe("h264");
  });

  it("does nothing if setCodecPreferences is not supported", async () => {
    const { preferCodec } = await import("@src/quality");
    expect(() => preferCodec({} as unknown as RTCRtpTransceiver, "h264")).not.toThrow();
  });

  it("does nothing if getCapabilities returns null or no codecs", async () => {
    const { preferCodec } = await import("@src/quality");
    const orig = (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender;
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => null,
    };
    const tx = { setCodecPreferences: () => {} } as unknown as RTCRtpTransceiver;
    expect(() => preferCodec(tx, "h264")).not.toThrow();
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = orig;
  });

  it("reorders codecs with the preferred codec first across h264 and av1", async () => {
    const { preferCodec } = await import("@src/quality");
    const codecs = [
      { mimeType: "video/VP8" },
      { mimeType: "video/VP9" },
      { mimeType: "video/H264" },
      { mimeType: "video/AV1" },
    ];
    let requestedKind = "";
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: (kind: string) => {
        requestedKind = kind;
        return { codecs };
      },
    };

    let setPreferencesArg: Array<{ mimeType: string }> = [];
    const tx = {
      setCodecPreferences: (c: Array<{ mimeType: string }>) => {
        setPreferencesArg = c;
      },
    } as unknown as RTCRtpTransceiver;

    preferCodec(tx, "h264");
    expect(requestedKind).toBe("video");
    expect(setPreferencesArg.map((c) => c.mimeType)).toEqual([
      "video/H264",
      "video/VP8",
      "video/VP9",
      "video/AV1",
    ]);

    preferCodec(tx, "av1");
    expect(setPreferencesArg.map((c) => c.mimeType)).toEqual([
      "video/AV1",
      "video/VP8",
      "video/VP9",
      "video/H264",
    ]);
  });

  it("handles when preferred codec is not offered by browser", async () => {
    const { preferCodec } = await import("@src/quality");
    const codecs = [{ mimeType: "video/VP8" }];
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs }),
    };

    let called = false;
    const tx = {
      setCodecPreferences: () => { called = true; },
    } as unknown as RTCRtpTransceiver;

    preferCodec(tx, "av1");
    expect(called).toBe(false);
  });

  it("swallows errors thrown by setCodecPreferences", async () => {
    const { preferCodec } = await import("@src/quality");
    const codecs = [{ mimeType: "video/H264" }];
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs }),
    };

    const tx = {
      setCodecPreferences: () => { throw new Error("unsupported codec order"); },
    } as unknown as RTCRtpTransceiver;

    expect(() => preferCodec(tx, "h264")).not.toThrow();
  });
});

describe("tuneReceiverLatency", () => {
  it("sets jitterBufferTarget in milliseconds only when property is present", async () => {
    const { tuneReceiverLatency } = await import("@src/quality");
    const receiver = { jitterBufferTarget: 100 } as unknown as RTCRtpReceiver;
    tuneReceiverLatency(receiver, 20);
    expect((receiver as unknown as { jitterBufferTarget: number }).jitterBufferTarget).toBe(20);
    expect("playoutDelayHint" in receiver).toBe(false);
  });

  it("sets playoutDelayHint in seconds only when property is present", async () => {
    const { tuneReceiverLatency } = await import("@src/quality");
    const receiver = { playoutDelayHint: 1 } as unknown as RTCRtpReceiver;
    tuneReceiverLatency(receiver, 50);
    expect((receiver as unknown as { playoutDelayHint: number }).playoutDelayHint).toBe(0.05);
    expect("jitterBufferTarget" in receiver).toBe(false);
  });

  it("swallows errors if properties throw", async () => {
    const { tuneReceiverLatency } = await import("@src/quality");
    const receiver = {} as unknown as RTCRtpReceiver;
    Object.defineProperty(receiver, "jitterBufferTarget", {
      get: () => 0,
      set: () => { throw new Error("read only"); },
    });
    expect(() => tuneReceiverLatency(receiver, 10)).not.toThrow();
  });
});

describe("dynamic uplink bitrate budgeting", () => {
  it("computes per-viewer maxBitrate across viewer counts and presets", async () => {
    const { QUALITY_PRESETS } = await import("@src/capture");
    const { computeDynamicMaxBitrate, resolveEffectivePreset } = await import("@src/quality");

    // 1080p60: ceiling 24M, floor 8M, budget 84M / N
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 1)).toBe(24_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 2)).toBe(24_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 3)).toBe(24_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 4)).toBe(21_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 5)).toBe(16_800_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 6)).toBe(14_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 8)).toBe(10_500_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], 12)).toBe(8_000_000);

    // 1080p30: ceiling 16M, floor 6M
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p30"], 1)).toBe(16_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p30"], 4)).toBe(16_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p30"], 6)).toBe(14_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p30"], 8)).toBe(10_500_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p30"], 12)).toBe(7_000_000);

    // 720p60: ceiling 12M, floor 5M
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p60"], 1)).toBe(12_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p60"], 6)).toBe(12_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p60"], 8)).toBe(10_500_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p60"], 12)).toBe(7_000_000);

    // 720p30: ceiling 8M, floor 4M
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p30"], 1)).toBe(8_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p30"], 8)).toBe(8_000_000);
    expect(computeDynamicMaxBitrate(QUALITY_PRESETS["720p30"], 12)).toBe(7_000_000);

    // Invalid viewer counts fall back to 1 viewer
    for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeDynamicMaxBitrate(QUALITY_PRESETS["1080p60"], bad)).toBe(24_000_000);
    }

    // Custom preset without minBitrate defaults floor to Math.floor(maxBitrate / 3)
    const custom = { label: "custom", width: 1280, height: 720, frameRate: 60, maxBitrate: 30_000_000 };
    expect(computeDynamicMaxBitrate(custom, 12)).toBe(10_000_000);

    // resolveEffectivePreset preserves identity when unchanged, returns updated copy when scaled
    expect(resolveEffectivePreset(QUALITY_PRESETS["1080p60"], 1)).toBe(QUALITY_PRESETS["1080p60"]);
    expect(resolveEffectivePreset(QUALITY_PRESETS["1080p60"], 4)).toEqual({
      ...QUALITY_PRESETS["1080p60"],
      maxBitrate: 21_000_000,
    });
  });

  it("computes per-viewer x-google-start-bitrate in kbps across viewer counts and invalid inputs", async () => {
    const { computeDynamicStartBitrateKbps, DEFAULT_START_BITRATE_KBPS } = await import("@src/quality");
    expect(DEFAULT_START_BITRATE_KBPS).toBe(4000);

    expect(computeDynamicStartBitrateKbps(1)).toBe(6000);
    expect(computeDynamicStartBitrateKbps(2)).toBe(6000);
    expect(computeDynamicStartBitrateKbps(3)).toBe(5333);
    expect(computeDynamicStartBitrateKbps(4)).toBe(4000);
    expect(computeDynamicStartBitrateKbps(6)).toBe(2667);
    expect(computeDynamicStartBitrateKbps(8)).toBe(2000);
    expect(computeDynamicStartBitrateKbps(12)).toBe(2000);

    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(computeDynamicStartBitrateKbps(bad)).toBe(6000);
    }
  });
});
