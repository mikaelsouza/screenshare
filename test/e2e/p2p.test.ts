import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Browser, Page } from "playwright-core";
import {
  baseUrl,
  INSTRUMENT,
  launchBrowser,
  startServer,
  stopServer,
  waitFor,
  type ServerHandle,
} from "./helpers.ts";

// Initialized via POST /api/room in the first test so the Durable Object holds its
// password and creator hostToken before any browser navigates to /#CODE-SECRET.
let ROOM = "";
let INVITE = "";
let HOST_TOKEN = "";
const PORT = 8890;
const BASE_URL = baseUrl(PORT);

let server: ServerHandle | undefined;
let browser: Browser | undefined;
let sharer: Page;
let viewer: Page;
/** A second viewer: viewers must never connect to each other, only to the sharer. */
let viewer2: Page;

interface LinkStatEntry {
  connectionState: RTCPeerConnectionState;
  localType: string | null;
  remoteType: string | null;
  framesDecoded: number | null;
  framesEncoded: number | null;
  bytesReceived: number | null;
}

interface RawStatRecord {
  id: string;
  type: string;
  kind?: string;
  selectedCandidatePairId?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  framesDecoded?: number;
  framesEncoded?: number;
  bytesReceived?: number;
  codecId?: string;
  mimeType?: string;
}

/** Read link stats out of the page's recorded RTCPeerConnections. */
const readStats = async (): Promise<LinkStatEntry[]> => {
  const candidateType = (byId: Map<string, RawStatRecord>, id?: string): string | null =>
    byId.get(id ?? "")?.candidateType ?? null;

  const applyTransport = (entry: LinkStatEntry, rec: RawStatRecord, byId: Map<string, RawStatRecord>): void => {
    const pair = byId.get(rec.selectedCandidatePairId ?? "");
    if (!pair) return;
    entry.localType = candidateType(byId, pair.localCandidateId);
    entry.remoteType = candidateType(byId, pair.remoteCandidateId);
  };

  const applyRecord = (entry: LinkStatEntry, rec: RawStatRecord, byId: Map<string, RawStatRecord>): void => {
    if (rec.type === "transport") {
      applyTransport(entry, rec, byId);
    } else if (rec.type === "inbound-rtp" && rec.kind === "video") {
      entry.framesDecoded = rec.framesDecoded ?? 0;
      entry.bytesReceived = rec.bytesReceived ?? 0;
    } else if (rec.type === "outbound-rtp" && rec.kind === "video") {
      entry.framesEncoded = rec.framesEncoded ?? 0;
    }
  };

  const out: LinkStatEntry[] = [];
  for (const pc of window.__pcs) {
    const report = await pc.getStats();
    const entry: LinkStatEntry = {
      connectionState: pc.connectionState,
      localType: null,
      remoteType: null,
      framesDecoded: null,
      framesEncoded: null,
      bytesReceived: null,
    };
    const byId = new Map<string, RawStatRecord>();
    report.forEach((statItem: unknown, id: string) => byId.set(id, statItem as RawStatRecord));
    for (const statRecord of byId.values()) {
      applyRecord(entry, statRecord, byId);
    }
    out.push(entry);
  }
  return out;
};

/** Frames decoded so far across every live inbound video stream on the page. */
const decodedFrames = async (): Promise<number> => {
  let total = 0;
  for (const pc of window.__pcs) {
    if (pc.connectionState === "closed") continue;
    const report = await pc.getStats();
    report.forEach((statEntry: unknown) => {
      const rec = statEntry as RawStatRecord;
      if (rec.type === "inbound-rtp" && rec.kind === "video") total += rec.framesDecoded ?? 0;
    });
  }
  return total;
};

/** Negotiated inbound video codec mimeType (lowercase) on the first active peer connection, if any. */
const inboundVideoCodec = async (): Promise<string | null> => {
  for (const pc of window.__pcs) {
    if (pc.connectionState === "closed") continue;
    const report = await pc.getStats();
    const codecs = new Map<string, string>();
    let codecId: string | null = null;
    report.forEach((statEntry: unknown, id: string) => {
      const rec = statEntry as RawStatRecord;
      if (rec.type === "codec" && typeof rec.mimeType === "string") {
        codecs.set(id, rec.mimeType.toLowerCase());
      } else if (rec.type === "inbound-rtp" && rec.kind === "video" && typeof rec.codecId === "string") {
        codecId = rec.codecId;
      }
    });
    if (codecId && codecs.has(codecId)) return codecs.get(codecId) ?? null;
  }
  return null;
};

