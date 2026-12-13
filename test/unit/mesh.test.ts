import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SignalData } from "@shared/protocol";
import { QUALITY_PRESETS, type CaptureResult } from "@src/capture";
import { InviteController } from "@src/controllers/invite-controller";
import { SessionController } from "@src/controllers/session-controller";
import { TileController } from "@src/controllers/tile-controller";
import {
  Mesh,
  type MeshCallbacks,
  type MeshOptions,
  parseControlMessage,
} from "@src/mesh";
import { createElectronCaptureController } from "@src/platform/electron";
import type { UiElements } from "@src/views/dom";
import type { HealthPoller } from "@src/views/health-view";
import { ShareLifecycle } from "@src/views/share-view";
import type { TileView } from "@src/views/tile-view";

class FakeDataChannel {
  readyState = "open";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  sent: string[] = [];

  readonly label: string;
  constructor(label: string) { this.label = label; }

  send: (data: string) => void = (data: string): void => {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = "closed";
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  onnegotiationneeded: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((ev: { channel: FakeDataChannel | RTCDataChannel }) => void) | null = null;

  connectionState: RTCPeerConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;

  senders: RTCRtpSender[] = [];
  transceivers: RTCRtpTransceiver[] = [];
  dataChannels: FakeDataChannel[] = [];
  dataChannelInits: Array<RTCDataChannelInit | undefined> = [];
  addedCandidates: RTCIceCandidateInit[] = [];
  closed = false;

  readonly config: RTCConfiguration;
  constructor(config: RTCConfiguration) {
    this.config = config;
    FakeRTCPeerConnection.instances.push(this);
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): FakeDataChannel {
    const ch = new FakeDataChannel(label);
    this.dataChannels.push(ch);
    this.dataChannelInits.push(init);
    return ch;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n" };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = { type: desc.type ?? "offer", sdp: desc.sdp ?? "" };
    this.signalingState = this.localDescription.type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { type: desc.type ?? "answer", sdp: desc.sdp ?? "" };
    // An offer in have-local-offer is Chrome's implicit rollback: ours is dropped.
    this.signalingState = this.remoteDescription.type === "offer" ? "have-remote-offer" : "stable";
  }

  restartIceCalls = 0;
  restartIce(): void {
    this.restartIceCalls++;
  }

  setConfiguration = vi.fn((_config?: RTCConfiguration): void => {});

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  addTrack(track: MediaStreamTrack | null, ..._streams: MediaStream[]): RTCRtpSender {
    let params: Record<string, unknown> = { encodings: [{ active: true, maxBitrate: 5_000_000 }] };
    const sender = {
      track,
      getParameters: () => structuredClone(params),
      setParameters: async (p: Record<string, unknown>) => { params = structuredClone(p); },
      getStats: async () => new Map() as unknown as RTCStatsReport,
      replaceTrack: async (t: MediaStreamTrack | null) => { (sender as { track: unknown }).track = t; },
    } as unknown as RTCRtpSender;
    this.senders.push(sender);

    const transceiver = {
      sender,
      setCodecPreferences: vi.fn(),
    } as unknown as RTCRtpTransceiver;
    this.transceivers.push(transceiver);

    return sender;
  }

  transceiverCalls: Array<{ trackOrKind: MediaStreamTrack | string; init: RTCRtpTransceiverInit | undefined }> = [];

  addTransceiver(trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit): RTCRtpTransceiver {
    this.transceiverCalls.push({ trackOrKind, init });
    const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
    return this.transceivers.find((t) => t.sender === sender)!;
  }

  removeTrack(sender: RTCRtpSender): void {
    const idx = this.senders.indexOf(sender);
    if (idx !== -1) this.senders.splice(idx, 1);
  }

  getTransceivers(): RTCRtpTransceiver[] {
    return this.transceivers;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

describe("Mesh and PeerLink", () => {
  let callbacks: MeshCallbacks;
  let sentSignals: Array<{ to: string; data: SignalData }>;
  const defaultOptions: MeshOptions = {
    iceServers: [{ urls: "stun:stun.example.com" }],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }),
    };

    sentSignals = [];
    callbacks = {
      onRemoteStream: vi.fn(),
      onRemoteStreamGone: vi.fn(),
      onConnectionState: vi.fn(),
    };
  });

  it("lets the initiator open the control channel, by id order only when both share", () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);

    // The initiator opens it whatever its politeness (alice < bob: alice is polite).
    mesh.addPeer("bob");
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    expect(pc1.dataChannels.map((c) => c.label)).toEqual(["control"]);

    // Both sharing, so both may be initiating: only the impolite (larger id) side opens it.
    mesh.addMember("carol", true);
    mesh.addPeer("carol");
    expect(FakeRTCPeerConnection.instances[1]!.dataChannels).toHaveLength(0);
    mesh.addMember("aaron", true);
    mesh.addPeer("aaron");
    expect(FakeRTCPeerConnection.instances[2]!.dataChannels).toHaveLength(1);

    // The answering side never opens one.
    mesh.addPeer("zed", true);
    expect(FakeRTCPeerConnection.instances[3]!.dataChannels).toHaveLength(0);
  });

  it("negotiates offers and answers between peers", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addMember("bob", true);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    // negotiationneeded trigger
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(sentSignals.some((s) => s.to === "bob" && s.data.k === "offer")).toBe(true);

    // handle remote offer
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n" });
    expect(sentSignals.some((s) => s.to === "bob" && s.data.k === "answer")).toBe(true);

    // handle remote answer
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/SAVPF 111\r\n" });
    expect(pc.remoteDescription?.type).toBe("answer");

    // handle ICE candidate
    await mesh.handleSignal("bob", {
      k: "ice",
      candidate: { candidate: "candidate:1 1 udp 1 127.0.0.1 1234 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    });
    expect(pc.addedCandidates.length).toBe(1);
  });

  it("handles track events and connection state changes", () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    // Connection state
    pc.connectionState = "connected";
    pc.onconnectionstatechange?.();
    expect(callbacks.onConnectionState).toHaveBeenCalledWith("bob", "connected");

    // Remote track
    let endedHandler: (() => void) | undefined;
    const mockTrack = {
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (ev === "ended") endedHandler = fn;
      }),
    } as unknown as MediaStreamTrack;
    const mockStream = { getTracks: () => [mockTrack] } as unknown as MediaStream;
    pc.ontrack?.({
      track: mockTrack,
      streams: [mockStream],
      receiver: {} as unknown as RTCRtpReceiver,
    } as unknown as RTCTrackEvent);
    expect(callbacks.onRemoteStream).toHaveBeenCalledWith("bob", mockStream);

    // Track ended
    endedHandler?.();
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledWith("bob");
  });

  it("attaches and detaches screen capture to peers", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    const videoTrack = { kind: "video" } as unknown as MediaStreamTrack;
    const audioTrack = { kind: "audio" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [videoTrack, audioTrack] } as unknown as MediaStream,
      video: videoTrack,
      audio: audioTrack,
    };

    await mesh.setCapture(capture);
    expect(pc.senders.length).toBe(2);
    expect(pc.senders[0]?.track).toBe(videoTrack);
    expect(pc.senders[1]?.track).toBe(audioTrack);

    await mesh.setCapture(null);
    expect(pc.senders.length).toBe(2);
    expect(pc.senders[0]?.track).toBeNull();
    expect(pc.senders[1]?.track).toBeNull();
  });

  it("opens a silent audio sender and swaps audio in without renegotiating", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    const videoTrack = { kind: "video" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [videoTrack] } as unknown as MediaStream,
      video: videoTrack,
      audio: null,
    };
    await mesh.setCapture(capture);
    // Video plus an audio sender with nothing on it yet.
    expect(pc.senders.length).toBe(2);
    expect(pc.senders[1]!.track).toBeNull();

    const gameAudio = { kind: "audio" } as unknown as MediaStreamTrack;
    await mesh.setAudioTrack(gameAudio);
    expect(pc.senders.length).toBe(2);
    expect(pc.senders[1]!.track).toBe(gameAudio);
    // A peer joining later must get the current source, not the original silence.
    expect(capture.audio).toBe(gameAudio);

    mesh.addPeer("carol");
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    const late = FakeRTCPeerConnection.instances[1]!;
    expect(late.senders.some((s) => s.track === gameAudio)).toBe(true);

    await mesh.setAudioTrack(null);
    expect(pc.senders[1]!.track).toBeNull();
  });

  it("swaps the video for every peer without renegotiating, and for late joiners", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    mesh.addPeer("carol");
    const [bob, carol] = FakeRTCPeerConnection.instances;

    const lobby = { kind: "video" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [lobby] } as unknown as MediaStream,
      video: lobby,
      audio: null,
    };
    await mesh.setCapture(capture);
    const bobVideo = bob!.senders[0]!;
    expect(bobVideo.track).toBe(lobby);

    const game = { kind: "video" } as unknown as MediaStreamTrack;
    await mesh.setVideoTrack(game);
    expect(capture.video).toBe(game);
    for (const pc of [bob!, carol!]) {
      expect(pc.senders).toHaveLength(2);
      expect(pc.senders[0]!.track).toBe(game);
    }
    // The same sender, so encoder settings carry over.
    expect(bob!.senders[0]).toBe(bobVideo);

    mesh.addPeer("dave");
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeRTCPeerConnection.instances[2]!.senders[0]!.track).toBe(game);
  });

  it("survives a swap racing a peer who just joined, and sends that peer the new window", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    const lobby = { kind: "video" } as unknown as MediaStreamTrack;
    await mesh.setCapture({ stream: { getTracks: () => [lobby] } as unknown as MediaStream, video: lobby, audio: null });
    // The new link attaches the capture asynchronously; the swap lands first.
    mesh.addPeer("dave");
    const game = { kind: "video" } as unknown as MediaStreamTrack;
    await expect(mesh.setVideoTrack(game)).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeRTCPeerConnection.instances[0]!.senders[0]!.track).toBe(game);
  });

  it("ignores a video swap when not sharing", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    await mesh.setVideoTrack({ kind: "video" } as unknown as MediaStreamTrack);
    expect(FakeRTCPeerConnection.instances[0]!.senders).toHaveLength(0);
  });

  it("sends and handles view control messages via data channel", () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("aaron"); // alice is impolite, creates channel
    const pc = FakeRTCPeerConnection.instances[0]!;
    const ch = pc.dataChannels[0]!;

    mesh.setViewing("aaron", false);
    expect(ch.sent).toContain(JSON.stringify({ c: "view", want: false }));

    // Far end sends view request
    ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
    expect(mesh.getConnection("aaron")).toBeDefined();
  });

  it("re-applies quality presets to all peers and preserves send-side pause state", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    mesh.addPeer("aaron"); // impolite: has control data channel

    // setPreset before sharing (when videoSender is null) is a safe no-op
    const preset30 = { label: "720p30", width: 1280, height: 720, frameRate: 30, maxBitrate: 4_000_000 };
    await mesh.setPreset(preset30);
    expect(FakeRTCPeerConnection.instances[0]!.senders).toHaveLength(0);

    const videoTrack = { kind: "video" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [videoTrack] } as unknown as MediaStream,
      video: videoTrack,
      audio: null,
    };
    await mesh.setCapture(capture);

    const bobSender = FakeRTCPeerConnection.instances[0]!.senders[0]!;
    const aaronPc = FakeRTCPeerConnection.instances[1]!;
    const aaronSender = aaronPc.senders[0]!;
    expect(bobSender.getParameters().encodings?.[0]?.maxBitrate).toBe(4_000_000);
    expect(bobSender.getParameters().encodings?.[0]?.maxFramerate).toBe(30);

    // Pause aaron via control channel, keep bob active
    aaronPc.dataChannels[0]!.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(aaronSender.getParameters().encodings?.[0]?.active).toBe(false);

    const newPreset = { label: "1080p60", width: 1920, height: 1080, frameRate: 60, maxBitrate: 8_000_000 };
    await mesh.setPreset(newPreset);
    expect(mesh.peers()).toEqual(["bob", "aaron"]);
    expect(bobSender.getParameters().encodings?.[0]?.maxBitrate).toBe(8_000_000);
    expect(bobSender.getParameters().encodings?.[0]?.maxFramerate).toBe(60);
    expect(bobSender.getParameters().encodings?.[0]?.active).toBe(true);
    expect(bobSender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");
    expect(aaronSender.getParameters().encodings?.[0]?.maxBitrate).toBe(8_000_000);
    expect(aaronSender.getParameters().encodings?.[0]?.maxFramerate).toBe(60);
    expect(aaronSender.getParameters().encodings?.[0]?.active).toBe(false);
    expect(aaronSender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");

    await mesh.setDegradation("framerate");
    expect(bobSender.getParameters().degradationPreference).toBe("maintain-framerate");
    expect(bobSender.getParameters().encodings?.[0]?.active).toBe(true);
    expect(aaronSender.getParameters().degradationPreference).toBe("maintain-framerate");
    expect(aaronSender.getParameters().encodings?.[0]?.active).toBe(false);

    // Late-joining viewer while framerate mode is active receives maintain-framerate on attachCapture
    mesh.addMember("charlie", false);
    await new Promise((r) => setTimeout(r, 0));
    const charlieSender = FakeRTCPeerConnection.instances[2]!.senders[0]!;
    expect(charlieSender.getParameters().degradationPreference).toBe("maintain-framerate");

    await mesh.setDegradation("clarity");
    expect(bobSender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");
    expect(aaronSender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");
    expect(charlieSender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");

    // Starting capture when MeshOptions already specifies degradation: "framerate"
    const framerateMesh = new Mesh(
      "alice",
      { ...defaultOptions, degradation: "framerate" },
      (to, data) => sentSignals.push({ to, data }),
      callbacks,
    );
    framerateMesh.addMember("dave", false);
    await framerateMesh.setCapture(capture);
    const daveSender = FakeRTCPeerConnection.instances[3]!.senders[0]!;
    expect(daveSender.getParameters().degradationPreference).toBe("maintain-framerate");
  });

  it("handles offer collisions on impolite peer by ignoring colliding offer", async () => {
    // alice > aaron: alice is impolite (!polite)
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addMember("aaron", true);
    mesh.addPeer("aaron");
    const pc = FakeRTCPeerConnection.instances[0]!;

    // Simulate signaling state not stable (makingOffer or in-flight)
    pc.signalingState = "have-local-offer";
    await mesh.handleSignal("aaron", { k: "offer", sdp: "v=0\r\n" });

    // Should ignore offer and not send an answer
    expect(sentSignals.some((s) => s.to === "aaron" && s.data.k === "answer")).toBe(false);
  });

  it("handles errors gracefully in addIce and setDescription", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addMember("bob", true);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    pc.addIceCandidate = vi.fn().mockRejectedValue(new Error("invalid candidate"));
    await expect(
      mesh.handleSignal("bob", {
        k: "ice",
        candidate: { candidate: "bad", sdpMid: null, sdpMLineIndex: null },
      }),
    ).resolves.not.toThrow();

    pc.setRemoteDescription = vi.fn().mockRejectedValue(new Error("bad sdp"));
    await expect(
      mesh.handleSignal("bob", { k: "offer", sdp: "bad sdp" }),
    ).resolves.not.toThrow();
  });

  it("toggles sender active when view message is received over control channel", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("aaron");
    const pc = FakeRTCPeerConnection.instances[0]!;
    const ch = pc.dataChannels[0]!;

    const videoTrack = { kind: "video" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [videoTrack] } as unknown as MediaStream,
      video: videoTrack,
      audio: null,
    };
    await mesh.setCapture(capture);

    // Far end says they are NOT viewing tile
    ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    await Promise.resolve();
    await Promise.resolve();
    const sender = pc.senders[0]!;
    expect(sender.getParameters().encodings?.[0]?.active).toBe(false);

    // Far end says they are viewing tile again
    ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
    await new Promise((r) => setTimeout(r, 0));
    expect(sender.getParameters().encodings?.[0]?.active).toBe(true);

    // Ignores malformed messages
    ch.onmessage?.({ data: "not json" });
  });

  it("manages peer lifecycle and closes all connections cleanly", () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    mesh.addPeer("charlie");
    mesh.addPeer("aaron"); // impolite: has control data channel
    expect(mesh.peers()).toEqual(["bob", "charlie", "aaron"]);

    mesh.removePeer("bob");
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledWith("bob");
    expect(mesh.peers()).toEqual(["charlie", "aaron"]);

    mesh.close();
    expect(mesh.peers().length).toBe(0);
  });

  it("handles errors gracefully in flushViewRequest and setSenderActive", async () => {
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("aaron");
    const pc = FakeRTCPeerConnection.instances[0]!;
    const ch = pc.dataChannels[0]!;

    // Throw on ch.send
    ch.send = vi.fn().mockImplementation(() => {
      throw new Error("send failure");
    });
    mesh.setViewing("aaron", false);

    const videoTrack = { kind: "video" } as unknown as MediaStreamTrack;
    const capture: CaptureResult = {
      stream: { getTracks: () => [videoTrack] } as unknown as MediaStream,
      video: videoTrack,
      audio: null,
    };
    await mesh.setCapture(capture);

    // Throw on setParameters
    const sender = pc.senders[0]!;
    sender.setParameters = vi.fn().mockRejectedValue(new Error("setParameters failure"));
    expect(ch.send).toHaveBeenCalled();
    ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
  });

  it("binds control channel received via ondatachannel and handles negotiation failures", async () => {
    // alice < bob -> alice is polite, expects remote control channel via ondatachannel
    const mesh = new Mesh("alice", defaultOptions, (to, data) => sentSignals.push({ to, data }), callbacks);
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;

    // Non-control channel should be ignored
    pc.ondatachannel?.({ channel: new FakeDataChannel("unrelated") });

    // Control channel should be bound
    const remoteControl = new FakeDataChannel("control");
    pc.ondatachannel?.({ channel: remoteControl });

    // Negotiation failure handling
    pc.createOffer = vi.fn().mockRejectedValue(new Error("offer creation failed"));
    expect(pc.dataChannels).toBeDefined();
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe("channel hardening", () => {
  let sent: SignalData[];
  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    sent = [];
  });

  it("closes data channels other than the control channel", () => {
    const opts: MeshOptions = {
      iceServers: [{ urls: "stun:stun.example.com" }],
      preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
      codec: "h264",
      jitterBufferTargetMs: 0,
    };
    const mesh = new Mesh("alice", opts, (_to, data) => sent.push(data), {
      onRemoteStream: vi.fn(),
      onRemoteStreamGone: vi.fn(),
      onConnectionState: vi.fn(),
    });
    mesh.addPeer("bob");
    const pc = FakeRTCPeerConnection.instances[0]!;
    const stray = new FakeDataChannel("exfil");
    pc.ondatachannel?.({ channel: stray });
    expect(stray.readyState).toBe("closed");
  });
});

describe("parseControlMessage", () => {
  it("accepts a well-formed view message", () => {
    expect(parseControlMessage('{"c":"view","want":false}')).toEqual({ c: "view", want: false });
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["a non-boolean want", '{"c":"view","want":"x"}'],
    ["an unknown type", '{"c":"other","want":true}'],
    ["invalid JSON", "not json"],
    ["an oversized payload", JSON.stringify({ c: "view", want: true, pad: "x".repeat(10_000) })],
  ])("rejects %s", (_name, raw) => {
    expect(parseControlMessage(raw)).toBeNull();
  });

  it("rejects binary payloads", () => {
    expect(parseControlMessage(new ArrayBuffer(8))).toBeNull();
  });
});

describe("Mesh connects only where someone is sharing", () => {
  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }),
    };
  });

  const opts: MeshOptions = {
    iceServers: [],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };
  const cb = (): MeshCallbacks => ({ onRemoteStream: vi.fn(), onRemoteStreamGone: vi.fn(), onConnectionState: vi.fn() });
  const capture = (): CaptureResult => {
    const video = { kind: "video" } as unknown as MediaStreamTrack;
    return { stream: { getTracks: () => [video] } as unknown as MediaStream, video, audio: null };
  };

  it("creates no connection to members who are not sharing", () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    mesh.addMember("carol", false);
    expect(mesh.peers()).toEqual([]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
  });

  it("leaves connecting to the sharer, and drops the link when they stop", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", true);
    mesh.addMember("carol", false);
    // The sharer offers; a viewer starting its own link as well is what caused glare.
    expect(mesh.peers()).toEqual([]);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    expect(mesh.peers()).toEqual(["bob"]);
    // The answering side never opens the control channel; the sharer did.
    expect(FakeRTCPeerConnection.instances[0]?.dataChannels).toHaveLength(0);

    mesh.setMemberSharing("bob", false);
    expect(mesh.peers()).toEqual([]);
    expect(FakeRTCPeerConnection.instances[0]?.closed).toBe(true);
  });

  it("connects to everyone while we share, and back to sharers only afterwards", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    mesh.addMember("carol", true);
    await mesh.handleSignal("carol", { k: "offer", sdp: "v=0\r\n" });
    expect(mesh.peers()).toEqual(["carol"]);

    await mesh.setCapture(capture());
    expect(mesh.peers().sort()).toEqual(["bob", "carol"]);
    // Every link carries exactly one video and one audio sender: no double attach.
    for (const pc of FakeRTCPeerConnection.instances) expect(pc.senders).toHaveLength(2);

    // A member joining mid-share is connected at once.
    mesh.addMember("dave", false);
    expect(mesh.peers()).toContain("dave");

    await mesh.setCapture(null);
    expect(mesh.peers()).toEqual(["carol"]);
  });

  it("ignores an offer from someone who is not sharing", async () => {
    // The server refuses these too; a viewer must never be able to make another
    // viewer connect to it and reveal their address.
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    expect(mesh.peers()).toEqual([]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
  });

  it("does not bring a closed link back for a late candidate or answer", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    await mesh.setCapture(capture());
    await mesh.setCapture(null);
    expect(mesh.peers()).toEqual([]);
    await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 } });
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });
    expect(mesh.peers()).toEqual([]);
  });

  it("keeps the link to a sharer when we stop sharing ourselves", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    await mesh.setCapture(capture());
    await mesh.setCapture(null);
    expect(mesh.peers()).toEqual(["bob"]);
    expect(FakeRTCPeerConnection.instances[0]?.closed).toBe(false);
  });

  it("removes a member's link when they leave", () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", true);
    mesh.removeMember("bob");
    expect(mesh.peers()).toEqual([]);
  });
});

