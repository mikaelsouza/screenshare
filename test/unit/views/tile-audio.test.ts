import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeerId } from "@shared/protocol";
import { TileController } from "@src/controllers/tile-controller";
import type { UiElements } from "@src/views/dom";
import { AudioBoostManager } from "@src/views/tile-audio";
import { TileView } from "@src/views/tile-view";

const PEER_A = "peer-a" as PeerId;
const PEER_B = "peer-b" as PeerId;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

type Listener = (ev?: unknown) => void;

class FakeAudioNode {
  disconnected = false;
  connectedTo: FakeAudioNode[] = [];
  connect(target: FakeAudioNode): void {
    this.connectedTo.push(target);
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

class FakeGainNode extends FakeAudioNode {
  gain = { value: 1 };
}

class FakeCompressorNode extends FakeAudioNode {
  threshold = { value: 0 };
  knee = { value: 0 };
  ratio = { value: 1 };
  attack = { value: 0 };
  release = { value: 0 };
}

interface FakePipe {
  source: FakeAudioNode;
  gain: FakeGainNode;
  compressor: FakeCompressorNode;
}

class FakeAudioContext {
  state: AudioContextState | "interrupted";
  destination = new FakeAudioNode();
  resumeCalls = 0;
  resumeImpl: (() => Promise<void>) | null = null;
  createSourceShouldThrow = false;
  readonly pipes: FakePipe[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(initialState: AudioContextState | "interrupted" = "running") {
    this.state = initialState;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchStateChange(): void {
    for (const fn of this.listeners.get("statechange") ?? []) fn();
  }

  setState(next: AudioContextState | "interrupted", dispatch = true): void {
    this.state = next;
    if (dispatch) this.dispatchStateChange();
  }

  createMediaStreamSource(): FakeAudioNode {
    if (this.createSourceShouldThrow) throw new Error("createMediaStreamSource failed");
    return new FakeAudioNode();
  }

  createGain(): FakeGainNode {
    return new FakeGainNode();
  }

  createDynamicsCompressor(): FakeCompressorNode {
    return new FakeCompressorNode();
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    if (this.resumeImpl) return this.resumeImpl();
    this.state = "running";
    return Promise.resolve();
  }

  activeGain(): number {
    return this.pipes.reduce(
      (sum, pipe) => (pipe.gain.disconnected ? sum : sum + pipe.gain.gain.value),
      0,
    );
  }
}

function wrapAudioContext(ctx: FakeAudioContext): FakeAudioContext {
  const origCreateSource = ctx.createMediaStreamSource.bind(ctx);
  const origCreateGain = ctx.createGain.bind(ctx);
  const origCreateComp = ctx.createDynamicsCompressor.bind(ctx);
  let lastSource: FakeAudioNode | null = null;
  let lastGain: FakeGainNode | null = null;
  ctx.createMediaStreamSource = () => {
    lastSource = origCreateSource();
    return lastSource;
  };
  ctx.createGain = () => {
    lastGain = origCreateGain();
    return lastGain;
  };
  ctx.createDynamicsCompressor = () => {
    const comp = origCreateComp();
    if (lastSource && lastGain) {
      ctx.pipes.push({ source: lastSource, gain: lastGain, compressor: comp });
    }
    return comp;
  };
  return ctx;
}

class FakeMediaStream {
  private audioTracks: Array<{ id: string; kind: "audio" }>;
  constructor(audioTrackCount = 1) {
    this.audioTracks = Array.from({ length: audioTrackCount }, (_, idx) => ({
      id: `a-${String(idx)}`,
      kind: "audio" as const,
    }));
  }
  getAudioTracks(): Array<{ id: string; kind: "audio" }> {
    return [...this.audioTracks];
  }
  addAudioTrack(id: string): void {
    this.audioTracks.push({ id, kind: "audio" });
  }
  clearAudioTracks(): void {
    this.audioTracks = [];
  }
}

class FakeClassList {
  private readonly items = new Set<string>();
  add(...tokens: string[]): void {
    for (const token of tokens) this.items.add(token);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.items.has(token)) {
        this.items.delete(token);
        return false;
      }
      this.items.add(token);
      return true;
    }
    if (force) this.items.add(token);
    else this.items.delete(token);
    return force;
  }
  contains(token: string): boolean {
    return this.items.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  className = "";
  type = "";
  value = "";
  min = "";
  max = "";
  step = "";
  title = "";
  textContent = "";
  hidden = false;
  disabled = false;
  muted = false;
  volume = 1;
  autoplay = false;
  playsInline = false;
  paused = true;
  videoWidth = 0;
  videoHeight = 0;
  srcObject: unknown = null;
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly classList = new FakeClassList();
  readonly style = { setProperty: vi.fn() };
  playCalls = 0;
  playImpl: (() => Promise<void>) | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  private matchesClass(cls: string): boolean {
    return this.className.split(/\s+/).includes(cls) || this.classList.contains(cls);
  }

  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.matchesClass(selector.slice(1));
    return this.tagName === selector.toLowerCase();
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    let cur = this.parentElement;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: { type: string; target?: unknown }): void {
    for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
  }

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.playImpl) return this.playImpl();
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }
}

