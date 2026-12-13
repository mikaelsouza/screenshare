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

interface WsTestControl {
  dropWebSocket: (ms: number) => void;
  setWsDelayMs: (ms: number) => void;
}

const INSTALL_WS_CONTROLS = (): void => {
  const sockets: WebSocket[] = [];
  let blockUntil = 0;
  let delayMs = 0;
  const NativeWS = window.WebSocket;
  const WrappedWS = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
    const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
    sockets.push(ws);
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
      for (const s of sockets) {
        if (s.readyState <= WebSocket.OPEN) {
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
      }
    },
    setWsDelayMs: (ms: number) => {
      delayMs = ms;
    },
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

async function assertAllSeeSharers(
  peers: TestPeer[],
  sharers: TestPeer[],
  label: string,
  timeoutMs = 18_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    const problems: string[] = [];
    for (const observer of peers) {
      const snap = await observer.page.evaluate(() => {
        const tiles = [...document.querySelectorAll<HTMLElement>(".tile")].map((el) => {
          const video = el.querySelector<HTMLVideoElement>("video");
          const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
          const vTrack = stream?.getVideoTracks()[0];
          return {
            peer: el.dataset["peer"] ?? "",
            label: el.querySelector(".tile-label")?.textContent?.trim() ?? "",
            readyState: video?.readyState ?? 0,
            width: video?.videoWidth ?? 0,
            height: video?.videoHeight ?? 0,
            trackState: vTrack?.readyState ?? "none",
            trackMuted: vTrack?.muted ?? true,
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
        if (!tile) {
          problems.push(`${observer.name} missing tile for ${sharer.name} pcs=${JSON.stringify(snap.openPcs)}`);
        } else if (
          tile.readyState < 2 ||
          tile.width === 0 ||
          tile.height === 0 ||
          tile.trackState !== "live" ||
          tile.trackMuted
        ) {
          problems.push(
            `${observer.name}->${sharer.name} not live (ready=${tile.readyState} ${tile.width}x${tile.height} track=${tile.trackState} muted=${String(tile.trackMuted)}) obsPcs=${JSON.stringify(snap.openPcs)}`,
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
        await peer.page.evaluate(() => {
          (Reflect.get(window, "__wsTestControl") as WsTestControl | undefined)?.setWsDelayMs(80);
        });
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

      await alice.page.evaluate(() => {
        (Reflect.get(window, "__wsTestControl") as WsTestControl | undefined)?.dropWebSocket(10_000);
      });
      await sleep(12_000);

      await assertAllSeeSharers(peers, [alice, bob, carol], "resume-recovered-still-sharing", 18_000);

      await stopShare(alice);
      await sleep(400);
      await startShare(alice);
      await assertAllSeeSharers(peers, [alice, bob, carol], "resume-after-stop-and-restream", 15_000);
    } finally {
      await closeAll();
    }
  });
});
