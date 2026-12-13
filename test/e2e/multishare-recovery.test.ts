import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  baseUrl,
  INSTRUMENT,
  launchBrowser,
  startServer,
  stopServer,
  type ServerHandle,
} from "./helpers.ts";

const PORT = 8896;
const BASE_URL = baseUrl(PORT);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let server: ServerHandle | undefined;
let browser: Browser | undefined;

interface WsTestStats {
  socketCount: number;
  welcomeSelfIds: string[];
  errorCodes: string[];
}

interface WsTestControl {
  dropWebSocket: (ms: number) => number;
  halfOpenDrop: () => number;
  setWsDelayMs: (ms: number) => void;
  getStats: () => WsTestStats;
}

const INSTALL_WS_CONTROLS = (): void => {
  const sockets: WebSocket[] = [];
  const welcomeSelfIds: string[] = [];
  const errorCodes: string[] = [];
  let blockUntil = 0;
  let delayMs = 0;
  const NativeWS = window.WebSocket;
  const WrappedWS = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
    const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
    sockets.push(ws);
    const socketIdx = sockets.length - 1;
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const parsed = JSON.parse(ev.data) as { t?: unknown; selfId?: unknown; code?: unknown };
        if (parsed.t === "welcome" && typeof parsed.selfId === "string") {
          welcomeSelfIds.push(parsed.selfId);
        } else if (parsed.t === "error" && typeof parsed.code === "string" && socketIdx === sockets.length - 1) {
          errorCodes.push(parsed.code);
        }
      } catch {
        /* ignore non-JSON frames */
      }
    });
    if (Date.now() < blockUntil) {
      queueMicrotask(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      });
    }
    const origSend = ws.send.bind(ws);
    let lastDeliverAt = 0;
    ws.send = (data: Parameters<WebSocket["send"]>[0]): void => {
      if (Date.now() < blockUntil) return;
      if (delayMs > 0) {
        const now = Date.now();
        const deliverAt = Math.max(now + delayMs, lastDeliverAt);
        lastDeliverAt = deliverAt;
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN && Date.now() >= blockUntil) origSend(data);
        }, deliverAt - now);
      } else {
        origSend(data);
      }
    };
    return ws;
  } as unknown as typeof WebSocket;
  WrappedWS.prototype = NativeWS.prototype;
  Object.setPrototypeOf(WrappedWS, NativeWS);
  window.WebSocket = WrappedWS;

  const ctrl: WsTestControl = {
    dropWebSocket: (ms: number) => {
      blockUntil = Date.now() + ms;
      let closedCount = 0;
      for (const s of sockets) {
        if (s.readyState <= WebSocket.OPEN) {
          closedCount++;
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
      }
      return closedCount;
    },
    halfOpenDrop: () => {
      let dropped = 0;
      for (const s of sockets) {
        if (s.readyState === WebSocket.OPEN && typeof s.onclose === "function") {
          dropped++;
          s.send = () => {};
          s.onmessage = null;
          s.onclose(new CloseEvent("close", { code: 1006, wasClean: false }));
        }
      }
      return dropped;
    },
    setWsDelayMs: (ms: number) => {
      delayMs = ms;
    },
    getStats: () => ({
      socketCount: sockets.length,
      welcomeSelfIds: [...welcomeSelfIds],
      errorCodes: [...errorCodes],
    }),
  };
  Reflect.set(window, "__wsTestControl", ctrl);
};

interface TestPeer {
  name: string;
  ctx: BrowserContext;
  page: Page;
}

async function openRoom(names: string[]): Promise<{ peers: TestPeer[]; closeAll: () => Promise<void> }> {
  assert.ok(browser, "browser not launched");
  const res = await fetch(`${BASE_URL}/api/room`, { method: "POST" });
  assert.equal(res.status, 200);
  const { code, password } = (await res.json()) as { code: string; password: string };
  const invite = `${code}-${password}`;
  const peers: TestPeer[] = [];

  for (const name of names) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(INSTALL_WS_CONTROLS);
    await ctx.addInitScript(INSTRUMENT);
    await ctx.addInitScript((n: string) => {
      try {
        localStorage.setItem("name", n);
      } catch {
        /* ignore opaque origins */
      }
    }, name);
    const page = await ctx.newPage();
    await page.goto(`${BASE_URL}/#${invite}`, { waitUntil: "load" });
    peers.push({ name, ctx, page });
  }

  for (const peer of peers) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const count = await peer.page.evaluate(() => document.querySelectorAll("#roster-list li").length);
      if (count === names.length) break;
      await sleep(150);
    }
    const finalCount = await peer.page.evaluate(() => document.querySelectorAll("#roster-list li").length);
    assert.equal(finalCount, names.length, `${peer.name} did not see all ${names.length} roster entries`);
  }

  return {
    peers,
    closeAll: async () => {
      for (const p of peers) await p.ctx.close();
    },
  };
}