function installDomEnv(ctxFactory?: (opts?: AudioContextOptions) => FakeAudioContext): {
  stage: FakeElement;
  createdContexts: FakeAudioContext[];
} {
  const stage = new FakeElement("div");
  const createdContexts: FakeAudioContext[] = [];

  class StubAudioContext {
    constructor(opts?: AudioContextOptions) {
      if (!ctxFactory) throw new Error("AudioContext unavailable");
      const instance = wrapAudioContext(ctxFactory(opts));
      createdContexts.push(instance);
      return instance;
    }
  }

  class FakeIntersectionObserver {
    observe(): void {}
    disconnect(): void {}
  }

  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.stubGlobal("document", {
    fullscreenElement: null,
    pictureInPictureElement: null,
    pictureInPictureEnabled: false,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  });
  vi.stubGlobal("window", {
    AudioContext: ctxFactory ? StubAudioContext : undefined,
  });

  return { stage, createdContexts };
}

function createTileView(stage: FakeElement): { ctrl: TileController; view: TileView } {
  const ctrl = new TileController();
  const view = new TileView(
    { stage } as unknown as UiElements,
    ctrl,
    {
      onViewingChange: vi.fn(),
      onSyncViewState: vi.fn(),
      runBackground: (task) => {
        void task.catch(() => {});
      },
    },
  );
  return { ctrl, view };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AudioBoostManager", () => {
  it("falls back to unmuted native audio when AudioContext is suspended/interrupted and restores boost on running", async () => {
    const resumeGate = deferred<void>();
    const ctx = new FakeAudioContext("suspended");
    ctx.resumeImpl = () =>
      resumeGate.promise.then(() => {
        ctx.state = "running";
      });
    installDomEnv(() => ctx);

    const video = new FakeElement("video");
    const stream = new FakeMediaStream(1);
    const mgr = new AudioBoostManager(() => {
      mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.75, false, false);
    });

    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.75, false, true);
    expect(video.muted).toBe(false);
    expect(video.volume).toBe(1);
    expect(ctx.pipes[0]?.gain.gain.value).toBe(0);
    expect(ctx.resumeCalls).toBe(1);

    // Passive statechange while suspended must not trigger resume storms.
    ctx.dispatchStateChange();
    ctx.dispatchStateChange();
    expect(ctx.resumeCalls).toBe(1);

    resumeGate.resolve();
    await flushMicrotasks();
    expect(video.muted).toBe(true);
    expect(ctx.pipes[0]?.gain.gain.value).toBeCloseTo(1.75);

    // OS interruption falls back to native unmuted audio without calling resume().
    ctx.setState("interrupted", true);
    expect(video.muted).toBe(false);
    expect(ctx.pipes[0]?.gain.gain.value).toBe(0);
    expect(ctx.resumeCalls).toBe(1);

    // Explicit user gesture (tryResume=true) while interrupted attempts resume().
    ctx.resumeImpl = null;
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.75, false, true);
    expect(ctx.resumeCalls).toBe(2);
    await flushMicrotasks();
    expect(video.muted).toBe(true);
    expect(ctx.pipes[0]?.gain.gain.value).toBeCloseTo(1.75);
  });

  it("ignores stale resume completions after tile mute, volume reduction, or AudioContext replacement", async () => {
    const resumeGate = deferred<void>();
    const ctx1 = new FakeAudioContext("suspended");
    ctx1.resumeImpl = () =>
      resumeGate.promise.then(() => {
        ctx1.state = "running";
      });
    const ctx2 = new FakeAudioContext("suspended");
    let count = 0;
    installDomEnv(() => (++count === 1 ? ctx1 : ctx2));

    const video = new FakeElement("video");
    const stream = new FakeMediaStream(1);
    let volume = 1.6;
    let isSilent = false;
    const mgr = new AudioBoostManager(() => {
      mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, volume, isSilent, false);
    });

    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, volume, isSilent, true);
    // Closing ctx1 triggers statechange -> tears down ctx1 pipe and recreates ctx2 (suspended).
    ctx1.setState("closed", true);
    expect(ctx1.pipes[0]?.source.disconnected).toBe(true);
    expect(video.muted).toBe(false);
    expect(ctx2.pipes[0]?.gain.gain.value).toBe(0);

    // Stale ctx1.resume() resolving after replacement must not mute video or touch ctx2.
    resumeGate.resolve();
    await flushMicrotasks();
    expect(video.muted).toBe(false);
    expect(ctx2.pipes[0]?.gain.gain.value).toBe(0);

    // Lowering volume <= 1 or silencing zeroes boost gain cleanly.
    ctx2.setState("running", true);
    expect(video.muted).toBe(true);
    expect(ctx2.pipes[0]?.gain.gain.value).toBeCloseTo(1.6);

    volume = 0.8;
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, volume, isSilent, true);
    expect(video.muted).toBe(false);
    expect(video.volume).toBeCloseTo(0.8);
    expect(ctx2.pipes[0]?.gain.gain.value).toBe(0);

    isSilent = true;
    volume = 1.6;
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, volume, isSilent, true);
    expect(video.muted).toBe(true);
    expect(ctx2.pipes[0]?.gain.gain.value).toBe(0);
  });

  it("tears down stale pipes when audio tracks disappear and rebuilds when tracks return", () => {
    const ctx = new FakeAudioContext("running");
    installDomEnv(() => ctx);
    const video = new FakeElement("video");
    const stream = new FakeMediaStream(0);
    const mgr = new AudioBoostManager(() => {});

    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.5, false, true);
    expect(ctx.pipes).toHaveLength(0);
    expect(video.muted).toBe(false);

    stream.addAudioTrack("t1");
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.5, false, true);
    expect(ctx.pipes).toHaveLength(1);
    expect(video.muted).toBe(true);
    expect(ctx.pipes[0]?.gain.gain.value).toBeCloseTo(1.5);

    stream.clearAudioTracks();
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.5, false, true);
    expect(video.muted).toBe(false);
    expect(ctx.activeGain()).toBe(0);
    expect(ctx.pipes[0]?.source.disconnected).toBe(true);

    stream.addAudioTrack("t2");
    mgr.apply(PEER_A, video as unknown as HTMLVideoElement, stream as unknown as MediaStream, 1.8, false, true);
    expect(ctx.pipes).toHaveLength(2);
    expect(video.muted).toBe(true);
    expect(ctx.pipes[1]?.gain.gain.value).toBeCloseTo(1.8);
  });

  it("falls back to unmuted native audio if AudioContext is missing, throws on construct, or fails source creation", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const video = new FakeElement("video");
    const stream = new FakeMediaStream(1);

    // 1. Missing AudioContext
    installDomEnv(undefined);
    video.muted = true;
    new AudioBoostManager(() => {}).apply(
      PEER_A,
      video as unknown as HTMLVideoElement,
      stream as unknown as MediaStream,
      1.5,
      false,
      true,
    );
    expect(video.muted).toBe(false);

    // 2. latencyHint constructor throws -> zero-arg succeeds
    const fallbackCtx = new FakeAudioContext("running");
    installDomEnv((opts) => {
      if (opts !== undefined) throw new TypeError("unsupported");
      return fallbackCtx;
    });
    new AudioBoostManager(() => {}).apply(
      PEER_A,
      video as unknown as HTMLVideoElement,
      stream as unknown as MediaStream,
      1.5,
      false,
      true,
    );
    expect(video.muted).toBe(true);
    expect(fallbackCtx.pipes[0]?.gain.gain.value).toBeCloseTo(1.5);

    // 3. Both constructors throw -> native unmuted, no uncaught exception
    installDomEnv(() => {
      throw new Error("hardware limit");
    });
    video.muted = true;
    expect(() =>
      new AudioBoostManager(() => {}).apply(
        PEER_A,
        video as unknown as HTMLVideoElement,
        stream as unknown as MediaStream,
        1.5,
        false,
        true,
      ),
    ).not.toThrow();
    expect(video.muted).toBe(false);

    // 4. createMediaStreamSource throws -> native unmuted
    const srcThrowCtx = new FakeAudioContext("running");
    srcThrowCtx.createSourceShouldThrow = true;
    installDomEnv(() => srcThrowCtx);
    video.muted = true;
    new AudioBoostManager(() => {}).apply(
      PEER_A,
      video as unknown as HTMLVideoElement,
      stream as unknown as MediaStream,
      1.5,
      false,
      true,
    );
    expect(video.muted).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe("TileView autoplay and audio controls", () => {
  it("survives multi-track autoplay race and lets .tile-mute unmute cleanly instead of inverting", async () => {
    const { stage } = installDomEnv(() => new FakeAudioContext("running"));
    const { ctrl, view } = createTileView(stage);
    ctrl.setName(PEER_A, "Alice");
    const video = view.tileFor(PEER_A) as unknown as FakeElement;
    video.srcObject = new FakeMediaStream(1);

    const play1Unmuted = deferred<void>();
    const play1Muted = deferred<void>();
    const play2Muted = deferred<void>();
    let playCall = 0;
    video.playImpl = () => {
      playCall += 1;
      if (playCall === 1) return play1Unmuted.promise;
      if (playCall === 2) return play1Muted.promise;
      if (playCall === 3) return play2Muted.promise;
      video.paused = false;
      return Promise.resolve();
    };

    view.startPlayback(video as unknown as HTMLVideoElement, PEER_A);
    play1Unmuted.reject(new Error("NotAllowedError"));
    await flushMicrotasks();

    // Concurrent ontrack/addtrack applyAudio before muted play #1 resolves must keep video muted.
    view.applyAudio(PEER_A);
    expect(video.muted).toBe(true);

    // Second track triggers startPlayback #2 and resolves muted -> mounts single Click to unmute.
    view.startPlayback(video as unknown as HTMLVideoElement, PEER_A);
    play2Muted.resolve();
    play1Muted.resolve();
    await flushMicrotasks();

    const wrap = video.closest(".tile");
    expect(wrap).not.toBeNull();
    const prompt = wrap?.querySelector(".tile-unmute");
    expect(prompt?.dataset["blocked"]).toBe("false");

    const muteBtn = wrap?.querySelector(".tile-mute");
    expect(muteBtn?.getAttribute("aria-label")).toBe("Unmute Alice");

    // Clicking .tile-mute while autoplay-muted unmutes cleanly and dismisses prompt.
    muteBtn?.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    expect(ctrl.listeningFor(PEER_A).muted).toBe(false);
    expect(video.muted).toBe(false);
    expect(wrap?.querySelector(".tile-unmute")).toBeNull();
    expect(muteBtn?.getAttribute("aria-label")).toBe("Mute Alice");
  });

  it("restarts muted playback when slider drags to 0 while play() is pending and transitions blocked prompt on muted play", async () => {
    const { stage } = installDomEnv(() => new FakeAudioContext("running"));
    const { ctrl, view } = createTileView(stage);
    const video = view.tileFor(PEER_A) as unknown as FakeElement;

    // Clicking mute / dragging volume before srcObject is attached must not invoke play().
    const wrap = video.closest(".tile");
    const muteBtn = wrap?.querySelector(".tile-mute");
    const slider = wrap?.querySelector(".tile-volume");
    muteBtn?.dispatchEvent({ type: "click" });
    if (slider) {
      slider.value = "100";
      slider.dispatchEvent({ type: "input" });
    }
    expect(video.playCalls).toBe(0);

    // Attach stream; initial play() is pending, user drags slider to 0 -> restarts muted playback.
    video.srcObject = new FakeMediaStream(1);
    const play1 = deferred<void>();
    let calls = 0;
    video.playImpl = () => {
      calls += 1;
      if (calls === 1) return play1.promise;
      if (!video.muted) return Promise.reject(new Error("NotAllowedError"));
      video.paused = false;
      return Promise.resolve();
    };
    view.startPlayback(video as unknown as HTMLVideoElement, PEER_A);
    if (slider) {
      slider.value = "0";
      slider.dispatchEvent({ type: "input" });
    }
    play1.reject(new Error("NotAllowedError"));
    await flushMicrotasks();
    expect(video.paused).toBe(false);
    expect(video.muted).toBe(true);
    expect(wrap?.querySelector(".tile-unmute")).toBeNull();

    // Enter blocked="true" (Click to play), then subsequent startPlayback #2 succeeds muted -> updates overlay.
    ctrl.setMuted(PEER_A, false);
    video.paused = true;
    video.playImpl = () => Promise.reject(new Error("Blocked"));
    view.startPlayback(video as unknown as HTMLVideoElement, PEER_A);
    await flushMicrotasks();
    expect(wrap?.querySelector(".tile-unmute")?.dataset["blocked"]).toBe("true");

    video.playImpl = () => {
      if (!video.muted) return Promise.reject(new Error("NotAllowedError"));
      video.paused = false;
      return Promise.resolve();
    };
    view.applyAudio(PEER_A);
    view.startPlayback(video as unknown as HTMLVideoElement, PEER_A);
    await flushMicrotasks();
    expect(video.paused).toBe(false);
    expect(wrap?.querySelector(".tile-unmute")?.dataset["blocked"]).toBe("false");
  });

  it("unmutes all boosted tiles back to native audio if AudioContext closes and recreation fails", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ctx1 = new FakeAudioContext("running");
    let count = 0;
    const { stage } = installDomEnv(() => {
      count += 1;
      if (count === 1) return ctx1;
      throw new Error("Audio device unavailable");
    });
    const { ctrl, view } = createTileView(stage);
    const vA = view.tileFor(PEER_A) as unknown as FakeElement;
    const vB = view.tileFor(PEER_B) as unknown as FakeElement;
    vA.srcObject = new FakeMediaStream(1);
    vB.srcObject = new FakeMediaStream(1);
    ctrl.setVolumeFromSlider(PEER_A, 160);
    ctrl.setVolumeFromSlider(PEER_B, 180);
    view.applyAudio(PEER_A);
    view.applyAudio(PEER_B);
    expect(vA.muted).toBe(true);
    expect(vB.muted).toBe(true);

    expect(() => ctx1.setState("closed", true)).not.toThrow();
    expect(vA.muted).toBe(false);
    expect(vB.muted).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("syncs viewing state across pause/unpause before IO, non-PiP unmounted tiles, preservePaused remounts, and clearAll", () => {
    const { stage } = installDomEnv(() => new FakeAudioContext("running"));
    const viewing: Array<{ peerId: PeerId; want: boolean }> = [];
    const ctrl = new TileController();
    const ui = { stage } as unknown as UiElements;
    const view = new TileView(ui, ctrl, {
      onViewingChange: (peerId, want) => viewing.push({ peerId, want }),
      onSyncViewState: () => {},
      runBackground: (task) => { void task.catch(() => {}); },
    });

    // Non-PiP browser (pictureInPictureElement === undefined): unmounted applyViewing/setPaused(false) are no-ops
    Object.defineProperty(globalThis.document, "pictureInPictureElement", { value: undefined, configurable: true });
    view.applyViewing(PEER_A);
    view.setPaused(PEER_A, false);
    expect(viewing).toEqual([]);

    // Mounted tile before IntersectionObserver fires: pause -> health="paused" & want:false; unpause -> clears health & want:true
    const vA = view.tileFor(PEER_A) as unknown as FakeElement;
    const healthA = view.getHealthEl(PEER_A) as unknown as FakeElement;
    view.applyViewing(PEER_A);
    expect(viewing).toEqual([]);

    view.setPaused(PEER_A, true);
    expect(healthA.textContent).toBe("paused");
    expect(viewing).toEqual([{ peerId: PEER_A, want: false }]);

    viewing.length = 0;
    view.setPaused(PEER_A, false);
    expect(healthA.textContent).toBe("");
    expect(viewing).toEqual([{ peerId: PEER_A, want: true }]);

    // Redundant unpause preserves live stats text; known offscreen=false is not overridden by unpause
    healthA.textContent = "5ms · 60fps";
    ctrl.setOnScreen(PEER_A, false);
    viewing.length = 0;
    view.setPaused(PEER_A, false);
    expect(healthA.textContent).toBe("5ms · 60fps");
    expect(viewing).toEqual([{ peerId: PEER_A, want: false }]);

    // PiP overrides offscreen when unpaused
    Object.defineProperty(globalThis.document, "pictureInPictureElement", { value: vA, configurable: true });
    viewing.length = 0;
    view.applyViewing(PEER_A);
    expect(viewing).toEqual([{ peerId: PEER_A, want: true }]);
    Object.defineProperty(globalThis.document, "pictureInPictureElement", { value: null, configurable: true });

    // removeTile({ preservePaused: true }) retains pause and remounts with health="paused"
    view.setPaused(PEER_A, true);
    view.removeTile(PEER_A, { preservePaused: true });
    expect(view.getVideo(PEER_A)).toBeUndefined();
    expect(ctrl.isPaused(PEER_A)).toBe(true);
    view.tileFor(PEER_A);
    expect((view.getHealthEl(PEER_A) as unknown as FakeElement).textContent).toBe("paused");

    // Unmounted preserved-paused peer: setPaused(false) notifies onViewingChange(true); removeTile() clears pause
    view.removeTile(PEER_A, { preservePaused: true });
    viewing.length = 0;
    view.setPaused(PEER_A, false);
    expect(ctrl.isPaused(PEER_A)).toBe(false);
    expect(viewing).toEqual([{ peerId: PEER_A, want: true }]);

    // removeTile(peerId) without preservePaused clears preserved pause even when tile is unmounted
    view.tileFor(PEER_A);
    view.setPaused(PEER_A, true);
    view.removeTile(PEER_A, { preservePaused: true });
    view.removeTile(PEER_A);
    expect(ctrl.isPaused(PEER_A)).toBe(false);

    // clearAll() prunes preserved paused peers even for already-unmounted tiles
    view.tileFor(PEER_B);
    view.setPaused(PEER_B, true);
    view.removeTile(PEER_B, { preservePaused: true });
    view.clearAll();
    expect(ctrl.isPaused(PEER_B)).toBe(false);
  });
});
