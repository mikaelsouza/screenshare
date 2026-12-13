/**
 * Encoder / decoder tuning. This module is the difference between the app working
 * and not: Chrome caps screenshare at roughly 2.5 Mbps by default and buffers for
 * smoothness rather than latency. Everything here overrides that.
 */

import type { QualityPreset } from "./capture";

export type CodecName = "h264" | "av1";

export type DegradationMode = "framerate" | "clarity";

export const DEFAULT_DEGRADATION_MODE: DegradationMode = "clarity";

const TARGET_UPLINK_BUDGET_BPS = 84_000_000;
const START_BITRATE_BUDGET_KBPS = 16_000;
const MIN_START_BITRATE_KBPS = 2000;
const MAX_START_BITRATE_KBPS = 6000;

export function computeDynamicMaxBitrate(preset: QualityPreset, activeViewers: number): number {
  const viewers = Number.isFinite(activeViewers) ? Math.max(1, Math.floor(activeViewers)) : 1;
  const budgetBps = Math.floor(TARGET_UPLINK_BUDGET_BPS / viewers);
  const rawFloor = preset.minBitrate ?? Math.floor(preset.maxBitrate / 3);
  const floorBps = Math.max(1, Math.min(preset.maxBitrate, rawFloor));
  return Math.max(floorBps, Math.min(preset.maxBitrate, budgetBps));
}

export function computeDynamicStartBitrateKbps(activeViewers: number): number {
  const viewers = Number.isFinite(activeViewers) ? Math.max(1, Math.floor(activeViewers)) : 1;
  return Math.max(
    MIN_START_BITRATE_KBPS,
    Math.min(MAX_START_BITRATE_KBPS, Math.round(START_BITRATE_BUDGET_KBPS / viewers)),
  );
}

export function resolveEffectivePreset(preset: QualityPreset, activeViewers: number): QualityPreset {
  const maxBitrate = computeDynamicMaxBitrate(preset, activeViewers);
  return maxBitrate === preset.maxBitrate ? preset : { ...preset, maxBitrate };
}

/**
 * H.264 is the default *for gaming specifically*: it hits the hardware encoder
 * (NVENC / AMF / QuickSync) on essentially every gaming GPU, and WebRTC's H.264 has
 * no B-frames, which helps latency. AV1 is offered for modern GPUs (RTX 40+, RX 7000+,
 * Arc) with dedicated AV1 hardware encoders.
 */
export const DEFAULT_CODEC: CodecName = "h264";

const CODEC_MIME: Record<CodecName, string> = {
  h264: "video/H264",
  av1: "video/AV1",
};

type ExtendedDegradationPreference =
  | RTCDegradationPreference
  | "maintain-framerate-and-resolution";

function buildVideoParameters(
  sender: RTCRtpSender,
  preset: QualityPreset,
  degradationPreference: ExtendedDegradationPreference,
): RTCRtpSendParameters {
  const params = sender.getParameters();
  // getParameters() can return an empty encodings array before negotiation settles.
  let first = params.encodings?.[0];
  if (!first) {
    first = {};
    params.encodings = [first];
  }

  // Deliberately do NOT force active = true. Send-side pausing sets active = false
  // for peers who are not looking at this tile, and a live preset change calling
  // through here would silently resume uploading video nobody is watching —
  // defeating the largest bandwidth lever the room-size budget depends on.
  // Resuming is the explicit job of setSenderActive().
  first.maxBitrate = preset.maxBitrate;
  first.maxFramerate = preset.frameRate;
  first.scaleResolutionDownBy = 1;

  const widened: Omit<RTCRtpSendParameters, "degradationPreference"> & {
    degradationPreference?: ExtendedDegradationPreference;
  } = params;
  widened.degradationPreference = degradationPreference;
  return params;
}

const CLARITY_FALLBACK_PREFERENCES: readonly ExtendedDegradationPreference[] = [
  "maintain-framerate-and-resolution",
  "maintain-resolution",
];