describe("negotiation recovery", () => {
  const opts: MeshOptions = {
    iceServers: [],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };
  const cb = (): MeshCallbacks => ({ onRemoteStream: vi.fn(), onRemoteStreamGone: vi.fn(), onConnectionState: vi.fn() });
  const capture = (): CaptureResult => {
    const video = { kind: "video" } as unknown as MediaStreamTrack;
    return { stream: { getTracks: () => [video] } as unknown as MediaStream, video, audio: null };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }),
    };
  });

  it("offers again after losing a glare as the polite side", async () => {
    // "me" < "zed", so we are polite: their offer wins and ours is rolled back. What
    // ours carried still has to be offered, or our video to them never arrives.
    const sent: SignalData[] = [];
    const mesh = new Mesh("me", opts, (_to, d) => sent.push(d), cb());
    mesh.addMember("zed", true);
    await mesh.setCapture(capture());
    const pc = FakeRTCPeerConnection.instances[0]!;
    pc.signalingState = "have-local-offer"; // our offer is out
    await mesh.handleSignal("zed", { k: "offer", sdp: "v=0\r\n" });
    await flush();
    const kinds = sent.map((d) => d.k);
    expect(kinds).toContain("answer");
    expect(kinds.lastIndexOf("offer")).toBeGreaterThan(kinds.indexOf("answer"));
  });

  it("restarts ICE from the sharing side when a link fails, and only there", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    await mesh.setCapture(capture());
    const sharerPc = FakeRTCPeerConnection.instances[0]!;
    sharerPc.connectionState = "failed";
    sharerPc.onconnectionstatechange?.();
    expect(sharerPc.restartIceCalls).toBe(1);

    const viewer = new Mesh("v", opts, () => {}, cb());
    viewer.addMember("s", true);
    await viewer.handleSignal("s", { k: "offer", sdp: "v=0\r\n" });
    const viewerPc = FakeRTCPeerConnection.instances[1]!;
    viewerPc.connectionState = "failed";
    viewerPc.onconnectionstatechange?.();
    expect(viewerPc.restartIceCalls).toBe(0);
  });

  it("does not tear down remote stream when an audio track ends, only when video ends", async () => {
    const callbacks = cb();
    const mesh = new Mesh("me", opts, () => {}, callbacks);
    mesh.addMember("streamer", true);
    await mesh.handleSignal("streamer", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    const audioListeners: Record<string, () => void> = {};
    const audioTrack = {
      kind: "audio",
      addEventListener: (ev: string, fn: () => void) => { audioListeners[ev] = fn; },
    } as unknown as MediaStreamTrack;

    const videoListeners: Record<string, () => void> = {};
    const videoTrack = {
      kind: "video",
      addEventListener: (ev: string, fn: () => void) => { videoListeners[ev] = fn; },
    } as unknown as MediaStreamTrack;

    const fakeStream = {
      id: "remote-stream",
      getTracks: () => [audioTrack, videoTrack],
    } as unknown as MediaStream;

    // Simulate video track arrival
    pc.ontrack?.({
      track: videoTrack,
      receiver: {} as unknown as RTCRtpReceiver,
      streams: [fakeStream],
    } as unknown as RTCTrackEvent);
    expect(callbacks.onRemoteStream).toHaveBeenCalledWith("streamer", fakeStream);

    // Simulate audio track arrival on same stream
    pc.ontrack?.({
      track: audioTrack,
      receiver: {} as unknown as RTCRtpReceiver,
      streams: [fakeStream],
    } as unknown as RTCTrackEvent);

    // Audio track ends -> onRemoteStreamGone should NOT be called
    audioListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).not.toHaveBeenCalled();

    // Video track ends -> onRemoteStreamGone IS called
    videoListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledWith("streamer");
  });

  it("applies jitterBufferTargetMs on incoming track receivers", async () => {
    const mesh = new Mesh("me", { ...opts, jitterBufferTargetMs: 150 }, () => {}, cb());
    mesh.addMember("streamer", false);
    await mesh.setCapture(capture());
    const pc = FakeRTCPeerConnection.instances[0]!;
    const receiver = {
      jitterBufferTarget: null,
      playoutDelayHint: null,
    } as unknown as RTCRtpReceiver;

    const fakeTrack = { kind: "video", addEventListener: () => {} } as unknown as MediaStreamTrack;
    pc.ontrack?.({
      track: fakeTrack,
      receiver,
      streams: [{ id: 'mock-stream' } as unknown as MediaStream],
    } as unknown as RTCTrackEvent);

    const r = receiver as unknown as { jitterBufferTarget: number; playoutDelayHint: number };
    expect(r.jitterBufferTarget).toBe(150);
    expect(r.playoutDelayHint).toBe(0.15);
  });

  it("ignores setMemberSharing and handleSignal for unknown non-members", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", opts, (to, data) => signals.push({ to, data }), cb());
    mesh.setMemberSharing("ghost", true);
    expect(mesh.memberIds()).toEqual([]);
    await mesh.handleSignal("ghost", { k: "offer", sdp: "v=0\r\n" });
    expect(mesh.peers()).toEqual([]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    await mesh.setCapture(capture());
    mesh.setMemberSharing("ghost", false);
    expect(mesh.memberIds()).toEqual([]);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    await mesh.setCapture(null);
  });

  it("exposes memberIds matching room membership even without P2P links", () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    mesh.addMember("carol", false);
    expect(mesh.peers()).toEqual([]);
    expect(mesh.memberIds()).toEqual(["bob", "carol"]);
    mesh.removeMember("bob");
    expect(mesh.memberIds()).toEqual(["carol"]);
  });

  it("retries offer on glare during createOffer when member exists", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("alice", opts, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.setCapture(capture());
    const [pc] = FakeRTCPeerConnection.instances;
    if (!pc) throw new Error("Expected peer connection");
    pc.onicecandidate?.({
      candidate: { candidate: "cand1", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "u1" } as RTCIceCandidate,
    });
    expect(signals.some((s) => s.data.k === "ice")).toBe(true);

    // Glare during createOffer where remote offer arrived & settled while createOffer was pending
    let resolveOffer!: (d: RTCSessionDescriptionInit) => void;
    let firstOffer = true;
    pc.createOffer = (): Promise<RTCSessionDescriptionInit> => {
      if (firstOffer) {
        firstOffer = false;
        return new Promise<RTCSessionDescriptionInit>((r) => {
          resolveOffer = r;
        });
      }
      return Promise.resolve({ type: "offer", sdp: "v=0\r\n" });
    };
    pc.onnegotiationneeded?.();
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    pc.signalingState = "stable";
    resolveOffer({ type: "offer", sdp: "v=0\r\n" });
    await new Promise((r) => setTimeout(r, 10));
  });

  it("exposes hasConnectedLink based on connectionState", async () => {
    const mesh = new Mesh("me", opts, () => {}, cb());
    mesh.addMember("bob", false);
    await mesh.setCapture(capture());
    const [pc] = FakeRTCPeerConnection.instances;
    if (!pc) throw new Error("Expected peer connection");

    expect(mesh.hasConnectedLink("bob")).toBe(false);
    pc.connectionState = "connecting";
    expect(mesh.hasConnectedLink("bob")).toBe(true);
    pc.connectionState = "connected";
    expect(mesh.hasConnectedLink("bob")).toBe(true);
    pc.connectionState = "disconnected";
    expect(mesh.hasConnectedLink("bob")).toBe(false);
  });

  it("supports live setCodec renegotiation and isPeerViewing inspection", async () => {
    const signals: Array<{ to: string; data: unknown }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", false);
    expect(mesh.isPeerViewing("bob")).toBe(false);

    await mesh.setCapture(capture());
    expect(mesh.isPeerViewing("bob")).toBe(true);

    const [pc] = FakeRTCPeerConnection.instances;
    const ch = pc?.dataChannels[0];
    if (!pc || !ch) throw new Error("Expected peer connection and data channel");
    ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    expect(mesh.isPeerViewing("bob")).toBe(false);

    // Trigger and answer initial offer so signalingState is stable before live codec change
    pc.onnegotiationneeded?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pc.signalingState).toBe("have-local-offer");
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });

    // Live codec change updates preference and triggers renegotiation offer
    signals.length = 0;
    mesh.setCodec("av1");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals.some((sig) => (sig.data as { k?: string }).k === "offer")).toBe(true);
  });

  it("flushes a queued setCodec renegotiation offer after an in-flight offer receives its answer", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", false);
    await mesh.setCapture(capture());

    const [pc] = FakeRTCPeerConnection.instances;
    if (!pc) throw new Error("Expected peer connection");
    // Trigger initial offer so signalingState becomes "have-local-offer"
    pc.onnegotiationneeded?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pc.signalingState).toBe("have-local-offer");
    signals.length = 0;

    // Change codec while the local offer is still awaiting an answer
    mesh.setCodec("av1");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals.length).toBe(0);

    // Once the remote answer arrives and signaling returns to "stable", the queued offer is flushed
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signals.some((sig) => sig.data.k === "offer")).toBe(true);
  });

  it("defers onnegotiationneeded during attachCapture until codec preference and sender parameters are applied", async () => {
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({
        codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/AV1" }],
      }),
    };

    const events: string[] = [];
    const signals: Array<{ to: string; data: SignalData }> = [];

    const addTransceiverSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "addTransceiver")
      .mockImplementation(function (
        this: FakeRTCPeerConnection,
        trackOrKind: MediaStreamTrack | string,
      ): RTCRtpTransceiver {
        const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
        const tx = this.transceivers.find((t) => t.sender === sender)!;
        const isVideo = typeof trackOrKind !== "string";
        tx.setCodecPreferences = vi.fn((codecs: readonly RTCRtpCodec[]) => {
          events.push(`setCodecPreferences:${codecs[0]?.mimeType ?? "none"}`);
        });
        const origSetParams = tx.sender.setParameters.bind(tx.sender);
        tx.sender.setParameters = async (p: RTCRtpSendParameters) => {
          await new Promise((r) => setTimeout(r, 5));
          events.push(`setParameters:${isVideo ? "video" : "audio"}`);
          return origSetParams(p);
        };
        // Simulate Chrome firing onnegotiationneeded on the microtask queue right after addTransceiver
        queueMicrotask(() => this.onnegotiationneeded?.());
        return tx;
      });

    const createOfferSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "createOffer")
      .mockImplementation(async () => {
        events.push("createOffer");
        return {
          type: "offer",
          sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n",
        };
      });

    try {
      const mesh = new Mesh(
        "me",
        { ...opts, codec: "av1" },
        (to, data) => signals.push({ to, data }),
        cb(),
      );
      mesh.addMember("bob", false);
      await mesh.setCapture(capture());
      await new Promise((r) => setTimeout(r, 10));

      expect(events[0]).toBe("setCodecPreferences:video/AV1");
      const offerIdx = events.indexOf("createOffer");
      expect(offerIdx).toBeGreaterThan(events.indexOf("setCodecPreferences:video/AV1"));
      expect(offerIdx).toBeGreaterThan(events.indexOf("setParameters:video"));
      expect(offerIdx).toBeGreaterThan(events.indexOf("setParameters:audio"));
      expect(signals.some((s) => s.data.k === "offer")).toBe(true);
    } finally {
      addTransceiverSpy.mockRestore();
      createOfferSpy.mockRestore();
    }
  });

  it("munges x-google-start-bitrate into outgoing offers, outgoing answers, and incoming remote descriptions", async () => {
    const videoSdp = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "a=rtpmap:111 opus/48000/2",
      "m=video 9 UDP/TLS/RTP/SAVPF 45",
      "a=rtpmap:45 AV1/90000",
      "a=fmtp:45 level-idx=5;profile=0;tier=0",
      "",
    ].join("\r\n");

    const createOfferSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "createOffer")
      .mockResolvedValue({ type: "offer", sdp: videoSdp });
    const createAnswerSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "createAnswer")
      .mockResolvedValue({ type: "answer", sdp: videoSdp });

    try {
      const signals: Array<{ to: string; data: SignalData }> = [];
      const mesh = new Mesh("me", { ...opts, codec: "av1" }, (to, data) => signals.push({ to, data }), cb());
      mesh.addMember("bob", true);
      await mesh.setCapture(capture());

      const [pc] = FakeRTCPeerConnection.instances;
      if (!pc) throw new Error("Expected peer connection");

      // Outgoing offer
      pc.onnegotiationneeded?.();
      await new Promise((r) => setTimeout(r, 10));
      const offerSig = signals.find((s) => s.data.k === "offer");
      expect(offerSig?.data.k).toBe("offer");
      if (offerSig?.data.k === "offer") {
        expect(offerSig.data.sdp).toContain("x-google-start-bitrate=6000");
      }

      // Incoming remote answer
      await mesh.handleSignal("bob", { k: "answer", sdp: videoSdp });
      expect(pc.remoteDescription?.sdp).toContain("x-google-start-bitrate=6000");

      // Incoming remote offer + outgoing answer
      signals.length = 0;
      await mesh.handleSignal("bob", { k: "offer", sdp: videoSdp });
      expect(pc.remoteDescription?.sdp).toContain("x-google-start-bitrate=6000");
      const answerSig = signals.find((s) => s.data.k === "answer");
      expect(answerSig?.data.k).toBe("answer");
      if (answerSig?.data.k === "answer") {
        expect(answerSig.data.sdp).toContain("x-google-start-bitrate=6000");
      }
    } finally {
      createOfferSpy.mockRestore();
      createAnswerSpy.mockRestore();
    }
  });

  it("suppresses setParameters rejections when link closes during attachCapture, while rethrowing errors on open links", async () => {
    let shouldCloseDuringSetParams = true;

    const addTransceiverSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "addTransceiver")
      .mockImplementation(function (
        this: FakeRTCPeerConnection,
        trackOrKind: MediaStreamTrack | string,
      ): RTCRtpTransceiver {
        const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
        const tx = this.transceivers.find((t) => t.sender === sender)!;
        tx.sender.setParameters = async () => {
          await Promise.resolve();
          if (shouldCloseDuringSetParams) {
            this.signalingState = "closed";
          }
          throw new Error("InvalidStateError: PeerConnection is closed");
        };
        return tx;
      });

    try {
      const mesh = new Mesh("me", opts, () => {}, cb());
      mesh.addMember("bob", false);

      // Case 1: link closes while setParameters is pending -> rejection is suppressed
      await expect(mesh.setCapture(capture())).resolves.toBeUndefined();

      // Case 2: link stays open and setParameters rejects -> rejection is propagated
      await mesh.setCapture(null);
      shouldCloseDuringSetParams = false;
      mesh.removeMember("bob");
      mesh.addMember("bob", false);
      await expect(mesh.setCapture(capture())).rejects.toThrow("InvalidStateError");
    } finally {
      addTransceiverSpy.mockRestore();
    }
  });

  it("rate-limits inbound DataChannel view control messages per peer to drop high-frequency floods", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const mesh = new Mesh("me", opts, () => {}, cb());
      mesh.addMember("bob", false);
      mesh.addMember("carol", false);
      await mesh.setCapture(capture());

      const bobPc = FakeRTCPeerConnection.instances[0]!;
      const carolPc = FakeRTCPeerConnection.instances[1]!;
      const bobCh = bobPc.dataChannels[0]!;
      const carolCh = carolPc.dataChannels[0]!;
      const bobSetParamsSpy = vi.spyOn(bobPc.senders[0]!, "setParameters");

      // Send 20 alternating messages (budget = 20 per 1000ms window): last is i=19 -> want=true
      for (let i = 0; i < 20; i++) {
        bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: i % 2 === 1 }) });
      }
      await Promise.resolve();
      expect(mesh.isPeerViewing("bob")).toBe(true);
      const callsAtLimit = bobSetParamsSpy.mock.calls.length;
      expect(callsAtLimit).toBeGreaterThan(0);

      // Flood 50 more messages within the same window: all dropped, state & setParameters unchanged
      for (let i = 0; i < 50; i++) {
        bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      }
      await Promise.resolve();
      expect(mesh.isPeerViewing("bob")).toBe(true);
      expect(bobSetParamsSpy).toHaveBeenCalledTimes(callsAtLimit);

      // Rate limit is per-peer: carol is unaffected by bob's flood
      carolCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      await Promise.resolve();
      expect(mesh.isPeerViewing("carol")).toBe(false);

      // Once the 1s window elapses, bob's budget resets and view toggles work again
      vi.advanceTimersByTime(1_000);
      bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      await Promise.resolve();
      await Promise.resolve();
      expect(mesh.isPeerViewing("bob")).toBe(false);
      expect(bobSetParamsSpy).toHaveBeenCalledTimes(callsAtLimit + 1);

      // Exhaust bob's new window, then simulate a backward wall-clock jump: window resets cleanly
      for (let i = 0; i < 25; i++) {
        bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      }
      bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      expect(mesh.isPeerViewing("bob")).toBe(false);

      vi.setSystemTime(Date.now() - 5_000);
      bobCh.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      await Promise.resolve();
      expect(mesh.isPeerViewing("bob")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tears down active loopback audio capture deterministically if leaveRoom races an in-flight startShare", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn() },
    });
    vi.stubGlobal("isSecureContext", true);
    const makeNode = () => ({ setAttribute: vi.fn(), append: vi.fn(), textContent: "" });
    vi.stubGlobal("document", {
      createElement: () => makeNode(),
      createElementNS: () => makeNode(),
      createTextNode: (t: string) => ({ textContent: t }),
    });

    const makeShareHarness = (optsArg: {
      startWindowAudio: () => Promise<boolean>;
      stopAudio: () => void;
      videoStop: () => void;
      pcmAudioStop: () => void;
      hangSetParameters?: boolean;
    }) => {
      const session = new SessionController({
        getLocalStorage: () => null,
        getSessionStorage: () => null,
        getLocks: () => null,
        runBackground: vi.fn(),
        onForgetHostUiChange: vi.fn(),
      });
      let activeMesh: Mesh | null = new Mesh("me", opts, () => {}, cb());
      activeMesh.addMember("bob", false);

      let restoreAddTx: (() => void) | null = null;
      if (optsArg.hangSetParameters) {
        const spy = vi
          .spyOn(FakeRTCPeerConnection.prototype, "addTransceiver")
          .mockImplementation(function (
            this: FakeRTCPeerConnection,
            trackOrKind: MediaStreamTrack | string,
          ): RTCRtpTransceiver {
            const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
            const tx = this.transceivers.find((t) => t.sender === sender)!;
            tx.sender.setParameters = () => new Promise<void>(() => {});
            return tx;
          });
        restoreAddTx = () => spy.mockRestore();
      }

      const videoTrack = {
        kind: "video",
        readyState: "live",
        stop: optsArg.videoStop,
        addEventListener: vi.fn(),
      } as unknown as MediaStreamTrack;
      const pcmAudioTrack = {
        kind: "audio",
        readyState: "live",
        enabled: true,
        stop: () => {
          optsArg.pcmAudioStop();
          optsArg.stopAudio();
        },
        addEventListener: vi.fn(),
      } as unknown as MediaStreamTrack;

      const captureController = createElectronCaptureController(
        {
          onFollowUpdate: () => () => {},
          stopFollow: vi.fn(),
          startWindowAudio: optsArg.startWindowAudio,
          startSystemAudio: vi.fn().mockResolvedValue(true),
          stopAudio: optsArg.stopAudio,
          onAudioPcm: () => () => {},
        },
        {
          onEnded: vi.fn(),
          onFollowState: vi.fn(),
          onVideoTrackSwapped: vi.fn().mockResolvedValue(undefined),
        },
        {
          captureScreen: async () => ({
            stream: { getTracks: () => [videoTrack] } as unknown as MediaStream,
            video: videoTrack,
            audio: null,
            surface: "window",
          }),
          captureSource: vi.fn(),
          makeStream: (tracks) => ({ getTracks: () => tracks }) as unknown as MediaStream,
          createPcmTrack: () => pcmAudioTrack,
        },
      );

      const share = new ShareLifecycle({
        ui: {
          muteAudioBtn: { hidden: true, setAttribute: vi.fn(), classList: { toggle: vi.fn() }, replaceChildren: vi.fn() },
        } as unknown as UiElements,
        session,
        invite: new InviteController({ onChange: vi.fn() }),
        tileCtrl: new TileController(),
        tileView: { renderSelfPreview: vi.fn() } as unknown as TileView,
        health: { clearOutbound: vi.fn() } as unknown as HealthPoller,
        captureController,
        getClient: () => null,
        getMesh: () => activeMesh,
        closeAllPopovers: vi.fn(),
        setStatus: vi.fn(),
        syncViewState: vi.fn(),
        renderRoster: vi.fn(),
        runBackground: vi.fn(),
      });

      const simulateLeaveRoom = (): void => {
        session.joinGeneration++;
        if (share.isPending && !share.capture) captureController.stop();
        activeMesh?.close();
        activeMesh = null;
      };

      return {
        share,
        simulateLeaveRoom,
        cleanup: () => {
          restoreAddTx?.();
        },
      };
    };

    try {
      // Case 1: leaveRoom races while startWindowAudio() is still in flight
      let resolveAudio!: (ok: boolean) => void;
      const stopAudio1 = vi.fn();
      const videoStop1 = vi.fn();
      const pcmAudioStop1 = vi.fn();
      const h1 = makeShareHarness({
        startWindowAudio: () =>
          new Promise<boolean>((r) => {
            resolveAudio = r;
          }),
        stopAudio: stopAudio1,
        videoStop: videoStop1,
        pcmAudioStop: pcmAudioStop1,
      });

      const start1 = h1.share.start();
      await Promise.resolve();
      await Promise.resolve();
      h1.simulateLeaveRoom();
      resolveAudio(true);
      await start1;

      expect(h1.share.capture).toBeNull();
      expect(videoStop1).toHaveBeenCalled();
      expect(stopAudio1).toHaveBeenCalled();
      h1.cleanup();

      // Case 2: leaveRoom races after capture + loopback audio are acquired while mesh.setCapture is hung
      const stopAudio2 = vi.fn();
      const videoStop2 = vi.fn();
      const pcmAudioStop2 = vi.fn();
      const h2 = makeShareHarness({
        startWindowAudio: async () => true,
        stopAudio: stopAudio2,
        videoStop: videoStop2,
        pcmAudioStop: pcmAudioStop2,
        hangSetParameters: true,
      });

      const start2 = h2.share.start();
      try {
        // Let acquireCapture resolve and enter hung mesh.setCapture(cap)
        await new Promise((r) => setTimeout(r, 0));
        expect(h2.share.capture).not.toBeNull();
        h2.simulateLeaveRoom();
        await start2;

        expect(h2.share.capture).toBeNull();
        expect(videoStop2).toHaveBeenCalled();
        expect(pcmAudioStop2).toHaveBeenCalled();
        expect(stopAudio2).toHaveBeenCalled();
      } finally {
        h2.cleanup();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores capture warnings from a previous room and clears capture warning on retry success", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: { getDisplayMedia: vi.fn() },
    });
    const makeNode = () => ({
      setAttribute: vi.fn(),
      append: vi.fn(),
    });
    vi.stubGlobal("document", {
      createElement: () => makeNode(),
      createElementNS: () => makeNode(),
      createTextNode: (t: string) => ({ textContent: t }),
    });
    const statusEl = { textContent: "" };
    const setStatus = vi.fn((text: string) => {
      statusEl.textContent = text;
    });
    let activeMesh: Mesh | null = {} as unknown as Mesh;
    (activeMesh as unknown as { setCapture: () => Promise<void> }).setCapture = async () => {};
    const session = new SessionController({
      getLocalStorage: () => null,
      getSessionStorage: () => null,
      getLocks: () => null,
      runBackground: vi.fn(),
      onForgetHostUiChange: vi.fn(),
    });
    session.lastJoinCode = "ABCD1234";
    let rejectFirst!: (err: unknown) => void;
    let mode: "reject-stale" | "reject-current" | "succeed" = "reject-stale";
    const share = new ShareLifecycle({
      ui: {
        status: statusEl,
        muteAudioBtn: { hidden: true, setAttribute: vi.fn(), classList: { toggle: vi.fn() }, replaceChildren: vi.fn() },
      } as unknown as UiElements,
      session,
      invite: new InviteController({ onChange: vi.fn() }),
      tileCtrl: new TileController(),
      tileView: { renderSelfPreview: vi.fn() } as unknown as TileView,
      health: { clearOutbound: vi.fn() } as unknown as HealthPoller,
      captureController: {
        kind: "electron",
        start: async () => {
          if (mode === "reject-stale") {
            return await new Promise((_, reject) => {
              rejectFirst = reject;
            });
          }
          if (mode === "reject-current") {
            throw new DOMException("cannot capture", "NotReadableError");
          }
          return {
            stream: { getTracks: () => [] } as unknown as MediaStream,
            video: { addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as MediaStreamTrack,
            audio: null,
          };
        },
        setPreset: vi.fn(),
        stop: vi.fn(),
      },
      getClient: () => null,
      getMesh: () => activeMesh,
      closeAllPopovers: vi.fn(),
      setStatus,
      syncViewState: vi.fn(),
      renderRoster: vi.fn(),
      runBackground: vi.fn(),
    });

    try {
      // 1. Stale room failure is ignored when joinGeneration changes before rejection
      const staleStart = share.start();
      await Promise.resolve();
      session.joinGeneration++;
      rejectFirst(new DOMException("cannot capture", "NotReadableError"));
      await staleStart;
      expect(setStatus).not.toHaveBeenCalled();

      // 2. Current room failure displays warning, and retry success clears it
      mode = "reject-current";
      await share.start();
      expect(setStatus).toHaveBeenCalledTimes(1);
      expect(statusEl.textContent).toContain("Couldn't capture that window");

      mode = "succeed";
      await share.start();
      expect(statusEl.textContent).toBe(session.connectedRoomStatusText("ABCD1234"));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("persistent sendonly transceivers", () => {
  const opts: MeshOptions = {
    iceServers: [],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };
  const cb = (): MeshCallbacks => ({
    onRemoteStream: vi.fn(),
    onRemoteStreamGone: vi.fn(),
    onConnectionState: vi.fn(),
  });
  const makeCapture = (withAudio: boolean): CaptureResult => {
    const video = { kind: "video" } as unknown as MediaStreamTrack;
    const audio = withAudio ? ({ kind: "audio" } as unknown as MediaStreamTrack) : null;
    return {
      stream: { getTracks: () => (audio ? [video, audio] : [video]) } as unknown as MediaStream,
      video,
      audio,
    };
  };

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }, { mimeType: "video/AV1" }] }),
    };
  });

  it("reuses persistent sendonly transceivers across share/unshare cycles without calling removeTrack or renegotiating", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const addTxSpy = vi.spyOn(pc, "addTransceiver");
    const removeTrackSpy = vi.spyOn(pc, "removeTrack");

    const c1 = makeCapture(true);
    await mesh.setCapture(c1);
    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(c1.video);
    expect(pc.senders[1]?.track).toBe(c1.audio);

    // Clear initial signals before testing cycle 2
    signals.length = 0;
    await mesh.setCapture(null);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(pc.closed).toBe(false);
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBeNull();
    expect(pc.senders[1]?.track).toBeNull();

    // After stopping share on a mutual link, failed connection must NOT restartIce and reapplyEncoding is a no-op
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(0);
    await mesh.setPreset({ label: "1080p60", width: 1920, height: 1080, frameRate: 60, maxBitrate: 8_000_000 });
    expect(pc.senders[0]?.getParameters().encodings?.[0]?.maxBitrate).toBe(6_000_000);

    // Cycle 2: video+audio -> video-only clears audio track to null without adding transceivers or sending offers
    pc.connectionState = "connected";
    const c2 = makeCapture(false);
    await mesh.setCapture(c2);
    await new Promise((r) => setTimeout(r, 10));
    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(c2.video);
    expect(pc.senders[1]?.track).toBeNull();
    expect(pc.senders[0]?.getParameters().encodings?.[0]?.maxBitrate).toBe(8_000_000);
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    // Once active again, failed connection DOES restartIce
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(1);
  });

  it("defers codec renegotiation while idle and renegotiates when resuming with a different codec", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    await mesh.setCapture(makeCapture(false));
    const setCodecSpy = vi.spyOn(pc.transceivers[0]!, "setCodecPreferences");
    setCodecSpy.mockClear();
    await mesh.setCapture(null);
    signals.length = 0;

    // Changing codec while not sharing must not trigger a spurious offer
    mesh.setCodec("av1");
    await new Promise((r) => setTimeout(r, 10));
    expect(setCodecSpy).not.toHaveBeenCalled();
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    // Resuming capture detects codec drift, updates preferences, and sends a renegotiation offer
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 10));
    expect(setCodecSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(setCodecSpy.mock.calls[0]?.[0] ?? [])[0]?.mimeType).toBe("video/AV1");
    expect(signals.some((s) => s.data.k === "offer")).toBe(true);
  });

  it("re-emits retained remoteStream on false -> true setMemberSharing without duplicating true -> true", async () => {
    const callbacks = cb();
    const mesh = new Mesh("me", { ...opts }, () => {}, callbacks);
    mesh.addMember("bob", true);
    await mesh.setCapture(makeCapture(false));
    const pc = FakeRTCPeerConnection.instances[0]!;

    const videoTrack = { kind: "video", addEventListener: vi.fn() } as unknown as MediaStreamTrack;
    const remoteStream = { id: "bob-stream", getTracks: () => [videoTrack] } as unknown as MediaStream;
    pc.ontrack?.({
      track: videoTrack,
      receiver: {} as unknown as RTCRtpReceiver,
      streams: [remoteStream],
    } as unknown as RTCTrackEvent);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(1);

    // Duplicate true -> true must not re-emit
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(1);

    // Bob stops sharing while we still share -> link stays open, stream retained
    mesh.setMemberSharing("bob", false);
    expect(pc.closed).toBe(false);
    expect(mesh.peers()).toEqual(["bob"]);

    // Bob resumes sharing via replaceTrack (no new ontrack) -> retained stream is re-emitted
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(2);
    expect(callbacks.onRemoteStream).toHaveBeenLastCalledWith("bob", remoteStream);

    // When both stop sharing, link is closed
    await mesh.setCapture(null);
    mesh.setMemberSharing("bob", false);
    expect(pc.closed).toBe(true);
    expect(mesh.peers()).toEqual([]);
  });

  it("serializes rapid unawaited setCapture(s1) -> setCapture(null) -> setCapture(s2) cleanly", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    const s1 = makeCapture(true);
    const s2 = makeCapture(false);

    const p1 = mesh.setCapture(s1);
    const p2 = mesh.setCapture(null);
    const p3 = mesh.setCapture(s2);
    await Promise.all([p1, p2, p3]);

    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(s2.video);
    expect(pc.senders[1]?.track).toBeNull();
  });

  it("suppresses replaceTrack rejection when link closes mid-operation", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    await mesh.setCapture(makeCapture(true));

    let rejectReplace!: (err: Error) => void;
    pc.senders[0]!.replaceTrack = () =>
      new Promise<void>((_res, rej) => {
        rejectReplace = rej;
      });

    const swapPromise = mesh.setVideoTrack({ kind: "video" } as unknown as MediaStreamTrack);
    await Promise.resolve();
    mesh.removePeer("bob");
    rejectReplace(new Error("InvalidStateError: closed"));
    await expect(swapPromise).resolves.toBeUndefined();
    expect(pc.closed).toBe(true);
  });
});