async function isSharing(peer: TestPeer): Promise<boolean> {
  return peer.page.evaluate(() => document.getElementById("share")?.textContent === "Stop sharing");
}

async function startShare(peer: TestPeer): Promise<void> {
  if (!(await isSharing(peer))) await peer.page.click("#share");
}

async function stopShare(peer: TestPeer): Promise<void> {
  if (await isSharing(peer)) await peer.page.click("#share");
}

interface TileSnapshot {
  peer: string;
  label: string;
  readyState: number;
  width: number;
  height: number;
  trackState: string;
  trackMuted: boolean;
  videoUid: string;
  frames: number;
}

interface PageSnapshot {
  tiles: TileSnapshot[];
  openPcs: Array<{ sig: string; conn: string; ice: string; mLocal: number; mRemote: number }>;
  csp: string[];
}

async function readPageSnapshot(peer: TestPeer): Promise<PageSnapshot> {
  return peer.page.evaluate(() => {
    const tiles = [...document.querySelectorAll<HTMLElement>(".tile")].map((el) => {
      const video = el.querySelector<HTMLVideoElement>("video");
      const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
      const vTrack = stream?.getVideoTracks()[0];
      if (video && !video.dataset["e2eUid"]) {
        video.dataset["e2eUid"] = `${Date.now()}-${Math.random()}`;
      }
      const frames =
        typeof video?.getVideoPlaybackQuality === "function"
          ? video.getVideoPlaybackQuality().totalVideoFrames
          : 0;
      return {
        peer: el.dataset["peer"] ?? "",
        label: el.querySelector(".tile-label")?.textContent?.trim() ?? "",
        readyState: video?.readyState ?? 0,
        width: video?.videoWidth ?? 0,
        height: video?.videoHeight ?? 0,
        trackState: vTrack?.readyState ?? "none",
        trackMuted: vTrack?.muted ?? true,
        videoUid: video?.dataset["e2eUid"] ?? "",
        frames,
      };
    });
    const openPcs = window.__pcs
      .filter((pc) => pc.signalingState !== "closed" && pc.connectionState !== "closed")
      .map((pc) => ({
        sig: pc.signalingState,
        conn: pc.connectionState,
        ice: pc.iceConnectionState,
        mLocal: (pc.localDescription?.sdp.match(/^m=/gm) ?? []).length,
        mRemote: (pc.remoteDescription?.sdp.match(/^m=/gm) ?? []).length,
      }));
    return { tiles, openPcs, csp: window.__csp };
  });
}

