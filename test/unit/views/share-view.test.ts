import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InviteController } from "@src/controllers/invite-controller";
import { SessionController } from "@src/controllers/session-controller";
import { TileController } from "@src/controllers/tile-controller";
import type { CaptureResult } from "@src/capture";
import type { Mesh } from "@src/mesh";
import type { CaptureController } from "@src/platform/types";
import type { SignalingClient } from "@src/signaling";
import type { UiElements } from "@src/views/dom";
import type { HealthPoller } from "@src/views/health-view";
import { ShareLifecycle, type ShareLifecycleContext } from "@src/views/share-view";
import type { TileView } from "@src/views/tile-view";

function makeFakeSvgNode() {
  return {
    setAttribute: vi.fn(),
    append: vi.fn(),
  };
}

function makeFakeCaptureResult(): CaptureResult {
  const video = { addEventListener: vi.fn(), readyState: "live" } as unknown as MediaStreamTrack;
  return {
    stream: {} as MediaStream,
    video,
    audio: null,
  };
}

function makeFakeShareSetup() {
  const stopCaptureController = vi.fn();
  const startCapture = vi.fn(async () => makeFakeCaptureResult());
  const captureController: CaptureController = {
    kind: "web",
    start: startCapture,
    setPreset: vi.fn(),
    stop: stopCaptureController,
  };

  const setCapture = vi.fn(async (): Promise<void> => {});
  const mesh = { setCapture } as unknown as Mesh;
  const setSharing = vi.fn();
  const client = { setSharing, syncSharing: setSharing } as unknown as SignalingClient;

  const session = new SessionController({
    getLocalStorage: () => null,
    getSessionStorage: () => null,
    getLocks: () => null,
    runBackground: vi.fn(),
    onForgetHostUiChange: vi.fn(),
  });
  session.lastJoinCode = "ABCD1234";

  const muteBtn = {
    hidden: false,
    disabled: false,
    textContent: "",
    title: "",
    setAttribute: vi.fn(),
    replaceChildren: vi.fn(),
    classList: { toggle: vi.fn() },
  };
  const ui = {
    muteAudioBtn: muteBtn,
    presetSelect: { value: "1080p60" },
    status: { textContent: "" },
  } as unknown as UiElements;

  const clearOutbound = vi.fn();
  const renderSelfPreview = vi.fn();
  const syncViewState = vi.fn();
  const renderRoster = vi.fn();

  const ctx: ShareLifecycleContext = {
    ui,
    session,
    invite: new InviteController({ onChange: vi.fn() }),
    tileCtrl: new TileController(),
    tileView: { renderSelfPreview } as unknown as TileView,
    health: { clearOutbound } as unknown as HealthPoller,
    captureController,
    getClient: () => client,
    getMesh: () => mesh,
    closeAllPopovers: vi.fn(),
    setStatus: vi.fn(),
    syncViewState,
    renderRoster,
    runBackground: vi.fn(),
  };

  const share = new ShareLifecycle(ctx);
  return {
    share,
    session,
    startCapture,
    stopCaptureController,
    setCapture,
    setSharing,
    clearOutbound,
    renderSelfPreview,
    syncViewState,
    renderRoster,
  };
}