describe("adversarial persistent-transceiver & race probes", () => {
  const opts: MeshOptions = {
    iceServers: [],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };
  const cb = (): MeshCallbacks => ({
    onRemoteStream: vi.fn(),
    onRemoteStreamGone: vi.fn(),
    onConnectionState: vi.fn(),
  });
  const makeCapture = (withAudio: boolean): CaptureResult => {
    const video = { kind: "video" } as unknown as MediaStreamTrack;
    const audio = withAudio ? ({ kind: "audio" } as unknown as MediaStreamTrack) : null;
    return {
      stream: { getTracks: () => (audio ? [video, audio] : [video]) } as unknown as MediaStream,
      video,
      audio,
    };
  };
  const deferred = <T = void>(): {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (err: unknown) => void;
  } => {
    let resolve!: (v: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }, { mimeType: "video/AV1" }] }),
    };
  });

  it("serializes rapid unawaited setCapture(s1) -> setVideoTrack(v2) -> setCapture(null) cleanly", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    mesh.addMember("carol", false);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const bobPc = FakeRTCPeerConnection.instances[0]!;
    const removeTrackSpy = vi.spyOn(bobPc, "removeTrack");

    const s1 = makeCapture(true);
    const v2 = { kind: "video" } as unknown as MediaStreamTrack;

    const p1 = mesh.setCapture(s1);
    const p2 = mesh.setVideoTrack(v2);
    const p3 = mesh.setCapture(null);
    await Promise.all([p1, p2, p3]);

    // Viewer-only peer carol must be closed; mutual peer bob stays open with null tracks.
    expect(mesh.peers()).toEqual(["bob"]);
    expect(FakeRTCPeerConnection.instances[1]?.closed).toBe(true);
    expect(bobPc.closed).toBe(false);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(bobPc.senders[0]?.track ?? null).toBeNull();
    expect(bobPc.senders[1]?.track ?? null).toBeNull();
  });

  it("handles direct setCapture(s1) -> setCapture(s2) without null both unawaited and awaited", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const addTxSpy = vi.spyOn(pc, "addTransceiver");
    const removeTrackSpy = vi.spyOn(pc, "removeTrack");

    // Unawaited s1 -> s2 directly without null
    const s1 = makeCapture(true);
    const s2 = makeCapture(true);
    await Promise.all([mesh.setCapture(s1), mesh.setCapture(s2)]);
    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(s2.video);
    expect(pc.senders[1]?.track).toBe(s2.audio);

    // Awaited direct s2 (V+A) -> s3 (V-only) -> s4 (V+A) without null
    signals.length = 0;
    const s3 = makeCapture(false);
    await mesh.setCapture(s3);
    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(pc.senders[0]?.track).toBe(s3.video);
    expect(pc.senders[1]?.track).toBeNull();

    const s4 = makeCapture(true);
    await mesh.setCapture(s4);
    await new Promise((r) => setTimeout(r, 10));
    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(pc.senders[0]?.track).toBe(s4.video);
    expect(pc.senders[1]?.track).toBe(s4.audio);
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);
  });

  it("transitions video+audio -> video-only -> video+audio and video-only -> video+audio on an open mutual link", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const addTxSpy = vi.spyOn(pc, "addTransceiver");
    const removeTrackSpy = vi.spyOn(pc, "removeTrack");

    // Start video-only, stop, then resume with video+audio, stop, video-only, stop, video+audio
    const c1 = makeCapture(false);
    await mesh.setCapture(c1);
    expect(pc.senders[0]?.track).toBe(c1.video);
    expect(pc.senders[1]?.track).toBeNull();
    signals.length = 0;

    await mesh.setCapture(null);
    const c2 = makeCapture(true);
    await mesh.setCapture(c2);
    expect(pc.senders[0]?.track).toBe(c2.video);
    expect(pc.senders[1]?.track).toBe(c2.audio);

    await mesh.setCapture(null);
    const c3 = makeCapture(false);
    await mesh.setCapture(c3);
    expect(pc.senders[0]?.track).toBe(c3.video);
    expect(pc.senders[1]?.track).toBeNull();

    await mesh.setCapture(null);
    const c4 = makeCapture(true);
    await mesh.setCapture(c4);
    await new Promise((r) => setTimeout(r, 10));

    expect(addTxSpy).toHaveBeenCalledTimes(2);
    expect(removeTrackSpy).not.toHaveBeenCalled();
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(c4.video);
    expect(pc.senders[1]?.track).toBe(c4.audio);
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);
  });

  it("suppresses rejections when removeMember / removePeer / close races mid-replaceTrack and mid-detachCapture", async () => {
    // Case 1: removeMember mid-replaceTrack during cycle-2 attachCapture
    const mesh1 = new Mesh("me", { ...opts }, () => {}, cb());
    mesh1.addMember("bob", true);
    await mesh1.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    await mesh1.setCapture(makeCapture(true));
    await mesh1.setCapture(null);

    const replaceGate = deferred();
    pc1.senders[0]!.replaceTrack = () => replaceGate.promise;
    const attachPromise = mesh1.setCapture(makeCapture(true));
    await Promise.resolve();
    mesh1.removeMember("bob");
    replaceGate.reject(new Error("InvalidStateError: closed during reattach"));
    await expect(attachPromise).resolves.toBeUndefined();
    expect(pc1.closed).toBe(true);

    // Case 2: mesh.close() mid-setAudioTrack
    const mesh2 = new Mesh("me", { ...opts }, () => {}, cb());
    mesh2.addMember("bob", true);
    await mesh2.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc2 = FakeRTCPeerConnection.instances[1]!;
    await mesh2.setCapture(makeCapture(true));

    const audioGate = deferred();
    pc2.senders[1]!.replaceTrack = () => audioGate.promise;
    const audioPromise = mesh2.setAudioTrack({ kind: "audio" } as unknown as MediaStreamTrack);
    await Promise.resolve();
    mesh2.close();
    audioGate.reject(new Error("InvalidStateError: closed during audio swap"));
    await expect(audioPromise).resolves.toBeUndefined();
    expect(pc2.closed).toBe(true);

    // Case 3: setMemberSharing(false) closing link mid-detachCapture
    const mesh3 = new Mesh("me", { ...opts }, () => {}, cb());
    mesh3.addMember("bob", true);
    await mesh3.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc3 = FakeRTCPeerConnection.instances[2]!;
    await mesh3.setCapture(makeCapture(true));

    const detachGate = deferred();
    pc3.senders[0]!.replaceTrack = () => detachGate.promise;
    const detachPromise = mesh3.setCapture(null);
    await Promise.resolve();
    mesh3.setMemberSharing("bob", false);
    detachGate.reject(new Error("InvalidStateError: closed during detach"));
    await expect(detachPromise).resolves.toBeUndefined();
    expect(pc3.closed).toBe(true);
    expect(mesh3.peers()).toEqual([]);
  });

  it("suppresses setParameters rejection when link closes mid-applyVideoEncoding during setPreset", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    await mesh.setCapture(makeCapture(false));

    const setParamsGate = deferred();
    pc.senders[0]!.setParameters = () => setParamsGate.promise;

    const presetPromise = mesh.setPreset({
      label: "1080p60",
      width: 1920,
      height: 1080,
      frameRate: 60,
      maxBitrate: 8_000_000,
    });
    await Promise.resolve();
    mesh.removeMember("bob");
    setParamsGate.reject(new Error("InvalidStateError: PeerConnection is closed"));

    await expect(presetPromise).resolves.toBeUndefined();
    expect(pc.closed).toBe(true);
  });

  it("applies setPreset and setDegradation called while attachCapture is mid-applyInitialEncodings", async () => {
    const setParamsGate = deferred();
    let intercepted = false;
    const addTxSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "addTransceiver")
      .mockImplementation(function (
        this: FakeRTCPeerConnection,
        trackOrKind: MediaStreamTrack | string,
      ): RTCRtpTransceiver {
        const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
        const tx = this.transceivers.find((t) => t.sender === sender)!;
        if (typeof trackOrKind !== "string" && !intercepted) {
          intercepted = true;
          const origSetParams = tx.sender.setParameters.bind(tx.sender);
          let first = true;
          tx.sender.setParameters = async (p: RTCRtpSendParameters) => {
            if (first) {
              first = false;
              await setParamsGate.promise;
            }
            return origSetParams(p);
          };
        }
        return tx;
      });

    try {
      const mesh = new Mesh("me", { ...opts }, () => {}, cb());
      mesh.addMember("bob", false);

      const attachPromise = mesh.setCapture(makeCapture(false));
      // Let runAttachCapture enter applyInitialEncodings and pause at video setParameters
      await new Promise((r) => setTimeout(r, 0));

      const presetPromise = mesh.setPreset({
        label: "1080p60",
        width: 1920,
        height: 1080,
        frameRate: 60,
        maxBitrate: 8_000_000,
      });
      const degradationPromise = mesh.setDegradation("clarity");

      setParamsGate.resolve();
      await Promise.all([attachPromise, presetPromise, degradationPromise]);

      const sender = FakeRTCPeerConnection.instances[0]!.senders[0]!;
      expect(sender.getParameters().encodings?.[0]?.maxBitrate).toBe(8_000_000);
      expect(sender.getParameters().degradationPreference).toBe("maintain-framerate-and-resolution");
    } finally {
      addTxSpy.mockRestore();
    }
  });

  it("handles setCodec before first share, mid-attachCapture, on idle round-trip, and while signaling is non-stable", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    // 1. Change codec while idle before first share -> first addTransceiver uses AV1 directly
    mesh.setCodec("av1");
    await mesh.setCapture(makeCapture(false));
    const setCodecSpy = vi.spyOn(pc.transceivers[0]!, "setCodecPreferences");
    expect(setCodecSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(setCodecSpy.mock.calls[0]?.[0] ?? [])[0]?.mimeType).toBe("video/AV1");
    setCodecSpy.mockClear();

    // 2. Idle round-trip av1 -> h264 -> av1 must NOT trigger spurious renegotiation on resume
    await mesh.setCapture(null);
    signals.length = 0;
    mesh.setCodec("h264");
    mesh.setCodec("av1");
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 10));
    expect(setCodecSpy).not.toHaveBeenCalled();
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    // 3. Mid-attachCapture codec change is detected by syncCodecIfChanged and triggers renegotiation
    await mesh.setCapture(null);
    const paramsGate = deferred();
    const origSetParams = pc.senders[0]!.setParameters.bind(pc.senders[0]!);
    let blockOnce = true;
    pc.senders[0]!.setParameters = async (p: RTCRtpSendParameters) => {
      if (blockOnce) {
        blockOnce = false;
        await paramsGate.promise;
      }
      return origSetParams(p);
    };

    signals.length = 0;
    const attachPromise = mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 0));
    mesh.setCodec("h264");
    paramsGate.resolve();
    await attachPromise;
    await new Promise((r) => setTimeout(r, 10));
    expect(setCodecSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(setCodecSpy.mock.calls[0]?.[0] ?? [])[0]?.mimeType).toBe("video/H264");
    expect(signals.some((s) => s.data.k === "offer")).toBe(true);

    // 4. Idle codec drift resumed while signalingState === "have-local-offer" flushes offer after remote answer
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });
    await mesh.setCapture(null);
    setCodecSpy.mockClear();
    signals.length = 0;
    mesh.setCodec("av1");
    pc.signalingState = "have-local-offer";
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 10));
    expect(setCodecSpy).toHaveBeenCalledTimes(1);
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });
    await new Promise((r) => setTimeout(r, 10));
    expect(signals.some((s) => s.data.k === "offer")).toBe(true);
  });

  it("does not emit a deferred renegotiation offer after removePeer races a live setCodec", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const mesh = new Mesh("me", { ...opts }, (to, data) => signals.push({ to, data }), cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    await mesh.setCapture(makeCapture(false));
    signals.length = 0;

    mesh.setCodec("av1");
    mesh.removePeer("bob");
    await new Promise((r) => setTimeout(r, 15));

    expect(signals.some((s) => s.data.k === "offer")).toBe(false);
  });

  it("enforces setMemberSharing transitions, video/audio ended retention, and zero open PCs when nobody shares", async () => {
    const callbacks = cb();
    const mesh = new Mesh("me", { ...opts }, () => {}, callbacks);
    mesh.addMember("bob", true);
    await mesh.setCapture(makeCapture(false));
    const pc = FakeRTCPeerConnection.instances[0]!;

    const videoListeners: Record<string, () => void> = {};
    const audioListeners: Record<string, () => void> = {};
    const videoTrack = {
      kind: "video",
      addEventListener: (ev: string, fn: () => void) => { videoListeners[ev] = fn; },
    } as unknown as MediaStreamTrack;
    const audioTrack = {
      kind: "audio",
      addEventListener: (ev: string, fn: () => void) => { audioListeners[ev] = fn; },
    } as unknown as MediaStreamTrack;
    const remoteStream = { id: "bob-stream", getTracks: () => [videoTrack, audioTrack] } as unknown as MediaStream;

    pc.ontrack?.({ track: videoTrack, receiver: {} as unknown as RTCRtpReceiver, streams: [remoteStream] } as unknown as RTCTrackEvent);
    pc.ontrack?.({ track: audioTrack, receiver: {} as unknown as RTCRtpReceiver, streams: [remoteStream] } as unknown as RTCTrackEvent);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(2);

    // Audio ended must NOT clear retained remoteStream
    audioListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).not.toHaveBeenCalled();

    // false -> false is a no-op; false -> true re-emits retained stream once
    mesh.setMemberSharing("bob", false);
    mesh.setMemberSharing("bob", false);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(2);
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(3);
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(3);

    // Video ended clears remoteStream -> subsequent false -> true must NOT re-emit dead stream
    videoListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledTimes(1);
    mesh.setMemberSharing("bob", false);
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(3);

    // When both stop sharing, zero open RTCPeerConnections remain and late ended does not double-fire
    await mesh.setCapture(null);
    mesh.setMemberSharing("bob", false);
    expect(mesh.peers()).toEqual([]);
    expect(FakeRTCPeerConnection.instances.every((inst) => inst.closed)).toBe(true);
    videoListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledTimes(2);
  });

  it("preserves video remoteStream teardown when audio arrives on a separate MediaStream", async () => {
    const callbacks = cb();
    const mesh = new Mesh("me", { ...opts }, () => {}, callbacks);
    mesh.addMember("bob", true);
    await mesh.setCapture(makeCapture(false));
    const pc = FakeRTCPeerConnection.instances[0]!;

    const videoListeners: Record<string, () => void> = {};
    const videoTrack = {
      kind: "video",
      addEventListener: (ev: string, fn: () => void) => { videoListeners[ev] = fn; },
    } as unknown as MediaStreamTrack;
    const audioTrack = {
      kind: "audio",
      addEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;
    const videoStream = { id: "video-only", getTracks: () => [videoTrack] } as unknown as MediaStream;
    const audioStream = { id: "audio-only", getTracks: () => [audioTrack] } as unknown as MediaStream;

    pc.ontrack?.({ track: videoTrack, receiver: {} as unknown as RTCRtpReceiver, streams: [videoStream] } as unknown as RTCTrackEvent);
    pc.ontrack?.({ track: audioTrack, receiver: {} as unknown as RTCRtpReceiver, streams: [audioStream] } as unknown as RTCTrackEvent);

    // Video ended must still tear down the remote stream and prevent re-emitting an audio-only stream
    videoListeners["ended"]?.();
    expect(callbacks.onRemoteStreamGone).toHaveBeenCalledWith("bob");

    const callsBefore = vi.mocked(callbacks.onRemoteStream).mock.calls.length;
    mesh.setMemberSharing("bob", false);
    mesh.setMemberSharing("bob", true);
    expect(callbacks.onRemoteStream).toHaveBeenCalledTimes(callsBefore);
  });

  it("restricts ICE restart on connectionState failed strictly to active sending phases on a mutual link", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    // 1. Viewer-only before sharing: no restart
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(0);

    // 2. Mid-attachCapture (before isSending flips): no restart
    const paramsGate = deferred();
    const addTxSpy = vi
      .spyOn(pc, "addTransceiver")
      .mockImplementation(function (
        this: FakeRTCPeerConnection,
        trackOrKind: MediaStreamTrack | string,
      ): RTCRtpTransceiver {
        const sender = this.addTrack(typeof trackOrKind === "string" ? null : trackOrKind);
        const tx = this.transceivers.find((t) => t.sender === sender)!;
        if (typeof trackOrKind !== "string") {
          const origSetParams = tx.sender.setParameters.bind(tx.sender);
          let once = true;
          tx.sender.setParameters = async (p: RTCRtpSendParameters) => {
            if (once) {
              once = false;
              await paramsGate.promise;
            }
            return origSetParams(p);
          };
        }
        return tx;
      });

    const attachPromise = mesh.setCapture(makeCapture(true));
    await new Promise((r) => setTimeout(r, 0));
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(0);

    // Completing attachCapture while connectionState is already failed immediately recovers via restartIce
    paramsGate.resolve();
    await attachPromise;
    addTxSpy.mockRestore();
    expect(pc.restartIceCalls).toBe(1);

    // 3. Actively sharing: restarts ICE on subsequent failures
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(2);

    // 4. Immediately upon setCapture(null) even while detachCapture is still pending: no restart
    const detachGate = deferred();
    const origReplace = pc.senders[0]!.replaceTrack.bind(pc.senders[0]!);
    pc.senders[0]!.replaceTrack = async (t: MediaStreamTrack | null) => {
      await detachGate.promise;
      return origReplace(t);
    };
    const detachPromise = mesh.setCapture(null);
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(2);

    detachGate.resolve();
    await detachPromise;

    // 5. Resumed share (cycle 2): restarts ICE again
    pc.senders[0]!.replaceTrack = origReplace;
    pc.connectionState = "connected";
    await mesh.setCapture(makeCapture(false));
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(pc.restartIceCalls).toBe(3);
  });

  it("does not poison mediaQueue after open-link rejections in attachCapture, replaceVideo, or replaceAudio", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const origAddTx = pc.addTransceiver.bind(pc);
    const addTxSpy = vi.spyOn(pc, "addTransceiver");

    // 1. Fail initial attachCapture via setParameters on an open link -> must reject, not poison queue
    let failFirstParams = true;
    addTxSpy.mockImplementation((trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit) => {
      const tx = origAddTx(trackOrKind, init);
      if (typeof trackOrKind !== "string") {
        const origSetParams = tx.sender.setParameters.bind(tx.sender);
        tx.sender.setParameters = async (p: RTCRtpSendParameters) => {
          if (failFirstParams) {
            failFirstParams = false;
            throw new Error("Transient setParameters failure");
          }
          return origSetParams(p);
        };
      }
      return tx;
    });

    await expect(mesh.setCapture(makeCapture(true))).rejects.toThrow("Transient setParameters failure");

    // Subsequent attachCapture must succeed and reuse the 2 transceivers already created
    const c1 = makeCapture(true);
    await expect(mesh.setCapture(c1)).resolves.toBeUndefined();
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.senders[0]?.track).toBe(c1.video);
    expect(pc.senders[1]?.track).toBe(c1.audio);

    // 2. Fail replaceVideo on an open link -> must reject, not poison queue
    const origVideoReplace = pc.senders[0]!.replaceTrack.bind(pc.senders[0]!);
    pc.senders[0]!.replaceTrack = async () => {
      throw new Error("Video replaceTrack boom");
    };
    await expect(mesh.setVideoTrack({ kind: "video" } as unknown as MediaStreamTrack)).rejects.toThrow(
      "Video replaceTrack boom",
    );

    pc.senders[0]!.replaceTrack = origVideoReplace;
    const v2 = { kind: "video" } as unknown as MediaStreamTrack;
    await expect(mesh.setVideoTrack(v2)).resolves.toBeUndefined();
    expect(pc.senders[0]?.track).toBe(v2);

    // 3. Fail replaceAudio on an open link -> must reject, not poison queue
    const origAudioReplace = pc.senders[1]!.replaceTrack.bind(pc.senders[1]!);
    pc.senders[1]!.replaceTrack = async () => {
      throw new Error("Audio replaceTrack boom");
    };
    await expect(mesh.setAudioTrack({ kind: "audio" } as unknown as MediaStreamTrack)).rejects.toThrow(
      "Audio replaceTrack boom",
    );

    pc.senders[1]!.replaceTrack = origAudioReplace;
    const a2 = { kind: "audio" } as unknown as MediaStreamTrack;
    await expect(mesh.setAudioTrack(a2)).resolves.toBeUndefined();
    expect(pc.senders[1]?.track).toBe(a2);

    // 4. Subsequent detachCapture still runs cleanly
    await expect(mesh.setCapture(null)).resolves.toBeUndefined();
    expect(pc.senders[0]?.track).toBeNull();
    expect(pc.senders[1]?.track).toBeNull();
  });

  it("still executes queued detachCapture before a replacement attach even if the replacement fails", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    const capA = makeCapture(true);
    await mesh.setCapture(capA);
    expect(pc.senders[0]?.track).toBe(capA.video);

    // Hold mediaQueue with an in-flight replaceVideo so setCapture(null) and setCapture(B) queue behind it
    const gate = deferred();
    const origReplace = pc.senders[0]!.replaceTrack.bind(pc.senders[0]!);
    const capB = makeCapture(true);
    pc.senders[0]!.replaceTrack = async (t: MediaStreamTrack | null) => {
      if (t === capB.video) throw new Error("Replacement track incompatible");
      if (t !== null) await gate.promise;
      return origReplace(t);
    };

    const pSwap = mesh.setVideoTrack({ kind: "video" } as unknown as MediaStreamTrack);
    const pDetach = mesh.setCapture(null);
    const pReplace = mesh.setCapture(capB);

    gate.resolve();
    await pSwap;
    await pDetach;
    await expect(pReplace).rejects.toThrow("Replacement track incompatible");

    // Capture A must NOT still be attached on the sender after setCapture(null)
    expect(pc.senders[0]?.track).toBeNull();
  });

  it("resolves setCapture(null) even if a closed link's pending replaceTrack(null) never settles", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    await mesh.setCapture(makeCapture(true));

    // Simulate WebRTC aborting replaceTrack(null) on close without ever settling its promise
    pc.senders[0]!.replaceTrack = () => new Promise<void>(() => {});
    pc.senders[1]!.replaceTrack = () => new Promise<void>(() => {});

    const detachPromise = mesh.setCapture(null);
    await new Promise((r) => setTimeout(r, 0));

    // Peer disconnects while detachCapture is awaiting the never-settling replaceTrack(null)
    mesh.removeMember("bob");
    await expect(detachPromise).resolves.toBeUndefined();
  });

  it("resolves setCapture(null) on peer removal even when queued behind a stalled setVideoTrack replacement", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;

    await mesh.setCapture(makeCapture(true));

    // Simulate a stalled video swap whose replaceTrack never settles when the peer closes
    pc.senders[0]!.replaceTrack = () => new Promise<void>(() => {});
    const swapPromise = mesh.setVideoTrack({ kind: "video" } as unknown as MediaStreamTrack);
    void swapPromise.catch(() => {});

    const detachPromise = mesh.setCapture(null);
    await new Promise((r) => setTimeout(r, 0));

    mesh.removeMember("bob");
    await expect(detachPromise).resolves.toBeUndefined();
  });

  it("enforces defensive Mesh guards for selfId, unknown peers, non-offer signals, and non-control channels", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());

    // addMember(selfId) is a no-op
    mesh.addMember("me", true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    // handleSignal from unknown member is ignored
    await mesh.handleSignal("ghost", { k: "offer", sdp: "v=0\r\n" });
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    // Non-offer signal (answer/ice) from a known sharing member with no open link is ignored
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "answer", sdp: "v=0\r\n" });
    await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "cand", sdpMid: "0", sdpMLineIndex: 0 } });
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    // Unknown peer queries and setViewing/setAudioTrack without capture do not throw
    expect(mesh.getConnection("ghost")).toBeUndefined();
    expect(mesh.hasConnectedLink("ghost")).toBe(false);
    expect(() => mesh.setViewing("ghost", true)).not.toThrow();
    await expect(mesh.setAudioTrack({ kind: "audio" } as unknown as MediaStreamTrack)).resolves.toBeUndefined();

    // Non-control data channel is ignored when received on an open link
    await mesh.handleSignal("bob", { k: "offer", sdp: "v=0\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const otherChannel = new FakeDataChannel("other");
    pc.ondatachannel?.({ channel: otherChannel });
    mesh.setViewing("bob", false);
    expect(otherChannel.sent).toHaveLength(0);

    // Non-matching setMemberSharing(true) on a member without a link does not throw
    mesh.addMember("carol", false);
    expect(() => mesh.setMemberSharing("carol", true)).not.toThrow();
  });

  it("defers local offers during applyingOffer and avoids calling setLocalDescription on stale colliding offers", async () => {
    const sent: SignalData[] = [];
    const mesh = new Mesh("alice", { ...opts }, (_to, data) => sent.push(data), cb());
    mesh.addMember("zoe", true);
    // zoe > alice so alice is polite
    let resolveRemoteDesc!: () => void;
    const remoteDescGate = new Promise<void>((resolve) => {
      resolveRemoteDesc = resolve;
    });

    await mesh.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    sent.length = 0;

    // Simulate attachCapture while a new remote offer is in-flight in setRemoteDescription
    const origSetRemote = pc.setRemoteDescription.bind(pc);
    let gatedOnce = false;
    pc.setRemoteDescription = async (desc: RTCSessionDescriptionInit) => {
      if (!gatedOnce) {
        gatedOnce = true;
        await remoteDescGate;
      }
      await origSetRemote(desc);
    };

    let setLocalCalls = 0;
    const origSetLocal = pc.setLocalDescription.bind(pc);
    pc.setLocalDescription = async (desc?: RTCSessionDescriptionInit) => {
      if (desc?.type === "offer") setLocalCalls++;
      return desc ? origSetLocal(desc) : Promise.resolve();
    };

    const incomingOffer = mesh.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    // Trigger onnegotiationneeded while applyingOffer is true
    pc.onnegotiationneeded?.();
    await mesh.setCapture(makeCapture(false));
    expect(setLocalCalls).toBe(0);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      resolveRemoteDesc();
      await incomingOffer;
      await new Promise((r) => setTimeout(r, 15));
      expect(setLocalCalls).toBeGreaterThanOrEqual(1);
      expect(sent.some((m) => m.k === "offer")).toBe(true);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("defers non-stable negotiate calls and retries cleanly when a remote offer supersedes createOffer or setLocalDescription", async () => {
    const sent: SignalData[] = [];
    const mesh = new Mesh("alice", { ...opts }, (_to, data) => sent.push(data), cb());
    mesh.addMember("zoe", true);
    await mesh.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    const pc = FakeRTCPeerConnection.instances[0]!;
    sent.length = 0;

    // 1. Non-stable signalingState defers negotiate without invoking createOffer
    let createCalls = 0;
    const origCreate = pc.createOffer.bind(pc);
    pc.createOffer = async () => {
      createCalls++;
      return origCreate();
    };
    pc.signalingState = "have-remote-offer";
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(createCalls).toBe(0);
    pc.signalingState = "stable";

    // 2. Remote offer lands mid-createOffer -> local offer aborted before setLocalDescription, answer sent, then fresh local offer retried
    let resolveCreate!: (d: RTCSessionDescriptionInit) => void;
    const createGate = new Promise<RTCSessionDescriptionInit>((r) => { resolveCreate = r; });
    pc.createOffer = () => {
      createCalls++;
      return createCalls === 1 ? createGate : origCreate();
    };
    const origSetLocal = pc.setLocalDescription.bind(pc);
    const appliedLocalSdps: string[] = [];
    pc.setLocalDescription = async (desc?: RTCSessionDescriptionInit) => {
      if (desc?.sdp) appliedLocalSdps.push(desc.sdp);
      return desc ? origSetLocal(desc) : Promise.resolve();
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      pc.onnegotiationneeded?.();
      await new Promise((r) => setTimeout(r, 0));
      const raceOffer = mesh.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
      resolveCreate({ type: "offer", sdp: "v=0\r\nm=stale 9\r\n" });
      await raceOffer;
      await new Promise((r) => setTimeout(r, 15));
      expect(appliedLocalSdps.every((sdp) => !sdp.includes("m=stale"))).toBe(true);
      expect(sent.some((m) => m.k === "answer")).toBe(true);
      expect(sent.some((m) => m.k === "offer")).toBe(true);
      expect(errSpy).not.toHaveBeenCalled();

      // Acknowledge the outgoing offer so FakeRTCPeerConnection returns to stable
      await mesh.handleSignal("zoe", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });

      // 3. Reject setLocalDescription after signalingState transiently flips, then return to stable WITHOUT
      // delivering a colliding remote offer -> fresh offer MUST originate solely from catch-recorded retryOffer()
      sent.length = 0;
      let failOnce = true;
      pc.setLocalDescription = async (desc?: RTCSessionDescriptionInit) => {
        if (failOnce && desc?.type === "offer") {
          failOnce = false;
          // Simulate browser flipping signalingState while rejecting stale setLocalDescription,
          // then restoring stable once remote answer settles (no colliding remote offer).
          pc.signalingState = "have-remote-offer";
          throw new DOMException("m-line order mismatch", "InvalidAccessError");
        }
        return desc ? origSetLocal(desc) : Promise.resolve();
      };
      pc.onnegotiationneeded?.();
      await new Promise((r) => setTimeout(r, 10));
      expect(errSpy).not.toHaveBeenCalled();
      expect(failOnce).toBe(false);
      expect(sent.some((m) => m.k === "offer")).toBe(false);
      // Delivering an answer (never sets offerPending) brings signalingState from have-local-offer back
      // to stable and flushes the offerPending flag recorded exclusively by negotiate()'s catch -> retryOffer().
      pc.signalingState = "have-local-offer";
      await mesh.handleSignal("zoe", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });
      await new Promise((r) => setTimeout(r, 15));
      expect(sent.some((m) => m.k === "offer")).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("coalesces rate-limited inbound view messages and applies the final valid state when the window resets", async () => {
    vi.useFakeTimers();
    try {
      const sent: SignalData[] = [];
      const mesh = new Mesh("zoe", { ...opts }, (_to, data) => sent.push(data), cb());
      mesh.addMember("alice", false);
      await mesh.setCapture(makeCapture(false));
      const pc = FakeRTCPeerConnection.instances[0]!;
      const ch = pc.dataChannels[0]!;

      // Exhaust the 20-message window with want:false, then send final want:true (21st message)
      for (let i = 0; i < 20; i++) {
        ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      }
      ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });

      // Still paused during the current window
      expect(mesh.isPeerViewing("alice")).toBe(false);

      // Once the 1,000ms window expires, the coalesced final want:true is applied
      await vi.advanceTimersByTimeAsync(1_050);
      expect(mesh.isPeerViewing("alice")).toBe(true);

      // Oversized or short invalid payloads during rate limit do not clobber a valid coalesced state
      for (let i = 0; i < 20; i++) {
        ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      }
      ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      ch.onmessage?.({ data: "{}" });
      ch.onmessage?.({ data: "x".repeat(300) });
      await vi.advanceTimersByTimeAsync(1_050);
      expect(mesh.isPeerViewing("alice")).toBe(true);

      // Closing the mesh cancels any pending deferred view flush cleanly
      for (let i = 0; i < 20; i++) {
        ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      }
      ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      mesh.close();
      await vi.advanceTimersByTimeAsync(1_050);
      expect(mesh.isPeerViewing("alice")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts in-flight offers and rolls back local offers when capture stops so future shares can renegotiate", async () => {
    const sent: SignalData[] = [];
    const mesh = new Mesh("zoe", { ...opts }, (_to, data) => sent.push(data), cb());
    // Remote peer is also sharing so the PeerLink stays open across local setCapture(null)
    mesh.addMember("alice", true);
    await mesh.setCapture(makeCapture(false));
    const pc = FakeRTCPeerConnection.instances[0]!;
    sent.length = 0;

    // 1. Capture stops mid-createOffer -> no setLocalDescription, no offer sent, stays stable
    let resolveCreate!: (d: RTCSessionDescriptionInit) => void;
    const origCreate = pc.createOffer.bind(pc);
    const origSetLocal = pc.setLocalDescription.bind(pc);
    let setLocalCalls = 0;
    pc.setLocalDescription = async (desc: RTCSessionDescriptionInit) => {
      setLocalCalls++;
      return origSetLocal(desc);
    };
    pc.createOffer = () => new Promise<RTCSessionDescriptionInit>((r) => { resolveCreate = r; });

    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 0));
    await mesh.setCapture(null);
    resolveCreate({ type: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    await new Promise((r) => setTimeout(r, 15));
    expect(setLocalCalls).toBe(0);
    expect(sent.some((m) => m.k === "offer")).toBe(false);
    expect(pc.signalingState).toBe("stable");

    // 2. Restart sharing WITHOUT manual onnegotiationneeded -> preserved offerPending renegotiates automatically
    pc.createOffer = origCreate;
    pc.setLocalDescription = origSetLocal;
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 15));
    expect(sent.some((m) => m.k === "offer")).toBe(true);
    await mesh.handleSignal("alice", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });
    sent.length = 0;

    // 3. Stop capture mid-setLocalDescription -> rolls back to stable, no offer sent, preserves offerPending
    let resolveSetLocal!: () => void;
    const setLocalTypes: string[] = [];
    pc.setLocalDescription = async (desc: RTCSessionDescriptionInit) => {
      setLocalTypes.push(desc.type ?? "unknown");
      if (desc.type === "offer") {
        await origSetLocal(desc);
        await new Promise<void>((r) => { resolveSetLocal = r; });
        return;
      }
      return origSetLocal(desc);
    };

    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 0));
    const detachPromise = mesh.setCapture(null);
    resolveSetLocal();
    await detachPromise;
    await new Promise((r) => setTimeout(r, 15));

    expect(sent.some((m) => m.k === "offer")).toBe(false);
    expect(setLocalTypes).toContain("rollback");
    expect(pc.signalingState).toBe("stable");

    // 4. Subsequent share restart negotiates automatically (without manual onnegotiationneeded)
    pc.setLocalDescription = origSetLocal;
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 15));
    expect(sent.some((m) => m.k === "offer")).toBe(true);
    expect(pc.signalingState).toBe("have-local-offer");

    // 5. Stopping capture while an already-sent offer (e.g. ICE restart) is in-flight preserves have-local-offer
    // so a delayed answer still succeeds cleanly
    await mesh.setCapture(null);
    expect(pc.signalingState).toBe("have-local-offer");
    await mesh.handleSignal("alice", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });
    expect(pc.signalingState).toBe("stable");

    // 6. Out-of-state answer when stable is ignored without calling setRemoteDescription
    const remoteDescSpy = vi.spyOn(pc, "setRemoteDescription");
    await mesh.handleSignal("alice", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });
    expect(remoteDescSpy).not.toHaveBeenCalled();
    remoteDescSpy.mockRestore();

    // 7. Server-rejected offer (not-sharing) rolls back via rollbackRejectedOffers() and renegotiates on next share
    sent.length = 0;
    await mesh.setCapture(makeCapture(false));
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(pc.signalingState).toBe("have-local-offer");
    await mesh.setCapture(null);
    await mesh.rollbackRejectedOffers();
    expect(pc.signalingState).toBe("stable");

    sent.length = 0;
    await mesh.setCapture(makeCapture(false));
    await new Promise((r) => setTimeout(r, 15));
    expect(sent.some((m) => m.k === "offer")).toBe(true);
  });

  it("enforces rollbackRejectedOffers guards, logs rollback errors only when open, and flushes queued view on open control channel", async () => {
    const sent: SignalData[] = [];
    const mesh = new Mesh("zoe", { ...opts }, (_to, data) => sent.push(data), cb());
    mesh.addMember("alice", true);
    await mesh.setCapture(makeCapture(false));
    const pc = FakeRTCPeerConnection.instances[0]!;
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 15));

    // 1. rollbackRejectedOffers() is a no-op while still actively sending
    expect(pc.signalingState).toBe("have-local-offer");
    const setLocalSpy = vi.spyOn(pc, "setLocalDescription");
    await mesh.rollbackRejectedOffers();
    expect(setLocalSpy).not.toHaveBeenCalled();
    expect(pc.signalingState).toBe("have-local-offer");

    // 2. rollbackRejectedOffers() is a no-op when signalingState is stable
    await mesh.handleSignal("alice", { k: "answer", sdp: "v=0\r\nm=video 9\r\n" });
    await mesh.setCapture(null);
    setLocalSpy.mockClear();
    await mesh.rollbackRejectedOffers();
    expect(setLocalSpy).not.toHaveBeenCalled();

    // 3. rollbackLocalOffer() logs warning when rollback rejects on open link, and stays silent when closed
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      pc.signalingState = "have-local-offer";
      setLocalSpy.mockRejectedValueOnce(new Error("rollback boom"));
      await mesh.rollbackRejectedOffers();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[mesh] rollback failed for alice"), expect.any(Error));

      warnSpy.mockClear();
      setLocalSpy.mockImplementationOnce(async () => {
        pc.signalingState = "closed";
        throw new Error("closed rollback");
      });
      await mesh.rollbackRejectedOffers();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      setLocalSpy.mockRestore();
    }

    // 4. bindControl flushes pre-queued desiredView immediately on already-open incoming channel,
    // and defers on connecting channel until onopen (sending nothing when desiredView is null)
    const mesh2 = new Mesh("alice", { ...opts }, () => {}, cb());
    mesh2.addMember("zoe", true);
    await mesh2.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    const pc2 = FakeRTCPeerConnection.instances[1]!;

    const connectingCh = new FakeDataChannel("control");
    connectingCh.readyState = "connecting";
    pc2.ondatachannel?.({ channel: connectingCh });
    expect(connectingCh.sent).toHaveLength(0);
    connectingCh.readyState = "open";
    connectingCh.onopen?.();
    expect(connectingCh.sent).toHaveLength(0);

    mesh2.setViewing("zoe", false);
    const alreadyOpenCh = new FakeDataChannel("control");
    alreadyOpenCh.readyState = "open";
    pc2.ondatachannel?.({ channel: alreadyOpenCh });
    expect(alreadyOpenCh.sent).toEqual([JSON.stringify({ c: "view", want: false })]);

    // 5. Verify RTCPeerConnection config, ordered DataChannel init, ICE candidate forwarding/null guard,
    // non-failed connectionState guard, self/unknown member guards, and fallback MediaStream wrapping
    expect(pc.config).toEqual({
      iceServers: opts.iceServers,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    });
    expect(pc.dataChannelInits[0]).toEqual({ ordered: true });

    sent.length = 0;
    pc.onicecandidate?.({ candidate: null });
    expect(sent).toHaveLength(0);
    pc.onicecandidate?.({
      candidate: {
        candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: "ufrag1",
      } as RTCIceCandidate,
    });
    expect(sent).toEqual([
      {
        k: "ice",
        candidate: {
          candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "ufrag1",
        },
      },
    ]);

    const mesh3 = new Mesh("zoe", { ...opts }, () => {}, cb());
    mesh3.addMember("zoe", true);
    expect(mesh3.memberIds()).not.toContain("zoe");
    mesh3.addMember("bob", false);
    await mesh3.setCapture(makeCapture(false));
    const pc3 = FakeRTCPeerConnection.instances[2]!;
    pc3.connectionState = "connected";
    pc3.onconnectionstatechange?.();
    expect(pc3.restartIceCalls).toBe(0);
    await mesh3.handleSignal("unknown", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
    expect(mesh3.peers()).not.toContain("unknown");

    // Fallback MediaStream wrapping when RTCTrackEvent.streams is empty
    const receivedStreams: MediaStream[] = [];
    const origMediaStream = globalThis.MediaStream;
    globalThis.MediaStream = class FakeMediaStream {
      private readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks; }
      getTracks(): MediaStreamTrack[] { return this.tracks; }
    } as unknown as typeof MediaStream;
    try {
      const mesh4 = new Mesh(
        "alice",
        { ...opts },
        () => {},
        {
          onRemoteStream: (_id, stream) => receivedStreams.push(stream),
          onRemoteStreamGone: () => {},
          onConnectionState: () => {},
        },
      );
      mesh4.addMember("zoe", true);
      await mesh4.handleSignal("zoe", { k: "offer", sdp: "v=0\r\nm=video 9\r\n" });
      const pc4 = FakeRTCPeerConnection.instances[3]!;
      const fallbackTrack = { kind: "video", addEventListener: vi.fn() } as unknown as MediaStreamTrack;
      pc4.ontrack?.({
        track: fallbackTrack,
        streams: [],
        receiver: {} as RTCRtpReceiver,
      } as unknown as RTCTrackEvent);
      expect(receivedStreams).toHaveLength(1);
      expect(receivedStreams[0]!.getTracks()).toEqual([fallbackTrack]);
      // Keep open link when remote member stays sharing and local capture is null
      mesh4.setMemberSharing("zoe", true);
      expect(mesh4.peers()).toContain("zoe");
    } finally {
      globalThis.MediaStream = origMediaStream;
    }
  });

  it("serializes control view setSenderActive calls through mediaQueue without racing reapplyEncoding", async () => {
    const mesh = new Mesh("me", { ...opts }, () => {}, cb());
    mesh.addMember("bob", false);
    await mesh.setCapture(makeCapture(false));

    const pc = FakeRTCPeerConnection.instances[0]!;
    const control = pc.dataChannels[0]!;
    const videoTx = pc.transceivers.find((tx) => tx.sender.track?.kind === "video")!;
    const sender = videoTx.sender as unknown as {
      getParameters: () => RTCRtpSendParameters;
      setParameters: (params: RTCRtpSendParameters) => Promise<void>;
    };

    const events: string[] = [];
    let releaseApply!: () => void;
    const origGet = sender.getParameters.bind(sender);
    const origSet = sender.setParameters.bind(sender);
    let blockNextSet = true;

    sender.getParameters = () => {
      events.push("getParameters");
      return origGet();
    };
    sender.setParameters = (params) => {
      events.push(`setParameters(active=${String(params.encodings?.[0]?.active)})`);
      if (blockNextSet) {
        blockNextSet = false;
        return new Promise<void>((resolve) => {
          releaseApply = () => {
            void origSet(params).then(resolve);
          };
        });
      }
      return origSet(params);
    };

    // Start reapplyEncoding, which acquires mediaQueue and blocks in setParameters
    const reapplyPromise = mesh.setDegradation("clarity");
    await Promise.resolve();
    expect(events).toEqual(["getParameters", "setParameters(active=true)"]);

    // While reapplyEncoding is in-flight, a control view=false message arrives
    control.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    await Promise.resolve();
    await Promise.resolve();

    // Must NOT call getParameters/setParameters concurrently before reapplyEncoding finishes
    expect(events).toEqual(["getParameters", "setParameters(active=true)"]);

    // Release reapplyEncoding; queued setSenderActive(false) runs only after reapplyEncoding completes
    releaseApply();
    await reapplyPromise;
    await new Promise((r) => setTimeout(r, 0));

    expect(events).toEqual([
      "getParameters",
      "setParameters(active=true)",
      "getParameters",
      "setParameters(active=false)",
      "getParameters",
    ]);
    expect(origGet().encodings?.[0]?.active).toBe(false);
  });

  it("applies dynamic per-viewer bitrate and start-bitrate budgets on cold-start for 4, 6, and 8 viewers", async () => {
    const videoSdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 102",
      "a=rtpmap:102 H264/90000",
      "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "",
    ].join("\r\n");
    const createOfferSpy = vi
      .spyOn(FakeRTCPeerConnection.prototype, "createOffer")
      .mockResolvedValue({ type: "offer", sdp: videoSdp });

    try {
      const cases = [
        { viewers: 4, expectedBitrate: 21_000_000, expectedStartKbps: 4000 },
        { viewers: 6, expectedBitrate: 14_000_000, expectedStartKbps: 2667 },
        { viewers: 8, expectedBitrate: 10_500_000, expectedStartKbps: 2000 },
      ];

      for (const { viewers, expectedBitrate, expectedStartKbps } of cases) {
        FakeRTCPeerConnection.instances = [];
        const signals: Array<{ to: string; data: SignalData }> = [];
        const mesh = new Mesh(
          "sharer",
          { ...opts, preset: QUALITY_PRESETS["1080p60"] },
          (to, data) => signals.push({ to, data }),
          cb(),
        );
        for (let i = 1; i <= viewers; i++) mesh.addMember(`viewer-${i}`, false);

        await mesh.setCapture(makeCapture(false));
        expect(FakeRTCPeerConnection.instances).toHaveLength(viewers);
        for (const pc of FakeRTCPeerConnection.instances) {
          expect(pc.senders[0]?.getParameters().encodings?.[0]?.maxBitrate).toBe(expectedBitrate);
          pc.onnegotiationneeded?.();
        }
        await new Promise((r) => setTimeout(r, 10));
        const offers = signals.filter((s) => s.data.k === "offer");
        expect(offers).toHaveLength(viewers);
        for (const offer of offers) {
          if (offer.data.k === "offer") {
            expect(offer.data.sdp).toContain(`x-google-start-bitrate=${expectedStartKbps}`);
          }
        }
      }
    } finally {
      createOfferSpy.mockRestore();
    }
  });

  it("re-budgets active senders on late-join, peer-leave, and viewer pause/resume while preserving active=false", async () => {
    const mesh = new Mesh(
      "sharer",
      { ...opts, preset: QUALITY_PRESETS["1080p60"] },
      () => {},
      cb(),
    );
    mesh.addMember("v1", false);
    mesh.addMember("v2", false);
    mesh.addMember("v3", false);
    await mesh.setCapture(makeCapture(false));

    const getBitrate = (idx: number) =>
      FakeRTCPeerConnection.instances[idx]?.senders[0]?.getParameters().encodings?.[0]?.maxBitrate;
    const getActive = (idx: number) =>
      FakeRTCPeerConnection.instances[idx]?.senders[0]?.getParameters().encodings?.[0]?.active;

    // 3 viewers -> full 24 Mbps ceiling
    expect([0, 1, 2].map(getBitrate)).toEqual([24_000_000, 24_000_000, 24_000_000]);

    // 4th viewer joins mid-share -> all 4 scale down to 21 Mbps
    mesh.addMember("v4", false);
    await new Promise((r) => setTimeout(r, 10));
    expect([0, 1, 2, 3].map(getBitrate)).toEqual([21_000_000, 21_000_000, 21_000_000, 21_000_000]);

    // 5th and 6th viewers join -> all 6 scale down to 14 Mbps
    mesh.addMember("v5", false);
    mesh.addMember("v6", false);
    await new Promise((r) => setTimeout(r, 10));
    expect([0, 1, 2, 3, 4, 5].map(getBitrate)).toEqual([
      14_000_000, 14_000_000, 14_000_000, 14_000_000, 14_000_000, 14_000_000,
    ]);

    // v5 and v6 pause viewing -> active viewers drops from 6 to 4, freeing budget to 21 Mbps
    // while keeping active=false on v5 and v6
    const ch5 = FakeRTCPeerConnection.instances[4]?.dataChannels[0];
    const ch6 = FakeRTCPeerConnection.instances[5]?.dataChannels[0];
    ch5?.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    ch6?.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
    await new Promise((r) => setTimeout(r, 10));
    expect([0, 1, 2, 3].map(getBitrate)).toEqual([21_000_000, 21_000_000, 21_000_000, 21_000_000]);
    expect(getActive(4)).toBe(false);
    expect(getActive(5)).toBe(false);

    // v5 resumes viewing -> active viewers increases to 5, scaling active senders to 16.8 Mbps
    ch5?.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
    await new Promise((r) => setTimeout(r, 10));
    expect([0, 1, 2, 3, 4].map(getBitrate)).toEqual([
      16_800_000, 16_800_000, 16_800_000, 16_800_000, 16_800_000,
    ]);
    expect(getActive(4)).toBe(true);
    expect(getActive(5)).toBe(false);

    // v5 leaves mid-share -> active viewers drops back to 4, scaling active senders to 21 Mbps
    mesh.removeMember("v5");
    await new Promise((r) => setTimeout(r, 10));
    expect([0, 1, 2, 3].map(getBitrate)).toEqual([21_000_000, 21_000_000, 21_000_000, 21_000_000]);
    expect(getActive(5)).toBe(false);
  });
});

