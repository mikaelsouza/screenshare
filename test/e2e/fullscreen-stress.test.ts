import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import {
  baseUrl,
  INSTRUMENT,
  launchBrowser,
  startServer,
  stopServer,
  waitFor,
  type ServerHandle,
} from "./helpers.ts";

declare global {
  interface Window {
    __resizeCapture?: (w: number, h: number) => void;
    __disposeCapture?: () => void;
  }
}

const PORT = 8895;
const BASE_URL = baseUrl(PORT);

let INVITE = "";

let server: ServerHandle | undefined;
let browser: Browser | undefined;
let peerA: Page;
let peerB: Page;
let peerC: Page;
let viewer: Page;
const contexts: BrowserContext[] = [];
const pageErrors: string[] = [];
const consoleErrors: string[] = [];

interface CaptureInitArg {
  initW: number;
  initH: number;
  hueOffset: number;
  label: string;
}

const installResizableCapture = (arg: CaptureInitArg): void => {
  let targetW = arg.initW;
  let targetH = arg.initH;
  let activeCanvas: HTMLCanvasElement | null = null;
  let redrawNow: (() => void) | null = null;
  let activeDispose: (() => void) | null = null;

  window.__resizeCapture = (w: number, h: number): void => {
    targetW = w;
    targetH = h;
    if (activeCanvas) {
      activeCanvas.width = w;
      activeCanvas.height = h;
      redrawNow?.();
    }
  };

  window.__disposeCapture = (): void => {
    activeDispose?.();
  };

  navigator.mediaDevices.getDisplayMedia = (options?: DisplayMediaStreamOptions): Promise<MediaStream> => {
    activeDispose?.();
    window.__gdmOpts.push(JSON.parse(JSON.stringify(options ?? {})) as DisplayMediaStreamOptions);
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    activeCanvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2d context unavailable");
    let frame = 0;

    const draw = (): void => {
      frame++;
      const w = canvas.width;
      const h = canvas.height;
      ctx.fillStyle = `hsl(${(frame + arg.hueOffset) % 360}, 85%, 38%)`;
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 12;
      ctx.strokeRect(6, 6, Math.max(1, w - 12), Math.max(1, h - 12));
      ctx.fillStyle = "#fde047";
      ctx.font = "bold 32px monospace";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText("TL", 16, 16);
      ctx.textAlign = "right";
      ctx.fillText("TR", w - 16, 16);
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      ctx.fillText("BL", 16, h - 16);
      ctx.textAlign = "right";
      ctx.fillText("BR", w - 16, h - 16);
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = "bold 48px sans-serif";
      ctx.fillText(`${arg.label} ${w}x${h} #${frame}`, w / 2, h / 2);
    };

    redrawNow = draw;
    draw();
    const timer = window.setInterval(draw, 1000 / 30);

    const stream = canvas.captureStream(30);
    const audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    const osc = audioCtx.createOscillator();
    osc.frequency.value = 220;
    osc.connect(dest);
    osc.start();
    for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);

    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      window.clearInterval(timer);
      try {
        osc.stop();
      } catch {
        /* already stopped */
      }
      try {
        osc.disconnect();
      } catch {
        /* already disconnected */
      }
      void audioCtx.close().catch(() => {});
      if (activeCanvas === canvas) activeCanvas = null;
      if (redrawNow === draw) redrawNow = null;
      if (activeDispose === dispose) activeDispose = null;
    };
    activeDispose = dispose;
    (window.__gdmStreams ??= []).push(stream);
    return Promise.resolve(stream);
  };
};