describe("ShareLifecycle.forceStop", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn() },
      userAgent: "Chrome",
      platform: "Win32",
    });
    vi.stubGlobal("window", { isSecureContext: true });
    vi.stubGlobal("document", {
      createElementNS: () => makeFakeSvgNode(),
      createTextNode: (text: string) => ({ textContent: text }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is a no-op when neither active nor pending", () => {
    const setup = makeFakeShareSetup();
    setup.share.forceStop();
    expect(setup.stopCaptureController).not.toHaveBeenCalled();
  });

  it("stops an active capture synchronously and clears state", async () => {
    const setup = makeFakeShareSetup();
    await setup.share.start();

    expect(setup.share.capture).not.toBeNull();
    setup.share.forceStop();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.share.capture).toBeNull();
  });

  it("stops a pending capture synchronously", async () => {
    const setup = makeFakeShareSetup();
    let rejectStart!: (err: unknown) => void;
    setup.startCapture.mockImplementationOnce(
      () =>
        new Promise<CaptureResult>((_resolve, reject) => {
          rejectStart = reject;
        }),
    );

    const startPromise = setup.share.start();
    expect(setup.share.isPending).toBe(true);

    setup.session.joinGeneration++;
    setup.share.forceStop();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.share.capture).toBeNull();

    rejectStart(new Error("aborted"));
    await startPromise;
  });

  it("avoids double-stopping or clobbering UI when forceStop preempts in-flight stop()", async () => {
    const setup = makeFakeShareSetup();
    await setup.share.start();

    setup.clearOutbound.mockClear();
    setup.renderSelfPreview.mockClear();
    setup.syncViewState.mockClear();
    setup.renderRoster.mockClear();
    setup.setSharing.mockClear();

    let resolveStopMesh!: () => void;
    setup.setCapture.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStopMesh = resolve;
        }),
    );

    const stopPromise = setup.share.stop();
    setup.share.forceStop();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.share.capture).toBeNull();

    resolveStopMesh();
    await stopPromise;

    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.clearOutbound).not.toHaveBeenCalled();
    expect(setup.renderSelfPreview).not.toHaveBeenCalled();
    expect(setup.syncViewState).not.toHaveBeenCalled();
    expect(setup.renderRoster).not.toHaveBeenCalled();
    expect(setup.setSharing).not.toHaveBeenCalled();
  });

  it("allows stopping a re-started capture while an older preempted stop() is still in flight", async () => {
    const setup = makeFakeShareSetup();
    await setup.share.start();

    let resolveFirstStop!: () => void;
    setup.setCapture.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstStop = resolve;
        }),
    );

    const stop1 = setup.share.stop();
    setup.share.forceStop();

    await setup.share.start();
    expect(setup.share.capture).not.toBeNull();

    const stop2 = setup.share.stop();
    resolveFirstStop();
    await Promise.all([stop1, stop2]);

    expect(setup.share.capture).toBeNull();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(2);
  });

  it("aborts in-flight start() standalone when forceStop() runs without incrementing session.joinGeneration", async () => {
    const setup = makeFakeShareSetup();
    let resolveAcquire!: (res: CaptureResult) => void;
    setup.startCapture.mockImplementationOnce(
      () =>
        new Promise<CaptureResult>((resolve) => {
          resolveAcquire = resolve;
        }),
    );

    const startPromise = setup.share.start();
    setup.share.forceStop();
    resolveAcquire(makeFakeCaptureResult());
    await startPromise;

    expect(setup.share.capture).toBeNull();
    expect(setup.setCapture).not.toHaveBeenCalled();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(2);
  });

  it("cleans up mesh and UI when forceStop() runs while attachCapture awaits mesh.setCapture", async () => {
    const setup = makeFakeShareSetup();
    let resolveAttach!: () => void;
    setup.setCapture.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAttach = resolve;
        }),
    );

    const startPromise = setup.share.start();
    await vi.waitFor(() => {
      expect(setup.setCapture).toHaveBeenCalledTimes(1);
    });
    setup.share.forceStop();
    resolveAttach();
    await startPromise;

    expect(setup.share.capture).toBeNull();
    expect(setup.setCapture).toHaveBeenLastCalledWith(null);
    expect(setup.setSharing).toHaveBeenLastCalledWith(false);
  });

  it("clears isPending on forceStop() so a new share can start immediately before a stale picker settles", async () => {
    const setup = makeFakeShareSetup();
    const staleTrackStop = vi.fn();
    const staleCapture: CaptureResult = {
      stream: { getTracks: () => [{ stop: staleTrackStop }] } as unknown as MediaStream,
      video: { addEventListener: vi.fn(), readyState: "live" } as unknown as MediaStreamTrack,
      audio: null,
    };
    const liveCapture = makeFakeCaptureResult();

    let resolveStale!: (res: CaptureResult) => void;
    setup.startCapture
      .mockImplementationOnce(
        () => new Promise<CaptureResult>((resolve) => { resolveStale = resolve; }),
      )
      .mockResolvedValueOnce(liveCapture);

    const staleStart = setup.share.start();
    expect(setup.share.isPending).toBe(true);

    // Simulate leaving Room 1 and entering Room 2 while picker #1 is still open.
    setup.session.joinGeneration++;
    setup.share.forceStop();
    expect(setup.share.isPending).toBe(false);
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);

    // Starting a new share in Room 2 must work immediately.
    await setup.share.start();
    expect(setup.share.capture).toBe(liveCapture);
    expect(setup.share.isPending).toBe(false);

    // When stale picker #1 finally resolves, it stops only its own stream and does NOT stop captureController or clobber liveCapture.
    resolveStale(staleCapture);
    await staleStart;

    expect(staleTrackStop).toHaveBeenCalledTimes(1);
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.share.capture).toBe(liveCapture);
  });

  it("does not clobber a new room's mesh or active share when a stale attachCapture resolves or rejects", async () => {
    const setup = makeFakeShareSetup();
    const setCaptureRoom1 = vi.fn<() => Promise<void>>();
    const setCaptureRoom2 = vi.fn(async (): Promise<void> => {});
    let activeMesh: Mesh = { setCapture: setCaptureRoom1 } as unknown as Mesh;

    let resolveAttach1!: () => void;
    let rejectAttach2!: (err: Error) => void;
    setCaptureRoom1
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveAttach1 = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectAttach2 = reject; }));

    const setStatus = vi.fn();
    const renderSelfPreview = vi.fn();
    const setSharing = vi.fn();
    const share = new ShareLifecycle({
      ui: {
        muteAudioBtn: {
          hidden: false,
          disabled: false,
          textContent: "",
          title: "",
          setAttribute: vi.fn(),
          replaceChildren: vi.fn(),
          classList: { toggle: vi.fn() },
        },
        presetSelect: { value: "1080p60" },
        status: { textContent: "" },
      } as unknown as UiElements,
      session: setup.session,
      invite: new InviteController({ onChange: vi.fn() }),
      tileCtrl: new TileController(),
      tileView: { renderSelfPreview } as unknown as TileView,
      health: { clearOutbound: vi.fn() } as unknown as HealthPoller,
      captureController: {
        kind: "web",
        start: vi.fn(async () => makeFakeCaptureResult()),
        setPreset: vi.fn(),
        stop: setup.stopCaptureController,
      },
      getClient: () => ({ setSharing, syncSharing: setSharing }) as unknown as SignalingClient,
      getMesh: () => activeMesh,
      closeAllPopovers: vi.fn(),
      setStatus,
      syncViewState: vi.fn(),
      renderRoster: vi.fn(),
      runBackground: vi.fn(),
    });

    // Case 1: Stale attach resolves after switching to Room 2 and starting a live share there.
    const start1 = share.start();
    await vi.waitFor(() => expect(setCaptureRoom1).toHaveBeenCalledTimes(1));
    setup.session.joinGeneration++;
    share.forceStop();
    activeMesh = { setCapture: setCaptureRoom2 } as unknown as Mesh;
    await share.start();
    const room2Capture = share.capture;
    expect(room2Capture).not.toBeNull();

    setSharing.mockClear();
    renderSelfPreview.mockClear();
    resolveAttach1();
    await start1;

    expect(share.capture).toBe(room2Capture);
    expect(setCaptureRoom2).toHaveBeenCalledTimes(1);
    expect(setSharing).not.toHaveBeenCalledWith(false);
    expect(renderSelfPreview).not.toHaveBeenCalledWith(null);

    // Case 2: Stale attach rejects after switching rooms — must NOT show error or stop Room 2's capture.
    share.forceStop();
    activeMesh = { setCapture: setCaptureRoom1 } as unknown as Mesh;
    const startFail = share.start();
    await vi.waitFor(() => expect(setCaptureRoom1).toHaveBeenCalledTimes(2));
    setup.session.joinGeneration++;
    share.forceStop();
    activeMesh = { setCapture: setCaptureRoom2 } as unknown as Mesh;
    await share.start();
    const room2Capture2 = share.capture;

    setStatus.mockClear();
    rejectAttach2(new Error("closed peer connection"));
    await startFail;

    expect(share.capture).toBe(room2Capture2);
    expect(setStatus).not.toHaveBeenCalledWith("Could not start sharing to peers. Screen capture stopped.", "error");
  });

  it("calls captureController.stop() when acquireCapture turns stale via joinGeneration change without forceStop()", async () => {
    const setup = makeFakeShareSetup();
    let resolveAcquire!: (res: CaptureResult) => void;
    setup.startCapture.mockImplementationOnce(
      () => new Promise<CaptureResult>((resolve) => { resolveAcquire = resolve; }),
    );

    const startP = setup.share.start();
    setup.session.joinGeneration++;
    resolveAcquire(makeFakeCaptureResult());
    await startP;

    expect(setup.share.capture).toBeNull();
    expect(setup.stopCaptureController).toHaveBeenCalledTimes(1);
    expect(setup.setCapture).not.toHaveBeenCalled();
  });

  it("detaches mesh and clears UI when stop() races with attachCapture, and clears isPending when stop() finishes first", async () => {
    const setup = makeFakeShareSetup();
    let resolveAttach1!: () => void;
    const cap2 = makeFakeCaptureResult();
    setup.startCapture.mockResolvedValueOnce(makeFakeCaptureResult()).mockResolvedValueOnce(cap2);
    setup.setCapture
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveAttach1 = resolve; }))
      .mockRejectedValueOnce(new Error("transient detach error"))
      .mockResolvedValueOnce(undefined);

    const start1 = setup.share.start();
    await vi.waitFor(() => expect(setup.setCapture).toHaveBeenCalledTimes(1));

    await expect(setup.share.stop()).rejects.toThrow("transient detach error");
    expect(setup.share.capture).toBeNull();
    expect(setup.share.isPending).toBe(false);

    // When slow attach #1 settles after failed stop(), cleanupStaleAttach retries mesh.setCapture(null) and clears UI.
    resolveAttach1();
    await start1;
    expect(setup.setCapture).toHaveBeenLastCalledWith(null);
    expect(setup.setSharing).toHaveBeenLastCalledWith(false);
    expect(setup.renderSelfPreview).toHaveBeenLastCalledWith(null);

    // Subsequent start() works immediately.
    await setup.share.start();
    expect(setup.share.capture).toBe(cap2);
  });

  it("does not flash error or kill live share on newMesh when oldMesh.setCapture rejects after mesh swap or during user stop()", async () => {
    const setup = makeFakeShareSetup();
    let rejectOld!: (err: Error) => void;
    const oldSetCapture = vi.fn(() => new Promise<void>((_r, reject) => { rejectOld = reject; }));
    const newSetCapture = vi.fn(async (): Promise<void> => {});
    let activeMesh: Mesh | null = { setCapture: oldSetCapture } as unknown as Mesh;
    const setStatus = vi.fn();
    const muteAudioBtn = {
      hidden: false,
      disabled: false,
      textContent: "",
      title: "",
      setAttribute: vi.fn(),
      replaceChildren: vi.fn(),
      classList: { toggle: vi.fn() },
    };

    const share = new ShareLifecycle({
      ui: {
        muteAudioBtn,
        presetSelect: { value: "1080p60" },
        status: { textContent: "" },
      } as unknown as UiElements,
      session: setup.session,
      invite: new InviteController({ onChange: vi.fn() }),
      tileCtrl: new TileController(),
      tileView: { renderSelfPreview: setup.renderSelfPreview } as unknown as TileView,
      health: { clearOutbound: setup.clearOutbound } as unknown as HealthPoller,
      captureController: {
        kind: "web",
        start: setup.startCapture,
        setPreset: vi.fn(),
        stop: setup.stopCaptureController,
      },
      getClient: () => ({ setSharing: setup.setSharing, syncSharing: setup.setSharing }) as unknown as SignalingClient,
      getMesh: () => activeMesh,
      closeAllPopovers: vi.fn(),
      setStatus,
      syncViewState: setup.syncViewState,
      renderRoster: setup.renderRoster,
      runBackground: vi.fn(),
    });

    // Case 1: handleFreshWelcome replaces mesh without changing joinGeneration or calling forceStop().
    const start1 = share.start();
    await vi.waitFor(() => expect(oldSetCapture).toHaveBeenCalledTimes(1));
    const liveCap = share.capture;
    activeMesh = { setCapture: newSetCapture } as unknown as Mesh;
    rejectOld(new Error("old mesh closed"));
    await start1;

    expect(share.capture).toBe(liveCap);
    expect(muteAudioBtn.disabled).toBe(true);
    expect(setStatus).not.toHaveBeenCalledWith("Could not start sharing to peers. Screen capture stopped.", "error");

    // Case 2: attachCapture rejects while user-initiated stop() is in flight -> no bogus error banner.
    let rejectAttach2!: (err: Error) => void;
    let resolveDetach2!: () => void;
    const mesh2SetCapture = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_r, reject) => { rejectAttach2 = reject; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveDetach2 = resolve; }));
    share.forceStop();
    activeMesh = { setCapture: mesh2SetCapture } as unknown as Mesh;
    const start2 = share.start();
    await vi.waitFor(() => expect(mesh2SetCapture).toHaveBeenCalledTimes(1));
    const stop2 = share.stop();
    rejectAttach2(new Error("aborted by stop"));
    await Promise.resolve();
    resolveDetach2();
    await Promise.all([start2, stop2]);

    expect(share.capture).toBeNull();
    expect(setStatus).not.toHaveBeenCalledWith("Could not start sharing to peers. Screen capture stopped.", "error");

    // Case 3: attachCapture rejects after getMesh() becomes null without forceStop -> stops leaked capture cleanly.
    let rejectAttach3!: (err: Error) => void;
    const mesh3SetCapture = vi.fn(() => new Promise<void>((_r, reject) => { rejectAttach3 = reject; }));
    activeMesh = { setCapture: mesh3SetCapture } as unknown as Mesh;
    const start3 = share.start();
    await vi.waitFor(() => expect(mesh3SetCapture).toHaveBeenCalledTimes(1));
    activeMesh = null;
    rejectAttach3(new Error("mesh gone"));
    await start3;

    expect(share.capture).toBeNull();

    // Case 4: joinGeneration bumps + mesh swaps without forceStop -> stops leaked capture without touching newMesh.
    let resolveAttach4!: () => void;
    const mesh4Old = vi.fn(() => new Promise<void>((resolve) => { resolveAttach4 = resolve; }));
    const mesh4New = vi.fn(async (): Promise<void> => {});
    activeMesh = { setCapture: mesh4Old } as unknown as Mesh;
    const start4 = share.start();
    await vi.waitFor(() => expect(mesh4Old).toHaveBeenCalledTimes(1));
    setup.session.joinGeneration++;
    activeMesh = { setCapture: mesh4New } as unknown as Mesh;
    resolveAttach4();
    await start4;

    expect(share.capture).toBeNull();
    expect(mesh4New).not.toHaveBeenCalled();
  });
});