await describe("peer-to-peer screen sharing", { concurrency: 1 }, async () => {
  before(async () => {
    server = await startServer(PORT);
    browser = await launchBrowser();

    // Separate contexts so the two peers get separate localStorage identities.
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    for (const ctx of [ctxA, ctxB, ctxC]) await ctx.addInitScript(INSTRUMENT);
    sharer = await ctxA.newPage();
    viewer = await ctxB.newPage();
    viewer2 = await ctxC.newPage();
    const pages: Array<[string, Page]> = [
      ["sharer", sharer],
      ["viewer", viewer],
      ["viewer2", viewer2],
    ];
    for (const [name, peerPage] of pages) {
      peerPage.on("console", (msg) => {
        if (msg.type() === "error") console.error(`[${name}]`, msg.text());
      });
    }
  });

  after(async () => {
    await browser?.close();
    await stopServer(server);
  });

  await it("serves the app and mints a room code, invite secret, and hostToken via POST", async () => {
    const getRes = await fetch(`${BASE_URL}/api/room`);
    assert.equal(getRes.status, 405);
    const res = await fetch(`${BASE_URL}/api/room`, { method: "POST" });
    assert.equal(res.status, 200);
    const { code, password, hostToken } = (await res.json()) as {
      code: string;
      password: string;
      hostToken: string;
    };
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    assert.match(password, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$/);
    assert.ok(hostToken.length > 0);
    ROOM = code;
    INVITE = `${code}-${password}`;
    HOST_TOKEN = hostToken;
  });

  await it("routes /ws and /api past the static assets", async () => {
    // not_found_handling must not swallow these into index.html.
    const ws = await fetch(`${BASE_URL}/ws/${ROOM}`);
    assert.equal(ws.status, 426, "expected websocket-only endpoint to reject a plain GET");
    const bad = await fetch(`${BASE_URL}/ws/short`);
    assert.equal(bad.status, 400);
  });

  interface RectBox {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface ShareBox {
    top: number;
    right: number;
    bottom: number;
    height: number;
  }

  const emptyRect: RectBox = { x: 0, y: 0, width: 0, height: 0 };
  const emptyShare: ShareBox = { top: 0, right: 0, bottom: 0, height: 0 };

  let lobbyGeometry = {
    header: emptyRect,
    h1: emptyRect,
    lobbyHidden: false,
    roomBarHidden: false,
    stageHidden: false,
    controlsHidden: false,
  };
  let watchingGeometry = {
    header: emptyRect,
    h1: emptyRect,
    controls: emptyRect,
    share: emptyShare,
    lobbyHidden: false,
    roomBarHidden: false,
    stageHidden: false,
    controlsHidden: false,
    liveControlsHidden: false,
    statusHidden: false,
  };

  await it("joins straight from a room link, without pressing Join, with zero header layout shift", async () => {
    // One at a time, so the sharer is first in and becomes the room's host.
    const pages: Array<[string, Page]> = [
      ["sharer", sharer],
      ["viewer", viewer],
      ["viewer2", viewer2],
    ];
    for (const [name, page] of pages) {
      await page.goto(BASE_URL);
      if (name === "sharer") {
        lobbyGeometry = await page.evaluate(() => {
          const headerRect = document.querySelector("header.app-bar")?.getBoundingClientRect();
          const h1Rect = document.querySelector("header.app-bar h1")?.getBoundingClientRect();
          if (!headerRect || !h1Rect) throw new Error("Missing header elements");
          return {
            header: { x: headerRect.x, y: headerRect.y, width: headerRect.width, height: headerRect.height },
            h1: { x: h1Rect.x, y: h1Rect.y, width: h1Rect.width, height: h1Rect.height },
            lobbyHidden: Boolean(document.getElementById("lobby")?.hidden),
            roomBarHidden: Boolean(document.getElementById("room-bar")?.hidden),
            stageHidden: Boolean(document.getElementById("stage")?.hidden),
            controlsHidden: Boolean(document.getElementById("controls")?.hidden),
          };
        });
        assert.equal(lobbyGeometry.header.height, 52, "Lobby header must be 52px tall");
        assert.equal(lobbyGeometry.lobbyHidden, false);
        assert.equal(lobbyGeometry.roomBarHidden, true);
        assert.equal(lobbyGeometry.stageHidden, true);
        assert.equal(lobbyGeometry.controlsHidden, true);
      }
      await page.evaluate(
        ({ peerName, isCreator, roomCode, token }) => {
          localStorage.setItem("name", peerName);
          if (isCreator) sessionStorage.setItem(`host:${roomCode}`, token);
        },
        { peerName: name, isCreator: name === "sharer", roomCode: ROOM, token: HOST_TOKEN },
      );
      // Navigate via about:blank so opening /#CODE-SECRET is a genuine document navigation
      // (a same-origin hash change in Chromium does not re-run the page's load init).
      await page.goto("about:blank");
      await page.goto(`${BASE_URL}/#${INVITE}`);
      await waitFor(page, () => Boolean(document.getElementById("status")?.textContent?.includes("In room")), {
        label: `${name} to join from the link`,
      });
      assert.equal(await page.inputValue("#room-code"), "");
      assert.equal(await page.evaluate(() => window.location.hash), "", "URL hash must be scrubbed on join");
    }

    watchingGeometry = await sharer.evaluate(() => {
      const headerRect = document.querySelector("header.app-bar")?.getBoundingClientRect();
      const h1Rect = document.querySelector("header.app-bar h1")?.getBoundingClientRect();
      const controlsRect = document.getElementById("controls")?.getBoundingClientRect();
      const shareRect = document.getElementById("share")?.getBoundingClientRect();
      const inviteBtnRect = document.getElementById("invite-btn")?.getBoundingClientRect();
      const rosterBtnRect = document.getElementById("roster-btn")?.getBoundingClientRect();
      if (!headerRect || !h1Rect || !controlsRect || !shareRect || !inviteBtnRect || !rosterBtnRect) {
        throw new Error("Missing room bar elements");
      }
      if (inviteBtnRect.right > rosterBtnRect.left) {
        throw new Error("#invite-btn must be positioned to the left of #roster-btn");
      }
      if (document.getElementById("copy-link") !== null) {
        throw new Error("#copy-link button must not exist");
      }
      if (document.getElementById("leave") !== null) {
        throw new Error("#leave button must not exist");
      }
      return {
        header: { x: headerRect.x, y: headerRect.y, width: headerRect.width, height: headerRect.height },
        h1: { x: h1Rect.x, y: h1Rect.y, width: h1Rect.width, height: h1Rect.height },
        controls: { x: controlsRect.x, y: controlsRect.y, width: controlsRect.width, height: controlsRect.height },
        share: { top: shareRect.top, right: shareRect.right, bottom: shareRect.bottom, height: shareRect.height },
        lobbyHidden: Boolean(document.getElementById("lobby")?.hidden),
        roomBarHidden: Boolean(document.getElementById("room-bar")?.hidden),
        stageHidden: Boolean(document.getElementById("stage")?.hidden),
        controlsHidden: Boolean(document.getElementById("controls")?.hidden),
        liveControlsHidden: Boolean(document.getElementById("live-controls")?.hidden),
        statusHidden: Boolean(document.getElementById("status")?.hidden),
      };
    });
    assert.deepEqual(watchingGeometry.header, lobbyGeometry.header, "header must have 0px shift from Lobby to Watching");
    assert.deepEqual(watchingGeometry.h1, lobbyGeometry.h1, "brand title h1 must have 0px shift from Lobby to Watching");
    assert.equal(watchingGeometry.controls.height, 52, "Watching footer controls must be 52px tall");
    assert.equal(watchingGeometry.lobbyHidden, true);
    assert.equal(watchingGeometry.roomBarHidden, false);
    assert.equal(watchingGeometry.stageHidden, false);
    assert.equal(watchingGeometry.controlsHidden, false);
    assert.equal(watchingGeometry.liveControlsHidden, true, "#live-controls must be hidden when not streaming");
    assert.equal(watchingGeometry.statusHidden, true, "#status must be hidden during normal info state");
    assert.equal(
      await sharer.evaluate(() => Boolean(document.getElementById("stage-empty")?.hidden)),
      false,
      "#stage-empty must be visible when no stream is running",
    );
    assert.equal(
      await sharer.textContent("#stage-empty-title"),
      "No one is sharing right now",
    );

    // Viewers get no tile, so the participant list is the only place they show up.
    for (const page of [sharer, viewer, viewer2]) {
      await waitFor(page, () => document.querySelectorAll("#roster-list li").length === 3, {
        label: "all three in the participant list",
      });
    }
  });

  await it("does not connect anyone while nobody is sharing", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const page of [sharer, viewer, viewer2]) {
      assert.equal(await page.evaluate(() => window.__pcs.length), 0, "a peer connection exists with nobody sharing");
    }
  });

  await it("delivers video from the sharer to the viewer with zero footer/header layout shift", async () => {
    await sharer.click("#share");

    const streamingGeometry = await sharer.evaluate(() => {
      const headerRect = document.querySelector("header.app-bar")?.getBoundingClientRect();
      const h1Rect = document.querySelector("header.app-bar h1")?.getBoundingClientRect();
      const controlsRect = document.getElementById("controls")?.getBoundingClientRect();
      const shareEl = document.getElementById("share");
      const shareRect = shareEl?.getBoundingClientRect();
      const muteEl = document.getElementById("mute-audio");
      const muteRect = muteEl?.getBoundingClientRect();
      const rosterBtnRect = document.getElementById("roster-btn")?.getBoundingClientRect();
      const presetBtnRect = document.getElementById("preset-btn")?.getBoundingClientRect();
      const codecBtnRect = document.getElementById("codec-btn")?.getBoundingClientRect();
      const degradationBtnRect = document.getElementById("degradation-btn")?.getBoundingClientRect();
      if (
        !headerRect ||
        !h1Rect ||
        !controlsRect ||
        !shareEl ||
        !shareRect ||
        !muteEl ||
        !muteRect ||
        !rosterBtnRect ||
        !presetBtnRect ||
        !codecBtnRect ||
        !degradationBtnRect
      ) {
        throw new Error("Missing streaming elements");
      }
      if (presetBtnRect.right > codecBtnRect.left || codecBtnRect.right > degradationBtnRect.left) {
        throw new Error("#preset-btn, #codec-btn, and #degradation-btn must be ordered left-to-right");
      }
      if (muteEl.hidden || muteRect.right > shareRect.left) {
        throw new Error("#mute-audio must be visible and positioned to the left of #share");
      }
      return {
        header: { x: headerRect.x, y: headerRect.y, width: headerRect.width, height: headerRect.height },
        h1: { x: h1Rect.x, y: h1Rect.y, width: h1Rect.width, height: h1Rect.height },
        controls: { x: controlsRect.x, y: controlsRect.y, width: controlsRect.width, height: controlsRect.height },
        share: { top: shareRect.top, right: shareRect.right, bottom: shareRect.bottom, height: shareRect.height },
        rosterBtnWidth: rosterBtnRect.width,
        liveControlsHidden: Boolean(document.getElementById("live-controls")?.hidden),
        shareText: shareEl.textContent,
        shareDanger: shareEl.classList.contains("danger"),
      };
    });
    assert.deepEqual(streamingGeometry.header, watchingGeometry.header, "header must have 0px shift from Watching to Streaming");
    assert.deepEqual(streamingGeometry.h1, watchingGeometry.h1, "brand title h1 must have 0px shift from Watching to Streaming");
    assert.deepEqual(streamingGeometry.controls, watchingGeometry.controls, "footer #controls must have 0px shift from Watching to Streaming");
    assert.deepEqual(streamingGeometry.share, watchingGeometry.share, "#share button must stay pinned at the exact same bottom-right position");
    assert.equal(streamingGeometry.liveControlsHidden, false, "#live-controls must be visible while streaming");
    assert.equal(streamingGeometry.shareText, "Stop sharing");
    assert.equal(streamingGeometry.shareDanger, true);
    assert.equal(
      await sharer.evaluate(() => Boolean(document.getElementById("stage-empty")?.hidden)),
      true,
      "#stage-empty must be hidden while streaming tile is visible",
    );

    const check = (): boolean => window.__pcs.some((pc) => pc.connectionState === "connected");
    await waitFor(sharer, check, { label: "sharer peer connection" });
    await waitFor(viewer, check, { label: "viewer peer connection" });

    // A tile with a live remote stream is what a real viewer would see.
    await waitFor(
      viewer,
      () => {
        const vids = [...document.querySelectorAll<HTMLVideoElement>(".tile video")];
        return vids.some((videoEl) => videoEl.srcObject instanceof MediaStream && videoEl.srcObject.getVideoTracks().length > 0);
      },
      { label: "viewer to receive a remote video track", timeout: 45_000 },
    );

    // And the frames must actually decode — a track that never renders is not delivery.
    await waitFor(
      viewer,
      async () => {
        for (const pc of window.__pcs) {
          const report = await pc.getStats();
          let decoded = 0;
          report.forEach((statEntry: unknown) => {
            const rec = statEntry as RawStatRecord;
            if (rec.type === "inbound-rtp" && rec.kind === "video") {
              decoded = Math.max(decoded, rec.framesDecoded ?? 0);
            }
          });
          if (decoded > 0) return decoded;
        }
        return 0;
      },
      { label: "decoded video frames on the viewer", timeout: 45_000, interval: 1000 },
    );

    const decoding = (await viewer.evaluate(readStats)).filter((stat) => (stat.framesDecoded ?? 0) > 0);
    assert.ok(decoding.length > 0, "no decoded frames");
    assert.ok((decoding[0]?.bytesReceived ?? 0) > 0, "no bytes received");

    // The sharer must be encoding too, or we would be measuring a stalled stream.
    const encoding = (await sharer.evaluate(readStats)).filter((stat) => (stat.framesEncoded ?? 0) > 0);
    assert.ok(encoding.length > 0, "sharer encoded no frames");

    // Verify #roster-btn width stays static even after outbound telemetry updates:
    const rosterBtnWidthAfterStats = await sharer.evaluate(
      () => document.getElementById("roster-btn")?.getBoundingClientRect().width ?? 0,
    );
    assert.equal(
      rosterBtnWidthAfterStats,
      streamingGeometry.rosterBtnWidth,
      "#roster-btn width must not jitter when telemetry updates",
    );

    // Verify self-preview hide and Show preview restore:
    await sharer.hover('.tile[data-peer="__self"]');
    await sharer.click('.tile[data-peer="__self"] .tile-hide-self');
    assert.equal(
      await sharer.evaluate(() => Boolean(document.querySelector<HTMLElement>('.tile[data-peer="__self"]')?.hidden)),
      true,
    );
    assert.equal(await sharer.evaluate(() => Boolean(document.getElementById("toggle-preview")?.hidden)), false);
    assert.equal(await sharer.evaluate(() => Boolean(document.getElementById("stage-empty")?.hidden)), false);
    assert.equal(await sharer.textContent("#stage-empty-title"), "Your stream preview is hidden");
    await sharer.click("#toggle-preview");
    assert.equal(
      await sharer.evaluate(() => Boolean(document.querySelector<HTMLElement>('.tile[data-peer="__self"]')?.hidden)),
      false,
    );
    assert.equal(await sharer.evaluate(() => Boolean(document.getElementById("toggle-preview")?.hidden)), true);
    assert.equal(await sharer.evaluate(() => Boolean(document.getElementById("stage-empty")?.hidden)), true);

    // Verify outbound audio mute toggle (#mute-audio):
    assert.equal(await sharer.getAttribute("#mute-audio", "aria-pressed"), "false");
    assert.equal(await sharer.textContent("#mute-audio"), "Mute audio");
    await sharer.click("#mute-audio");
    assert.equal(await sharer.getAttribute("#mute-audio", "aria-pressed"), "true");
    assert.equal(await sharer.textContent("#mute-audio"), "Mute audio");
    assert.equal(
      await sharer.evaluate(() => document.getElementById("mute-audio")?.classList.contains("muted-active")),
      true,
    );
    assert.equal(
      await sharer.evaluate(() => window.__gdmStreams?.[0]?.getAudioTracks()[0]?.enabled),
      false,
      "clicking #mute-audio must disable the outbound audio track",
    );
    await sharer.click("#mute-audio");
    assert.equal(await sharer.getAttribute("#mute-audio", "aria-pressed"), "false");
    assert.equal(
      await sharer.evaluate(() => document.getElementById("mute-audio")?.classList.contains("muted-active")),
      false,
    );
    assert.equal(
      await sharer.evaluate(() => window.__gdmStreams?.[0]?.getAudioTracks()[0]?.enabled),
      true,
      "clicking #mute-audio again must re-enable the outbound audio track",
    );

    // Verify live Quality (#preset-btn), Codec (#codec-btn), and Stream Priority (#degradation-btn)
    // popover changes while streaming keep the stream alive and restore keyboard focus to the trigger button:
    assert.equal(await sharer.textContent("#degradation-btn-label"), "Focus Clarity");
    assert.equal(
      await sharer.evaluate(() => {
        const senders = window.__pcs
          .filter((pc) => pc.connectionState !== "closed")
          .flatMap((pc) => pc.getSenders())
          .filter((sender) => sender.track?.kind === "video");
        if (senders.length === 0) return false;
        const calls = window.__setParamsCalls ?? [];
        const clarityCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-framerate-and-resolution",
        );
        if (clarityCalls.length < senders.length) return false;
        if (clarityCalls.every((call) => call.ok)) {
          return senders.every((sender) => {
            const pref: string | undefined = sender.getParameters().degradationPreference;
            return pref === "maintain-framerate-and-resolution";
          });
        }
        const resolutionCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-resolution" && call.ok,
        );
        if (resolutionCalls.length >= senders.length) {
          return senders.every((sender) => sender.getParameters().degradationPreference === "maintain-resolution");
        }
        const fallbackCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-framerate" && call.ok,
        );
        return (
          fallbackCalls.length >= senders.length &&
          senders.every((sender) => sender.getParameters().degradationPreference === "maintain-framerate")
        );
      }),
      true,
      "sharer video senders must start with Focus Clarity degradationPreference (or valid fallback)",
    );
    await sharer.evaluate(() => {
      window.__setParamsCalls = [];
    });
    await sharer.click("#degradation-btn");
    await sharer.focus('#degradation-list button[data-degradation="framerate"]');
    await sharer.click('#degradation-list button[data-degradation="framerate"]');
    assert.equal(
      await sharer.evaluate(() => document.activeElement?.id),
      "degradation-btn",
      "selecting Focus Framerate must restore focus to #degradation-btn",
    );
    assert.equal(await sharer.textContent("#degradation-btn-label"), "Focus Framerate");
    assert.equal(
      await sharer.evaluate(() => localStorage.getItem("stream-degradation")),
      "framerate",
    );
    await waitFor(
      sharer,
      () => {
        const senders = window.__pcs
          .filter((pc) => pc.connectionState !== "closed")
          .flatMap((pc) => pc.getSenders())
          .filter((sender) => sender.track?.kind === "video");
        const framerateCalls = (window.__setParamsCalls ?? []).filter(
          (call) => call.degradationPreference === "maintain-framerate" && call.ok,
        );
        return (
          senders.length > 0 &&
          framerateCalls.length >= senders.length &&
          senders.every((sender) => sender.getParameters().degradationPreference === "maintain-framerate")
        );
      },
      { label: "sharer video sender framerate degradationPreference update" },
    );

    await sharer.evaluate(() => {
      window.__setParamsCalls = [];
    });
    await sharer.click("#degradation-btn");
    await sharer.focus('#degradation-list button[data-degradation="clarity"]');
    await sharer.click('#degradation-list button[data-degradation="clarity"]');
    assert.equal(
      await sharer.evaluate(() => document.activeElement?.id),
      "degradation-btn",
      "selecting a degradation option must restore focus to #degradation-btn",
    );
    assert.equal(await sharer.textContent("#degradation-btn-label"), "Focus Clarity");
    assert.equal(
      await sharer.evaluate(() => localStorage.getItem("stream-degradation")),
      "clarity",
    );
    await waitFor(
      sharer,
      () => {
        const senders = window.__pcs
          .filter((pc) => pc.connectionState !== "closed")
          .flatMap((pc) => pc.getSenders())
          .filter((sender) => sender.track?.kind === "video");
        if (senders.length === 0) return false;
        const calls = window.__setParamsCalls ?? [];
        const clarityCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-framerate-and-resolution",
        );
        if (clarityCalls.length < senders.length) return false;
        if (clarityCalls.every((call) => call.ok)) {
          return senders.every((sender) => {
            const pref: string | undefined = sender.getParameters().degradationPreference;
            return pref === "maintain-framerate-and-resolution";
          });
        }
        const resolutionCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-resolution" && call.ok,
        );
        if (resolutionCalls.length >= senders.length) {
          return senders.every((sender) => sender.getParameters().degradationPreference === "maintain-resolution");
        }
        const fallbackCalls = calls.filter(
          (call) => call.degradationPreference === "maintain-framerate" && call.ok,
        );
        return (
          fallbackCalls.length >= senders.length &&
          senders.every((sender) => sender.getParameters().degradationPreference === "maintain-framerate")
        );
      },
      { label: "sharer video sender clarity degradationPreference restore" },
    );

    await sharer.click("#preset-btn");
    await sharer.focus('#preset-list button[data-preset="720p30"]');
    await sharer.click('#preset-list button[data-preset="720p30"]');
    assert.equal(
      await sharer.evaluate(() => document.activeElement?.id),
      "preset-btn",
      "selecting a preset option must restore focus to #preset-btn",
    );
    const av1Supported =
      (await sharer.evaluate(() =>
        Boolean(RTCRtpSender.getCapabilities("video")?.codecs.some((c) => c.mimeType.toLowerCase() === "video/av1")),
      )) &&
      (await viewer.evaluate(() =>
        Boolean(RTCRtpReceiver.getCapabilities("video")?.codecs.some((c) => c.mimeType.toLowerCase() === "video/av1")),
      ));
    await sharer.click("#codec-btn");
    await sharer.focus('#codec-list button[data-codec="av1"]');
    await sharer.click('#codec-list button[data-codec="av1"]');
    assert.equal(
      await sharer.evaluate(() => document.activeElement?.id),
      "codec-btn",
      "selecting a codec option must restore focus to #codec-btn",
    );
    if (av1Supported) {
      const codecDeadline = Date.now() + 30_000;
      let negotiatedCodec = await viewer.evaluate(inboundVideoCodec);
      while (Date.now() < codecDeadline && negotiatedCodec !== "video/av1") {
        await new Promise((resolve) => setTimeout(resolve, 500));
        negotiatedCodec = await viewer.evaluate(inboundVideoCodec);
      }
      assert.equal(negotiatedCodec, "video/av1", "expected viewer inbound video codec to switch to video/av1");
    } else {
      assert.equal(
        await sharer.evaluate(() => window.__pcs.every((pc) => pc.connectionState === "connected")),
        true,
        "peer connection must remain connected when AV1 is unsupported",
      );
      const fallbackDeadline = Date.now() + 30_000;
      let fallbackCodec = await viewer.evaluate(inboundVideoCodec);
      while (Date.now() < fallbackDeadline && fallbackCodec === null) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        fallbackCodec = await viewer.evaluate(inboundVideoCodec);
      }
      assert.ok(
        fallbackCodec !== null && fallbackCodec !== "video/av1",
        `expected non-AV1 fallback codec when AV1 is unsupported: ${String(fallbackCodec)}`,
      );
    }
    const beforeSwitch = await viewer.evaluate(decodedFrames);
    const switchDeadline = Date.now() + 30_000;
    let afterSwitch = beforeSwitch;
    while (Date.now() < switchDeadline && afterSwitch <= beforeSwitch + 5) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      afterSwitch = await viewer.evaluate(decodedFrames);
    }
    assert.ok(
      afterSwitch > beforeSwitch + 5,
      `frames did not continue after preset/codec switch: ${String(beforeSwitch)} -> ${String(afterSwitch)}`,
    );
  });

  // Regression: tiles relied on the `autoplay` attribute while unmuted, which Chrome
  // blocks without a user gesture — a shared deep link produced a permanently black
  // tile. This suite used to relax the autoplay policy, hiding exactly that.
  await it("actually plays the received video, not just receives it", async () => {
    const playing = await waitFor(
      viewer,
      () => {
        const videoEl = [...document.querySelectorAll<HTMLVideoElement>(".tile video")].find((el) => el.srcObject);
        if (!videoEl) return null;
        return { paused: videoEl.paused, readyState: videoEl.readyState, t: videoEl.currentTime };
      },
      { label: "a tile with a stream", timeout: 30_000 },
    );
    assert.equal(playing.paused, false, `video element is paused: ${JSON.stringify(playing)}`);

    // currentTime must advance — a non-paused element that never renders is still broken.
    const t0 = await viewer.evaluate(
      () => [...document.querySelectorAll<HTMLVideoElement>(".tile video")].find((videoEl) => videoEl.srcObject)?.currentTime ?? 0,
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const t1 = await viewer.evaluate(
      () => [...document.querySelectorAll<HTMLVideoElement>(".tile video")].find((videoEl) => videoEl.srcObject)?.currentTime ?? 0,
    );
    assert.ok(t1 > t0, `playback did not advance: ${t0} -> ${t1}`);
  });

  await it("connects each viewer to the sharer only, never to each other", async () => {
    const live = (): number => window.__pcs.filter((pc) => pc.connectionState !== "closed").length;
    await waitFor(viewer2, () => window.__pcs.some((pc) => pc.connectionState === "connected"), {
      label: "second viewer connected to the sharer",
    });
    assert.equal(await sharer.evaluate(live), 2, "sharer should hold one link per viewer");
    assert.equal(await viewer.evaluate(live), 1, "viewer should hold only the link to the sharer");
    assert.equal(await viewer2.evaluate(live), 1, "second viewer should hold only the link to the sharer");
  });

  await it("connects directly rather than through a TURN relay", async () => {
    // The premise of the whole design: media must not pass through a server.
    // On loopback both ends are host candidates; the assertion that matters is
    // that neither side selected a relay.
    const pages: Array<[string, Page]> = [
      ["sharer", sharer],
      ["viewer", viewer],
    ];
    for (const [name, page] of pages) {
      const stats = await page.evaluate(readStats);
      const connected = stats.filter((stat) => stat.connectionState === "connected");
      assert.ok(connected.length > 0, `${name} had no connected peer connection`);
      // Assert a positively direct candidate type rather than merely "not relay":
      // localType is null when no pair is selected, which would pass vacuously.
      const DIRECT = ["host", "srflx", "prflx"];
      const withPair = connected.filter((stat) => stat.localType !== null);
      assert.ok(withPair.length > 0, `${name} had no selected candidate pair to inspect`);
      for (const stat of withPair) {
        assert.ok(
          stat.localType !== null && DIRECT.includes(stat.localType),
          `${name} local candidate was ${String(stat.localType)}, expected a direct type`,
        );
        assert.ok(
          stat.remoteType !== null && DIRECT.includes(stat.remoteType),
          `${name} remote candidate was ${String(stat.remoteType)}, expected a direct type`,
        );
      }
    }
  });

  await it("lets a viewer turn a stream down, and pause it so the sharer stops sending", async () => {
    const tile = ".tile:has(.tile-controls)";
    // Whether each of the sharer's live video senders is encoding. Self-contained,
    // because page.evaluate ships the function's source to the browser.
    const videoSendsActive = (): boolean[] =>
      window.__pcs
        .filter((pc) => pc.connectionState !== "closed")
        .flatMap((pc) => pc.getSenders())
        .filter((sender) => sender.track?.kind === "video")
        .map((sender) => sender.getParameters().encodings[0]?.active !== false);
    const remote = (): { paused: boolean; muted: boolean; volume: number } => {
      const videoEl = document.querySelector<HTMLVideoElement>(".tile:has(.tile-controls) video");
      if (!videoEl) throw new Error("Missing tile video");
      return { paused: videoEl.paused, muted: videoEl.muted, volume: videoEl.volume };
    };

    await viewer.hover(tile);
    await viewer.fill(`${tile} .tile-volume`, "40");
    assert.equal((await viewer.evaluate(remote)).volume, 0.4);

    await viewer.click(`${tile} .tile-pause`);
    const pausedState = await viewer.evaluate(remote);
    assert.equal(pausedState.paused, true, "the video should be paused");
    assert.equal(pausedState.muted, true, "a paused stream should be silent");
    // Pausing is not just local: the sharer stops encoding for this viewer, and only this one.
    const deadline = Date.now() + 15_000;
    let active: boolean[] = [];
    while (Date.now() < deadline) {
      active = await sharer.evaluate(videoSendsActive);
      if (active.length === 2 && active.filter((isActive) => !isActive).length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual([...active].sort((first, second) => Number(first) - Number(second)), [false, true], "sharer should stop sending to the paused viewer only");

    const beforeCount = await viewer.evaluate(decodedFrames);
    await viewer.click(`${tile} .tile-paused`);
    const resumeDeadline = Date.now() + 15_000;
    while (Date.now() < resumeDeadline) {
      active = await sharer.evaluate(videoSendsActive);
      if (active.length === 2 && active.every(Boolean)) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.deepEqual(active, [true, true], "sharer should resume sending after the viewer resumes");

    const framesDeadline = Date.now() + 30_000;
    let now = beforeCount;
    while (Date.now() < framesDeadline && now <= beforeCount + 10) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      now = await viewer.evaluate(decodedFrames);
    }
    assert.ok(now > beforeCount + 10, `frames did not flow again after resuming: ${beforeCount} -> ${now}`);

    const resumed = await viewer.evaluate(remote);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.muted, false);
    assert.equal(resumed.volume, 0.4, "resuming should keep the chosen volume");

    // Volume boost past 100% up to 200%:
    await viewer.fill(`${tile} .tile-volume`, "150");
    const boosted = await viewer.evaluate(() => {
      const videoEl = document.querySelector<HTMLVideoElement>(".tile:has(.tile-controls) video");
      const input = document.querySelector<HTMLInputElement>(".tile:has(.tile-controls) .tile-volume");
      if (!videoEl || !input) throw new Error("Missing tile controls");
      return {
        volume: videoEl.volume,
        inputValue: input.value,
        inputTitle: input.title,
        boostedAttr: input.dataset["boosted"],
      };
    });
    assert.equal(boosted.volume, 1.0, "HTMLMediaElement volume should be clamped to 1.0");
    assert.equal(boosted.inputValue, "150");
    assert.ok(boosted.inputTitle.includes("150% (boosted)"));
    assert.equal(boosted.boostedAttr, "true");

    // Dragging back to standard range resets boost styling:
    await viewer.fill(`${tile} .tile-volume`, "75");
    const restored = await viewer.evaluate(() => {
      const videoEl = document.querySelector<HTMLVideoElement>(".tile:has(.tile-controls) video");
      const input = document.querySelector<HTMLInputElement>(".tile:has(.tile-controls) .tile-volume");
      if (!videoEl || !input) throw new Error("Missing tile controls");
      return {
        volume: videoEl.volume,
        inputValue: input.value,
        boostedAttr: input.dataset["boosted"],
      };
    });
    assert.equal(restored.volume, 0.75);
    assert.equal(restored.inputValue, "75");
    assert.equal(restored.boostedAttr, "false");

    // Fits within the browser window bounds without page scrolling:
    const windowFit = await viewer.evaluate(() => {
      return {
        pageScrolls: document.documentElement.scrollHeight > window.innerHeight,
      };
    });
    assert.equal(windowFit.pageScrolls, false, "stream stage should not cause vertical page scroll");

    // Fit vs. Fill toggle (Approach A):
    const fitBtn = `${tile} .tile-fit`;
    assert.equal(await viewer.getAttribute(fitBtn, "aria-pressed"), "false");
    await viewer.click(fitBtn);
    const coverState = await viewer.evaluate(() => {
      const tileEl = document.querySelector<HTMLElement>(".tile:has(.tile-controls)");
      const videoEl = tileEl?.querySelector<HTMLVideoElement>("video");
      if (!tileEl || !videoEl) throw new Error("Missing tile or video");
      return {
        fitAttr: tileEl.dataset["fit"],
        objectFit: window.getComputedStyle(videoEl).objectFit,
      };
    });
    assert.equal(coverState.fitAttr, "cover");
    assert.equal(coverState.objectFit, "cover");
    assert.equal(await viewer.getAttribute(fitBtn, "aria-pressed"), "true");

    // Toggle back to contain (fit):
    await viewer.click(fitBtn);
    const containState = await viewer.evaluate(() => {
      const tileEl = document.querySelector<HTMLElement>(".tile:has(.tile-controls)");
      const videoEl = tileEl?.querySelector<HTMLVideoElement>("video");
      if (!tileEl || !videoEl) throw new Error("Missing tile or video");
      return {
        fitAttr: tileEl.dataset["fit"],
        objectFit: window.getComputedStyle(videoEl).objectFit,
      };
    });
    assert.equal(containState.fitAttr, "contain");
    assert.equal(containState.objectFit, "contain");
    assert.equal(await viewer.getAttribute(fitBtn, "aria-pressed"), "false");

    // Per-tile stats pill toggle (.tile-stats -> .tile-health):
    const statsBtn = `${tile} .tile-stats`;
    assert.equal(
      await viewer.evaluate(() => Boolean(document.querySelector<HTMLElement>(".tile:has(.tile-controls) .tile-health")?.hidden)),
      true,
    );
    await viewer.click(statsBtn);
    assert.equal(
      await viewer.evaluate(() => Boolean(document.querySelector<HTMLElement>(".tile:has(.tile-controls) .tile-health")?.hidden)),
      false,
    );
    await viewer.click(statsBtn);
    assert.equal(
      await viewer.evaluate(() => Boolean(document.querySelector<HTMLElement>(".tile:has(.tile-controls) .tile-health")?.hidden)),
      true,
    );
  });

  await it("removes the viewer's tile when the sharer stops", async () => {
    await sharer.click("#share");
    await waitFor(
      viewer,
      () =>
        [...document.querySelectorAll<HTMLVideoElement>(".tile video")].every(
          (videoEl) => !(videoEl.srcObject instanceof MediaStream) || videoEl.srcObject.getVideoTracks().length === 0,
        ),
      { label: "viewer tile to clear", timeout: 30_000 },
    );
    // With nobody sharing, the links have no reason to exist: they are torn down.
    await waitFor(
      sharer,
      () => window.__pcs.every((pc) => pc.connectionState === "closed"),
      { label: "sharer links to close after stopping", timeout: 10_000 },
    );
  });

  await it("reuses persistent transceivers across 5 mutual share/unshare cycles without SDP bloat", async () => {
    // Keep the link open from viewer -> sharer while sharer toggles sharing 5 times.
    await viewer.click("#share");
    await waitFor(
      sharer,
      () => {
        const remote = document.querySelector<HTMLVideoElement>(".tile:has(.tile-pause) video");
        return Boolean(
          remote?.srcObject instanceof MediaStream &&
            window.__pcs.some((pc) => pc.connectionState === "connected"),
        );
      },
      { label: "sharer connected to viewer's stream", timeout: 30_000 },
    );

    // Pin the mutual PeerConnection on sharer before sharer starts cycling.
    const pinned = await sharer.evaluate(() => {
      const live = window.__pcs.filter((pc) => pc.connectionState !== "closed");
      const [pc] = live;
      if (live.length !== 1 || !pc) return false;
      (window as unknown as { __mutualPc?: RTCPeerConnection }).__mutualPc = pc;
      return true;
    });
    assert.equal(pinned, true, "expected exactly one live mutual PeerConnection on sharer");

    const readMutualMetrics = (): {
      connectionState: RTCPeerConnectionState;
      mLines: number;
      transceivers: number;
    } => {
      const pc = (window as unknown as { __mutualPc?: RTCPeerConnection }).__mutualPc;
      if (!pc) throw new Error("Missing pinned mutual PeerConnection");
      const sdp = pc.localDescription?.sdp ?? "";
      return {
        connectionState: pc.connectionState,
        mLines: (sdp.match(/^m=/gm) ?? []).length,
        transceivers: pc.getTransceivers().length,
      };
    };

    let cycle1Metrics: { mLines: number; transceivers: number } | null = null;
    let cycle5Metrics: { mLines: number; transceivers: number } | null = null;

    for (let cycle = 1; cycle <= 5; cycle++) {
      await sharer.click("#share");
      await waitFor(
        viewer,
        () => {
          const remote = document.querySelector<HTMLVideoElement>(".tile:has(.tile-pause) video");
          return Boolean(remote?.srcObject instanceof MediaStream && remote.readyState >= 2);
        },
        { label: `viewer remote tile live on cycle ${String(cycle)}`, timeout: 30_000 },
      );

      if (cycle === 1 || cycle === 5) {
        const beforeFrames = await viewer.evaluate(decodedFrames);
        const deadline = Date.now() + 20_000;
        let afterFrames = beforeFrames;
        while (Date.now() < deadline && afterFrames <= beforeFrames + 3) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          afterFrames = await viewer.evaluate(decodedFrames);
        }
        assert.ok(
          afterFrames > beforeFrames + 3,
          `viewer did not decode live frames on cycle ${String(cycle)}: ${String(beforeFrames)} -> ${String(afterFrames)}`,
        );

        const metrics = await sharer.evaluate(readMutualMetrics);
        assert.equal(metrics.connectionState, "connected", `mutual link dropped on cycle ${String(cycle)}`);
        assert.ok(metrics.mLines <= 5, `expected <= 5 SDP m-lines on cycle ${String(cycle)}, got ${String(metrics.mLines)}`);
        assert.ok(
          metrics.transceivers <= 4,
          `expected <= 4 transceivers on cycle ${String(cycle)}, got ${String(metrics.transceivers)}`,
        );
        if (cycle === 1) {
          cycle1Metrics = { mLines: metrics.mLines, transceivers: metrics.transceivers };
          // Both m=audio sections on a mutual-share PC must negotiate stereo 256kbps Opus (no mono downmix on m=audio[1]).
          const sdpAudit = await sharer.evaluate(() => {
            const pc = (window as unknown as { __mutualPc?: RTCPeerConnection }).__mutualPc;
            if (!pc) throw new Error("Missing pinned mutual PeerConnection");
            const auditSdp = (sdp: string) => {
              const sections = sdp.split(/(?=^m=)/m);
              const audio = sections
                .filter((s) => s.startsWith("m=audio"))
                .map((sec) => {
                  const pt = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(sec)?.[1] ?? "";
                  const fmtp = pt ? new RegExp(`^a=fmtp:${pt} (.*)$`, "m").exec(sec)?.[1] ?? "" : "";
                  return {
                    hasStereo: /stereo=1/.test(fmtp) && /sprop-stereo=1/.test(fmtp),
                    has256k: /maxaveragebitrate=256000/.test(fmtp),
                    hasNoDtx: /usedtx=0/.test(fmtp),
                  };
                });
              const video = sections
                .filter((s) => s.startsWith("m=video"))
                .map((sec) => /x-google-start-bitrate=\d+/.test(sec));
              return { audio, video };
            };
            return {
              local: auditSdp(pc.localDescription?.sdp ?? ""),
              remote: auditSdp(pc.remoteDescription?.sdp ?? ""),
            };
          });
          for (const [side, report] of [
            ["local", sdpAudit.local],
            ["remote", sdpAudit.remote],
          ] as const) {
            assert.equal(report.audio.length, 2, `expected 2 m=audio sections in ${side} mutual SDP`);
            assert.equal(report.video.length, 2, `expected 2 m=video sections in ${side} mutual SDP`);
            for (const [idx, sec] of report.audio.entries()) {
              assert.deepEqual(
                sec,
                { hasStereo: true, has256k: true, hasNoDtx: true },
                `${side} m=audio[${String(idx)}] missing stereo/256kbps/usedtx=0 Opus params`,
              );
            }
            for (const [idx, hasStart] of report.video.entries()) {
              assert.equal(hasStart, true, `${side} m=video[${String(idx)}] missing x-google-start-bitrate`);
            }
          }
        }
        if (cycle === 5) cycle5Metrics = { mLines: metrics.mLines, transceivers: metrics.transceivers };
      }

      await sharer.click("#share");
      await waitFor(
        viewer,
        () => document.querySelector(".tile:has(.tile-pause)") === null,
        { label: `viewer remote tile removed after cycle ${String(cycle)}`, timeout: 20_000 },
      );
    }

    assert.ok(cycle1Metrics && cycle5Metrics, "expected metrics from cycle 1 and cycle 5");
    assert.equal(
      cycle5Metrics.mLines,
      cycle1Metrics.mLines,
      `SDP m-line count grew across cycles: ${String(cycle1Metrics.mLines)} -> ${String(cycle5Metrics.mLines)}`,
    );
    assert.equal(
      cycle5Metrics.transceivers,
      cycle1Metrics.transceivers,
      `transceiver count grew across cycles: ${String(cycle1Metrics.transceivers)} -> ${String(cycle5Metrics.transceivers)}`,
    );

    // Stop viewer's share too: all links across the room must close cleanly.
    await viewer.click("#share");
    for (const [name, page] of [
      ["sharer", sharer],
      ["viewer", viewer],
      ["viewer2", viewer2],
    ] as const) {
      await waitFor(
        page,
        () => window.__pcs.every((pc) => pc.connectionState === "closed"),
        { label: `${name} links to close when both stop sharing`, timeout: 15_000 },
      );
    }
  });

  await it("hugs multi-stream tile aspect ratio, distinguishes fit/fullscreen icons, and keeps controls in unfocused fullscreen", async () => {
    const hasNonEmptyPaths = (paths: ReadonlyArray<string | null>): boolean =>
      paths.length > 0 && paths.every((d) => typeof d === "string" && d.trim().length > 0);
    try {
      await sharer.click("#share");
      await viewer.click("#share");
      await waitFor(
        viewer2,
        () => {
          const tiles = [...document.querySelectorAll(".tile:has(.tile-fullscreen)")];
          if (tiles.length !== 2) return false;
          return tiles.every((tile) => {
            const videoEl = tile.querySelector("video");
            return Boolean(videoEl && videoEl.videoWidth === 1280 && videoEl.videoHeight === 720 && videoEl.readyState >= 2);
          });
        },
        { label: "viewer2 to receive 2 decoded 1280x720 streams", timeout: 30_000 },
      );

      // Dismiss autoplay unmute overlay if present so clicks target the underlying video cleanly.
      for (let i = 0; i < 4; i++) {
        const visibleUnmute = viewer2.locator(".tile-unmute:visible");
        if ((await visibleUnmute.count()) === 0) break;
        await visibleUnmute.first().click();
      }

      // 1. Multi-stream grid tiles must hug their 16:9 stream aspect ratio without tall portrait boxes or scrolling.
      const gridMetrics = await viewer2.evaluate(() => {
        const tiles = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")];
        const rects = tiles.map((tile) => {
          const rect = tile.getBoundingClientRect();
          const fitPaths = [...tile.querySelectorAll(".tile-fit svg path")].map((p) => p.getAttribute("d"));
          const fsPaths = [...tile.querySelectorAll(".tile-fullscreen svg path")].map((p) => p.getAttribute("d"));
          return {
            width: rect.width,
            height: rect.height,
            aspect: rect.height > 0 ? rect.width / rect.height : 0,
            tileAspectProp: tile.style.getPropertyValue("--tile-aspect").trim(),
            fitPaths,
            fsPaths,
          };
        });
        return {
          rects,
          scrollX: document.documentElement.scrollWidth > window.innerWidth,
          scrollY: document.documentElement.scrollHeight > window.innerHeight,
        };
      });
      assert.equal(gridMetrics.rects.length, 2);
      assert.equal(gridMetrics.scrollX, false);
      assert.equal(gridMetrics.scrollY, false);
      for (const item of gridMetrics.rects) {
        assert.equal(item.tileAspectProp, "1280 / 720");
        assert.ok(
          Math.abs(item.aspect - 16 / 9) < 0.05,
          `expected grid tile aspect ~16/9, got ${String(item.aspect)} (${String(item.width)}x${String(item.height)})`,
        );
        assert.ok(hasNonEmptyPaths(item.fitPaths), "fit icon SVG path must be non-empty");
        assert.ok(hasNonEmptyPaths(item.fsPaths), "fullscreen icon SVG path must be non-empty");
        assert.notDeepEqual(item.fitPaths, item.fsPaths, "fit icon must be distinct from fullscreen icon");
      }

      const tiles = viewer2.locator(".tile:has(.tile-fullscreen)");
      const firstTile = tiles.nth(0);
      const secondTile = tiles.nth(1);

      // Check active fitContain icon is also distinct from fullscreen icon.
      await firstTile.hover();
      await firstTile.locator(".tile-fit").click();
      const activeFitCompare = await viewer2.evaluate(() => {
        const tile = document.querySelector(".tile:has(.tile-fullscreen)");
        if (!tile) throw new Error("Missing first tile");
        return {
          fitPaths: [...tile.querySelectorAll(".tile-fit svg path")].map((p) => p.getAttribute("d")),
          fsPaths: [...tile.querySelectorAll(".tile-fullscreen svg path")].map((p) => p.getAttribute("d")),
        };
      });
      assert.ok(hasNonEmptyPaths(activeFitCompare.fitPaths), "active fit icon SVG path must be non-empty");
      assert.ok(hasNonEmptyPaths(activeFitCompare.fsPaths), "fullscreen icon SVG path must be non-empty");
      assert.notDeepEqual(activeFitCompare.fitPaths, activeFitCompare.fsPaths, "active fit icon must remain distinct from fullscreen icon");
      await firstTile.locator(".tile-fit").click();

      // 2. Focus tile 1, verifying tile 2 becomes an unfocused 120px thumbnail with compact hidden controls.
      await firstTile.locator(".tile-focus").click();
      const focusedThumb = await viewer2.evaluate(() => {
        const stage = document.getElementById("stage");
        const all = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")];
        const t1 = all[0];
        const t2 = all[1];
        if (!stage || !t1 || !t2) throw new Error("Missing stage or tiles");
        const t1Rect = t1.getBoundingClientRect();
        const vol = t2.querySelector(".tile-volume");
        const fit = t2.querySelector(".tile-fit");
        return {
          t1Focused: t1.classList.contains("tile-focused"),
          t2Focused: t2.classList.contains("tile-focused"),
          t1Aspect: t1Rect.height > 0 ? t1Rect.width / t1Rect.height : 0,
          t2Height: Math.round(t2.getBoundingClientRect().height),
          t2FocusTitle: t2.querySelector(".tile-focus")?.getAttribute("title") ?? "",
          stageGridAutoRows: getComputedStyle(stage).gridAutoRows,
          scrollY: document.documentElement.scrollHeight > window.innerHeight,
          volDisplay: vol ? getComputedStyle(vol).display : null,
          fitDisplay: fit ? getComputedStyle(fit).display : null,
        };
      });
      assert.equal(focusedThumb.t1Focused, true);
      assert.equal(focusedThumb.t2Focused, false);
      assert.equal(focusedThumb.stageGridAutoRows, "auto");
      assert.ok(Math.abs(focusedThumb.t1Aspect - 16 / 9) < 0.05, `expected focused tile ~16/9, got ${String(focusedThumb.t1Aspect)}`);
      assert.equal(focusedThumb.t2Height, 120);
      assert.ok(focusedThumb.t2FocusTitle.includes("double-click"), "grid/thumbnail focus button should keep double-click hint");
      assert.equal(focusedThumb.scrollY, false);
      assert.equal(focusedThumb.volDisplay, "none");
      assert.equal(focusedThumb.fitDisplay, "none");

      // 3. Fullscreen the unfocused thumbnail tile 2 and verify full expansion, controls, cover mode, and click stability.
      await secondTile.hover();
      await secondTile.locator(".tile-fullscreen").click();
      await waitFor(
        viewer2,
        () => {
          const all = [...document.querySelectorAll(".tile:has(.tile-fullscreen)")];
          const t2 = all[1];
          const title = t2?.querySelector(".tile-focus")?.getAttribute("title") ?? "";
          return Boolean(t2 && document.fullscreenElement === t2 && title.startsWith("Focus ") && !title.includes("double-click"));
        },
        { label: "second tile to enter fullscreen and sync controls", interval: 100, timeout: 10_000 },
      );

      const fsState = await viewer2.evaluate(() => {
        const all = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")];
        const t2 = all[1];
        if (!t2) throw new Error("Missing second tile");
        const rect = t2.getBoundingClientRect();
        const cs = getComputedStyle(t2);
        const vol = t2.querySelector(".tile-volume");
        const fit = t2.querySelector(".tile-fit");
        const pip = t2.querySelector(".tile-pip");
        const focusBtn = t2.querySelector(".tile-focus");
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          aspectRatio: cs.aspectRatio,
          cursor: cs.cursor,
          focusTitle: focusBtn?.getAttribute("title") ?? "",
          focusAriaLabel: focusBtn?.getAttribute("aria-label") ?? "",
          volDisplay: vol ? getComputedStyle(vol).display : null,
          fitDisplay: fit ? getComputedStyle(fit).display : null,
          pipDisplay: pip ? getComputedStyle(pip).display : null,
        };
      });
      assert.equal(fsState.width, fsState.innerWidth);
      assert.equal(fsState.height, fsState.innerHeight);
      assert.equal(fsState.aspectRatio, "auto");
      assert.equal(fsState.cursor, "auto");
      assert.ok(fsState.focusTitle.startsWith("Focus ") && !fsState.focusTitle.includes("double-click"), `unexpected focus title in fullscreen: ${fsState.focusTitle}`);
      assert.ok(fsState.focusAriaLabel.startsWith("Focus ") && !fsState.focusAriaLabel.includes("double-click"), `unexpected focus aria-label in fullscreen: ${fsState.focusAriaLabel}`);
      assert.notEqual(fsState.volDisplay, "none");
      assert.notEqual(fsState.fitDisplay, "none");
      if (fsState.pipDisplay !== null) assert.notEqual(fsState.pipDisplay, "none");

      // Toggle cover fit while fullscreened on the unfocused tile.
      await secondTile.hover();
      await secondTile.locator(".tile-fit").click();
      const fsCoverFit = await viewer2.evaluate(() => {
        const t2Video = document.querySelectorAll<HTMLVideoElement>(".tile:has(.tile-fullscreen) video")[1];
        return t2Video ? getComputedStyle(t2Video).objectFit : null;
      });
      assert.equal(fsCoverFit, "cover", "fit=cover must apply when an unfocused tile is fullscreened");
      await secondTile.locator(".tile-fit").click();

      // Clicking or double-clicking inside the fullscreened video must not steal focus from tile 1.
      const lateUnmute = secondTile.locator(".tile-unmute:visible");
      if ((await lateUnmute.count()) > 0) await lateUnmute.first().click();
      await secondTile.locator("video").click({ position: { x: 200, y: 200 } });
      const focusAfterVideoClick = await viewer2.evaluate(() => {
        const all = [...document.querySelectorAll(".tile:has(.tile-fullscreen)")];
        return {
          t1Focused: Boolean(all[0]?.classList.contains("tile-focused")),
          t2Focused: Boolean(all[1]?.classList.contains("tile-focused")),
          stillFullscreen: document.fullscreenElement === all[1],
        };
      });
      assert.equal(focusAfterVideoClick.t1Focused, true);
      assert.equal(focusAfterVideoClick.t2Focused, false);
      assert.equal(focusAfterVideoClick.stillFullscreen, true);

      await secondTile.locator("video").dblclick({ position: { x: 200, y: 200 } });
      const focusAfterVideoDblClick = await viewer2.evaluate(() => {
        const all = [...document.querySelectorAll(".tile:has(.tile-fullscreen)")];
        return {
          t1Focused: Boolean(all[0]?.classList.contains("tile-focused")),
          t2Focused: Boolean(all[1]?.classList.contains("tile-focused")),
          stillFullscreen: document.fullscreenElement === all[1],
        };
      });
      assert.equal(focusAfterVideoDblClick.t1Focused, true);
      assert.equal(focusAfterVideoDblClick.t2Focused, false);
      assert.equal(focusAfterVideoDblClick.stillFullscreen, true);

      // Exit fullscreen and clear focus cleanly.
      await secondTile.hover();
      await secondTile.locator(".tile-fullscreen").click();
      await waitFor(viewer2, () => document.fullscreenElement === null, {
        label: "second tile to exit fullscreen",
        timeout: 10_000,
      });
      await firstTile.hover();
      await firstTile.locator(".tile-focus").click();
      await waitFor(
        viewer2,
        () => !document.getElementById("stage")?.classList.contains("has-focused"),
        { label: "stage focus to clear", timeout: 10_000 },
      );
      assert.deepEqual(await viewer2.evaluate(() => window.__csp), [], "viewer2 hit a CSP violation");
    } finally {
      await viewer2.evaluate(() => (document.fullscreenElement ? document.exitFullscreen().catch(() => {}) : undefined));
      for (const peerPage of [sharer, viewer]) {
        const isSharingNow = await peerPage.evaluate(() => document.getElementById("share")?.textContent === "Stop sharing");
        if (isSharingNow) await peerPage.click("#share");
      }
      for (const [label, peerPage] of [
        ["sharer", sharer],
        ["viewer", viewer],
        ["viewer2", viewer2],
      ] as const) {
        await waitFor(
          peerPage,
          () => window.__pcs.every((pc) => pc.connectionState === "closed"),
          { label: `${label} links to close after tile-layout test`, timeout: 15_000 },
        );
      }
    }
  });

  await it("lets only the room's creator remove people and lock the room", async () => {
    for (const p of [sharer, viewer]) {
      if (await p.evaluate(() => document.getElementById("roster")?.hidden ?? true)) {
        await p.click("#roster-btn");
      }
    }
    // The sharer joined first with hostToken, so it created the room and is its host.
    const removeButtons = (page: Page): Promise<number> =>
      page.evaluate(() => document.querySelectorAll("#roster-list button").length);
    assert.equal(await removeButtons(sharer), 2, "host should see a Remove button per other person");
    assert.equal(await removeButtons(viewer), 0);
    assert.equal(await sharer.isVisible("#lock-btn"), true);
    assert.equal(await viewer.isVisible("#lock-btn"), false);

    // Inline display-name editing inside the roster popover:
    await viewer.fill("#room-name", "viewer-renamed");
    await viewer.dispatchEvent("#room-name", "change");
    await waitFor(
      sharer,
      () =>
        [...document.querySelectorAll("#roster-list li")].some((li) =>
          Boolean(li.textContent?.includes("viewer-renamed")),
        ),
      { label: "sharer to see viewer's renamed display name" },
    );

    await sharer.click("#roster-list li:has-text('viewer2') button");
    await waitFor(
      viewer2,
      () => {
        const el = document.getElementById("lobby-error");
        return Boolean(
          document.getElementById("lobby")?.hidden === false &&
            el &&
            !el.hidden &&
            el.textContent?.includes("removed"),
        );
      },
      { label: "viewer2 to be returned to lobby and told it was removed" },
    );
    for (const page of [sharer, viewer]) {
      await waitFor(page, () => document.querySelectorAll("#roster-list li").length === 2, {
        label: "viewer2 to leave the participant list",
      });
    }

    await sharer.click("#lock-btn");
    await waitFor(viewer, () => Boolean(document.getElementById("roster-title")?.textContent?.includes("locked")), {
      label: "viewer to see the room locked",
    });
    await waitFor(sharer, () => document.getElementById("lock-btn")?.textContent === "Unlock room", {
      label: "host's button to offer unlocking",
    });
  });
});