describe("Mesh and PeerLink multi-sharer recovery", () => {
  const opts: MeshOptions = {
    iceServers: [{ urls: "stun:stun.example.com" }],
    preset: { label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
    codec: "h264",
    jitterBufferTargetMs: 0,
  };
  const makeCb = (): MeshCallbacks => ({
    onRemoteStream: vi.fn(),
    onRemoteStreamGone: vi.fn(),
    onConnectionState: vi.fn(),
  });
  const makeCapture = (): CaptureResult => {
    const video = { kind: "video", readyState: "live", contentHint: "motion" } as unknown as MediaStreamTrack;
    const audio = { kind: "audio", readyState: "live", contentHint: "music" } as unknown as MediaStreamTrack;
    const stream = {
      getTracks: () => [video, audio],
      getVideoTracks: () => [video],
      getAudioTracks: () => [audio],
    } as unknown as MediaStream;
    return { stream, video, audio };
  };
  const sdpWithSid = (sid: string, mCount = 3, withApp = true): string => {
    const lines = ["v=0", `o=- ${sid} 2 IN IP4 127.0.0.1`, "s=-"];
    if (withApp) lines.push("m=application 9 UDP/DTLS/SCTP webrtc-datachannel");
    const mediaNeeded = Math.max(0, mCount - (withApp ? 1 : 0));
    for (let i = 0; i < mediaNeeded; i++) {
      lines.push(i % 2 === 0 ? "m=video 9 UDP/TLS/RTP/SAVPF 96" : "m=audio 9 UDP/TLS/RTP/SAVPF 111");
    }
    return `${lines.join("\r\n")}\r\n`;
  };

  beforeEach(() => {
    FakeRTCPeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
      getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }),
    };
  });

  it("replaces a peer link immediately when remote control channel closes while sharing, backs off repeated closes, and opens control on peer-state(false)", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("1001", 3, true) });
      const pc1 = FakeRTCPeerConnection.instances[0]!;
      const dc1 = new FakeDataChannel("control");
      dc1.readyState = "connecting";
      pc1.ondatachannel?.({ channel: dc1 });
      // Closing before opening must NOT trigger remote-closed recovery
      dc1.readyState = "closed";
      dc1.onclose?.();
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);

      // Receiving a replacement control channel detaches old channel handlers
      const dc2 = new FakeDataChannel("control");
      dc2.readyState = "open";
      pc1.ondatachannel?.({ channel: dc2 });
      expect(dc1.onclose).toBeNull();

      await mesh.setCapture(makeCapture());
      // Remote closes PC while alice is sharing -> immediate replacement PC #2
      dc2.onclose?.();
      expect(pc1.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      const pc2 = FakeRTCPeerConnection.instances[1]!;
      // Because bob was still marked sharing and alice < bob, pc2 deferred control channel;
      // when peer-state(bob, false) arrives, ensureControlChannel opens it!
      expect(pc2.dataChannels).toHaveLength(0);
      mesh.setMemberSharing("bob", false);
      expect(pc2.dataChannels.map((c) => c.label)).toEqual(["control"]);

      // A second remote close within the 10s window backs off by 500ms instead of hammering
      const dcPc2 = pc2.dataChannels[0]!;
      dcPc2.onopen?.();
      dcPc2.onclose?.();
      expect(pc2.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(499);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeRTCPeerConnection.instances).toHaveLength(3);

      // Reaching connected resets replacement backoff so a subsequent close replaces immediately
      const pc3 = FakeRTCPeerConnection.instances[2]!;
      pc3.connectionState = "connected";
      pc3.onconnectionstatechange?.();
      const dcPc3 = pc3.dataChannels[0]!;
      dcPc3.onclose?.();
      expect(FakeRTCPeerConnection.instances).toHaveLength(4);

      // When NOT sharing, remote close drops the dead link and notifies onRemoteStreamGone
      const pc4 = FakeRTCPeerConnection.instances[3]!;
      mesh.setMemberSharing("bob", true);
      await mesh.setCapture(null);
      const dcPc4 = pc4.dataChannels[0]!;
      dcPc4.onclose?.();
      expect(pc4.closed).toBe(true);
      expect(mesh.peers()).toEqual([]);
      expect(cb.onRemoteStreamGone).toHaveBeenCalledWith("bob");
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces a stale PeerLink on fresh initial offer with a new SDP session ID and opens control channel when impolite offer lacks m=application", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const cb = makeCb();
    // zoe > bob so zoe is impolite and opens control if bob's offer lacks m=application
    const mesh = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), cb);
    mesh.addMember("bob", true);
    await mesh.setCapture(makeCapture());
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("2001", 3, true) });
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    expect(pc1.closed).toBe(false);

    // Bob creates a fresh PC (sid 2002) with m=2 (no m=application) and offers
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("2002", 2, false) });
    expect(pc1.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const pc2 = FakeRTCPeerConnection.instances[1]!;
    expect(pc2.closed).toBe(false);
    // zoe answered bob's offer and then opened control channel inside attachCapture
    expect(pc2.dataChannels.map((c) => c.label)).toEqual(["control"]);
    expect(pc2.transceivers).toHaveLength(2);

    // A late offer from retired session 2001 is dropped
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("2001", 3, true) });
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    expect(pc2.closed).toBe(false);
    mesh.close();
  });

  it("rejects stale >3 m-line renegotiation offers when unpaired or mismatched so m-lines never bloat", async () => {
    const cb = makeCb();
    const mesh = new Mesh("alice", opts, () => {}, cb);
    mesh.addMember("bob", true);

    // 1. No existing link + >3 m-line offer -> dropped (no PC created when viewer)
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("3001", 5, true) });
    expect(FakeRTCPeerConnection.instances).toHaveLength(0);

    // 2. Unpaired brand-new link (currentSid === null) + >3 m-line offer -> dropped (does not call SRD)
    await mesh.setCapture(makeCapture());
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    const srdSpy = vi.spyOn(pc1, "setRemoteDescription");
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("3001", 5, true) });
    expect(srdSpy).not.toHaveBeenCalled();

    // 3. Paired with sid 3002 (m=3) -> mismatched >3 m-line offer from sid 3003 is dropped
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("3002", 3, true) });
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("3003", 5, true) });
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(pc1.closed).toBe(false);

    // 4. Same session ID (3002) with m=5 renegotiation IS accepted and replaces the prior 3-section SDP
    const fiveSectionOffer = sdpWithSid("3002", 5, true);
    await mesh.handleSignal("bob", { k: "offer", sdp: fiveSectionOffer });
    expect(pc1.remoteDescription?.sdp).toContain("o=- 3002");
    expect((pc1.remoteDescription?.sdp.match(/^m=/gm) ?? []).length).toBe(5);
    mesh.close();
  });

  it("recovers from InvalidAccessError m-line mismatch without self-retiring same SID or racing queued signals", async () => {
    const cb = makeCb();
    const mesh = new Mesh("alice", opts, () => {}, cb);
    mesh.addMember("bob", true);
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4009", 3, true) });
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    const err = new Error("The order of m-lines doesn't match");
    err.name = "InvalidAccessError";
    pc1.setRemoteDescription = vi.fn().mockRejectedValue(err);

    // Fresh <=3 m-line offer with the SAME SID 4009 triggers fallback replacement onto PC #2
    // and MUST strictly serialize subsequent queued signals until PC #2 finishes applying the offer
    const pc2SrdGate = { resolve: () => {} };
    const pc2SrdWait = new Promise<void>((r) => { pc2SrdGate.resolve = r; });
    const events: string[] = [];
    const OrigCtor = FakeRTCPeerConnection;
    class InstrumentedPC extends OrigCtor {
      override async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
        if (FakeRTCPeerConnection.instances.length === 2) {
          events.push(`pc2:srd-start:${desc.type}`);
          await pc2SrdWait;
          await super.setRemoteDescription(desc);
          events.push(`pc2:srd-end:${desc.type}`);
          return;
        }
        await super.setRemoteDescription(desc);
      }
      override async addIceCandidate(c: RTCIceCandidateInit): Promise<void> {
        events.push(`ice:${c.candidate}`);
        await super.addIceCandidate(c);
      }
    }
    vi.stubGlobal("RTCPeerConnection", InstrumentedPC);

    const pOffer = mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4009", 3, true) });
    const pIce = mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "after-replace", sdpMid: "0", sdpMLineIndex: 0 } });
    await new Promise((r) => setTimeout(r, 5));
    expect(pc1.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    // Queued ICE must wait until pc2 finishes setRemoteDescription for the replacement offer
    expect(events).toEqual(["pc2:srd-start:offer"]);
    pc2SrdGate.resolve();
    await Promise.all([pOffer, pIce]);
    expect(events).toEqual(["pc2:srd-start:offer", "pc2:srd-end:offer", "ice:after-replace"]);

    const pc2 = FakeRTCPeerConnection.instances[1]!;
    expect(pc2.closed).toBe(false);
    // Same-SID 4009 was NOT self-retired: subsequent renegotiation offer with 4009 is accepted!
    await mesh.setCapture(makeCapture());
    pc2.signalingState = "have-local-offer";
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("4009", 5, true) });
    expect(pc2.signalingState).toBe("stable");
    expect(pc2.remoteDescription?.sdp).toContain("o=- 4009");

    // If an incompatible >3 m-line offer still throws on a paired link while sharing, it replaces link cleanly without applying >3 m-lines
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
    pc2.setRemoteDescription = vi.fn().mockRejectedValue(err);
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4009", 5, true) });
    expect(pc2.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    mesh.close();
  });

  it("retires stale answers when sharing, protects viewers from stray answers, and replaces non-connected poisoned sharer links", async () => {
    const cb = makeCb();
    const mesh = new Mesh("alice", opts, () => {}, cb);
    mesh.addMember("bob", true);

    // 1. Viewer (capture === null) ignores stray answers without retiring SIDs or closing connecting links
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5000", 3, true) });
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("5000", 3, true) });
    const viewerPc = FakeRTCPeerConnection.instances[0]!;
    viewerPc.connectionState = "connecting";
    // Mismatched stray answer 5001 while viewer is connecting must NOT tear down viewerPc or retire 5001
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5001", 3, true) });
    expect(viewerPc.closed).toBe(false);
    // Legitimate fresh offer from 5001 still works because viewer did not retire 5001
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("5001", 3, true) });
    expect(viewerPc.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    mesh.removePeer("bob");

    // 2. Sharer retires answers arriving with no open link or while stable before offering
    await mesh.setCapture(makeCapture());
    mesh.removePeer("bob");
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5002", 3, true) });
    mesh.addPeer("bob");
    const pc1 = FakeRTCPeerConnection.instances[3]!;
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5003", 3, true) });
    pc1.signalingState = "have-local-offer";
    const srdSpy = vi.spyOn(pc1, "setRemoteDescription");
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5002", 3, true) });
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5003", 3, true) });
    expect(srdSpy).not.toHaveBeenCalled();

    // Poison pc1 with unseen stale answer 5004 (connectionState stays "connecting", not "connected")
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5004", 3, true) });
    expect(pc1.signalingState).toBe("stable");
    pc1.connectionState = "connecting";

    // Real answer 5005 arrives with mismatched SID while not connected -> retires 5004 and replaces pc1 with pc2!
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5005", 3, true) });
    expect(pc1.closed).toBe(true);
    expect(FakeRTCPeerConnection.instances).toHaveLength(5);

    // Once pc2 is connected with 5006, a stray answer 5007 does NOT tear down pc2
    const pc2 = FakeRTCPeerConnection.instances[4]!;
    pc2.signalingState = "have-local-offer";
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5006", 3, true) });
    pc2.connectionState = "connected";
    await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("5007", 3, true) });
    expect(pc2.closed).toBe(false);
    expect(FakeRTCPeerConnection.instances).toHaveLength(5);
    mesh.close();
  });

  it("caps per-peer replacement DoS across rotating SDP session IDs and repeated connected->close cycles", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.setCapture(makeCapture());
      // Initial pairing on pc1
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9000", 3, true) });
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);

      // 20 rotating-SID offers within 10s must cap replacements at MAX_AUTO_REPLACEMENTS = 6
      for (let i = 1; i <= 20; i++) {
        await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid(`90${i}`, 3, true) });
      }
      expect(FakeRTCPeerConnection.instances).toHaveLength(7); // 1 initial + 6 replacements

      // Advance past 10s window -> window resets; now verify connected->dc.onclose cycling CANNOT bypass the 6/10s cap
      await vi.advanceTimersByTimeAsync(10_500);
      mesh.setMemberSharing("bob", false);
      const baseCount = FakeRTCPeerConnection.instances.length;
      for (let i = 0; i < 12; i++) {
        const cur = FakeRTCPeerConnection.instances.at(-1)!;
        if (cur.closed) break;
        cur.connectionState = "connected";
        cur.onconnectionstatechange?.();
        const dc = cur.dataChannels[0] ?? new FakeDataChannel("control");
        if (!cur.dataChannels.length) cur.ondatachannel?.({ channel: dc });
        dc.onclose?.();
      }
      expect(FakeRTCPeerConnection.instances.length - baseCount).toBe(6);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves duplicate control channel glare deterministically, checks SDP m=application, and avoids premature video-less offers", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    const cb = makeCb();

    // 1. Polite peer (alice < bob) yields to incoming remote control channel and closes local duplicate;
    //    superseded remote channel is closed cleanly (at most 1 active); SDP m=application prevents extra local channel
    const alice = new Mesh("alice", opts, (to, data) => signals.push({ to, data }), cb);
    alice.addMember("bob", false);
    await alice.setCapture(makeCapture());
    const alicePc = FakeRTCPeerConnection.instances[0]!;
    const localCh = alicePc.dataChannels[0]!;
    expect(localCh.readyState).toBe("open");

    const remoteCh1 = new FakeDataChannel("control");
    alicePc.ondatachannel?.({ channel: remoteCh1 });
    expect(localCh.readyState).toBe("closed");

    // Superseding remote control channel closes the prior one without firing remote-closed recovery
    const remoteCh2 = new FakeDataChannel("control");
    alicePc.ondatachannel?.({ channel: remoteCh2 });
    expect(remoteCh1.readyState).toBe("closed");
    expect(remoteCh1.onclose).toBeNull();
    expect(alicePc.closed).toBe(false);

    // SDP already has m=application -> setMemberSharing(false) must NOT open a second local channel
    alicePc.remoteDescription = { type: "offer", sdp: sdpWithSid("7100", 3, true) };
    remoteCh2.readyState = "closed";
    alice.setMemberSharing("bob", true);
    alice.setMemberSharing("bob", false);
    expect(alicePc.dataChannels).toHaveLength(1);
    alice.close();

    // 2. Impolite peer (zoe > bob):
    //    (a) Rejects incoming duplicate control channel when local control channel is active
    //    (b) Opens control channel on fresh !existing offer lacking m=application WITHOUT sending a video-less offer
    FakeRTCPeerConnection.instances = [];
    signals.length = 0;
    const zoe = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), cb);
    zoe.addMember("bob", true);
    // Start sharing with bob already sharing: temporarily remove link to hit !existing offer branch while sharing
    await zoe.setCapture(makeCapture());
    const zoePc1 = FakeRTCPeerConnection.instances[0]!;
    const dupFromBob = new FakeDataChannel("control");
    zoePc1.ondatachannel?.({ channel: dupFromBob });
    expect(dupFromBob.readyState).toBe("closed");

    zoe.removePeer("bob");
    signals.length = 0;
    // Instrument createDataChannel to fire onnegotiationneeded synchronously (like Chrome)
    const OrigPC = FakeRTCPeerConnection;
    class SyncNegPC extends OrigPC {
      override createDataChannel(label: string, init?: RTCDataChannelInit): FakeDataChannel {
        const ch = super.createDataChannel(label, init);
        this.onnegotiationneeded?.();
        return ch;
      }
      override addTransceiver(trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit): RTCRtpTransceiver {
        const tx = super.addTransceiver(trackOrKind, init);
        this.onnegotiationneeded?.();
        return tx;
      }
    }
    vi.stubGlobal("RTCPeerConnection", SyncNegPC);

    // Bob's fresh offer lacks m=application -> zoe (!existing) creates link, answers, opens control INSIDE attachCapture
    await zoe.handleSignal("bob", { k: "offer", sdp: sdpWithSid("7200", 2, false) });
    await new Promise((r) => setTimeout(r, 10));
    const zoePc2 = FakeRTCPeerConnection.instances[1]!;
    expect(zoePc2.dataChannels.map((c) => c.label)).toEqual(["control"]);
    expect(zoePc2.transceivers).toHaveLength(2);
    // Only ONE offer sent (after transceivers attached), zero premature video-less offers!
    const sentOffers = signals.filter((s) => s.data.k === "offer");
    expect(sentOffers).toHaveLength(1);
    zoe.close();
  });

  it("catches background attachCapture rejections and prevents setCapture/replaceLinkForOffer double-attach races", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cb = makeCb();
      const mesh = new Mesh("zoe", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.setCapture(makeCapture());

      // 1. Background attachCapture failure on addMember while sharing is caught cleanly
      const OrigPC = FakeRTCPeerConnection;
      class FailingParamPC extends OrigPC {
        override addTransceiver(trackOrKind: MediaStreamTrack | string, init?: RTCRtpTransceiverInit): RTCRtpTransceiver {
          const tx = super.addTransceiver(trackOrKind, init);
          if (typeof trackOrKind !== "string" && trackOrKind.kind === "video") {
            tx.sender.setParameters = () => Promise.reject(new Error("encoder-fail"));
          }
          return tx;
        }
      }
      vi.stubGlobal("RTCPeerConnection", FailingParamPC);
      mesh.addMember("carol", false);
      await new Promise((r) => setTimeout(r, 10));
      expect(warnSpy).toHaveBeenCalledWith("[mesh] attachCapture carol", expect.any(Error));
      mesh.removeMember("carol");

      // 2. Concurrent setCapture during replaceLinkForOffer skips stale background attachCapture but still opens control
      vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
      const bobPc1 = FakeRTCPeerConnection.instances[0]!;
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("8100", 3, true) });
      expect(bobPc1.closed).toBe(false);

      const gate = { resolve: () => {} };
      const wait = new Promise<void>((r) => { gate.resolve = r; });
      class DelayedSrdPC extends OrigPC {
        override async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
          await wait;
          await super.setRemoteDescription(desc);
        }
      }
      vi.stubGlobal("RTCPeerConnection", DelayedSrdPC);

      const replacePromise = mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("8101", 2, false) });
      await new Promise((r) => setTimeout(r, 5));
      const bobPc2 = FakeRTCPeerConnection.instances.at(-1)!;
      // Concurrent setCapture bumps captureSeq and attaches cap2 directly to bobPc2
      const cap2 = makeCapture();
      const setCapPromise = mesh.setCapture(cap2);
      gate.resolve();
      await Promise.all([replacePromise, setCapPromise]);
      // Control channel was ensured and cap2 video track is attached once (no stale cap1 overwrite!)
      expect(bobPc2.dataChannels.map((c) => c.label)).toEqual(["control"]);
      expect(bobPc2.transceivers[0]?.sender.track).toBe(cap2.video);
      mesh.close();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("escalates unanswered renegotiation offers to link replacement on connected links even if rollback fails", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("zoe", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.setCapture(makeCapture());
      const pc1 = FakeRTCPeerConnection.instances[0]!;
      pc1.connectionState = "connected";
      pc1.remoteDescription = { type: "answer", sdp: sdpWithSid("8500", 3, true) };
      pc1.signalingState = "have-local-offer";
      // Trigger watchdog via connectionstatechange
      pc1.onconnectionstatechange?.();
      // Simulate rollback failing on first retry at 5s
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      pc1.setLocalDescription = vi.fn().mockRejectedValue(new Error("rollback-failed"));

      await vi.advanceTimersByTimeAsync(5_000);
      expect(pc1.closed).toBe(false);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);

      // At +5s (10s total), watchdog escalates to onStalled() and replaces pc1 with pc2!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pc1.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      warnSpy.mockRestore();
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("buffers early ICE candidates until remoteDescription is set, serializes concurrent signals, and skips reemit on ended video tracks", async () => {
    const cb = makeCb();
    const mesh = new Mesh("alice", opts, () => {}, cb);
    mesh.addMember("bob", true);
    await mesh.setCapture(makeCapture());
    const pc = FakeRTCPeerConnection.instances[0]!;

    // ICE arriving while remoteDescription is null is buffered, not passed to addIceCandidate early
    await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 } });
    expect(pc.addedCandidates).toHaveLength(0);

    // Concurrent answer + offer execute in strict order via signalQueue and flush buffered ICE
    const gate = { resolve: () => {} };
    const firstSrdWait = new Promise<void>((r) => { gate.resolve = r; });
    const origSrd = pc.setRemoteDescription.bind(pc);
    const srdOrder: string[] = [];
    pc.setRemoteDescription = async (desc: RTCSessionDescriptionInit) => {
      srdOrder.push(`start:${desc.type}`);
      if (desc.type === "answer") await firstSrdWait;
      await origSrd(desc);
      srdOrder.push(`end:${desc.type}`);
    };
    pc.signalingState = "have-local-offer";
    const pAns = mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("6001", 3, true) });
    const pOff = mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("6001", 5, true) });
    await new Promise((r) => setTimeout(r, 5));
    expect(srdOrder).toEqual(["start:answer"]);
    gate.resolve();
    await Promise.all([pAns, pOff]);
    expect(srdOrder).toEqual(["start:answer", "end:answer", "start:offer", "end:offer"]);
    expect(pc.addedCandidates).toHaveLength(1);
    expect(pc.addedCandidates[0]?.candidate).toBe("c1");

    // reemitRemoteStream must NOT re-emit a retained stream whose video track has ended
    const endedVideo = { kind: "video", readyState: "ended", addEventListener: vi.fn() } as unknown as MediaStreamTrack;
    const endedStream = { getVideoTracks: () => [endedVideo] } as unknown as MediaStream;
    pc.ontrack?.({ track: endedVideo, streams: [endedStream], receiver: {} as RTCRtpReceiver } as unknown as RTCTrackEvent);
    vi.mocked(cb.onRemoteStream).mockClear();
    mesh.setMemberSharing("bob", false);
    mesh.setMemberSharing("bob", true);
    expect(cb.onRemoteStream).not.toHaveBeenCalled();
    mesh.close();
  });

  it("recovers stalled links via watchdog ICE restart then replacement, and reconciles links on resume and peer rejoin", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<{ to: string; data: SignalData }> = [];
      const cb = makeCb();
      const mesh = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), cb);
      mesh.addMember("bob", false);
      mesh.addMember("carol", true);
      await mesh.setCapture(makeCapture());
      const bobPc = FakeRTCPeerConnection.instances[0]!;
      const carolPc = FakeRTCPeerConnection.instances[1]!;

      // Bob reaches stable with remoteDescription, but ICE stalls in "new":
      // 4s -> restartIce() + retryOffer(); answer arrives while still "new"; +4s -> escalates and replaces bobPc!
      bobPc.signalingState = "have-local-offer";
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("7001", 3, true) });
      expect(bobPc.connectionState).toBe("new");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(bobPc.restartIceCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(bobPc.signalingState).toBe("have-local-offer");
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("7001", 3, true) });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(bobPc.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(3);

      // Carol is connected, bob's new pc3 is still "new", carolPc has an unanswered renegotiation offer
      const bobPc2 = FakeRTCPeerConnection.instances[2]!;
      carolPc.connectionState = "connected";
      carolPc.remoteDescription = { type: "answer", sdp: sdpWithSid("7002", 3, true) };
      carolPc.signalingState = "have-local-offer";
      const rollbackSpy = vi.spyOn(carolPc, "setLocalDescription");

      // reconcileAfterResume keeps connected carolPc (and retries its unanswered offer),
      // while replacing non-connected bobPc2 with a fresh PC and notifying onRemoteStreamGone
      vi.mocked(cb.onRemoteStreamGone).mockClear();
      mesh.reconcileAfterResume();
      await vi.advanceTimersByTimeAsync(10);
      expect(carolPc.closed).toBe(false);
      expect(rollbackSpy).toHaveBeenCalledWith({ type: "rollback" });
      expect(bobPc2.closed).toBe(true);
      expect(cb.onRemoteStreamGone).toHaveBeenCalledWith("bob");
      expect(FakeRTCPeerConnection.instances).toHaveLength(4);

      // reconnectPeerIfUnhealthy retries unanswered offer on connected have-local-offer link,
      // keeps healthy connected stable link, and notifies onRemoteStreamGone when dropping disconnected link
      rollbackSpy.mockClear();
      carolPc.signalingState = "have-local-offer";
      mesh.reconnectPeerIfUnhealthy("carol");
      await vi.advanceTimersByTimeAsync(10);
      expect(carolPc.closed).toBe(false);
      expect(rollbackSpy).toHaveBeenCalledWith({ type: "rollback" });

      carolPc.signalingState = "stable";
      mesh.reconnectPeerIfUnhealthy("carol");
      expect(carolPc.closed).toBe(false);

      vi.mocked(cb.onRemoteStreamGone).mockClear();
      carolPc.connectionState = "disconnected";
      mesh.reconnectPeerIfUnhealthy("carol");
      expect(carolPc.closed).toBe(true);
      expect(cb.onRemoteStreamGone).toHaveBeenCalledWith("carol");
      expect(FakeRTCPeerConnection.instances).toHaveLength(5);

      // Reconcile drops non-wanted links cleanly when neither side shares
      await mesh.setCapture(null);
      mesh.setMemberSharing("carol", false);
      mesh.reconcileAfterResume();
      expect(mesh.peers()).toEqual([]);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never deadlocks per-peer signaling when pc.close() leaves setRemoteDescription permanently pending (W3C WebRTC spec)", async () => {
    const cb = makeCb();
    const mesh = new Mesh("alice", opts, () => {}, cb);
    mesh.addMember("viewer", false);
    await mesh.setCapture(makeCapture());
    const pc1 = FakeRTCPeerConnection.instances[0]!;
    pc1.signalingState = "have-local-offer";
    // Simulate Chromium leaving setRemoteDescription unsettled forever once pc.close() runs
    pc1.setRemoteDescription = () => new Promise<void>(() => {});

    const hungAnswer = mesh.handleSignal("viewer", { k: "answer", sdp: sdpWithSid("8001", 3, true) });
    // Stopping share closes pc1 while setRemoteDescription is still pending
    await mesh.setCapture(null);
    await hungAnswer;

    // Starting share again creates pc2 and MUST process viewer's new answer cleanly without hanging!
    await mesh.setCapture(makeCapture());
    const pc2 = FakeRTCPeerConnection.instances[1]!;
    pc2.signalingState = "have-local-offer";
    await mesh.handleSignal("viewer", { k: "answer", sdp: sdpWithSid("8002", 3, true) });
    expect(pc2.signalingState).toBe("stable");
    expect(pc2.remoteDescription?.sdp).toContain("o=- 8002");
    mesh.close();
  });

  it("invalidates queued signals and pending replacement timers on Mesh.close() so no PeerConnection leaks", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9100", 3, true) });
      const pc1 = FakeRTCPeerConnection.instances[0]!;
      pc1.setRemoteDescription = () => new Promise<void>(() => {});

      // Queue an in-flight offer and a second queued fresh offer behind it
      const p1 = mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9100", 5, true) });
      const p2 = mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9101", 3, true) });
      mesh.close();
      await Promise.all([p1, p2]);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);

      // Signals arriving after close() are ignored without allocating new PCs
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9102", 3, true) });
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);

      // Pending replacement backoff timer is also cancelled by close()
      const mesh2 = new Mesh("alice", opts, () => {}, cb);
      mesh2.addMember("bob", false);
      await mesh2.setCapture(makeCapture());
      const m2Pc1 = FakeRTCPeerConnection.instances[1]!;
      m2Pc1.dataChannels[0]!.onclose?.(); // immediate -> m2Pc2
      const m2Pc2 = FakeRTCPeerConnection.instances[2]!;
      m2Pc2.dataChannels[0]!.onclose?.(); // armed 500ms timer
      mesh2.close();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules one post-window recovery retry after replacement budget exhaustion, respects exponential backoff, and cancels timers on state changes", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", false);
      await mesh.setCapture(makeCapture());

      // Non-connected connectionState change must NOT reset consecutive backoff
      const pc1 = FakeRTCPeerConnection.instances[0]!;
      pc1.dataChannels[0]!.onclose?.(); // #1 immediate -> pc2
      const pc2 = FakeRTCPeerConnection.instances[1]!;
      pc2.connectionState = "connecting";
      pc2.onconnectionstatechange?.();
      pc2.dataChannels[0]!.onclose?.(); // #2 -> 500ms backoff
      await vi.advanceTimersByTimeAsync(499);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeRTCPeerConnection.instances).toHaveLength(3);

      // #3 -> 1000ms exponential backoff (500 * 2^1, NOT 500 / 2^1)
      const pc3 = FakeRTCPeerConnection.instances[2]!;
      pc3.dataChannels[0]!.onclose?.();
      await vi.advanceTimersByTimeAsync(999);
      expect(FakeRTCPeerConnection.instances).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeRTCPeerConnection.instances).toHaveLength(4);

      // Burn remaining 3 replacements in window (#4, #5, #6) via connected->close so delay stays 0
      for (let i = 0; i < 3; i++) {
        const cur = FakeRTCPeerConnection.instances.at(-1)!;
        cur.connectionState = "connected";
        cur.onconnectionstatechange?.();
        cur.dataChannels[0]!.onclose?.();
      }
      expect(FakeRTCPeerConnection.instances).toHaveLength(7);

      // 7th close hits budget cap (6/10s) -> closes pc7 and schedules ONE retry at exact 10s window boundary
      const pc7 = FakeRTCPeerConnection.instances.at(-1)!;
      pc7.connectionState = "connected";
      pc7.onconnectionstatechange?.();
      pc7.dataChannels[0]!.onclose?.();
      expect(pc7.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(7);

      // Still inside 10s window (elapsed 1500ms + 8499ms = 9999ms) -> no 8th PC yet
      await vi.advanceTimersByTimeAsync(8_499);
      expect(FakeRTCPeerConnection.instances).toHaveLength(7);
      // At exact 10_000ms boundary -> post-window recovery timer fires and allocates pc8!
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeRTCPeerConnection.instances).toHaveLength(8);

      // Verify pc8 was created via scheduleLinkReplacement (windowCount=1, consecutive=1),
      // so closing pc8 arms a 500ms backoff timer instead of replacing immediately!
      const pc8 = FakeRTCPeerConnection.instances[7]!;
      pc8.dataChannels[0]!.onclose?.(); // arms 500ms timer
      expect(FakeRTCPeerConnection.instances).toHaveLength(8);
      expect(vi.getTimerCount()).toBe(1);
      // replaceLinkForOffer cancels the pending 500ms backoff timer immediately
      mesh.setMemberSharing("bob", true);
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("9200", 3, true) });
      expect(vi.getTimerCount()).toBe(0);
      const countAfterOffer = FakeRTCPeerConnection.instances.length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeRTCPeerConnection.instances).toHaveLength(countAfterOffer);

      // Verify reconcileAfterResume & reconnectPeerIfUnhealthy cancel pending replacement timers
      const curPc = FakeRTCPeerConnection.instances.at(-1)!;
      mesh.setMemberSharing("bob", false);
      const dcCur = curPc.dataChannels[0] ?? new FakeDataChannel("control");
      if (!curPc.dataChannels.length) curPc.ondatachannel?.({ channel: dcCur });
      dcCur.onclose?.(); // arms backoff timer
      expect(vi.getTimerCount()).toBe(1);
      mesh.reconcileAfterResume();
      expect(vi.getTimerCount()).toBe(0);

      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // immediate
      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // arms 500ms timer
      expect(vi.getTimerCount()).toBe(1);
      mesh.reconnectPeerIfUnhealthy("bob");
      expect(vi.getTimerCount()).toBe(0);

      // Verify scheduled timer does not recreate link if capture stops before deadline
      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // immediate
      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // arms 500ms timer
      const beforeStop = FakeRTCPeerConnection.instances.length;
      await mesh.setCapture(null);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeRTCPeerConnection.instances).toHaveLength(beforeStop);

      // Verify removeMember cancels pending replacement timer and prevents recreation
      await mesh.setCapture(makeCapture());
      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // immediate
      FakeRTCPeerConnection.instances.at(-1)!.dataChannels[0]!.onclose?.(); // arms 500ms timer
      expect(vi.getTimerCount()).toBe(1);
      const beforeRemove = FakeRTCPeerConnection.instances.length;
      mesh.removeMember("bob");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeRTCPeerConnection.instances).toHaveLength(beforeRemove);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels superseded channel deferred view callback on control-channel replacement while preserving rate limit and desiredView", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", false);
      await mesh.setCapture(makeCapture());
      const pc = FakeRTCPeerConnection.instances[0]!;
      const oldCh = pc.dataChannels[0]!;

      // Fill the 20-message 1s window on oldCh, then enqueue a deferred want=false on oldCh
      for (let i = 0; i < 20; i++) {
        oldCh.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      }
      oldCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(mesh.isPeerViewing("bob")).toBe(true);

      // Queue outbound desiredView and replace oldCh with incoming remote newCh (alice is polite)
      mesh.setMemberSharing("bob", true);
      mesh.setViewing("bob", false);
      const newCh = new FakeDataChannel("control");
      newCh.readyState = "connecting";
      pc.ondatachannel?.({ channel: newCh });
      expect(oldCh.readyState).toBe("closed");

      // Advance past oldCh's deferred flush window -> oldCh's want=false MUST NOT have fired!
      await vi.advanceTimersByTimeAsync(1_500);
      expect(mesh.isPeerViewing("bob")).toBe(true);

      // Opening newCh flushes the preserved outbound desiredView request
      newCh.readyState = "open";
      newCh.onopen?.();
      expect(newCh.sent).toEqual([JSON.stringify({ c: "view", want: false })]);

      // Rate limit on newCh still works and defers excess messages until next window
      for (let i = 0; i < 20; i++) {
        newCh.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      }
      newCh.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(mesh.isPeerViewing("bob")).toBe(true);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(mesh.isPeerViewing("bob")).toBe(false);
      mesh.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits remoteSessionId only after setRemoteDescription succeeds and isolates createAnswer failures from incompatible-offer handling", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", true);
      await mesh.setCapture(makeCapture());
      const pc1 = FakeRTCPeerConnection.instances[0]!;

      // 1. Non-incompatible setRemoteDescription error logs exact message and does NOT commit SID or replace PC
      pc1.setRemoteDescription = vi.fn().mockRejectedValueOnce(new Error("syntax-fail"));
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4300", 3, true) });
      expect(errSpy).toHaveBeenCalledWith("[mesh] setDescription(offer) failed for bob", expect.any(Error));
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(pc1.closed).toBe(false);

      // 2. Incompatible error on an ANSWER does NOT return "incompatible-offer" or replace PC
      const accessErr = new Error("The order of m-lines doesn't match");
      accessErr.name = "InvalidAccessError";
      pc1.signalingState = "have-local-offer";
      pc1.setRemoteDescription = vi.fn().mockRejectedValueOnce(accessErr);
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("4301", 3, true) });
      expect(errSpy).toHaveBeenCalledWith("[mesh] setDescription(answer) failed for bob", accessErr);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(pc1.closed).toBe(false);

      // 3. setRemoteDescription succeeds (committing SID 4321), then createAnswer throws InvalidAccessError:
      //    must NOT rollback remoteSessionId and must NOT trigger incompatible-offer replacement!
      pc1.signalingState = "stable";
      pc1.setRemoteDescription = FakeRTCPeerConnection.prototype.setRemoteDescription.bind(pc1);
      pc1.createAnswer = vi.fn().mockRejectedValueOnce(accessErr);
      errSpy.mockClear();
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4321", 3, true) });
      expect(errSpy).toHaveBeenCalledWith("[mesh] answer failed for bob", accessErr);
      expect(FakeRTCPeerConnection.instances).toHaveLength(1);
      expect(pc1.closed).toBe(false);

      // Proof that SID 4321 stayed committed: a subsequent fresh offer with SID 4322 sees currentSid="4321" !== "4322" and replaces pc1!
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("4322", 3, true) });
      expect(pc1.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);
      mesh.close();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("enforces Mesh retired-SID ring cap, polite remoteSharing stall stagger, unpaired incompatible-offer recovery, and budget/reconcile guards", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cb = makeCb();
      const mesh = new Mesh("alice", opts, () => {}, cb);
      mesh.addMember("bob", true);
      mesh.addMember("carol", false);
      await mesh.setCapture(makeCapture());

      // 1. Polite peer (alice < bob): remoteSharing=true staggers stall ICE restart to 5.5s, whereas remoteSharing=false uses 4s
      const bobPc = FakeRTCPeerConnection.instances[0]!;
      const carolPc = FakeRTCPeerConnection.instances[1]!;
      bobPc.signalingState = "have-local-offer";
      carolPc.signalingState = "have-local-offer";
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("r0", 3, true) });
      await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid("c0", 3, true) });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(carolPc.restartIceCalls).toBe(1);
      expect(bobPc.restartIceCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(bobPc.restartIceCalls).toBe(1);

      // 2. Retired SID ring cap (MAX_RETIRED_SIDS = 8): retiring 9 SIDs evicts the oldest (r1) while keeping r2..r9 retired
      mesh.removePeer("carol");
      for (let i = 1; i <= 9; i++) {
        await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid(`r${i}`, 3, true) });
      }
      mesh.addPeer("carol");
      const carolPc2 = FakeRTCPeerConnection.instances.at(-1)!;
      carolPc2.signalingState = "have-local-offer";
      const carolSrdSpy = vi.spyOn(carolPc2, "setRemoteDescription");
      await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid("r2", 3, true) });
      expect(carolSrdSpy).not.toHaveBeenCalled();
      await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid("r1", 3, true) });
      expect(carolSrdSpy).toHaveBeenCalledTimes(1);

      // removeMember clears retired SIDs so r9 is accepted after carol rejoins
      mesh.removeMember("carol");
      mesh.addMember("carol", false);
      const carolPc3 = FakeRTCPeerConnection.instances.at(-1)!;
      carolPc3.signalingState = "have-local-offer";
      await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid("r9", 3, true) });
      expect(carolPc3.remoteDescription?.sdp).toContain("o=- r9");

      // 3. !existing + >3 m-line offer while sharing schedules link replacement; currentSid===null incompatible <=3 m-line offer recovers
      mesh.removePeer("carol");
      const beforeReneg = FakeRTCPeerConnection.instances.length;
      await mesh.handleSignal("carol", { k: "offer", sdp: sdpWithSid("reneg1", 5, true) });
      expect(FakeRTCPeerConnection.instances).toHaveLength(beforeReneg + 1);

      const unpairedPc = FakeRTCPeerConnection.instances.at(-1)!;
      const accessErr = new Error("The order of m-lines doesn't match");
      accessErr.name = "InvalidAccessError";
      unpairedPc.setRemoteDescription = vi.fn().mockRejectedValueOnce(accessErr);
      await mesh.handleSignal("carol", { k: "offer", sdp: sdpWithSid("unp1", 2, false) });
      expect(unpairedPc.closed).toBe(true);
      const replacedCarolPc = FakeRTCPeerConnection.instances.at(-1)!;
      // Polite alice < carol receiving offer without m=application must NOT open local control channel
      expect(replacedCarolPc.dataChannels).toHaveLength(0);

      // 4. Connected sharer receiving mismatched answer SID retires that SID so later offers with it are dropped
      replacedCarolPc.connectionState = "connected";
      replacedCarolPc.onconnectionstatechange?.();
      await mesh.handleSignal("carol", { k: "answer", sdp: sdpWithSid("retire-me", 3, true) });
      const countBeforeRetired = FakeRTCPeerConnection.instances.length;
      await mesh.handleSignal("carol", { k: "offer", sdp: sdpWithSid("retire-me", 3, true) });
      expect(FakeRTCPeerConnection.instances).toHaveLength(countBeforeRetired);

      // 5. syncSendingBudgets rejection logs warning; removePeer updates remaining sibling's bitrate
      const siblingSender = FakeRTCPeerConnection.instances[0]!.transceivers[0]!.sender;
      const siblingSetParamsSpy = vi.spyOn(siblingSender, "setParameters").mockRejectedValue(new Error("budget-err"));
      mesh.removePeer("carol");
      await vi.advanceTimersByTimeAsync(10);
      expect(warnSpy).toHaveBeenCalledWith("[mesh] syncSendingBudgets bob", expect.any(Error));
      siblingSetParamsSpy.mockRestore();

      // 6. reconnectPeerIfUnhealthy ignores unknown peers, adds missing link while sharing, and does not add link when viewer
      const countBeforeGhost = FakeRTCPeerConnection.instances.length;
      mesh.reconnectPeerIfUnhealthy("ghost");
      expect(FakeRTCPeerConnection.instances).toHaveLength(countBeforeGhost);
      mesh.reconnectPeerIfUnhealthy("carol"); // carol has no link while sharing -> addPeer("carol")
      expect(FakeRTCPeerConnection.instances).toHaveLength(countBeforeGhost + 1);

      // Viewer guards: handleIncompatibleOffer with >3 m-lines does not close viewer link; reconnectPeerIfUnhealthy does not addPeer; reconcileAfterResume drops unwanted link
      await mesh.setCapture(null);
      mesh.setMemberSharing("carol", true);
      await mesh.handleSignal("carol", { k: "offer", sdp: sdpWithSid("v1", 3, true) });
      const viewerCarolPc = FakeRTCPeerConnection.instances.at(-1)!;
      viewerCarolPc.setRemoteDescription = vi.fn().mockRejectedValueOnce(accessErr);
      await mesh.handleSignal("carol", { k: "offer", sdp: sdpWithSid("v1", 5, true) });
      expect(viewerCarolPc.closed).toBe(false);

      viewerCarolPc.connectionState = "disconnected";
      const countBeforeViewerReconn = FakeRTCPeerConnection.instances.length;
      mesh.reconnectPeerIfUnhealthy("carol");
      expect(viewerCarolPc.closed).toBe(false);
      expect(FakeRTCPeerConnection.instances).toHaveLength(countBeforeViewerReconn);

      viewerCarolPc.connectionState = "closed";
      mesh.reconnectPeerIfUnhealthy("carol");
      expect(viewerCarolPc.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(countBeforeViewerReconn);

      // Unwanted link manually opened while neither side shares is cleaned up by reconcileAfterResume
      mesh.setMemberSharing("carol", false);
      mesh.addPeer("carol");
      const unwantedPc = FakeRTCPeerConnection.instances.at(-1)!;
      mesh.reconcileAfterResume();
      expect(unwantedPc.closed).toBe(true);
      mesh.close();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("verifies PeerLink transceiver init, ICE error/ignoreOffer guards, retryUnansweredOffer re-offer/null-RD escalation, local SDP control check, and error logging", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const signals: Array<{ to: string; data: SignalData }> = [];
      const cb = makeCb();
      const mesh = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), cb);
      mesh.addMember("bob", false);

      // 1. Audio-null capture passes "audio" kind and { direction: "sendonly", streams: [cap.stream] }
      const videoOnlyCap = { ...makeCapture(), audio: null };
      await mesh.setCapture(videoOnlyCap);
      const pc1 = FakeRTCPeerConnection.instances[0]!;
      expect(pc1.transceiverCalls).toEqual([
        { trackOrKind: videoOnlyCap.video, init: { direction: "sendonly", streams: [videoOnlyCap.stream] } },
        { trackOrKind: "audio", init: { direction: "sendonly", streams: [videoOnlyCap.stream] } },
      ]);

      // 2. reapplyCodec invokes setCodecPreferences on video transceiver (clear initial call first)
      (globalThis as unknown as { RTCRtpSender: { getCapabilities: unknown } }).RTCRtpSender = {
        getCapabilities: () => ({ codecs: [{ mimeType: "video/AV1" }, { mimeType: "video/H264" }] }),
      };
      const codecPrefSpy = vi.spyOn(pc1.transceivers[0]!, "setCodecPreferences");
      codecPrefSpy.mockClear();
      mesh.setCodec("av1");
      expect(codecPrefSpy).toHaveBeenCalledTimes(1);

      // 3. retryUnansweredOffer with remoteDescription === null immediately escalates to link replacement (onStalled)
      pc1.remoteDescription = null;
      pc1.signalingState = "have-local-offer";
      pc1.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pc1.closed).toBe(true);
      expect(FakeRTCPeerConnection.instances).toHaveLength(2);

      // 4. Connected have-local-offer with remoteDescription !== null rolls back AND sends a new offer at 5s
      const pc2 = FakeRTCPeerConnection.instances[1]!;
      pc2.connectionState = "connected";
      pc2.remoteDescription = { type: "answer", sdp: sdpWithSid("p2", 3, true) };
      pc2.signalingState = "have-local-offer";
      pc2.onconnectionstatechange?.();
      signals.length = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(signals.filter((s) => s.data.k === "offer").length).toBeGreaterThanOrEqual(1);

      // 5. addIceCandidate rejection logs warning when open & !ignoreOffer, silent when ignoreOffer or closed
      pc2.addIceCandidate = vi.fn().mockRejectedValue(new Error("ice-bad"));
      await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "c-err", sdpMid: "0", sdpMLineIndex: 0 } });
      expect(warnSpy).toHaveBeenCalledWith("[mesh] addIceCandidate bob", expect.any(Error));

      // Impolite zoe in have-local-offer ignores incoming colliding offer, clears buffered pendingIce, and drops subsequent ICE silently
      warnSpy.mockClear();
      pc2.remoteDescription = null;
      await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "buffered-before-glare", sdpMid: "0", sdpMLineIndex: 0 } });
      pc2.signalingState = "have-local-offer";
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("p2", 3, true) });
      await mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "c-ignored", sdpMid: "0", sdpMLineIndex: 0 } });
      expect(warnSpy).not.toHaveBeenCalled();
      // Subsequent valid answer sets remoteDescription -> buffered ICE must have been cleared by ignoreOffer!
      pc2.addIceCandidate = FakeRTCPeerConnection.prototype.addIceCandidate.bind(pc2);
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("p2", 3, true) });
      expect(pc2.addedCandidates).toEqual([]);

      // 6. Impolite peer accepts incoming control channel once local channel is closed, and accepts superseding remote channel (origin === "remote")
      const localDc = pc2.dataChannels[0]!;
      localDc.readyState = "closed";
      const incomingDc = new FakeDataChannel("control");
      pc2.ondatachannel?.({ channel: incomingDc });
      expect(incomingDc.readyState).toBe("open");
      const supersedingDc = new FakeDataChannel("control");
      pc2.ondatachannel?.({ channel: supersedingDc });
      expect(incomingDc.readyState).toBe("closed");
      expect(supersedingDc.readyState).toBe("open");

      // flushViewRequest send failure logs warning
      warnSpy.mockClear();
      supersedingDc.send = () => { throw new Error("dc-send-fail"); };
      mesh.setMemberSharing("bob", true);
      mesh.setViewing("bob", false);
      expect(warnSpy).toHaveBeenCalledWith("[mesh] could not send view state to bob", expect.any(Error));
      mesh.setMemberSharing("bob", false);

      // setSenderActive setParameters failure logs warning; empty encodings is a safe no-op
      warnSpy.mockClear();
      const vSender = pc2.transceivers[0]!.sender;
      const setActiveSpy = vi.spyOn(vSender, "setParameters").mockRejectedValueOnce(new Error("active-fail"));
      supersedingDc.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      await vi.advanceTimersByTimeAsync(10);
      expect(warnSpy).toHaveBeenCalledWith("[mesh] setSenderActive bob", expect.any(Error));
      setActiveSpy.mockRestore();

      // Empty encodings does not throw
      const emptyEncSpy = vi
        .spyOn(vSender, "getParameters")
        .mockReturnValueOnce({ encodings: [] } as unknown as RTCRtpSendParameters);
      supersedingDc.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      await vi.advanceTimersByTimeAsync(10);
      emptyEncSpy.mockRestore();

      // localDescription with m=application satisfies hasControlChannel even when channel is closed
      pc2.localDescription = { type: "offer", sdp: sdpWithSid("local-app", 3, true) };
      pc2.remoteDescription = { type: "answer", sdp: sdpWithSid("p2", 2, false) };
      supersedingDc.readyState = "closed";
      const dcCountBefore = pc2.dataChannels.length;
      mesh.setMemberSharing("bob", true);
      mesh.setMemberSharing("bob", false);
      expect(pc2.dataChannels).toHaveLength(dcCountBefore);

      // Without m=application in SDP and with closed channel, ensureControlChannel opens a new { ordered: true } "local" channel
      pc2.localDescription = { type: "offer", sdp: sdpWithSid("local-no-app", 2, false) };
      mesh.setMemberSharing("bob", true);
      mesh.setMemberSharing("bob", false);
      expect(pc2.dataChannels).toHaveLength(dcCountBefore + 1);
      expect(pc2.dataChannelInits.at(-1)).toEqual({ ordered: true });
      // Because ensureControlChannel bound with origin "local" and zoe > bob, an incoming duplicate is rejected!
      const dupAfterEnsure = new FakeDataChannel("control");
      pc2.ondatachannel?.({ channel: dupAfterEnsure });
      expect(dupAfterEnsure.readyState).toBe("closed");
      // Calling setMemberSharing(false) again while local channel is open does NOT open another channel
      mesh.setMemberSharing("bob", true);
      mesh.setMemberSharing("bob", false);
      expect(pc2.dataChannels).toHaveLength(dcCountBefore + 1);

      // 7. onTrack: audio-only sets remoteStream (re-emitted on sharing toggle), video replaces it, subsequent audio keeps video stream
      const audioTrack = { kind: "audio", readyState: "live", addEventListener: vi.fn() } as unknown as MediaStreamTrack;
      const audioStream = { getVideoTracks: () => [] } as unknown as MediaStream;
      const videoTrack = { kind: "video", readyState: "live", addEventListener: vi.fn() } as unknown as MediaStreamTrack;
      const videoStream = { getVideoTracks: () => [videoTrack] } as unknown as MediaStream;
      pc2.ontrack?.({ track: audioTrack, streams: [audioStream], receiver: {} as RTCRtpReceiver } as unknown as RTCTrackEvent);
      vi.mocked(cb.onRemoteStream).mockClear();
      mesh.setMemberSharing("bob", true);
      expect(cb.onRemoteStream).toHaveBeenCalledWith("bob", audioStream);

      pc2.ontrack?.({ track: videoTrack, streams: [videoStream], receiver: {} as RTCRtpReceiver } as unknown as RTCTrackEvent);
      pc2.ontrack?.({ track: audioTrack, streams: [audioStream], receiver: {} as RTCRtpReceiver } as unknown as RTCTrackEvent);
      vi.mocked(cb.onRemoteStream).mockClear();
      mesh.setMemberSharing("bob", false);
      mesh.setMemberSharing("bob", true);
      expect(cb.onRemoteStream).toHaveBeenCalledWith("bob", videoStream);

      // 8. detachCapture while remote is STILL sharing keeps pc2 open, cancels sharer restartIce,
      //    and transitions to the bounded 10.5s viewer-disconnected watchdog (replaced back on re-attach)!
      await vi.advanceTimersByTimeAsync(10);
      pc2.connectionState = "disconnected";
      pc2.signalingState = "stable";
      pc2.onconnectionstatechange?.();
      expect(vi.getTimerCount()).toBe(1);
      await mesh.setCapture(null);
      expect(pc2.closed).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      const restartsBefore = pc2.restartIceCalls;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pc2.restartIceCalls).toBe(restartsBefore);

      // Re-attaching capture on an already-disconnected paired link calls syncWatchdog() immediately!
      await mesh.setCapture(makeCapture());
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(pc2.restartIceCalls).toBe(restartsBefore + 1);

      // 9. createOffer/createAnswer with undefined sdp and isNegotiatingOffer during pending createOffer
      mesh.removePeer("bob");
      mesh.setMemberSharing("bob", false);
      const offerGate = { resolve: (_v: RTCSessionDescriptionInit) => {} };
      const pendingOffer = new Promise<RTCSessionDescriptionInit>((r) => { offerGate.resolve = r; });
      mesh.addPeer("bob");
      const pc3 = FakeRTCPeerConnection.instances.at(-1)!;
      await vi.advanceTimersByTimeAsync(10);
      pc3.createOffer = () => pendingOffer;
      pc3.onnegotiationneeded?.();
      // Answer arriving while createOffer is in flight (isNegotiatingOffer() === true) must NOT retire SID "in-flight"
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("in-flight", 3, true) });
      offerGate.resolve({ type: "offer" });
      await vi.advanceTimersByTimeAsync(10);
      expect(pc3.localDescription?.sdp).toBe("");
      pc3.signalingState = "have-local-offer";
      await mesh.handleSignal("bob", { k: "answer", sdp: sdpWithSid("in-flight", 3, true) });
      expect(pc3.remoteDescription?.sdp).toContain("o=- in-flight");

      // createAnswer returning undefined sdp uses "" fallback
      pc3.createAnswer = async () => ({ type: "answer" });
      await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("in-flight", 5, true) });
      expect(pc3.localDescription?.sdp).toBe("");
      mesh.close();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("verifies PeerLink.close() timer/control teardown, duplicate view-state no-op, startBitrateKbps scaling, answer SID guards, and budget-capped incompatible offers", async () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const signals: Array<{ to: string; data: SignalData }> = [];
      const cb = makeCb();

      // 1. PeerLink.close() clears active stall watchdog timer, active controlLimiter timer, and detaches control channel
      const m1 = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), cb);
      m1.addMember("bob", false);
      m1.addMember("carol", false);
      await m1.setCapture(makeCapture());
      const bobPc = FakeRTCPeerConnection.instances[0]!;
      const carolPc = FakeRTCPeerConnection.instances[1]!;
      const bobDc = bobPc.dataChannels[0]!;
      // Duplicate view=true (already true) must NOT trigger syncSendingBudgets on carol
      const carolSetParamsSpy = vi.spyOn(carolPc.transceivers[0]!.sender, "setParameters");
      bobDc.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      await vi.advanceTimersByTimeAsync(10);
      expect(carolSetParamsSpy).not.toHaveBeenCalled();

      // Arm BOTH a stall watchdog timer and a deferred controlLimiter timer on bobPc, then close via removePeer
      bobPc.remoteDescription = { type: "answer", sdp: sdpWithSid("cl1", 3, true) };
      bobPc.connectionState = "disconnected";
      bobPc.signalingState = "stable";
      bobPc.onconnectionstatechange?.();
      for (let i = 0; i < 20; i++) bobDc.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      bobDc.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(vi.getTimerCount()).toBe(2);
      m1.removePeer("bob");
      expect(vi.getTimerCount()).toBe(0);
      expect(bobDc.readyState).toBe("closed");
      expect(bobDc.onclose).toBeNull();

      // 2. PeerLink with remoteDescription === null does NOT arm connect-stall watchdog;
      //    closing mid-setRemoteDescription or mid-createAnswer logs zero console.error
      carolPc.remoteDescription = null;
      carolPc.connectionState = "disconnected";
      carolPc.signalingState = "stable";
      carolPc.onconnectionstatechange?.();
      expect(vi.getTimerCount()).toBe(0);

      carolPc.setRemoteDescription = async () => { carolPc.signalingState = "closed"; throw new Error("closed-srd"); };
      await m1.handleSignal("carol", { k: "offer", sdp: sdpWithSid("cl2", 3, true) });
      expect(errSpy).not.toHaveBeenCalled();
      m1.close();

      // 3. Viewer stable unpaired link receiving answer does NOT retire SID; paired sharer receiving same-SID answer when stable does NOT retire own SID
      FakeRTCPeerConnection.instances = [];
      const m2 = new Mesh("alice", opts, () => {}, cb);
      m2.addMember("bob", true);
      m2.addPeer("bob", true); // viewer link with currentSid === null and signalingState === "stable"
      await m2.handleSignal("bob", { k: "answer", sdp: sdpWithSid("viewer-keep", 3, true) });
      await m2.handleSignal("bob", { k: "offer", sdp: sdpWithSid("viewer-keep", 3, true) });
      expect(FakeRTCPeerConnection.instances[0]!.remoteDescription?.sdp).toContain("o=- viewer-keep");

      await m2.setCapture(makeCapture());
      const alicePc = FakeRTCPeerConnection.instances[0]!;
      // Answering polite link (alice < bob) with default attachCapture(cap) does NOT open local control channel
      expect(alicePc.dataChannels).toHaveLength(0);
      // Paired sharer (currentSid === "viewer-keep") in stable receives same-SID answer -> must NOT retire "viewer-keep"
      alicePc.signalingState = "stable";
      await m2.handleSignal("bob", { k: "answer", sdp: sdpWithSid("viewer-keep", 3, true) });
      await m2.handleSignal("bob", { k: "offer", sdp: sdpWithSid("viewer-keep", 5, true) });
      expect((alicePc.remoteDescription?.sdp.match(/^m=/gm) ?? []).length).toBe(5);

      // setMemberSharing("bob", true) when already sharing must NOT open control channel
      m2.setMemberSharing("bob", true);
      expect(alicePc.dataChannels).toHaveLength(0);

      // handleIncompatibleOffer respects 6/10s budget cap: after 6 replacements, 7th InvalidAccessError does NOT replace
      const accessErr = new Error("The order of m-lines doesn't match");
      accessErr.name = "InvalidAccessError";
      for (let i = 1; i <= 6; i++) {
        await m2.handleSignal("bob", { k: "offer", sdp: sdpWithSid(`cap-${i}`, 3, true) });
      }
      const cappedPc = FakeRTCPeerConnection.instances.at(-1)!;
      cappedPc.setRemoteDescription = vi.fn().mockRejectedValueOnce(accessErr);
      const beforeCapped = FakeRTCPeerConnection.instances.length;
      await m2.handleSignal("bob", { k: "offer", sdp: sdpWithSid("cap-6", 3, true) });
      expect(cappedPc.closed).toBe(false);
      expect(FakeRTCPeerConnection.instances).toHaveLength(beforeCapped);
      m2.close();

      // 4. replaceLinkForOffer calls syncSendingBudgets on sibling, and concurrent setCapture with m=application skips duplicate attachCapture and skips ensureControlChannel
      FakeRTCPeerConnection.instances = [];
      const m3 = new Mesh("zoe", opts, () => {}, cb);
      m3.addMember("bob", true);
      m3.addMember("carol", false);
      await m3.setCapture(makeCapture());
      const m3CarolPc = FakeRTCPeerConnection.instances[1]!;
      const m3CarolParams = vi.spyOn(m3CarolPc.transceivers[0]!.sender, "setParameters");
      await m3.handleSignal("bob", { k: "offer", sdp: sdpWithSid("sib-1", 3, true) });
      m3CarolParams.mockClear();
      await m3.handleSignal("bob", { k: "offer", sdp: sdpWithSid("sib-2", 3, true) });
      await vi.advanceTimersByTimeAsync(10);
      expect(m3CarolParams).toHaveBeenCalled();

      // Concurrent setCapture with incoming offer that ALREADY has m=application: needControl=false so no extra local channel, and cap2 is attached only once
      const gate = { resolve: () => {} };
      const wait = new Promise<void>((r) => { gate.resolve = r; });
      const OrigPC = FakeRTCPeerConnection;
      class DelayedPc extends OrigPC {
        override async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
          await wait;
          await super.setRemoteDescription(desc);
        }
      }
      vi.stubGlobal("RTCPeerConnection", DelayedPc);
      const repP = m3.handleSignal("bob", { k: "offer", sdp: sdpWithSid("sib-3", 3, true) });
      await vi.advanceTimersByTimeAsync(5);
      const bobPcNew = FakeRTCPeerConnection.instances.at(-1)!;
      const cap2 = makeCapture();
      const setP = m3.setCapture(cap2);
      gate.resolve();
      await Promise.all([repP, setP]);
      const replaceTrackSpy = vi.spyOn(bobPcNew.transceivers[0]!.sender, "replaceTrack");
      await vi.advanceTimersByTimeAsync(10);
      expect(bobPcNew.dataChannels).toHaveLength(0);
      expect(replaceTrackSpy).not.toHaveBeenCalled();
      m3.close();

      // 5. startBitrateKbps uses DEFAULT_START_BITRATE_KBPS (4000) for viewer vs dynamic scaled bitrate (6000) for 1-viewer sharer
      vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
      FakeRTCPeerConnection.instances = [];
      const viewerMesh = new Mesh("alice", opts, () => {}, cb);
      viewerMesh.addMember("bob", true);
      await viewerMesh.handleSignal("bob", {
        k: "offer",
        sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n",
      });
      expect(FakeRTCPeerConnection.instances[0]!.remoteDescription?.sdp).toContain("x-google-start-bitrate=4000");
      viewerMesh.close();

      FakeRTCPeerConnection.instances = [];
      const sharerSignals: Array<{ to: string; data: SignalData }> = [];
      const sharerMesh = new Mesh("zoe", opts, (to, data) => sharerSignals.push({ to, data }), cb);
      sharerMesh.addMember("p1", false);
      await sharerMesh.setCapture(makeCapture());
      const p1Pc = FakeRTCPeerConnection.instances[0]!;
      p1Pc.createOffer = async () => ({
        type: "offer",
        sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n",
      });
      p1Pc.onnegotiationneeded?.();
      await vi.advanceTimersByTimeAsync(10);
      const sentOffer = sharerSignals.find((s) => s.to === "p1" && s.data.k === "offer");
      expect(sentOffer?.data.k === "offer" ? sentOffer.data.sdp : "").toContain("x-google-start-bitrate=6000");
      sharerMesh.close();
    } finally {
      errSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rolls back an unanswered local offer on resume or reconnect when local sharing has stopped", async () => {
    const signals: Array<{ to: string; data: SignalData }> = [];
    // "zoe" > "bob" so zoe is impolite and would ignore remote offers if wedged in have-local-offer
    const mesh = new Mesh("zoe", opts, (to, data) => signals.push({ to, data }), makeCb());
    mesh.addMember("bob", true);

    // 1. Establish initial connected link as viewer so remoteDescription is set
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("bob-1", 3, true) });
    const [pc] = FakeRTCPeerConnection.instances;
    if (!pc) throw new Error("Expected peer connection");
    pc.connectionState = "connected";

    // 2. Zoe starts sharing (sends renegotiation offer, enters have-local-offer) while offline,
    //    then stops sharing before any answer arrives (remote is still sharing, so link stays open).
    await mesh.setCapture(makeCapture());
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(pc.signalingState).toBe("have-local-offer");

    await mesh.setCapture(null);
    expect(pc.closed).toBe(false);
    expect(pc.signalingState).toBe("have-local-offer");

    // 3. Signaling resumes: reconcileAfterResume calls retryUnansweredOffer -> rolls back to stable
    //    without sending a new offer while stopped.
    signals.length = 0;
    mesh.reconcileAfterResume();
    await new Promise((r) => setTimeout(r, 10));
    expect(pc.signalingState).toBe("stable");
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    // 4. Bob's next renegotiation offer is accepted and answered (not ignored as impolite glare).
    await mesh.handleSignal("bob", { k: "offer", sdp: sdpWithSid("bob-1", 3, true) });
    expect(signals.some((s) => s.data.k === "answer")).toBe(true);

    // 5. Same rollback path via reconnectPeerIfUnhealthy (e.g. peer-state refresh while stopped)
    await mesh.setCapture(makeCapture());
    pc.onnegotiationneeded?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(pc.signalingState).toBe("have-local-offer");
    await mesh.setCapture(null);

    signals.length = 0;
    mesh.reconnectPeerIfUnhealthy("bob");
    await new Promise((r) => setTimeout(r, 10));
    expect(pc.signalingState).toBe("stable");
    expect(signals.some((s) => s.data.k === "offer")).toBe(false);

    // 6. Half-open resume (no peer-joined/reconcile): LinkStallWatchdog still fires offer timeout and rolls back while stopped
    vi.useFakeTimers();
    try {
      await mesh.setCapture(makeCapture());
      pc.onnegotiationneeded?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(pc.signalingState).toBe("have-local-offer");
      await mesh.setCapture(null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pc.signalingState).toBe("stable");

      // 7. Queued detachCapture while retryUnansweredOffer waits behind signalQueue still rolls back
      await mesh.setCapture(makeCapture());
      pc.onnegotiationneeded?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(pc.signalingState).toBe("have-local-offer");
      let releaseIce!: () => void;
      const origAddIce = pc.addIceCandidate.bind(pc);
      pc.addIceCandidate = () => new Promise<void>((r) => { releaseIce = r; });
      const icePromise = mesh.handleSignal("bob", { k: "ice", candidate: { candidate: "c1", sdpMid: "0", sdpMLineIndex: 0 } });
      await vi.advanceTimersByTimeAsync(0);
      // Queue retryUnansweredOffer while isSending is still true, then detachCapture before ICE finishes
      mesh.reconcileAfterResume();
      await mesh.setCapture(null);
      pc.addIceCandidate = origAddIce;
      releaseIce();
      await icePromise;
      await vi.advanceTimersByTimeAsync(10);
      expect(pc.signalingState).toBe("stable");
    } finally {
      vi.useRealTimers();
    }

    mesh.close();
  });

  it("preserves usable viewer links across resume/reconnect, arms bounded missing-viewer timers across transitions, and reports sharing connectivity accurately", async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<{ to: string; data: SignalData }> = [];
      const onViewerLinkFailed = vi.fn();
      const onRemoteStreamGone = vi.fn();
      const cb = { ...makeCb(), onRemoteStreamGone, onViewerLinkFailed };
      const mesh = new Mesh("viewer", opts, (to, data) => signals.push({ to, data }), cb);

      // 1. addMember(sharing=true) arms 5.5s missing-viewer timer; incoming offer cancels it cleanly
      mesh.addMember("sharer-a", true);
      expect(mesh.allSharingPeersConnected()).toBe(false);
      expect(mesh.hasUnhealthyViewerLink()).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();

      await mesh.handleSignal("sharer-a", { k: "offer", sdp: sdpWithSid("sid-a1", 3, true) });
      const pcA = FakeRTCPeerConnection.instances.at(-1)!;
      pcA.connectionState = "connected";
      pcA.onconnectionstatechange?.();
      expect(mesh.allSharingPeersConnected()).toBe(true);
      expect(mesh.hasUnhealthyViewerLink()).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();

      // 2. Half-open resume while viewer PC is disconnected keeps link open without retiring sharer SID,
      //    answers same-SID restartIce() offer (including 5-m-line mutual SDP), and resets stall timer on incoming offer
      pcA.connectionState = "disconnected";
      pcA.onconnectionstatechange?.();
      mesh.reconcileAfterResume();
      expect(mesh.getConnection("sharer-a")).toBe(pcA);
      expect(onRemoteStreamGone).not.toHaveBeenCalled();

      // Incoming 5-m-line restartIce() offer with same live SID is accepted and restarts stall window (preserving allowViewerStall)
      signals.length = 0;
      await vi.advanceTimersByTimeAsync(3_000);
      await mesh.handleSignal("sharer-a", { k: "offer", sdp: sdpWithSid("sid-a1", 5, true) });
      expect(signals.some((s) => s.to === "sharer-a" && s.data.k === "answer")).toBe(true);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();

      // If post-resume restartIce() stalls in connecting for 5.5s, onViewerLinkFailed fires
      pcA.connectionState = "connecting";
      pcA.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_499);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-a");

      // Reconnecting back to connected clears viewer-failed/stall state
      pcA.connectionState = "connected";
      pcA.onconnectionstatechange?.();

      // 3. Asymmetric viewer ICE failure fires onViewerLinkFailed at 2.5s (without ever sending a viewer offer)
      onViewerLinkFailed.mockClear();
      signals.length = 0;
      pcA.connectionState = "failed";
      pcA.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_499);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-a");
      expect(signals.some((s) => s.data.k === "offer")).toBe(false);

      // 4. Dead ("closed") viewer link on reconcileAfterResume closes without retiring SID and fires at 2.5s
      onViewerLinkFailed.mockClear();
      pcA.connectionState = "closed";
      mesh.reconcileAfterResume();
      expect(mesh.getConnection("sharer-a")).toBeUndefined();
      expect(onRemoteStreamGone).toHaveBeenCalledWith("sharer-a");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-a");

      // Live SID "sid-a1" was NOT retired so a fresh offer with sid-a1 still succeeds
      await mesh.handleSignal("sharer-a", { k: "offer", sdp: sdpWithSid("sid-a1", 3, true) });
      expect(mesh.getConnection("sharer-a")).toBeDefined();

      // 5. handleRemoteClosed on a viewer arms 5.5s missing-viewer timer; reconnectPeerIfUnhealthy on missing link also arms it
      onViewerLinkFailed.mockClear();
      const pcA2 = FakeRTCPeerConnection.instances.at(-1)!;
      const dcA2 = new FakeDataChannel("control");
      pcA2.ondatachannel?.({ channel: dcA2 });
      dcA2.onclose?.();
      expect(mesh.getConnection("sharer-a")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-a");

      onViewerLinkFailed.mockClear();
      mesh.reconnectPeerIfUnhealthy("sharer-a");
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-a");

      // 6. setMemberSharing(false -> true) arms missing-viewer timer when no link exists; stopping sharing cancels it
      onViewerLinkFailed.mockClear();
      mesh.addMember("sharer-b", false);
      mesh.setMemberSharing("sharer-b", true);
      await vi.advanceTimersByTimeAsync(2_000);
      mesh.setMemberSharing("sharer-b", false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();

      mesh.setMemberSharing("sharer-b", true);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-b");

      // 7. replaceLinkForOffer failed setRemoteDescription (OperationError) closes !hasRemoteDescription link and re-arms timer
      onViewerLinkFailed.mockClear();
      const OrigPc = FakeRTCPeerConnection;
      class FailOncePc extends OrigPc {
        static failNext = true;
        override async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
          if (FailOncePc.failNext) {
            FailOncePc.failNext = false;
            throw new DOMException("bad op", "OperationError");
          }
          await super.setRemoteDescription(desc);
        }
      }
      vi.stubGlobal("RTCPeerConnection", FailOncePc);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await mesh.handleSignal("sharer-b", { k: "offer", sdp: sdpWithSid("sid-b-fail", 3, true) });
      errSpy.mockRestore();
      vi.stubGlobal("RTCPeerConnection", OrigPc);
      expect(mesh.getConnection("sharer-b")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-b");

      // 8. setCapture(null) during mutual share with peer in replaceState backoff arms missing-viewer timer
      onViewerLinkFailed.mockClear();
      await mesh.setCapture(makeCapture());
      expect(mesh.hasUnhealthyViewerLink()).toBe(false);
      // Force sharer-b link into replacement backoff by removing link via 2 consecutive remote closes
      const pcB1 = mesh.getConnection("sharer-b") as unknown as FakeRTCPeerConnection;
      pcB1.dataChannels[0]?.onclose?.();
      const pcB2 = mesh.getConnection("sharer-b") as unknown as FakeRTCPeerConnection;
      pcB2.dataChannels[0]?.onclose?.();
      expect(mesh.getConnection("sharer-b")).toBeUndefined();
      await mesh.setCapture(null);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-b");

      // 9. Disconnected viewer with stale have-local-offer rolls back on reconcileAfterResume;
      //    reconcileAfterResume does not duplicate an already-armed missing-viewer timer or arm for non-sharing peers
      onViewerLinkFailed.mockClear();
      mesh.addMember("idle-peer", false);
      await mesh.handleSignal("sharer-a", { k: "offer", sdp: sdpWithSid("sid-a-hlo", 3, true) });
      const pcHlo = mesh.getConnection("sharer-a") as unknown as FakeRTCPeerConnection;
      pcHlo.connectionState = "disconnected";
      pcHlo.signalingState = "have-local-offer";
      mesh.reconcileAfterResume();
      await vi.advanceTimersByTimeAsync(10);
      expect(pcHlo.signalingState).toBe("stable");
      // sharer-b already has a timer armed from step 8; calling reconcileAfterResume at +3s must not reset or double-fire it
      mesh.addMember("sharer-c", true);
      await vi.advanceTimersByTimeAsync(3_000);
      mesh.reconcileAfterResume();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer-c");
      expect(onViewerLinkFailed).not.toHaveBeenCalledWith("idle-peer");

      mesh.close();
      expect(vi.getTimerCount()).toBe(0);
      // Post-close addMember/reconcile must never arm new timers
      mesh.addMember("post-close-sharer", true);
      mesh.reconcileAfterResume();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists desiredViewing across link replacement, blocks non-sharing/closed setViewing, and isolates activeAttachGen across detachCapture and failed attaches", async () => {
    vi.useFakeTimers();
    try {
      const cb = makeCb();
      const viewer = new Mesh("viewer-a", opts, () => {}, cb);
      viewer.addMember("sharer-b", true);
      viewer.addMember("idle-c", false);

      // 1. Non-sharing member and ghost peer ignore setViewing (no leak onto future share!)
      viewer.setViewing("idle-c", false);
      viewer.setViewing("ghost-d", false);
      viewer.setMemberSharing("idle-c", true);
      await viewer.handleSignal("idle-c", { k: "offer", sdp: sdpWithSid("sid-c-1", 3, true) });
      const dcC = new FakeDataChannel("control");
      (viewer.getConnection("idle-c") as unknown as FakeRTCPeerConnection).ondatachannel?.({ channel: dcC });
      expect(dcC.sent).toEqual([]);

      // 2. Early setViewing(false) before link exists persists across initial link + replaceLinkForOffer (new SID) + handleRemoteClosed
      viewer.setViewing("sharer-b", false);
      await viewer.handleSignal("sharer-b", { k: "offer", sdp: sdpWithSid("sid-b-1", 3, true) });
      const dcB1 = new FakeDataChannel("control");
      (viewer.getConnection("sharer-b") as unknown as FakeRTCPeerConnection).ondatachannel?.({ channel: dcB1 });
      expect(dcB1.sent).toEqual([JSON.stringify({ c: "view", want: false })]);

      // Replace link via fresh offer with new SID -> new PeerLink immediately sends want:false
      await viewer.handleSignal("sharer-b", { k: "offer", sdp: sdpWithSid("sid-b-2", 3, true) });
      const dcB2 = new FakeDataChannel("control");
      (viewer.getConnection("sharer-b") as unknown as FakeRTCPeerConnection).ondatachannel?.({ channel: dcB2 });
      expect(dcB2.sent).toEqual([JSON.stringify({ c: "view", want: false })]);

      // clearViewing clears both map and channel desiredView
      viewer.clearViewing("sharer-b");
      await viewer.handleSignal("sharer-b", { k: "offer", sdp: sdpWithSid("sid-b-3", 3, true) });
      const dcB3 = new FakeDataChannel("control");
      (viewer.getConnection("sharer-b") as unknown as FakeRTCPeerConnection).ondatachannel?.({ channel: dcB3 });
      expect(dcB3.sent).toEqual([]);

      // 3. Mutual share: setMemberSharing(false) clears desiredViewing + open channel desiredView; setViewing while non-sharing does not transmit on open DC
      await viewer.setCapture(makeCapture());
      viewer.setViewing("sharer-b", false);
      viewer.setMemberSharing("sharer-b", false);
      const pcMutual = viewer.getConnection("sharer-b") as unknown as FakeRTCPeerConnection;
      const dcAfterStop = new FakeDataChannel("control");
      dcAfterStop.readyState = "connecting";
      pcMutual.ondatachannel?.({ channel: dcAfterStop });
      viewer.setViewing("sharer-b", false); // sharer-b is NOT sharing -> must not buffer or send!
      dcAfterStop.readyState = "open";
      dcAfterStop.onopen?.();
      expect(dcAfterStop.sent).toEqual([]);

      // 4. PeerLink activeAttachGen: late want:false during cancelled attachCapture or after detachCapture MUST NOT freeze Share #2
      viewer.setMemberSharing("sharer-b", true);
      let releaseFirstSetParams!: () => void;
      const vSender = pcMutual.transceivers[0]!.sender;
      const origSetParams = vSender.setParameters.bind(vSender);
      let blockNext = true;
      vi.spyOn(vSender, "setParameters").mockImplementation(async (params) => {
        if (blockNext) {
          blockNext = false;
          await new Promise<void>((r) => { releaseFirstSetParams = r; });
        }
        return origSetParams(params);
      });

      await viewer.setCapture(null);
      // Late stray want:false while idle -> ignored
      dcAfterStop.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(viewer.isPeerViewing("sharer-b")).toBe(true);

      // Start attachCapture #1 (blocked inside setParameters), cancel with setCapture(null), then deliver late want:false while attachingCount is still > 0
      const pAttach1 = viewer.setCapture(makeCapture());
      await vi.advanceTimersByTimeAsync(1);
      const pDetach1 = viewer.setCapture(null);
      dcAfterStop.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      releaseFirstSetParams();
      await Promise.all([pAttach1, pDetach1]);
      expect(viewer.isPeerViewing("sharer-b")).toBe(true);

      // Failed non-stale attachCapture while !isSending resets remoteWantsVideo back to true
      let releaseFail!: () => void;
      const replaceSpy = vi.spyOn(vSender, "replaceTrack").mockImplementationOnce(async () => {
        await new Promise<void>((r) => { releaseFail = r; });
        throw new Error("transient-encoder-error");
      });
      const pFail = viewer.setCapture(makeCapture());
      await vi.advanceTimersByTimeAsync(1);
      // Pause arrives mid-attach before encoder fails
      dcAfterStop.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(viewer.isPeerViewing("sharer-b")).toBe(false);
      releaseFail();
      await expect(pFail).rejects.toThrow("transient-encoder-error");
      replaceSpy.mockRestore();
      expect(viewer.isPeerViewing("sharer-b")).toBe(true);

      // Subsequent healthy share starts active:true (not poisoned)
      await viewer.setCapture(makeCapture());
      expect(viewer.isPeerViewing("sharer-b")).toBe(true);
      expect(vSender.getParameters().encodings?.[0]?.active).toBe(true);

      // 5. Cross-generation queued setSenderActive(false) behind stalled reapplyEncoding is skipped after detach->attach
      let releaseReapply!: () => void;
      let stallReapply = true;
      const recordedActives: Array<boolean | undefined> = [];
      vi.spyOn(vSender, "setParameters").mockImplementation(async (params) => {
        if (stallReapply) {
          stallReapply = false;
          await new Promise<void>((r) => { releaseReapply = r; });
        }
        recordedActives.push(params.encodings?.[0]?.active);
        return origSetParams(params);
      });
      const pReapply = viewer.setPreset({ label: "720p60", width: 1280, height: 720, frameRate: 60, maxBitrate: 12_000_000 });
      await vi.advanceTimersByTimeAsync(1);
      dcAfterStop.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      const pStop = viewer.setCapture(null);
      const pRestart = viewer.setCapture(makeCapture());
      releaseReapply();
      await Promise.all([pReapply, pStop, pRestart]);
      expect(viewer.isPeerViewing("sharer-b")).toBe(true);
      expect(vSender.getParameters().encodings?.[0]?.active).toBe(true);
      expect(recordedActives).not.toContain(false);

      // Closed mesh ignores setViewing
      viewer.close();
      viewer.setViewing("sharer-b", false);
      expect(viewer.peers()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits closed state on dead links, handles re-entrant teardown/errors safely, supports exclude filtering, and guards PeerLink onconnectionstatechange", async () => {
    vi.useFakeTimers();
    try {
      // 1. Sharer handleRemoteClosed & handleLinkStalled emit onConnectionState("closed"); when callback removes
      //    departing member, zero replacement PCs are created, onRemoteStreamGone fires once (even if it re-adds),
      //    and syncSendingBudgets updates remaining viewers' bitrate.
      let mesh!: Mesh;
      let readdOnGone = false;
      const onConnectionState = vi.fn((id: string, state: RTCPeerConnectionState) => {
        if (state === "closed" && (id === "depart-1" || id === "depart-2")) mesh.removeMember(id);
      });
      const onRemoteStreamGone = vi.fn((id: string) => {
        if (readdOnGone && id === "depart-1") mesh.addMember("depart-1", false);
      });
      const onViewerLinkFailed = vi.fn();
      mesh = new Mesh("sharer-self", opts, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone,
        onConnectionState,
        onViewerLinkFailed,
      });
      mesh.addMember("stay-1", false);
      mesh.addMember("depart-1", false);
      mesh.addMember("depart-2", false);
      await mesh.setCapture(makeCapture());
      const stayPc = mesh.getConnection("stay-1") as unknown as FakeRTCPeerConnection;
      const staySender = stayPc.transceivers.find((t) => t.sender.track?.kind === "video")!.sender;
      const setParamsSpy = vi.spyOn(staySender, "setParameters");

      // Remote DataChannel close on depart-1 -> torn down in onConnectionState("closed"), single onRemoteStreamGone even with re-add
      const countBefore = FakeRTCPeerConnection.instances.length;
      const depart1Pc = mesh.getConnection("depart-1") as unknown as FakeRTCPeerConnection;
      readdOnGone = true;
      depart1Pc.dataChannels[0]!.onclose?.();
      readdOnGone = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(onConnectionState).toHaveBeenCalledWith("depart-1", "closed");
      expect(onRemoteStreamGone).toHaveBeenCalledTimes(1);
      expect(setParamsSpy).toHaveBeenCalled();
      mesh.removeMember("depart-1");

      // handleLinkStalled on depart-2 -> torn down in onConnectionState("closed"), zero replacement PC created
      onRemoteStreamGone.mockClear();
      setParamsSpy.mockClear();
      const countBeforeStall = FakeRTCPeerConnection.instances.length;
      const depart2Pc = mesh.getConnection("depart-2") as unknown as FakeRTCPeerConnection;
      depart2Pc.signalingState = "have-local-offer";
      depart2Pc.remoteDescription = null;
      depart2Pc.connectionState = "connecting";
      depart2Pc.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onConnectionState).toHaveBeenCalledWith("depart-2", "closed");
      expect(onRemoteStreamGone).toHaveBeenCalledWith("depart-2");
      expect(FakeRTCPeerConnection.instances.length).toBe(countBeforeStall);
      expect(setParamsSpy).toHaveBeenCalled();

      // Non-member direct addPeer link still recalculates budgets on remote close without spurious onRemoteStreamGone
      onRemoteStreamGone.mockClear();
      setParamsSpy.mockClear();
      mesh.addPeer("direct-peer");
      const directPc = mesh.getConnection("direct-peer") as unknown as FakeRTCPeerConnection;
      await vi.advanceTimersByTimeAsync(1);
      setParamsSpy.mockClear();
      directPc.dataChannels[0]!.onclose?.();
      await vi.advanceTimersByTimeAsync(1);
      expect(onRemoteStreamGone).not.toHaveBeenCalled();
      expect(setParamsSpy).toHaveBeenCalled();
      expect(FakeRTCPeerConnection.instances.length).toBeGreaterThanOrEqual(countBefore);

      // Throwing inside onConnectionState("closed") BEFORE removing surviving member still schedules replacement;
      // throwing AFTER removing member still syncs budgets without masking original error
      mesh.addMember("throw-keep", false);
      mesh.addMember("throw-drop", false);
      await vi.advanceTimersByTimeAsync(1);
      const keepPc = mesh.getConnection("throw-keep") as unknown as FakeRTCPeerConnection;
      const dropPc = mesh.getConnection("throw-drop") as unknown as FakeRTCPeerConnection;
      onConnectionState.mockImplementationOnce(() => { throw new Error("keep-err"); });
      const countBeforeKeep = FakeRTCPeerConnection.instances.length;
      expect(() => keepPc.dataChannels[0]!.onclose?.()).toThrow("keep-err");
      expect(FakeRTCPeerConnection.instances.length).toBe(countBeforeKeep + 1);

      setParamsSpy.mockClear();
      onConnectionState.mockImplementationOnce((id) => {
        mesh.removeMember(id);
        throw new Error("drop-err");
      });
      expect(() => dropPc.dataChannels[0]!.onclose?.()).toThrow("drop-err");
      await vi.advanceTimersByTimeAsync(1);
      expect(setParamsSpy).toHaveBeenCalled();

      // Mutual-share handleLinkStalled where onConnectionState("closed") calls setCapture(null) emits onRemoteStreamGone & arms viewer timer
      mesh.addMember("mutual-sharer", true);
      await vi.advanceTimersByTimeAsync(1);
      const mutualPc = mesh.getConnection("mutual-sharer") as unknown as FakeRTCPeerConnection;
      mutualPc.signalingState = "have-local-offer";
      mutualPc.remoteDescription = null;
      mutualPc.connectionState = "connecting";
      mutualPc.onconnectionstatechange?.();
      onRemoteStreamGone.mockClear();
      onViewerLinkFailed.mockClear();
      onConnectionState.mockImplementationOnce(() => { void mesh.setCapture(null); });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onRemoteStreamGone).toHaveBeenCalledWith("mutual-sharer");
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("mutual-sharer");

      // Closing mesh inside onConnectionState("closed") suppresses post-close callbacks & timers
      await mesh.handleSignal("mutual-sharer", { k: "offer", sdp: sdpWithSid("sid-close-1", 3, true) });
      const closePc = mesh.getConnection("mutual-sharer") as unknown as FakeRTCPeerConnection;
      const closeDc = new FakeDataChannel("control");
      closePc.ondatachannel?.({ channel: closeDc });
      onRemoteStreamGone.mockClear();
      onViewerLinkFailed.mockClear();
      onConnectionState.mockImplementationOnce(() => { mesh.close(); });
      closeDc.onclose?.();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onRemoteStreamGone).not.toHaveBeenCalled();
      expect(onViewerLinkFailed).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // 2. Viewer exclude filtering, replacement link inside onConnectionState("closed"), and PeerLink re-entrancy guards
      const vOnConn = vi.fn<(id: string, state: RTCPeerConnectionState) => void>();
      const vOnGone = vi.fn();
      const vOnFail = vi.fn();
      const viewer = new Mesh("viewer-self", opts, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vOnGone,
        onConnectionState: vOnConn,
        onViewerLinkFailed: vOnFail,
      });
      viewer.addMember("s-a", true);
      viewer.addMember("s-b", true);
      await viewer.handleSignal("s-a", { k: "offer", sdp: sdpWithSid("sid-va1", 3, true) });
      const pcVa = viewer.getConnection("s-a") as unknown as FakeRTCPeerConnection;
      pcVa.connectionState = "connected";
      pcVa.onconnectionstatechange?.();

      // Exclude s-b (unhealthy) -> allSharingPeersConnected(exclude) true, hasUnhealthyViewerLink(exclude) false
      const excludeB = new Set(["s-b"]);
      expect(viewer.allSharingPeersConnected()).toBe(false);
      expect(viewer.hasUnhealthyViewerLink()).toBe(true);
      expect(viewer.allSharingPeersConnected(excludeB)).toBe(true);
      expect(viewer.hasUnhealthyViewerLink(excludeB)).toBe(false);
      viewer.removeMember("s-b");

      // Replacement link opened inside onConnectionState("closed") skips onRemoteStreamGone & orphaned missingViewerTimer
      const dcVa = new FakeDataChannel("control");
      pcVa.ondatachannel?.({ channel: dcVa });
      vOnGone.mockClear();
      vOnFail.mockClear();
      vOnConn.mockImplementationOnce((id, st) => {
        if (st === "closed") viewer.addPeer(id, true);
      });
      dcVa.onclose?.();
      const pcVa2 = viewer.getConnection("s-a") as unknown as FakeRTCPeerConnection;
      pcVa2.connectionState = "connected";
      pcVa2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(vOnGone).not.toHaveBeenCalled();
      expect(vOnFail).not.toHaveBeenCalled();

      // Throwing inside onConnectionState("closed") on surviving viewer still arms missingViewerTimer
      const dcVa2 = new FakeDataChannel("control");
      pcVa2.ondatachannel?.({ channel: dcVa2 });
      vOnConn.mockImplementationOnce(() => { throw new Error("viewer-close-err"); });
      expect(() => dcVa2.onclose?.()).toThrow("viewer-close-err");
      await vi.advanceTimersByTimeAsync(5_500);
      expect(vOnFail).toHaveBeenCalledWith("s-a");

      // Throwing inside onConnectionState("connected") still clears armed viewer-failed watchdog in finally
      vOnFail.mockClear();
      await viewer.handleSignal("s-a", { k: "offer", sdp: sdpWithSid("sid-va3", 3, true) });
      const pcVa3 = viewer.getConnection("s-a") as unknown as FakeRTCPeerConnection;
      pcVa3.connectionState = "failed";
      pcVa3.onconnectionstatechange?.();
      vOnConn.mockImplementationOnce(() => { throw new Error("conn-throw"); });
      pcVa3.connectionState = "connected";
      expect(() => pcVa3.onconnectionstatechange?.()).toThrow("conn-throw");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vOnFail).not.toHaveBeenCalled();

      // PeerLink sharer onconnectionstatechange: closing on "failed" skips restartIce; transitioning to "connected" skips restartIce;
      // synchronous "disconnected" -> "failed" calls restartIce exactly once
      const sOnConn = vi.fn<(id: string, state: RTCPeerConnectionState) => void>();
      const sharer = new Mesh("sharer-2", opts, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vi.fn(),
        onConnectionState: sOnConn,
      });
      sharer.addMember("v1", false);
      sharer.addMember("v2", false);
      await sharer.setCapture(makeCapture());
      const p1 = sharer.getConnection("v1") as unknown as FakeRTCPeerConnection;
      const p2 = sharer.getConnection("v2") as unknown as FakeRTCPeerConnection;
      const r1 = vi.spyOn(p1, "restartIce");
      const r2 = vi.spyOn(p2, "restartIce");

      // Closing in onConnectionState("failed") skips restartIce
      sOnConn.mockImplementationOnce((id) => { sharer.removeMember(id); });
      p1.connectionState = "failed";
      p1.onconnectionstatechange?.();
      expect(r1).not.toHaveBeenCalled();

      // Transitioning failed -> connected during callback skips restartIce
      sOnConn.mockImplementationOnce(() => { p2.connectionState = "connected"; });
      p2.connectionState = "failed";
      p2.onconnectionstatechange?.();
      expect(r2).not.toHaveBeenCalled();

      // Synchronous disconnected -> failed inside callback calls restartIce exactly once
      sOnConn.mockImplementationOnce((_id, st) => {
        if (st === "disconnected") {
          p2.connectionState = "failed";
          p2.onconnectionstatechange?.();
        }
      });
      p2.connectionState = "disconnected";
      p2.onconnectionstatechange?.();
      expect(r2).toHaveBeenCalledTimes(1);

      viewer.close();
      sharer.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers viewers from asymmetric disconnected/connecting/new/closed links, unpaired mutual-share detach, stale viewer offers, and polite stagger updates", async () => {
    vi.useFakeTimers();
    try {
      // 1. Viewer disconnected/connecting/new without WS drop fires onViewerLinkFailed at exact 10,500ms;
      //    unexpected connectionState="closed" routes through recoverDeadLink (single close + 5.5s missing timer)
      const onViewerLinkFailed = vi.fn();
      const onConn = vi.fn();
      const onGone = vi.fn();
      const viewer = new Mesh("viewer", { ...opts }, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: onGone,
        onConnectionState: onConn,
        onViewerLinkFailed,
      });
      viewer.addMember("sharer", true);
      await viewer.handleSignal("sharer", { k: "offer", sdp: sdpWithSid("disc-1", 3, true) });
      const pc1 = viewer.getConnection("sharer") as unknown as FakeRTCPeerConnection;
      pc1.connectionState = "connected";
      pc1.onconnectionstatechange?.();

      pc1.connectionState = "disconnected";
      pc1.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_000);
      pc1.connectionState = "connecting";
      pc1.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_499);
      expect(onViewerLinkFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerLinkFailed).toHaveBeenCalledTimes(1);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer");

      // Incoming offer resets viewer-disconnected; unexpected connectionState="closed" triggers recoverDeadLink once
      onViewerLinkFailed.mockClear();
      onConn.mockClear();
      onGone.mockClear();
      await viewer.handleSignal("sharer", { k: "offer", sdp: sdpWithSid("disc-1", 3, true) });
      pc1.connectionState = "closed";
      pc1.onconnectionstatechange?.();
      expect(pc1.closed).toBe(true);
      expect(onConn).toHaveBeenCalledTimes(1);
      expect(onConn).toHaveBeenCalledWith("sharer", "closed");
      expect(onGone).toHaveBeenCalledWith("sharer");
      await vi.advanceTimersByTimeAsync(5_500);
      expect(onViewerLinkFailed).toHaveBeenCalledWith("sharer");

      // 2. Mutual-share setCapture(null) with unpaired link (!hasRemoteDescription) and stale have-local-offer on failed
      const onFailed2 = vi.fn();
      const peer = new Mesh("zoe", { ...opts }, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vi.fn(),
        onConnectionState: vi.fn(),
        onViewerLinkFailed: onFailed2,
      });
      peer.addMember("bob", true);
      await peer.setCapture(makeCapture());
      const pc2 = peer.getConnection("bob") as unknown as FakeRTCPeerConnection;
      pc2.signalingState = "have-local-offer";
      await peer.setCapture(null);
      pc2.connectionState = "failed";
      pc2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(pc2.signalingState).toBe("stable");
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFailed2).toHaveBeenCalledWith("bob");

      // Cancelled setCapture(cap) -> setCapture(null) during pending attach clears prior viewerFailedFired
      onFailed2.mockClear();
      let resolveSetParams!: () => void;
      pc2.senders[0]!.setParameters = () => new Promise<void>((r) => { resolveSetParams = r; });
      const pendingAttach = peer.setCapture(makeCapture());
      await vi.advanceTimersByTimeAsync(0);
      const pendingStop = peer.setCapture(null);
      resolveSetParams();
      await Promise.all([pendingAttach, pendingStop]);
      pc2.connectionState = "failed";
      pc2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFailed2).toHaveBeenCalledWith("bob");

      // 3. setMemberSharing(false) shortens polite connect watchdog 5.5s -> 4.0s;
      //    setMemberSharing(true) lengthens 4.0s -> 5.5s
      const polite = new Mesh("alice", { ...opts }, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vi.fn(),
        onConnectionState: vi.fn(),
      });
      polite.addMember("bob", true);
      await polite.setCapture(makeCapture());
      await polite.handleSignal("bob", { k: "offer", sdp: sdpWithSid("pol-1", 3, true) });
      const pc3 = polite.getConnection("bob") as unknown as FakeRTCPeerConnection;
      const restartSpy = vi.spyOn(pc3, "restartIce");
      pc3.connectionState = "disconnected";
      pc3.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(1_000);
      polite.setMemberSharing("bob", false);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(restartSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(restartSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1); // flush retryOffer() -> have-local-offer
      await polite.handleSignal("bob", { k: "answer", sdp: sdpWithSid("pol-1", 3, true) });

      pc3.connectionState = "connected";
      pc3.onconnectionstatechange?.();
      pc3.connectionState = "disconnected";
      pc3.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(1_000);
      polite.setMemberSharing("bob", true);
      await vi.advanceTimersByTimeAsync(4_499);
      expect(restartSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(restartSpy).toHaveBeenCalledTimes(2);

      // 4. Pre-armed viewer-failed timer is cleared synchronously by attachCapture() so a rejected
      //    attach -> setCapture(null) never poisons viewerFailedFired; double setCapture(null) preserves it
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const onFailed4 = vi.fn();
      const onConn4 = vi.fn();
      const m4 = new Mesh("alice", { ...opts }, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vi.fn(),
        onConnectionState: onConn4,
        onViewerLinkFailed: onFailed4,
      });
      m4.addMember("bob", true);
      await m4.handleSignal("bob", { k: "offer", sdp: sdpWithSid("m4-1", 3, true) });
      const pc4 = m4.getConnection("bob") as unknown as FakeRTCPeerConnection;
      pc4.connectionState = "failed";
      pc4.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_400);
      let rejectAttach!: (e: Error) => void;
      const origAddTx = pc4.addTransceiver.bind(pc4);
      pc4.addTransceiver = (tOrK, init) => {
        const tx = origAddTx(tOrK, init);
        if (typeof tOrK !== "string" && tOrK.kind === "video") {
          let first = true;
          tx.sender.setParameters = () => {
            if (first) {
              first = false;
              return new Promise<void>((_r, rej) => { rejectAttach = rej; });
            }
            return Promise.reject(new Error("enc-fail"));
          };
        }
        return tx;
      };
      const attachErr = m4.setCapture(makeCapture()).catch(() => {});
      await vi.advanceTimersByTimeAsync(200); // past original 2,500ms deadline — must NOT have fired!
      expect(onFailed4).not.toHaveBeenCalled();
      rejectAttach(new Error("enc-fail"));
      await attachErr;
      await m4.setCapture(null);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFailed4).toHaveBeenCalledTimes(1);

      // Idempotent double setCapture(null) while viewerFailedFired===true must NOT reset it
      await m4.setCapture(null);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onFailed4).toHaveBeenCalledTimes(1);

      // Completing a full share -> setCapture(null) DOES reset viewerFailedFired via isSending===true
      pc4.senders[0]!.setParameters = async () => {};
      await m4.setCapture(makeCapture());
      await m4.setCapture(null);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFailed4).toHaveBeenCalledTimes(2);

      // Retained onconnectionstatechange invoked after link close is ignored
      const retainedHandler = pc4.onconnectionstatechange;
      onConn4.mockClear();
      m4.close();
      retainedHandler?.();
      expect(onConn4).not.toHaveBeenCalled();

      // 5. commitLocalOffer stale rollback calls syncWatchdog so detached viewer does not stall in offer mode
      const onFailed5 = vi.fn();
      const m5 = new Mesh("zoe", { ...opts }, () => {}, {
        onRemoteStream: vi.fn(),
        onRemoteStreamGone: vi.fn(),
        onConnectionState: vi.fn(),
        onViewerLinkFailed: onFailed5,
      });
      m5.addMember("bob", true);
      await m5.handleSignal("bob", { k: "offer", sdp: sdpWithSid("m5-1", 3, true) });
      await m5.setCapture(makeCapture());
      const pc5 = m5.getConnection("bob") as unknown as FakeRTCPeerConnection;
      pc5.connectionState = "failed";
      let releaseSetLocal!: () => void;
      const origSetLocal = pc5.setLocalDescription.bind(pc5);
      pc5.setLocalDescription = async (desc: RTCSessionDescriptionInit) => {
        await origSetLocal(desc);
        if (desc.type === "offer") await new Promise<void>((r) => { releaseSetLocal = r; });
      };
      pc5.onnegotiationneeded?.();
      await vi.advanceTimersByTimeAsync(0);
      const stop5 = m5.setCapture(null);
      releaseSetLocal();
      await stop5;
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFailed5).toHaveBeenCalledWith("bob");

      errSpy.mockRestore();
      viewer.close();
      peer.close();
      polite.close();
      m5.close();
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});