function attachListeners(name: string, page: Page): void {
  page.on("pageerror", (err) => {
    pageErrors.push(`${name}: ${err.message || String(err)}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(`${name}: ${msg.text()}`);
  });
}

async function createPeerPage(
  name: string,
  captureSpec?: CaptureInitArg,
  viewport = { width: 1280, height: 800 },
): Promise<Page> {
  if (!browser) throw new Error("Browser not initialized");
  const ctx = await browser.newContext({ viewport });
  contexts.push(ctx);
  if (captureSpec) {
    await ctx.addInitScript({
      content: `(${INSTRUMENT.toString()})();(${installResizableCapture.toString()})(${JSON.stringify(captureSpec)});`,
    });
  } else {
    await ctx.addInitScript(INSTRUMENT);
  }
  const page = await ctx.newPage();
  attachListeners(name, page);
  return page;
}

async function joinViaLink(page: Page, displayName: string): Promise<void> {
  await page.goto(BASE_URL);
  await page.evaluate((name: string) => localStorage.setItem("name", name), displayName);
  await page.goto(`${BASE_URL}/#${INVITE}`);
  await waitFor(page, () => Boolean(document.getElementById("status")?.textContent?.includes("In room")), {
    label: `${displayName} to join room`,
    timeout: 20_000,
  });
}

function tileLocatorByName(page: Page, name: string): Locator {
  return page.locator(".tile:has(.tile-fullscreen)").filter({
    has: page.locator(".tile-label", { hasText: new RegExp(`^${name} #`) }),
  });
}

async function dismissVisibleUnmute(page: Page): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const visible = page.locator(".tile-unmute:visible");
    if ((await visible.count()) === 0) break;
    await visible.first().click();
  }
}

interface TileSnapshot {
  peer: string | null;
  label: string;
  fit: string | null;
  focused: boolean;
  fullscreen: boolean;
  videoWidth: number;
  videoHeight: number;
  readyState: number;
  paused: boolean;
  tileAspectProp: string;
  tileRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  videoRect: { left: number; right: number; top: number; bottom: number; width: number; height: number };
  objectFit: string;
  controlsClippedButtons: string[];
  labelOverflowed: boolean;
  controlsVisible: {
    volume: string | null;
    fit: string | null;
    pip: string | null;
    focus: string | null;
    fullscreen: string | null;
  };
}

async function readTileSnapshots(page: Page): Promise<{
  innerWidth: number;
  innerHeight: number;
  docScrollX: boolean;
  docScrollY: boolean;
  stageScrollX: boolean;
  stageScrollY: boolean;
  hasFocused: boolean;
  fullscreenLabel: string | null;
  tiles: TileSnapshot[];
}> {
  return page.evaluate(() => {
    const stage = document.getElementById("stage");
    const fsEl = document.fullscreenElement;
    const fsLabel = fsEl?.querySelector(".tile-label")?.textContent?.trim() ?? null;
    const tiles = [...document.querySelectorAll<HTMLElement>(".tile")].map((tile) => {
      const video = tile.querySelector("video");
      const labelEl = tile.querySelector(".tile-label");
      const controls = tile.querySelector(".tile-controls");
      const tr = tile.getBoundingClientRect();
      const vr = video ? video.getBoundingClientRect() : new DOMRect();
      const lr = labelEl ? labelEl.getBoundingClientRect() : new DOMRect();
      const clipped: string[] = [];
      if (controls && tr.width > 0 && tr.height > 0) {
        for (const child of controls.children) {
          if (!(child instanceof HTMLElement)) continue;
          if (getComputedStyle(child).display === "none") continue;
          const cr = child.getBoundingClientRect();
          if (cr.width === 0 && cr.height === 0) continue;
          if (cr.left < tr.left - 1 || cr.right > tr.right + 1 || cr.top < tr.top - 1 || cr.bottom > tr.bottom + 1) {
            clipped.push(child.className);
          }
        }
      }
      const btnDisplay = (sel: string): string | null => {
        const el = tile.querySelector(sel);
        return el ? getComputedStyle(el).display : null;
      };
      return {
        peer: tile.dataset["peer"] ?? null,
        label: labelEl?.textContent?.trim() ?? "",
        fit: tile.dataset["fit"] ?? null,
        focused: tile.classList.contains("tile-focused"),
        fullscreen: fsEl === tile,
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
        readyState: video?.readyState ?? 0,
        paused: video?.paused ?? true,
        tileAspectProp: tile.style.getPropertyValue("--tile-aspect").trim(),
        tileRect: { left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom, width: tr.width, height: tr.height },
        videoRect: { left: vr.left, right: vr.right, top: vr.top, bottom: vr.bottom, width: vr.width, height: vr.height },
        objectFit: video ? getComputedStyle(video).objectFit : "",
        controlsClippedButtons: clipped,
        labelOverflowed: lr.right > tr.right + 1 || lr.left < tr.left - 1,
        controlsVisible: {
          volume: btnDisplay(".tile-volume"),
          fit: btnDisplay(".tile-fit"),
          pip: btnDisplay(".tile-pip"),
          focus: btnDisplay(".tile-focus"),
          fullscreen: btnDisplay(".tile-fullscreen"),
        },
      };
    });
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollX: document.documentElement.scrollWidth > window.innerWidth,
      docScrollY: document.documentElement.scrollHeight > window.innerHeight,
      stageScrollX: stage ? stage.scrollWidth > stage.clientWidth : false,
      stageScrollY: stage ? stage.scrollHeight > stage.clientHeight : false,
      hasFocused: Boolean(stage?.classList.contains("has-focused")),
      fullscreenLabel: fsLabel,
      tiles,
    };
  });
}

async function cleanupRoomState(): Promise<void> {
  await viewer
    .evaluate(async () => {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      const focused = document.querySelector<HTMLElement>(".tile.tile-focused .tile-focus");
      if (focused) focused.click();
      const chatPanel = document.getElementById("chat-panel");
      if (chatPanel && !chatPanel.hidden) document.getElementById("chat-btn")?.click();
      for (const tile of document.querySelectorAll<HTMLElement>(".tile[data-fit='cover'] .tile-fit")) {
        tile.click();
      }
      for (const tile of document.querySelectorAll<HTMLElement>(".tile[data-paused='true'] .tile-paused")) {
        tile.click();
      }
      for (const statBtn of document.querySelectorAll<HTMLElement>(".tile .tile-stats[aria-pressed='true']")) {
        statBtn.click();
      }
    })
    .catch(() => {});
  await viewer.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

  try {
    for (const p of [peerA, peerB, peerC, viewer]) {
      const isSharing = await p.evaluate(() => document.getElementById("share")?.textContent === "Stop sharing").catch(() => false);
      if (isSharing) await p.click("#share").catch(() => {});
    }
    for (const [label, p] of [
      ["peerA", peerA],
      ["peerB", peerB],
      ["peerC", peerC],
      ["viewer", viewer],
    ] as const) {
      await waitFor(
        p,
        () => window.__pcs.every((pc) => pc.connectionState === "closed"),
        { label: `${label} peer connections to close cleanly`, timeout: 20_000 },
      );
    }
    await waitFor(
      viewer,
      () => document.querySelectorAll(".tile").length === 0,
      { label: "viewer tiles to clear after stop", timeout: 10_000 },
    );
  } finally {
    for (const p of [peerA, peerB, peerC, viewer]) {
      await p.evaluate(() => window.__disposeCapture?.()).catch(() => {});
    }
  }
}