async function assertAllSeeSharers(
  peers: TestPeer[],
  sharers: TestPeer[],
  label: string,
  timeoutMs = 18_000,
): Promise<void> {
  // Capture baseline per-(observer, sharer) video element & frame count at the recovery checkpoint
  // so a retained frozen frame on an existing tile cannot pass without presenting new frames.
  const baselines = new Map<string, { videoUid: string; frames: number }>();
  if (sharers.length > 0) {
    for (const observer of peers) {
      const snap = await readPageSnapshot(observer);
      for (const sharer of sharers) {
        if (sharer === observer) continue;
        const tile = snap.tiles.find((t) => t.peer !== "__self" && t.label.startsWith(`${sharer.name} #`));
        baselines.set(`${observer.name}->${sharer.name}`, {
          videoUid: tile?.videoUid ?? "",
          frames: tile?.frames ?? 0,
        });
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    const problems: string[] = [];
    for (const observer of peers) {
      const snap = await readPageSnapshot(observer);
      assert.deepEqual(snap.csp, [], `${observer.name} had CSP violations: ${snap.csp.join(", ")}`);
      for (const pc of snap.openPcs) {
        if (pc.mLocal > 5 || pc.mRemote > 5) {
          problems.push(`${observer.name} exceeded m-line cap (${pc.mLocal}/${pc.mRemote})`);
        }
      }
      if (sharers.length === 0 && snap.openPcs.length > 0) {
        problems.push(`${observer.name} kept ${snap.openPcs.length} open PC(s) when nobody is sharing`);
      }
      for (const sharer of sharers) {
        if (sharer === observer) continue;
        const tile = snap.tiles.find((t) => t.peer !== "__self" && t.label.startsWith(`${sharer.name} #`));
        const base = baselines.get(`${observer.name}->${sharer.name}`) ?? { videoUid: "", frames: 0 };
        const minFrames = tile && tile.videoUid === base.videoUid && base.videoUid !== "" ? base.frames : 0;
        if (!tile) {
          problems.push(`${observer.name} missing tile for ${sharer.name} pcs=${JSON.stringify(snap.openPcs)}`);
        } else if (
          tile.readyState < 2 ||
          tile.width === 0 ||
          tile.height === 0 ||
          tile.trackState !== "live" ||
          tile.trackMuted ||
          tile.frames <= minFrames
        ) {
          problems.push(
            `${observer.name}->${sharer.name} not live (ready=${tile.readyState} ${tile.width}x${tile.height} track=${tile.trackState} muted=${String(tile.trackMuted)} frames=${tile.frames}/${minFrames}) obsPcs=${JSON.stringify(snap.openPcs)}`,
          );
        }
      }
    }
    if (problems.length === 0) return;
    lastError = problems.join(" | ");
    await sleep(300);
  }
  const sharerDiag = await Promise.all(
    sharers.map(async (s) => {
      const pcs = await s.page.evaluate(() =>
        window.__pcs
          .filter((pc) => pc.signalingState !== "closed" && pc.connectionState !== "closed")
          .map((pc) => ({
            sig: pc.signalingState,
            conn: pc.connectionState,
            ice: pc.iceConnectionState,
            mL: (pc.localDescription?.sdp.match(/^m=/gm) ?? []).length,
            mR: (pc.remoteDescription?.sdp.match(/^m=/gm) ?? []).length,
          })),
      );
      return `${s.name}:${JSON.stringify(pcs)}`;
    }),
  );
  assert.fail(`[${label}] timed out: ${lastError} || sharers=[${sharerDiag.join(", ")}]`);
}

void describe("multi-sharer recovery (real Chrome E2E)", () => {
  before(async () => {
    server = await startServer(PORT);
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await stopServer(server);
  });

  void it("recovers cleanly when two sharers cross-stop and restart without leaving missing or m-line-bricked streams", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob", "viewer"]);
    const [alice, bob] = peers as [TestPeer, TestPeer, TestPeer];
    try {
      await Promise.all([startShare(alice), startShare(bob)]);
      await assertAllSeeSharers(peers, [alice, bob], "cross-init");

      await stopShare(alice);
      await sleep(150);
      // Bob stops (closing Bob's PC) at the same instant Alice restarts sharing
      await Promise.all([stopShare(bob), startShare(alice)]);
      await assertAllSeeSharers(peers, [alice], "cross-bob-sees-alice-before-bob-restarts", 12_000);

      // Bob starts sharing again — must negotiate cleanly (no m-line mismatch InvalidAccessError)
      await startShare(bob);
      await assertAllSeeSharers(peers, [alice, bob], "cross-after-bob-restarts", 12_000);

      // Stopping both closes all RTCPeerConnections (partial-mesh invariant)
      await Promise.all([stopShare(alice), stopShare(bob)]);
      await assertAllSeeSharers(peers, [], "cross-zero-open-pcs", 10_000);
    } finally {
      await closeAll();
    }
  });

  void it("recovers from mid-negotiation aborted share starts under signaling latency without stale-answer poisoning", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob", "viewer"]);
    const [alice, bob] = peers as [TestPeer, TestPeer, TestPeer];
    try {
      for (const peer of peers) {
        const installed = await peer.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          if (!ctrl) return false;
          ctrl.setWsDelayMs(80);
          return true;
        });
        assert.equal(installed, true, `${peer.name} missing required __wsTestControl hook`);
      }
      await startShare(bob);
      await assertAllSeeSharers(peers, [bob], "abort-bob-init");

      for (let i = 1; i <= 4; i++) {
        await startShare(alice);
        await sleep(25 + i * 15);
        await stopShare(alice);
        await sleep(180);
      }

      await startShare(alice);
      await assertAllSeeSharers(peers, [alice, bob], "abort-alice-settled", 18_000);
    } finally {
      await closeAll();
    }
  });

  void it("recovers mutual streams after a >8s WebSocket outage and in-place resume", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob", "carol"]);
    const [alice, bob, carol] = peers as [TestPeer, TestPeer, TestPeer];
    try {
      await Promise.all([startShare(alice), startShare(bob), startShare(carol)]);
      await assertAllSeeSharers(peers, [alice, bob, carol], "resume-init");

      const beforeDrop = await alice.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        if (!ctrl) return null;
        const stats = ctrl.getStats();
        const closedCount = ctrl.dropWebSocket(10_000);
        return { stats, closedCount };
      });
      assert.ok(beforeDrop !== null, "alice missing required __wsTestControl hook");
      assert.ok(beforeDrop.closedCount >= 1, "expected dropWebSocket to close an active WebSocket");
      assert.ok(beforeDrop.stats.welcomeSelfIds.length >= 1, "expected initial welcome selfId for alice");
      const originalSelfId = beforeDrop.stats.welcomeSelfIds[0]!;

      // Wait until the replacement socket reconnects and receives an in-place welcome with the exact original selfId
      const resumeDeadline = Date.now() + 25_000;
      let resumedStats: WsTestStats | null = null;
      while (Date.now() < resumeDeadline) {
        const stats = await alice.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          return ctrl ? ctrl.getStats() : null;
        });
        assert.ok(stats !== null, "alice lost __wsTestControl hook");
        if (
          stats.socketCount > beforeDrop.stats.socketCount &&
          stats.welcomeSelfIds.length > beforeDrop.stats.welcomeSelfIds.length
        ) {
          resumedStats = stats;
          break;
        }
        await sleep(250);
      }
      assert.ok(resumedStats !== null, "alice did not receive a replacement WebSocket welcome after outage");
      assert.equal(
        resumedStats.welcomeSelfIds.at(-1),
        originalSelfId,
        "expected replacement socket welcome to preserve original selfId (in-place resume)",
      );

      await assertAllSeeSharers(peers, [alice, bob, carol], "resume-recovered-still-sharing", 18_000);

      await stopShare(alice);
      await sleep(400);
      await startShare(alice);
      await assertAllSeeSharers(peers, [alice, bob, carol], "resume-after-stop-and-restream", 15_000);
    } finally {
      await closeAll();
    }
  });

  void it("converges mutual streams cleanly after offline share toggles during a WebSocket outage under latency without a zombie-offer storm", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob"]);
    const [alice, bob] = peers as [TestPeer, TestPeer];
    try {
      for (const peer of peers) {
        const installed = await peer.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          if (!ctrl) return false;
          ctrl.setWsDelayMs(160);
          return true;
        });
        assert.equal(installed, true, `${peer.name} missing required __wsTestControl hook`);
      }

      const beforeDrop = await bob.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        if (!ctrl) return null;
        const stats = ctrl.getStats();
        const closedCount = ctrl.dropWebSocket(9_000);
        return { stats, closedCount };
      });
      assert.ok(beforeDrop !== null && beforeDrop.closedCount >= 1, "expected bob dropWebSocket to close socket");

      // Alice shares while Bob is offline; Bob toggles Share repeatedly while disconnected
      // (previously queued dead PC offers + stale state(false) and triggered a replacement cap death spiral on reconnect).
      await sleep(300);
      await startShare(alice);
      for (let i = 0; i < 4; i++) {
        await startShare(bob);
        await sleep(250);
        if (i < 3) {
          await stopShare(bob);
          await sleep(250);
        }
      }

      // Wait for Bob's WebSocket to reconnect and receive welcome
      const resumeDeadline = Date.now() + 25_000;
      let resumed = false;
      while (Date.now() < resumeDeadline) {
        const stats = await bob.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          return ctrl ? ctrl.getStats() : null;
        });
        if (stats && stats.welcomeSelfIds.length > beforeDrop.stats.welcomeSelfIds.length) {
          resumed = true;
          break;
        }
        await sleep(250);
      }
      assert.equal(resumed, true, "bob did not reconnect and receive welcome after outage");

      // Both peers must converge cleanly to live advancing video frames (and Alice should not thrash PCs)
      await assertAllSeeSharers(peers, [alice, bob], "offline-toggles-reconnect-converged", 15_000);
      const aliceTotalPcs = await alice.page.evaluate(() => window.__pcs.length);
      assert.ok(
        aliceTotalPcs <= 3,
        `expected Alice to converge without PC replacement storm, got ${String(aliceTotalPcs)} allocated PCs`,
      );
    } finally {
      await closeAll();
    }
  });

  void it("preserves viewer tile and answers live sharer restartIce() after half-open WebSocket resume while PC is disconnected", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob"]);
    const [alice, bob] = peers as [TestPeer, TestPeer];
    try {
      await startShare(alice);
      await assertAllSeeSharers(peers, [alice], "half-open-init");

      const beforeStats = await bob.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        const pc = window.__pcs.find((p) => p.signalingState !== "closed" && p.connectionState !== "closed");
        if (!ctrl || !pc) return null;
        const stats = ctrl.getStats();
        Object.defineProperty(pc, "connectionState", { configurable: true, get: () => "disconnected" });
        pc.dispatchEvent(new Event("connectionstatechange"));
        const dropped = ctrl.halfOpenDrop();
        return { stats, dropped };
      });
      assert.ok(beforeStats !== null && beforeStats.dropped >= 1, "expected Bob halfOpenDrop to trigger reconnect");
      const origSelfId = beforeStats.stats.welcomeSelfIds[0]!;

      // Wait for Bob's in-place resume welcome (same selfId)
      const deadline = Date.now() + 12_000;
      let resumed: WsTestStats | null = null;
      while (Date.now() < deadline) {
        const stats = await bob.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          return ctrl ? ctrl.getStats() : null;
        });
        if (stats && stats.welcomeSelfIds.length > beforeStats.stats.welcomeSelfIds.length) {
          resumed = stats;
          break;
        }
        await sleep(150);
      }
      assert.ok(resumed !== null, "Bob did not receive in-place resume welcome");
      assert.equal(resumed.welcomeSelfIds.at(-1), origSelfId, "expected in-place resume to preserve Bob selfId");

      // Bob must NOT have torn down the live tile or closed the viewer PC
      const afterResume = await bob.page.evaluate(() => ({
        tiles: document.querySelectorAll(".tile:not(.tile-self)").length,
        openPcs: window.__pcs.filter((p) => p.signalingState !== "closed").length,
      }));
      assert.equal(afterResume.tiles, 1, "viewer tile must stay mounted across half-open resume");
      assert.equal(afterResume.openPcs, 1, "viewer PC must stay open across half-open resume");

      // Alice triggers restartIce() using the exact same live SDP session ID; Bob must answer it and keep advancing frames
      const aliceRestarted = await alice.page.evaluate(async () => {
        const pc = window.__pcs.find((p) => p.signalingState !== "closed");
        if (!pc) return false;
        pc.restartIce();
        return true;
      });
      assert.equal(aliceRestarted, true, "expected Alice to have an open PC for restartIce()");

      // Restore native connectionState getter on Bob so real WebRTC connected state reports normally
      await bob.page.evaluate(() => {
        const pc = window.__pcs.find((p) => p.signalingState !== "closed");
        if (!pc) return;
        Reflect.deleteProperty(pc, "connectionState");
        pc.dispatchEvent(new Event("connectionstatechange"));
      });
      await assertAllSeeSharers(peers, [alice], "half-open-post-restart-ice", 12_000);
    } finally {
      await closeAll();
    }
  });

  void it("recovers asymmetric viewer-side ICE failure cleanly via fresh rejoin while preserving chat and audio settings", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob"]);
    const [alice, bob] = peers as [TestPeer, TestPeer];
    try {
      await startShare(alice);
      await assertAllSeeSharers(peers, [alice], "ice-fail-init");

      // Seed chat history and custom tile volume before inducing viewer-side ICE failure
      await alice.page.click("#chat-btn");
      await alice.page.fill("#chat-input", "keep-chat-alive");
      await alice.page.keyboard.press("Enter");
      await bob.page.click("#chat-btn");
      await bob.page.waitForFunction(
        () => (document.querySelector("#chat-messages")?.textContent ?? "").includes("keep-chat-alive"),
        undefined,
        { timeout: 6_000 },
      );
      await bob.page.evaluate(() => {
        const slider = document.querySelector<HTMLInputElement>(".tile:not(.tile-self) .tile-volume");
        if (!slider) return;
        slider.value = "145";
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const beforeStats = await bob.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        const pc = window.__pcs.find((p) => p.signalingState !== "closed");
        if (!ctrl || !pc) return null;
        const stats = ctrl.getStats();
        Object.defineProperty(pc, "connectionState", { configurable: true, get: () => "failed" });
        pc.dispatchEvent(new Event("connectionstatechange"));
        return stats;
      });
      assert.ok(beforeStats !== null, "expected Bob to have an active PC and __wsTestControl");
      const origSelfId = beforeStats.welcomeSelfIds[0]!;

      // Wait ~2.5s+ for Bob's viewer-failed watchdog to perform reconnectFresh() (fresh selfId, zero server errors)
      const deadline = Date.now() + 12_000;
      let recovered: WsTestStats | null = null;
      while (Date.now() < deadline) {
        const stats = await bob.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          return ctrl ? ctrl.getStats() : null;
        });
        if (stats && stats.welcomeSelfIds.length > beforeStats.welcomeSelfIds.length) {
          recovered = stats;
          break;
        }
        await sleep(200);
      }
      assert.ok(recovered !== null, "Bob did not recover via reconnectFresh() after viewer ICE failure");
      assert.notEqual(recovered.welcomeSelfIds.at(-1), origSelfId, "expected reconnectFresh() to issue a fresh selfId");
      assert.deepEqual(recovered.errorCodes, [], `unexpected signaling errors: ${recovered.errorCodes.join(",")}`);

      await assertAllSeeSharers(peers, [alice], "ice-fail-recovered-live", 12_000);
      const preserved = await bob.page.evaluate(() => ({
        chatText: document.querySelector("#chat-messages")?.textContent ?? "",
        volume: document.querySelector<HTMLInputElement>(".tile:not(.tile-self) .tile-volume")?.value ?? "",
      }));
      assert.ok(preserved.chatText.includes("keep-chat-alive"), "expected chat history to survive viewer recovery");
      assert.equal(preserved.volume, "145", "expected peer audio slider preference to survive viewer recovery");
    } finally {
      await closeAll();
    }
  });

  void it("preserves viewer pause and send-side encoding pause across sharer PC replacement in a 3-peer room", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob", "carol"]);
    const [alice, bob, carol] = peers as [TestPeer, TestPeer, TestPeer];
    try {
      await startShare(alice);
      await assertAllSeeSharers(peers, [alice], "pause-replace-init");

      // Bob explicitly pauses Alice while Carol continues watching
      await bob.page.evaluate(() => {
        document.querySelector<HTMLButtonElement>(".tile:not(.tile-self) .tile-pause")?.click();
      });

      const waitAliceActiveCount = async (expectedActive: number, label: string): Promise<void> => {
        const deadline = Date.now() + 10_000;
        let last: boolean[] = [];
        while (Date.now() < deadline) {
          last = await alice.page.evaluate(() => {
            const out: boolean[] = [];
            for (const pc of window.__pcs) {
              if (pc.signalingState === "closed") continue;
              for (const tx of pc.getTransceivers()) {
                if (tx.sender.track?.kind === "video") {
                  out.push(tx.sender.getParameters().encodings?.[0]?.active !== false);
                }
              }
            }
            return out;
          });
          if (last.length === 2 && last.filter(Boolean).length === expectedActive) return;
          await sleep(150);
        }
        assert.fail(`[${label}] expected ${expectedActive}/2 active senders on Alice, got ${JSON.stringify(last)}`);
      };
      await waitAliceActiveCount(1, "before-replace");

      // Trigger sharer PC replacement via half-open WS drop while links report disconnected
      const beforeReplace = await alice.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        const pcCount = window.__pcs.length;
        const welcomes = ctrl ? ctrl.getStats().welcomeSelfIds.length : 0;
        for (const pc of window.__pcs) {
          if (pc.signalingState === "closed") continue;
          Object.defineProperty(pc, "connectionState", { configurable: true, get: () => "disconnected" });
        }
        ctrl?.halfOpenDrop();
        return { pcCount, welcomes };
      });

      // Wait for Alice's resume welcome and two brand-new connected replacement PCs
      const replaceDeadline = Date.now() + 12_000;
      let replaced = false;
      while (Date.now() < replaceDeadline) {
        replaced = await alice.page.evaluate(({ prevPcs, prevWelcomes }) => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          const welcomes = ctrl ? ctrl.getStats().welcomeSelfIds.length : 0;
          const connectedPcs = window.__pcs.filter((p) => p.signalingState !== "closed" && p.connectionState === "connected").length;
          return welcomes > prevWelcomes && window.__pcs.length >= prevPcs + 2 && connectedPcs === 2;
        }, { prevPcs: beforeReplace.pcCount, prevWelcomes: beforeReplace.welcomes });
        if (replaced) break;
        await sleep(150);
      }
      assert.equal(replaced, true, "expected Alice to replace and reconnect both PCs after half-open resume");

      // Wait briefly to confirm Bob stays paused (1/2 active) while Carol keeps advancing frames
      await waitAliceActiveCount(1, "after-replace");
      const bobAfterReplace = await bob.page.evaluate(() => {
        const tile = document.querySelector<HTMLElement>(".tile:not(.tile-self)");
        const v = tile?.querySelector("video");
        return { pausedAttr: tile?.dataset["paused"] ?? "", videoPaused: v?.paused ?? false };
      });
      assert.equal(bobAfterReplace.pausedAttr, "true", "Bob's tile must stay paused after sharer PC replacement");
      assert.equal(bobAfterReplace.videoPaused, true, "Bob's video element must stay paused after sharer PC replacement");
      await assertAllSeeSharers([alice, carol], [alice], "carol-still-live-after-replace", 10_000);

      // Clicking Resume on Bob must immediately unpause Alice's encoder (2/2 active) and decode live frames
      await bob.page.evaluate(() => {
        document.querySelector<HTMLButtonElement>(".tile:not(.tile-self) .tile-pause")?.click();
      });
      await waitAliceActiveCount(2, "after-resume");
      await assertAllSeeSharers(peers, [alice], "bob-resumed-live", 10_000);
    } finally {
      await closeAll();
    }
  });

  void it("tears down abruptly departed sharer without spurious viewer reconnectFresh or sharer PC storm in a 4-peer room", async () => {
    const { peers, closeAll } = await openRoom(["alice", "bob", "carol", "dave"]);
    const [alice, bob, carol, dave] = peers as [TestPeer, TestPeer, TestPeer, TestPeer];
    try {
      await startShare(alice);
      await startShare(bob);
      await assertAllSeeSharers(peers, [alice, bob], "abrupt-exit-init");

      const readStats = (peer: TestPeer) =>
        peer.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          const ws = ctrl?.getStats();
          const tiles = [...document.querySelectorAll<HTMLElement>('.tile:not([data-peer="__self"]) .tile-label')].map(
            (el) => el.textContent ?? "",
          );
          return {
            welcomes: ws?.welcomeSelfIds.length ?? 0,
            errorCodes: ws?.errorCodes ?? [],
            totalPcs: window.__pcs.length,
            openPcs: window.__pcs.filter((p) => p.signalingState !== "closed").length,
            roster: (document.getElementById("roster-btn")?.textContent ?? "").trim().replace(/\s+/g, " "),
            tiles,
          };
        });

      const beforeCarol = await readStats(carol);
      const beforeDave = await readStats(dave);
      const beforeAlice = await readStats(alice);

      // Abruptly kill Bob's WS without sending state(false), then close Bob's PCs 30ms later
      await bob.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        ctrl?.dropWebSocket(20_000);
        setTimeout(() => {
          for (const pc of window.__pcs) if (pc.signalingState !== "closed") pc.close();
        }, 30);
      });

      // Wait 6.5s (past 5.5s VIEWER_STALL_RECOVERY_MS, inside 8.0s RECONNECT_GRACE_MS)
      await sleep(6_500);

      const afterCarol = await readStats(carol);
      const afterDave = await readStats(dave);
      const afterAlice = await readStats(alice);

      assert.equal(afterCarol.welcomes, beforeCarol.welcomes, "Carol must NOT trigger spurious reconnectFresh() when Bob departs");
      assert.equal(afterDave.welcomes, beforeDave.welcomes, "Dave must NOT trigger spurious reconnectFresh() when Bob departs");
      assert.equal(afterCarol.totalPcs, beforeCarol.totalPcs, "Carol must NOT recreate Alice's healthy PC");
      assert.equal(afterDave.totalPcs, beforeDave.totalPcs, "Dave must NOT recreate Alice's healthy PC");
      assert.equal(afterAlice.totalPcs, beforeAlice.totalPcs, "Alice must NOT spawn zombie replacement PCs for departed Bob");
      assert.equal(afterAlice.openPcs, 2, "Alice should hold exactly 2 open PCs (Carol + Dave)");
      assert.deepEqual(afterAlice.errorCodes, [], `unexpected Alice signaling errors: ${afterAlice.errorCodes.join(",")}`);
      assert.deepEqual(afterCarol.errorCodes, [], `unexpected Carol signaling errors: ${afterCarol.errorCodes.join(",")}`);
      assert.equal(afterAlice.tiles.length, 0, "Alice must remove departed Bob's tile immediately");
      assert.ok(afterAlice.roster.includes("3 in room") && afterAlice.roster.includes("1 sharing"), `unexpected Alice roster: ${afterAlice.roster}`);
      assert.ok(afterCarol.roster.includes("3 in room") && afterCarol.roster.includes("1 sharing"), `unexpected Carol roster: ${afterCarol.roster}`);

      await assertAllSeeSharers([alice, carol, dave], [alice], "abrupt-exit-alice-survives", 10_000);
    } finally {
      await closeAll();
    }
  });

  void it("recovers a viewer stuck in asymmetric ICE disconnected/connecting without a WebSocket drop", async () => {
    const { peers, closeAll } = await openRoom(["alice", "dave", "bob"]);
    const [alice, dave, bob] = peers as [TestPeer, TestPeer, TestPeer];
    try {
      await startShare(alice);
      await startShare(dave);
      await assertAllSeeSharers(peers, [alice, dave], "viewer-disconnected-init");

      const beforeBob = await bob.page.evaluate(() => {
        const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
        return {
          origSelfId: ctrl?.getStats().welcomeSelfIds.at(-1) ?? null,
          welcomes: ctrl?.getStats().welcomeSelfIds.length ?? 0,
        };
      });
      assert.ok(beforeBob.origSelfId !== null, "expected Bob initial welcome selfId");

      // Simulate asymmetric ICE "disconnected" -> "connecting" flapping on Bob's first PC ONLY
      // while WebSocket stays open and sharers still see "connected".
      await bob.page.evaluate(() => {
        const pc = window.__pcs.find((p) => p.signalingState !== "closed");
        if (!pc) throw new Error("expected open PC on Bob");
        let fakeState: RTCPeerConnectionState = "disconnected";
        Object.defineProperty(pc, "connectionState", { configurable: true, get: () => fakeState });
        pc.dispatchEvent(new Event("connectionstatechange"));
        setTimeout(() => {
          if (pc.signalingState === "closed") return;
          fakeState = "connecting";
          pc.dispatchEvent(new Event("connectionstatechange"));
        }, 4_500);
      });

      // Wait for bounded 10.5s viewer-disconnected recovery to issue a fresh welcome selfId
      const deadline = Date.now() + 20_000;
      let recovered: WsTestStats | null = null;
      while (Date.now() < deadline) {
        const stats = await bob.page.evaluate(() => {
          const ctrl = Reflect.get(window, "__wsTestControl") as WsTestControl | undefined;
          return ctrl ? ctrl.getStats() : null;
        });
        if (stats && stats.welcomeSelfIds.length > beforeBob.welcomes) {
          recovered = stats;
          break;
        }
        await sleep(250);
      }
      assert.ok(recovered !== null, "Bob did not auto-recover from asymmetric disconnected/connecting stall");
      assert.notEqual(
        recovered.welcomeSelfIds.at(-1),
        beforeBob.origSelfId,
        "expected bounded viewer recovery to reconnect with a fresh selfId",
      );
      assert.deepEqual(recovered.errorCodes, [], `unexpected Bob signaling errors: ${recovered.errorCodes.join(",")}`);

      // Both Alice and Dave streams must resume decoding live frames on Bob
      await assertAllSeeSharers(peers, [alice, dave], "viewer-disconnected-recovered", 15_000);
    } finally {
      await closeAll();
    }
  });
});