export async function applyVideoEncoding(
  sender: RTCRtpSender,
  preset: QualityPreset,
  degradation: DegradationMode = DEFAULT_DEGRADATION_MODE,
): Promise<void> {
  if (degradation === "clarity") {
    for (const pref of CLARITY_FALLBACK_PREFERENCES) {
      try {
        await sender.setParameters(buildVideoParameters(sender, preset, pref));
        return;
      } catch (err) {
        const next =
          pref === "maintain-framerate-and-resolution"
            ? "maintain-resolution"
            : "maintain-framerate";
        // Fallback for older browsers whose WebIDL enum or engine rejects a
        // Clarity degradationPreference. Re-read getParameters() so each retry
        // carries a fresh WebRTC transaction ID and current active state.
        console.error(
          `[quality] Focus Clarity (${pref}) was rejected; falling back to ${next}.`,
          err,
        );
      }
    }
  }

  await sender.setParameters(buildVideoParameters(sender, preset, "maintain-framerate"));
}

export async function applyAudioEncoding(sender: RTCRtpSender): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  const e = params.encodings[0];
  if (!e) return;
  e.active = true;
  e.maxBitrate = 256_000;
  await sender.setParameters(params);
}

/**
 * Reorder the codec list so `preferred` is first. Falls back silently if the
 * browser doesn't offer it (e.g. no AV1 encoder present).
 */
export function preferCodec(transceiver: RTCRtpTransceiver, preferred: CodecName): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  const caps = RTCRtpSender.getCapabilities("video");
  if (!caps?.codecs) return;

  const mime = CODEC_MIME[preferred].toLowerCase();
  const wanted = caps.codecs.filter((c) => c.mimeType.toLowerCase() === mime);
  if (wanted.length === 0) return;
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== mime);

  try {
    transceiver.setCodecPreferences([...wanted, ...rest]);
  } catch {
    // Some Chrome versions throw on unsupported orderings. Non-fatal.
  }
}

/**
 * Minimise the receive-side jitter buffer. This is a direct trade of smoothness
 * for latency — exactly the trade this project asked for. On a lossy link it can
 * look choppy, which is why it's a settable target rather than hardcoded to 0.
 */
export function tuneReceiverLatency(receiver: RTCRtpReceiver, targetMs = 0): void {
  const r = receiver as RTCRtpReceiver & {
    jitterBufferTarget?: number | null;
    playoutDelayHint?: number | null;
  };
  try {
    // Standards-track (Chrome 114+), in milliseconds.
    if ("jitterBufferTarget" in r) r.jitterBufferTarget = targetMs;
    // Older non-standard Chrome equivalent, in SECONDS.
    if ("playoutDelayHint" in r) r.playoutDelayHint = targetMs / 1000;
  } catch {
    // Read-only in some builds. Non-fatal.
  }
}

const OPUS_WANTED_FMTP = "stereo=1;sprop-stereo=1;maxaveragebitrate=256000;maxplaybackrate=48000;usedtx=0";
const OPUS_FMTP_STRIP_RE = /^(?:stereo|sprop-stereo|maxaveragebitrate|maxplaybackrate|usedtx)[ \t]*=/i;
const OPUS_RTPMAP_RE = /^a=rtpmap:(0|[1-9]\d*) [Oo][Pp][Uu][Ss]\/48000\/2[ \t]*$/gm;
const VIDEO_RTPMAP_RE = /^a=rtpmap:(0|[1-9]\d*) (?:[Vv][Pp][89]|[Hh]264|[Aa][Vv]1)\/90000[ \t]*$/gm;
const VIDEO_FMTP_STRIP_RE = /^x-google-start-bitrate[ \t]*=/i;
const SDP_SECTION_SPLIT_RE = /(?=^m=)/m;