await describe("fullscreen & multi-stream stress tests in real Chrome", { concurrency: 1 }, async () => {
  before(async () => {
    server = await startServer(PORT);
    browser = await launchBrowser();

    const createRes = await fetch(`${BASE_URL}/api/room`, { method: "POST" });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { code: string; password: string };
    assert.ok(created.code.length > 0);
    INVITE = `${created.code}-${created.password}`;

    peerA = await createPeerPage("peerA", { initW: 1280, initH: 720, hueOffset: 0, label: "peerA" });
    peerB = await createPeerPage("peerB", { initW: 720, initH: 1280, hueOffset: 120, label: "peerB" });
    peerC = await createPeerPage("peerC", { initW: 1024, initH: 768, hueOffset: 240, label: "peerC" });
    viewer = await createPeerPage("viewer", { initW: 1280, initH: 720, hueOffset: 60, label: "viewer" });

    for (const [name, p] of [
      ["peerA", peerA],
      ["peerB", peerB],
      ["peerC", peerC],
      ["viewer", viewer],
    ] as const) {
      await joinViaLink(p, name);
    }
    await waitFor(
      viewer,
      () => (document.getElementById("roster-btn-label")?.textContent ?? "").includes("4 in room"),
      { label: "all 4 peers to appear in room", timeout: 20_000 },
    );
  });

  after(async () => {
    for (const ctx of contexts) await ctx.close().catch(() => {});
    await browser?.close();
    await stopServer(server);
  });

  await it("handles mixed aspect ratios (16:9, 9:16 portrait, 4:3) simultaneously without clipping controls or mis-sizing fullscreen", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(720, 1280));
    await peerC.evaluate(() => window.__resizeCapture?.(1024, 768));

    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await peerC.click("#share");

      await waitFor(
        viewer,
        () => {
          const tiles = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")];
          if (tiles.length !== 3) return false;
          const byPrefix = (prefix: string): HTMLVideoElement | null => {
            const tile = tiles.find((t) => (t.querySelector(".tile-label")?.textContent ?? "").startsWith(prefix));
            return tile?.querySelector("video") ?? null;
          };
          const va = byPrefix("peerA #");
          const vb = byPrefix("peerB #");
          const vc = byPrefix("peerC #");
          if (!va || !vb || !vc) return false;
          if (va.readyState < 2 || vb.readyState < 2 || vc.readyState < 2) return false;
          return va.videoWidth > va.videoHeight && vb.videoHeight > vb.videoWidth && vc.videoWidth > vc.videoHeight;
        },
        { label: "viewer to decode 16:9, 9:16, and 4:3 streams", timeout: 30_000 },
      );

      await dismissVisibleUnmute(viewer);
      const grid = await readTileSnapshots(viewer);
      assert.equal(grid.tiles.length, 3);
      assert.equal(grid.docScrollX, false, "mixed grid overflowed horizontally");
      assert.equal(grid.docScrollY, false, "mixed grid overflowed vertically");

      const findSnap = (name: string): TileSnapshot => {
        const snap = grid.tiles.find((t) => t.label.startsWith(`${name} #`));
        assert.ok(snap, `Missing snapshot for ${name}`);
        return snap;
      };

      const sA = findSnap("peerA");
      const sB = findSnap("peerB");
      const sC = findSnap("peerC");
      assert.ok(sA.videoWidth / sA.videoHeight > 1.5, `peerA expected landscape ~16:9, got ${sA.videoWidth}x${sA.videoHeight}`);
      assert.ok(sB.videoWidth / sB.videoHeight < 0.75, `peerB expected portrait ~9:16, got ${sB.videoWidth}x${sB.videoHeight}`);
      const cRatio = sC.videoWidth / sC.videoHeight;
      assert.ok(cRatio > 1.15 && cRatio < 1.5, `peerC expected ~4:3, got ${sC.videoWidth}x${sC.videoHeight}`);

      for (const s of [sA, sB, sC]) {
        assert.equal(s.tileAspectProp, `${s.videoWidth} / ${s.videoHeight}`);
        const renderedAspect = s.tileRect.width / s.tileRect.height;
        assert.ok(
          Math.abs(renderedAspect - s.videoWidth / s.videoHeight) < 0.08,
          `tile ${s.label} aspect mismatch: rendered=${renderedAspect}, stream=${s.videoWidth}x${s.videoHeight}`,
        );
        assert.deepEqual(s.controlsClippedButtons, [], `tile ${s.label} clipped buttons in grid: ${s.controlsClippedButtons.join(", ")}`);
        assert.equal(s.labelOverflowed, false, `tile ${s.label} label overflowed`);
      }

      // Fullscreen every mixed-ratio tile in turn, toggle cover fit, and verify exit restores grid aspect.
      for (const peerName of ["peerA", "peerB", "peerC"] as const) {
        const tile = tileLocatorByName(viewer, peerName);
        await tile.hover();
        await tile.locator(".tile-fullscreen").click();
        await viewer.waitForFunction(
          (name: string) =>
            (document.fullscreenElement?.querySelector(".tile-label")?.textContent ?? "").startsWith(`${name} #`),
          peerName,
          { timeout: 10_000 },
        );

        const fsSnap = await readTileSnapshots(viewer);
        const fsTile = fsSnap.tiles.find((t) => t.label.startsWith(`${peerName} #`));
        assert.ok(fsTile && fsTile.fullscreen, `expected ${peerName} to be fullscreenElement`);
        assert.equal(Math.round(fsTile.tileRect.width), fsSnap.innerWidth);
        assert.equal(Math.round(fsTile.tileRect.height), fsSnap.innerHeight);
        assert.equal(Math.round(fsTile.videoRect.width), fsSnap.innerWidth);
        assert.equal(Math.round(fsTile.videoRect.height), fsSnap.innerHeight);
        assert.equal(fsTile.objectFit, "contain");

        await tile.hover();
        await tile.locator(".tile-fit").click();
        const coverSnap = await readTileSnapshots(viewer);
        const coverTile = coverSnap.tiles.find((t) => t.label.startsWith(`${peerName} #`));
        assert.equal(coverTile?.objectFit, "cover", `${peerName} cover fit in fullscreen failed`);
        await tile.locator(".tile-fit").click();

        await tile.hover();
        await tile.locator(".tile-fullscreen").click();
        await waitFor(viewer, () => document.fullscreenElement === null, { label: `${peerName} exit fullscreen`, timeout: 10_000 });
      }

      // Focus peerA (16:9); check portrait peerB thumbnail is 180x120 with unclipped compact controls, then fullscreen it.
      const tileA = tileLocatorByName(viewer, "peerA");
      const tileB = tileLocatorByName(viewer, "peerB");
      await tileA.hover();
      await tileA.locator(".tile-focus").click();

      const focusedState = await readTileSnapshots(viewer);
      const bThumb = focusedState.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(bThumb, "Missing peerB thumbnail");
      assert.equal(Math.round(bThumb.tileRect.width), 180, "portrait thumbnail min-width should be 180px");
      assert.equal(Math.round(bThumb.tileRect.height), 120, "thumbnail height should be 120px");
      assert.deepEqual(
        bThumb.controlsClippedButtons,
        [],
        `portrait thumbnail clipped controls: ${bThumb.controlsClippedButtons.join(", ")}`,
      );

      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "unfocused portrait thumbnail fullscreen", timeout: 10_000 });
      const fsThumb = await readTileSnapshots(viewer);
      const fsB = fsThumb.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(fsB && fsB.fullscreen);
      assert.equal(Math.round(fsB.tileRect.width), fsThumb.innerWidth);
      assert.equal(Math.round(fsB.tileRect.height), fsThumb.innerHeight);
      assert.notEqual(fsB.controlsVisible.volume, "none");
      assert.notEqual(fsB.controlsVisible.fit, "none");
      if (fsB.controlsVisible.pip !== null) assert.notEqual(fsB.controlsVisible.pip, "none");
    } finally {
      await cleanupRoomState();
    }
  });

  await it("updates tile aspect ratio on live mid-stream resolution/orientation change in grid and across fullscreen", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      await peerA.click("#share");
      await peerB.click("#share");

      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile:has(.tile-fullscreen) video")];
          return videos.length === 2 && videos.every((v) => v.readyState >= 2 && v.videoWidth > v.videoHeight);
        },
        { label: "both initial landscape streams", timeout: 30_000 },
      );
      await dismissVisibleUnmute(viewer);

      // Rotate peerA live mid-stream from 1280x720 landscape to 720x1280 portrait.
      await peerA.evaluate(() => window.__resizeCapture?.(720, 1280));
      await waitFor(
        viewer,
        () => {
          const tile = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")].find((t) =>
            (t.querySelector(".tile-label")?.textContent ?? "").startsWith("peerA #"),
          );
          const v = tile?.querySelector("video");
          return Boolean(v && v.videoHeight > v.videoWidth);
        },
        { label: "viewer to receive live portrait resize from peerA", timeout: 25_000 },
      );

      const portraitGrid = await readTileSnapshots(viewer);
      assert.equal(portraitGrid.docScrollX, false);
      assert.equal(portraitGrid.docScrollY, false);
      const portraitA = portraitGrid.tiles.find((t) => t.label.startsWith("peerA #"));
      assert.ok(portraitA);
      assert.equal(portraitA.tileAspectProp, `${portraitA.videoWidth} / ${portraitA.videoHeight}`);
      assert.ok(portraitA.tileRect.width < portraitA.tileRect.height, "peerA tile should resize to portrait geometry");

      // Enter fullscreen on peerA, then switch back to 1280x720 while fullscreened.
      const tileA = tileLocatorByName(viewer, "peerA");
      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "peerA fullscreen before resize", timeout: 10_000 });

      await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
      await waitFor(
        viewer,
        () => {
          const v = document.fullscreenElement?.querySelector("video");
          return Boolean(v && v.videoWidth > v.videoHeight);
        },
        { label: "fullscreen video to resize back to landscape", timeout: 25_000 },
      );

      const whileFs = await readTileSnapshots(viewer);
      const fsA = whileFs.tiles.find((t) => t.label.startsWith("peerA #"));
      assert.ok(fsA && fsA.fullscreen);
      assert.equal(Math.round(fsA.tileRect.width), whileFs.innerWidth);
      assert.equal(Math.round(fsA.tileRect.height), whileFs.innerHeight);

      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement === null, { label: "exit fullscreen after live resize", timeout: 10_000 });

      const afterExit = await readTileSnapshots(viewer);
      const restoredA = afterExit.tiles.find((t) => t.label.startsWith("peerA #"));
      assert.ok(restoredA);
      assert.ok(restoredA.tileRect.width > restoredA.tileRect.height, "peerA grid tile should match landscape after exiting fullscreen");
      assert.equal(restoredA.tileAspectProp, `${restoredA.videoWidth} / ${restoredA.videoHeight}`);
    } finally {
      await cleanupRoomState();
    }
  });

  await it("clears focus cleanly instead of trapping single tile in has-focused when other streams stop or self-preview hides", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      // Part A: peerA + peerB share -> focus peerA -> peerB stops sharing (leaving 1 tile).
      await peerA.click("#share");
      await peerB.click("#share");
      await waitFor(
        viewer,
        () => [...document.querySelectorAll("video")].length === 2 && [...document.querySelectorAll("video")].every((v) => v.readyState >= 2),
        { label: "2 remote streams before focus trap check", timeout: 25_000 },
      );
      await dismissVisibleUnmute(viewer);

      const tileA = tileLocatorByName(viewer, "peerA");
      await tileA.hover();
      await tileA.locator(".tile-focus").click();
      assert.equal((await readTileSnapshots(viewer)).hasFocused, true);

      await peerB.click("#share");
      await waitFor(viewer, () => document.querySelectorAll(".tile").length === 1, { label: "peerB tile removal", timeout: 15_000 });

      const afterBStops = await readTileSnapshots(viewer);
      assert.equal(afterBStops.hasFocused, false, "stage.has-focused remained stuck after peerB stopped leaving 1 tile");
      assert.equal(afterBStops.tiles[0]?.focused, false, "remaining tile kept .tile-focused when alone");

      // Part B: peerA + viewer (__self) share (2 visible tiles) -> focus peerA -> click .tile-hide-self on __self.
      await viewer.click("#share");
      await waitFor(
        viewer,
        () => document.querySelectorAll(".tile:not([hidden])").length === 2,
        { label: "peerA + visible self preview tiles", timeout: 15_000 },
      );
      await tileA.hover();
      await tileA.locator(".tile-focus").click();
      assert.equal((await readTileSnapshots(viewer)).hasFocused, true);

      const selfTile = viewer.locator('.tile[data-peer="__self"]');
      await selfTile.hover();
      await selfTile.locator(".tile-hide-self").click();
      await waitFor(
        viewer,
        () => document.querySelectorAll(".tile:not([hidden])").length === 1,
        { label: "self preview tile hidden", timeout: 10_000 },
      );

      const afterHideSelf = await readTileSnapshots(viewer);
      assert.equal(afterHideSelf.hasFocused, false, "stage.has-focused remained stuck after hiding self preview left 1 tile");
      assert.equal(afterHideSelf.tiles.find((t) => t.label.startsWith("peerA #"))?.focused, false);
    } finally {
      await cleanupRoomState();
    }
  });

  await it("recovers cleanly when a sharer stops while fullscreened (unfocused and focused)", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerC.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await peerC.click("#share");
      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile:has(.tile-fullscreen) video")];
          return videos.length === 3 && videos.every((v) => v.readyState >= 2 && v.videoWidth > 0);
        },
        { label: "3 live streams for abrupt stop tests", timeout: 30_000 },
      );
      await dismissVisibleUnmute(viewer);

      // Focus peerA, fullscreen unfocused peerB, then have peerB stop sharing mid-fullscreen.
      const tileA = tileLocatorByName(viewer, "peerA");
      const tileB = tileLocatorByName(viewer, "peerB");
      await tileA.hover();
      await tileA.locator(".tile-focus").click();
      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "unfocused peerB fullscreen", timeout: 10_000 });

      await peerB.click("#share");
      await waitFor(
        viewer,
        () => document.querySelectorAll(".tile:has(.tile-fullscreen)").length === 2,
        { label: "peerB removal while fullscreened", timeout: 15_000 },
      );

      const afterStopB = await readTileSnapshots(viewer);
      assert.equal(afterStopB.fullscreenLabel, null, "fullscreenElement should clear when peerB leaves fullscreened");
      assert.equal(afterStopB.hasFocused, true, "peerA focus should persist when peerC remains");
      assert.equal(afterStopB.tiles.find((t) => t.label.startsWith("peerA #"))?.focused, true);

      // Enter fullscreen on focused peerA, then have peerA stop sharing mid-fullscreen.
      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "focused peerA fullscreen", timeout: 10_000 });

      await peerA.click("#share");
      await waitFor(
        viewer,
        () => document.querySelectorAll(".tile:has(.tile-fullscreen)").length === 1,
        { label: "peerA removal while focused & fullscreened", timeout: 15_000 },
      );

      const afterStopA = await readTileSnapshots(viewer);
      assert.equal(afterStopA.fullscreenLabel, null, "fullscreenElement should clear when focused peerA stops");
      assert.equal(afterStopA.hasFocused, false, "has-focused should clear when focused peerA stops");
      const remainingC = afterStopA.tiles[0];
      assert.ok(remainingC && remainingC.label.startsWith("peerC #"));
      assert.ok(Math.abs(remainingC.tileRect.width / remainingC.tileRect.height - 16 / 9) < 0.08);

      // Re-share peerB and confirm fullscreen works cleanly afterward.
      await peerB.click("#share");
      await waitFor(
        viewer,
        () => document.querySelectorAll(".tile:has(.tile-fullscreen)").length === 2,
        { label: "peerB re-shared tile", timeout: 20_000 },
      );
      await dismissVisibleUnmute(viewer);
      const tileB2 = tileLocatorByName(viewer, "peerB");
      await tileB2.hover();
      await tileB2.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "peerB second fullscreen", timeout: 10_000 });
      const fsAfterRejoin = await readTileSnapshots(viewer);
      const b2 = fsAfterRejoin.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(b2 && b2.fullscreen);
      assert.equal(Math.round(b2.tileRect.width), fsAfterRejoin.innerWidth);
      assert.equal(Math.round(b2.tileRect.height), fsAfterRejoin.innerHeight);
    } finally {
      await cleanupRoomState();
    }
  });

  await it("keeps fullscreen full-viewport above open chat drawer, handles focus toggle inside fullscreen, mirrors join chip, and respects Escape precedence", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));

    let extraCtx: BrowserContext | undefined;
    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile:has(.tile-fullscreen) video")];
          return videos.length === 2 && videos.every((v) => v.readyState >= 2);
        },
        { label: "2 streams before chat + fullscreen test", timeout: 25_000 },
      );
      await dismissVisibleUnmute(viewer);

      await viewer.click("#chat-btn");
      await waitFor(
        viewer,
        () => {
          const panel = document.getElementById("chat-panel");
          const stage = document.getElementById("stage");
          return Boolean(panel && !panel.hidden && stage && stage.getBoundingClientRect().width <= window.innerWidth - 300);
        },
        { label: "chat drawer to narrow #stage", timeout: 10_000 },
      );

      const tileB = tileLocatorByName(viewer, "peerB");
      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "fullscreen while chat open", timeout: 10_000 });

      const fsWithChat = await readTileSnapshots(viewer);
      const bFs = fsWithChat.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(bFs && bFs.fullscreen);
      assert.equal(Math.round(bFs.tileRect.width), fsWithChat.innerWidth, "fullscreen tile constrained by chat drawer");
      assert.equal(Math.round(bFs.tileRect.height), fsWithChat.innerHeight);

      // Toggle .tile-focus ON then OFF inside fullscreen without shrinking or leaving fullscreen.
      await tileB.hover();
      await tileB.locator(".tile-focus").click();
      const fsFocusedOn = await readTileSnapshots(viewer);
      const bFocusedOn = fsFocusedOn.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(bFocusedOn && bFocusedOn.fullscreen && bFocusedOn.focused);
      assert.equal(Math.round(bFocusedOn.tileRect.width), fsFocusedOn.innerWidth);
      assert.equal(Math.round(bFocusedOn.tileRect.height), fsFocusedOn.innerHeight);

      await tileB.locator(".tile-focus").click();
      const fsFocusedOff = await readTileSnapshots(viewer);
      const bFocusedOff = fsFocusedOff.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.ok(bFocusedOff && bFocusedOff.fullscreen && !bFocusedOff.focused);
      assert.equal(Math.round(bFocusedOff.tileRect.width), fsFocusedOff.innerWidth);
      assert.equal(Math.round(bFocusedOff.tileRect.height), fsFocusedOff.innerHeight);

      // Bring viewer front, join peerD from another context to trigger join-chip-mirror inside fullscreen, then test Escape precedence.
      await viewer.bringToFront();
      if (!browser) throw new Error("Missing browser");
      extraCtx = await browser.newContext();
      await extraCtx.addInitScript(INSTRUMENT);
      const peerD = await extraCtx.newPage();
      attachListeners("peerD", peerD);
      await joinViaLink(peerD, "peerD");

      await waitFor(
        viewer,
        () => {
          const mirror = document.fullscreenElement?.querySelector(".join-chip-mirror");
          return Boolean(mirror && mirror.textContent?.includes("peerD"));
        },
        { label: "join-chip-mirror inside fullscreen tile", interval: 150, timeout: 10_000 },
      );

      // In headless Chrome, Playwright keyboard.press("Escape") fires DOM keydown without browser-level fullscreen exit.
      // Verify chat-view respects document.fullscreenElement !== null on Escape, then exit fullscreen via button and confirm Escape closes chat afterward.
      await viewer.keyboard.press("Escape");
      const whileFsAfterEsc = await viewer.evaluate(() => ({
        chatHidden: document.getElementById("chat-panel")?.hidden ?? true,
        stillFs: document.fullscreenElement !== null,
      }));
      assert.equal(whileFsAfterEsc.stillFs, true);
      assert.equal(whileFsAfterEsc.chatHidden, false, "Escape while fullscreen must NOT close chat drawer");

      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(
        viewer,
        () => document.fullscreenElement === null && document.querySelectorAll(".join-chip-mirror").length === 0,
        { label: "button exit fullscreen and remove join-chip-mirror", interval: 100, timeout: 10_000 },
      );

      const afterExit = await viewer.evaluate(() => ({
        mirrorCount: document.querySelectorAll(".join-chip-mirror").length,
        chatHidden: document.getElementById("chat-panel")?.hidden ?? true,
      }));
      assert.equal(afterExit.mirrorCount, 0, "join-chip-mirror should be removed when exiting fullscreen");
      assert.equal(afterExit.chatHidden, false, "exiting fullscreen must keep chat drawer open");

      await viewer.keyboard.press("Escape");
      await waitFor(
        viewer,
        () => document.getElementById("chat-panel")?.hidden === true,
        { label: "Escape closes chat drawer once fullscreen is exited", timeout: 10_000 },
      );
    } finally {
      await extraCtx?.close().catch(() => {});
      await cleanupRoomState();
    }
  });

  await it("handles pause/resume inside fullscreen, fullscreen-to-fullscreen transfer, exit-with-cover-fit, and rapid control hammering", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerC.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await peerC.click("#share");
      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile:has(.tile-fullscreen) video")];
          return videos.length === 3 && videos.every((v) => v.readyState >= 2);
        },
        { label: "3 streams for pause/transfer/cover/hammer tests", timeout: 30_000 },
      );
      await dismissVisibleUnmute(viewer);

      // Pause/resume inside fullscreen.
      const tileA = tileLocatorByName(viewer, "peerA");
      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "tileA fullscreen", timeout: 10_000 });

      await tileA.hover();
      await tileA.locator(".tile-pause").click();
      const pausedRect = await viewer.evaluate(() => {
        const overlay = document.fullscreenElement?.querySelector<HTMLElement>(".tile-paused");
        const cs = overlay ? getComputedStyle(overlay) : null;
        const r = overlay?.getBoundingClientRect();
        return {
          display: cs?.display ?? null,
          width: r ? Math.round(r.width) : 0,
          height: r ? Math.round(r.height) : 0,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      });
      assert.equal(pausedRect.display, "flex");
      assert.equal(pausedRect.width, pausedRect.innerWidth);
      assert.equal(pausedRect.height, pausedRect.innerHeight);

      await tileA.locator(".tile-paused").click();
      await waitFor(
        viewer,
        () => {
          const tile = document.fullscreenElement;
          const v = tile?.querySelector("video");
          return Boolean(tile && tile.getAttribute("data-paused") !== "true" && v && !v.paused);
        },
        { label: "resume playback inside fullscreen", timeout: 10_000 },
      );

      // Fullscreen-to-fullscreen direct transfer (peerA -> peerB) with real user activation.
      await viewer.evaluate(() => {
        const onKey = (): void => {
          const b = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")].find((t) =>
            (t.querySelector(".tile-label")?.textContent ?? "").startsWith("peerB #"),
          );
          if (b) void b.requestFullscreen();
        };
        window.addEventListener("keydown", onKey, { once: true });
      });
      await viewer.keyboard.press("F8");
      await waitFor(
        viewer,
        () => (document.fullscreenElement?.querySelector(".tile-label")?.textContent ?? "").startsWith("peerB #"),
        { label: "direct fullscreen transfer from peerA to peerB", timeout: 10_000 },
      );

      const transferSnap = await readTileSnapshots(viewer);
      const trA = transferSnap.tiles.find((t) => t.label.startsWith("peerA #"));
      const trB = transferSnap.tiles.find((t) => t.label.startsWith("peerB #"));
      assert.equal(trA?.fullscreen, false);
      assert.equal(trB?.fullscreen, true);
      assert.equal(Math.round(trB.tileRect.width), transferSnap.innerWidth);
      assert.equal(Math.round(trB.tileRect.height), transferSnap.innerHeight);
      await waitFor(
        viewer,
        () => {
          const tiles = [...document.querySelectorAll<HTMLElement>(".tile:has(.tile-fullscreen)")];
          const aBtn = tiles
            .find((t) => (t.querySelector(".tile-label")?.textContent ?? "").startsWith("peerA #"))
            ?.querySelector(".tile-fullscreen");
          const bBtn = tiles
            .find((t) => (t.querySelector(".tile-label")?.textContent ?? "").startsWith("peerB #"))
            ?.querySelector(".tile-fullscreen");
          return aBtn?.getAttribute("aria-pressed") === "false" && bBtn?.getAttribute("aria-pressed") === "true";
        },
        { label: "fullscreenchange to sync aria-pressed after transfer", interval: 100, timeout: 10_000 },
      );

      // Exiting stacked fullscreen pops tileB back to tileA, and exiting tileA returns to grid cleanly.
      const tileB = tileLocatorByName(viewer, "peerB");
      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(
        viewer,
        () => (document.fullscreenElement?.querySelector(".tile-label")?.textContent ?? "").startsWith("peerA #"),
        { label: "stacked exit from peerB back to peerA", timeout: 10_000 },
      );
      const poppedToA = await readTileSnapshots(viewer);
      const popA = poppedToA.tiles.find((t) => t.label.startsWith("peerA #"));
      assert.ok(popA && popA.fullscreen);
      assert.equal(Math.round(popA.tileRect.width), poppedToA.innerWidth);
      assert.equal(Math.round(popA.tileRect.height), poppedToA.innerHeight);
      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement === null, { label: "exit peerA to grid", timeout: 10_000 });

      // Enter fullscreen on tileB, toggle cover fit ON inside fullscreen, then exit fullscreen with cover active and inspect grid distortion.
      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "tileB fullscreen for cover check", timeout: 10_000 });
      await tileB.hover();
      await tileB.locator(".tile-fit").click();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement === null, { label: "exit fullscreen with cover left on", timeout: 10_000 });

      const coverLeftOnGrid = await readTileSnapshots(viewer);
      const cA = coverLeftOnGrid.tiles.find((t) => t.label.startsWith("peerA #"));
      const cB = coverLeftOnGrid.tiles.find((t) => t.label.startsWith("peerB #"));
      const cC = coverLeftOnGrid.tiles.find((t) => t.label.startsWith("peerC #"));
      console.log(
        "[stress] exit fullscreen with cover fit left ON:",
        JSON.stringify({ peerA: cA?.tileRect, peerB_with_cover: cB?.tileRect, peerC: cC?.tileRect }),
      );
      assert.ok(cA && cB && cC, "expected peerA, peerB, and peerC tiles after exiting fullscreen");
      assert.equal(cB.fit, "cover", "expected peerB data-fit to remain cover after exiting fullscreen");
      const aspectB = cB.tileRect.width / cB.tileRect.height;
      assert.ok(
        Math.abs(cB.tileRect.height - cA.tileRect.height) < 4 && Math.abs(aspectB - 16 / 9) < 0.08,
        `exiting fullscreen with cover fit left on distorted peerB grid tile: ${Math.round(cB.tileRect.width)}x${Math.round(cB.tileRect.height)} vs peerA=${Math.round(cA.tileRect.width)}x${Math.round(cA.tileRect.height)}`,
      );

      // Reset cover fit and rapidly hammer controls across tiles.
      await tileB.hover();
      await tileB.locator(".tile-fit").click();
      for (const target of [tileA, tileB]) {
        await target.hover();
        await target.locator(".tile-focus").click();
        await target.locator(".tile-stats").click();
        await target.locator(".tile-fit").click();
        await target.locator(".tile-fullscreen").click();
        await target.locator(".tile-fullscreen").click();
        await target.locator(".tile-fit").click();
        await target.locator(".tile-stats").click();
      }
      await viewer.evaluate(() => {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        const focused = document.querySelector<HTMLElement>(".tile.tile-focused .tile-focus");
        if (focused) focused.click();
      });
      await waitFor(viewer, () => document.fullscreenElement === null, { label: "settle after rapid control hammer", timeout: 10_000 });

      await tileA.hover();
      await tileA.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "final clean fullscreen after hammer", timeout: 10_000 });
      const finalFs = await readTileSnapshots(viewer);
      assert.equal(finalFs.tiles.find((t) => t.fullscreen)?.tileRect.width, finalFs.innerWidth);
      assert.equal(finalFs.tiles.find((t) => t.fullscreen)?.tileRect.height, finalFs.innerHeight);
    } finally {
      await cleanupRoomState();
    }
  });

  await it("survives aggressive viewport resizing across grid, row-3 focus wrapping, and fullscreen", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerC.evaluate(() => window.__resizeCapture?.(1280, 720));
    await viewer.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await peerC.click("#share");
      await viewer.click("#share");

      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile video")];
          return videos.length === 4 && videos.every((v) => v.readyState >= 2 && v.videoWidth > 0);
        },
        { label: "4 live tiles (3 remote + self)", timeout: 30_000 },
      );
      await dismissVisibleUnmute(viewer);

      const tileA = tileLocatorByName(viewer, "peerA");
      await tileA.hover();
      await tileA.locator(".tile-focus").click();

      const cases: Array<{ width: number; height: number; chat: boolean; minFocusedH: number }> = [
        { width: 900, height: 600, chat: true, minFocusedH: 195 },
        { width: 640, height: 1080, chat: false, minFocusedH: 195 },
        { width: 390, height: 844, chat: false, minFocusedH: 185 },
        { width: 1920, height: 1080, chat: false, minFocusedH: 700 },
      ];

      for (const vp of cases) {
        await viewer.setViewportSize({ width: vp.width, height: vp.height });
        await viewer.evaluate((wantChat: boolean) => {
          const panel = document.getElementById("chat-panel");
          const isOpen = Boolean(panel && !panel.hidden);
          if (isOpen !== wantChat) document.getElementById("chat-btn")?.click();
        }, vp.chat);
        await viewer.waitForTimeout(150);

        const snap = await readTileSnapshots(viewer);
        const focusedA = snap.tiles.find((t) => t.label.startsWith("peerA #"));
        assert.ok(focusedA && focusedA.focused, `peerA should stay focused at ${vp.width}x${vp.height}`);
        assert.equal(snap.docScrollX, false, `horizontal overflow at ${vp.width}x${vp.height} (chat=${String(vp.chat)})`);
        assert.ok(
          focusedA.tileRect.height >= vp.minFocusedH,
          `focused tile crushed at ${vp.width}x${vp.height} (chat=${String(vp.chat)}): height=${focusedA.tileRect.height} < ${vp.minFocusedH}`,
        );
        for (const t of snap.tiles) {
          assert.deepEqual(
            t.controlsClippedButtons,
            [],
            `tile ${t.label} clipped controls at ${vp.width}x${vp.height}: ${t.controlsClippedButtons.join(", ")}`,
          );
        }
      }

      // Fullscreen an unfocused tile at 900x600 then resize viewport while fullscreened.
      await viewer.setViewportSize({ width: 900, height: 600 });
      const tileB = tileLocatorByName(viewer, "peerB");
      await tileB.hover();
      await tileB.locator(".tile-fullscreen").click();
      await waitFor(viewer, () => document.fullscreenElement !== null, { label: "unfocused tile fullscreen at 900x600", timeout: 10_000 });

      await viewer.setViewportSize({ width: 1440, height: 900 });
      await waitFor(
        viewer,
        () => {
          const r = document.fullscreenElement?.getBoundingClientRect();
          return Boolean(r && Math.round(r.width) === 1440 && Math.round(r.height) === 900);
        },
        { label: "fullscreen tile to resize with viewport 1440x900", timeout: 10_000 },
      );

      assert.deepEqual(pageErrors, [], `Uncaught pageErrors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join("; ")}`);
      for (const [name, p] of [
        ["peerA", peerA],
        ["peerB", peerB],
        ["peerC", peerC],
        ["viewer", viewer],
      ] as const) {
        assert.deepEqual(await p.evaluate(() => window.__csp), [], `${name} triggered CSP violation`);
      }
    } finally {
      await cleanupRoomState();
    }
  });

  await it("keeps 4 mixed-aspect grid tiles spacious with unclipped controls across chat-open desktop and mobile viewports", async () => {
    await peerA.evaluate(() => window.__resizeCapture?.(1280, 720));
    await peerB.evaluate(() => window.__resizeCapture?.(540, 960));
    await peerC.evaluate(() => window.__resizeCapture?.(800, 600));
    await viewer.evaluate(() => window.__resizeCapture?.(1280, 720));

    try {
      await peerA.click("#share");
      await peerB.click("#share");
      await peerC.click("#share");
      await viewer.click("#share");

      await waitFor(
        viewer,
        () => {
          const videos = [...document.querySelectorAll<HTMLVideoElement>(".tile video")];
          if (videos.length !== 4 || !videos.every((v) => v.readyState >= 2 && v.videoWidth > 0)) return false;
          return videos.some((v) => v.videoHeight > v.videoWidth);
        },
        { label: "4 mixed-aspect live tiles including portrait stream", timeout: 30_000 },
      );
      await dismissVisibleUnmute(viewer);

      const cases: Array<{ width: number; height: number; chat: boolean; expectTwoCols: boolean; minPortraitHeight: number }> = [
        { width: 1024, height: 768, chat: true, expectTwoCols: true, minPortraitHeight: 280 },
        { width: 900, height: 600, chat: true, expectTwoCols: true, minPortraitHeight: 200 },
        { width: 800, height: 600, chat: true, expectTwoCols: false, minPortraitHeight: 195 },
        { width: 390, height: 844, chat: false, expectTwoCols: false, minPortraitHeight: 195 },
      ];

      for (const vp of cases) {
        await viewer.setViewportSize({ width: vp.width, height: vp.height });
        await viewer.evaluate((wantChat: boolean) => {
          const panel = document.getElementById("chat-panel");
          const isOpen = Boolean(panel && !panel.hidden);
          if (isOpen !== wantChat) document.getElementById("chat-btn")?.click();
        }, vp.chat);
        await viewer.waitForTimeout(150);

        const snap = await readTileSnapshots(viewer);
        assert.equal(snap.tiles.length, 4, `expected 4 grid tiles at ${vp.width}x${vp.height}`);
        assert.equal(snap.docScrollX, false, `horizontal overflow at ${vp.width}x${vp.height} (chat=${String(vp.chat)})`);

        if (vp.expectTwoCols) {
          const distinctCols = new Set(snap.tiles.map((t) => Math.round((t.tileRect.left + t.tileRect.right) / 40)));
          assert.ok(
            distinctCols.size >= 2,
            `expected 2-column grid at ${vp.width}x${vp.height} (chat=${String(vp.chat)}), got single column`,
          );
          assert.equal(snap.stageScrollY, false, `2x2 grid should fit without vertical scroll at ${vp.width}x${vp.height}`);
        }

        const portrait = snap.tiles.find((t) => t.label.startsWith("peerB #"));
        assert.ok(portrait, `missing portrait peerB tile at ${vp.width}x${vp.height}`);
        assert.ok(
          portrait.tileRect.height >= vp.minPortraitHeight,
          `portrait tile crushed at ${vp.width}x${vp.height}: height=${String(Math.round(portrait.tileRect.height))} < ${String(vp.minPortraitHeight)}`,
        );

        for (const t of snap.tiles) {
          assert.deepEqual(
            t.controlsClippedButtons,
            [],
            `tile ${t.label} clipped controls at ${vp.width}x${vp.height}: ${t.controlsClippedButtons.join(", ")}`,
          );
          assert.equal(t.labelOverflowed, false, `tile ${t.label} label overflowed at ${vp.width}x${vp.height}`);
        }

        const overlapIssues = await viewer.evaluate(() => {
          const bad: string[] = [];
          for (const tile of document.querySelectorAll<HTMLElement>(".tile:not([hidden])")) {
            const tr = tile.getBoundingClientRect();
            const ctrl = tile.querySelector<HTMLElement>(".tile-controls")?.getBoundingClientRect();
            const lbl = tile.querySelector<HTMLElement>(".tile-label")?.getBoundingClientRect();
            if (!ctrl) continue;
            if (ctrl.left < tr.left - 1 || ctrl.right > tr.right + 1 || ctrl.bottom > tr.bottom + 1) {
              bad.push(`${tile.dataset["peer"]} controls overflow tile`);
            }
            if (lbl && ctrl.left < lbl.right - 1 && lbl.left < ctrl.right - 1 && ctrl.top < lbl.bottom - 1 && lbl.top < ctrl.bottom - 1) {
              bad.push(`${tile.dataset["peer"]} controls overlap label`);
            }
          }
          return bad;
        });
        assert.deepEqual(overlapIssues, [], `tile control collisions at ${vp.width}x${vp.height}: ${overlapIssues.join("; ")}`);
      }

      // Focus Mode + Stats HUD enabled on all 3 remote mixed-aspect tiles: .tile-health must never overlap .tile-label or spill outside .tile.
      await viewer.setViewportSize({ width: 1280, height: 720 });
      await viewer.evaluate(() => {
        const panel = document.getElementById("chat-panel");
        if (panel && !panel.hidden) document.getElementById("chat-btn")?.click();
        for (const btn of document.querySelectorAll<HTMLButtonElement>(".tile .tile-stats")) btn.click();
        const firstFocus = document.querySelector<HTMLButtonElement>(".tile .tile-focus");
        firstFocus?.click();
      });
      await waitFor(
        viewer,
        () => {
          const els = [...document.querySelectorAll<HTMLElement>('.tile:not([data-peer="__self"]) .tile-health')];
          return els.length === 3 && els.every((el) => !el.hidden && (el.textContent ?? "").trim().length > 0);
        },
        { label: "all 3 remote tile stats HUDs populated", timeout: 15_000 },
      );
      const statsIssues = await viewer.evaluate(() => {
        const bad: string[] = [];
        for (const tile of document.querySelectorAll<HTMLElement>('.tile:not([hidden]):not([data-peer="__self"])')) {
          const tr = tile.getBoundingClientRect();
          const lbl = tile.querySelector<HTMLElement>(".tile-label")?.getBoundingClientRect();
          const health = tile.querySelector<HTMLElement>(".tile-health")?.getBoundingClientRect();
          if (!lbl || !health) continue;
          if (health.left < tr.left - 1 || health.right > tr.right + 1 || health.bottom > tr.bottom + 1) {
            bad.push(`${tile.dataset["peer"]} health overflowed tile`);
          }
          if (lbl.left < health.right - 1 && health.left < lbl.right - 1 && lbl.top < health.bottom - 1 && health.top < lbl.bottom - 1) {
            bad.push(`${tile.dataset["peer"]} health overlapped label`);
          }
        }
        return bad;
      });
      assert.deepEqual(statsIssues, [], `stats HUD collisions in Focus Mode: ${statsIssues.join("; ")}`);
    } finally {
      await cleanupRoomState();
    }
  });
});