function mungeSectionFmtp(
  section: string,
  eol: string,
  rtpmapRe: RegExp,
  linePattern: (pt: string) => RegExp,
  stripKeyRe: RegExp,
  wanted: string,
): string {
  const matches = [...section.matchAll(rtpmapRe)];
  if (matches.length === 0) return section;

  const seenPts = new Set<string>();
  let out = section;

  for (const match of matches) {
    const pt = match[1];
    if (!pt || Number(pt) > 127 || seenPts.has(pt)) continue;
    seenPts.add(pt);

    const fmtpRe = new RegExp(`^a=fmtp:${pt}(?: (.*))?$`, "gm");
    if (fmtpRe.test(out)) {
      out = out.replace(fmtpRe, (_full, existing: string | undefined) => {
        const keep = (existing ?? "")
          .split(";")
          .map((s) => s.trim())
          .filter((s) => s && !stripKeyRe.test(s));
        return `a=fmtp:${pt} ${[...keep, wanted].join(";")}`;
      });
    } else {
      out = out.replace(linePattern(pt), (line) => `${line}${eol}a=fmtp:${pt} ${wanted}`);
    }
  }

  return out;
}

function detectSdpEol(sdp: string): string {
  return sdp.includes("\r\n") || !sdp.includes("\n") ? "\r\n" : "\n";
}

/**
 * Force stereo, high-bitrate, always-on Opus across every `m=` section.
 *
 * None of this is reachable through setParameters() — the fmtp line is the only
 * control surface the browser exposes, so SDP munging is the standard and only
 * approach. Splitting by `m=` section ensures mutual-share connections (which carry
 * two independent `m=audio` sections on one RTCPeerConnection) negotiate stereo
 * 256 kbps Opus on both directions rather than downmixing the second sharer to mono.
 *
 *   stereo=1 / sprop-stereo=1 -> actually send 2 channels (default is mono!)
 *   maxaveragebitrate         -> lift Opus off its ~32kbps voice default
 *   usedtx=0                  -> disable discontinuous transmission, which would
 *                                otherwise gate out quiet passages in games
 */
export function mungeOpusSdp(sdp: string): string {
  const eol = detectSdpEol(sdp);
  return sdp
    .split(SDP_SECTION_SPLIT_RE)
    .map((section) =>
      mungeSectionFmtp(
        section,
        eol,
        OPUS_RTPMAP_RE,
        (pt) => new RegExp(`^a=rtpmap:${pt} [Oo][Pp][Uu][Ss]\\/48000\\/2[ \\t]*$`, "gm"),
        OPUS_FMTP_STRIP_RE,
        OPUS_WANTED_FMTP,
      ),
    )
    .join("");
}

/**
 * Initial video bandwidth estimate (kbps) injected into SDP via x-google-start-bitrate.
 *
 * Without this hint, Chromium's libwebrtc initializes a new peer connection's
 * send-side bandwidth estimator at kDefaultStartBitrateBps (300 kbps), which triggers
 * InitialFrameDropper on the first frames of a 1080p/1440p screen share.
 *
 * Only x-google-start-bitrate is set (never x-google-min-bitrate), so GCC remains
 * free to adapt downward on genuinely constrained links.
 */
export const DEFAULT_START_BITRATE_KBPS: number = 4000;

export function mungeVideoSdp(
  sdp: string,
  startBitrateKbps: number = DEFAULT_START_BITRATE_KBPS,
): string {
  const kbps = Math.round(startBitrateKbps);
  if (!Number.isSafeInteger(kbps) || kbps <= 0) return sdp;
  const eol = detectSdpEol(sdp);
  const wanted = `x-google-start-bitrate=${kbps}`;
  return sdp
    .split(SDP_SECTION_SPLIT_RE)
    .map((section) =>
      mungeSectionFmtp(
        section,
        eol,
        VIDEO_RTPMAP_RE,
        (pt) => new RegExp(`^a=rtpmap:${pt} (?:[Vv][Pp][89]|[Hh]264|[Aa][Vv]1)\\/90000[ \\t]*$`, "gm"),
        VIDEO_FMTP_STRIP_RE,
        wanted,
      ),
    )
    .join("");
}

export interface LinkHealth {
  rttMs: number | null;
  packetLossRatio: number | null;
  bitrate: number | null;
  framesPerSecond: number | null;
  frameWidth: number | null;
  frameHeight: number | null;
}
