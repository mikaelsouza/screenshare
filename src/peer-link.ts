import type { IceCandidateInit, PeerId, SignalData } from "@shared/protocol";
import type { CaptureResult } from "./capture";
import {
  type ControlMessage, ControlRateLimiter, isIncompatibleSdpError, LinkStallWatchdog,
  type MeshCallbacks, type MeshOptions, mungeSdp, parseSdpSessionId, PendingIceBuffer,
  sdpHasDataChannel,
} from "./mesh-control";
import {
  applyAudioEncoding, applyVideoEncoding, type CodecName, computeDynamicStartBitrateKbps,
  DEFAULT_DEGRADATION_MODE, DEFAULT_START_BITRATE_KBPS, preferCodec,
  resolveEffectivePreset, tuneReceiverLatency,
} from "./quality";

export interface LinkBudgetHooks {
  getActiveViewerCount: () => number;
  onRemoteViewingChange: (want: boolean) => void;
  isRemoteSharing: () => boolean;
  onRemoteClosed: () => void;
  onStalled: () => void;
}

export class PeerLink {
  readonly pc: RTCPeerConnection;
  /**
   * Perfect-negotiation role. Decided by comparing peer IDs so both sides
   * independently reach opposite conclusions with no extra round trip.
   */
  readonly polite: boolean;

  private makingOffer = false;
  private ignoreOffer = false;
  /** Our offer lost a glare to theirs; offer again once their offer is answered. */
  private offerPending = false;
  /** Bumped whenever a remote offer arrives, so an offer built before it is known stale. */
  private remoteOffers = 0;
  /** A remote offer is being applied and answered. */
  private applyingOffer = false;
  /** Non-zero while attachCapture is awaiting initial sender setParameters calls. */
  private attachingCount = 0;

  private control: RTCDataChannel | null = null;
  private controlOrigin: "local" | "remote" | null = null;
  private remoteWantsVideo = true;
  /** What we last asked the far end for; flushed when the channel opens. */
  private desiredView: boolean | null = null;
  private readonly controlLimiter = new ControlRateLimiter();

  private videoTransceiver: RTCRtpTransceiver | null = null;
  private audioTransceiver: RTCRtpTransceiver | null = null;
  private isSending = false;
  private closed = false;
  private resolveClosed: (() => void) | null = null;
  private readonly closedPromise: Promise<void> = new Promise((r) => { this.resolveClosed = r; });
  private lastNegotiatedCodec: CodecName | null = null;
  private mediaQueue: Promise<void> = Promise.resolve();
  private signalQueue: Promise<void> | null = null;
  private readonly pendingIce = new PendingIceBuffer();
  private remoteSessionId: string | null = null;
  private captureGeneration = 0;
  private remoteStream: MediaStream | null = null;
  private readonly watchdog: LinkStallWatchdog;
  readonly selfId: PeerId;
  readonly peerId: PeerId;
  private readonly opts: MeshOptions;
  private readonly send: (data: SignalData) => void;
  private readonly cb: MeshCallbacks;
  private readonly budget: LinkBudgetHooks;

  private isClosed(): boolean {
    return this.closed || this.pc.signalingState === "closed";
  }

  private isStale(gen: number): boolean {
    return gen !== this.captureGeneration || this.isClosed();
  }

  constructor(
    selfId: PeerId, peerId: PeerId, opts: MeshOptions,
    send: (data: SignalData) => void, cb: MeshCallbacks,
    /** Whether this side opens the control channel; see Mesh.addPeer. */
    createsControl: boolean,
    budget: LinkBudgetHooks,
  ) {
    this.selfId = selfId;
    this.peerId = peerId;
    this.opts = opts;
    this.send = send;
    this.cb = cb;
    this.budget = budget;
    this.polite = selfId < peerId;
    this.watchdog = new LinkStallWatchdog({
      onRestartIce: () => this.restartIceForStall(),
      onOfferTimeout: () => this.retryUnansweredOffer(),
      onEscalateReplace: () => {
        if (this.isClosed()) return;
        if (this.isSending) this.budget.onStalled();
        else this.retryUnansweredOffer();
      },
    });
    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });

    this.pc.onnegotiationneeded = () => void this.negotiate();
    this.pc.onicecandidate = ({ candidate: c }) => {
      if (!c) return;
      this.send({ k: "ice", candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment } });
    };
    this.pc.onconnectionstatechange = () => {
      // A network change (Wi-Fi to Ethernet, a VPN) can kill the path a link chose.
      // The sharing side restarts ICE, which renegotiates through the usual offer
      // path; left alone, the viewer's picture just froze until someone rejoined.
      // Only the sender, so both sides do not restart into a glare.
      if (this.pc.connectionState === "failed" && this.isSending) this.pc.restartIce();
      this.syncWatchdog();
      this.cb.onConnectionState(this.peerId, this.pc.connectionState);
    };
    this.pc.ontrack = (ev) => this.onTrack(ev);
    this.pc.ondatachannel = (ev) => this.handleIncomingDataChannel(ev.channel);

    // Exactly one side creates the control channel, or we'd get two.
    // Creating it also gives negotiation something to do, so the ICE connection
    // establishes immediately rather than waiting for someone to start sharing.
    if (createsControl) {
      this.bindControl(this.pc.createDataChannel("control", { ordered: true }), "local");
    }
  }

  // ---- negotiation -------------------------------------------------------

  private isOfferBlocked(): boolean {
    if (this.attachingCount > 0 || this.applyingOffer || this.makingOffer) { this.offerPending = true; return true; }
    if (this.pc.signalingState !== "stable") { this.retryOffer(); return true; }
    return false;
  }

  private hasStoppedCapture(): boolean { return !this.isSending && this.attachingCount === 0 && this.captureGeneration > 0; }

  private async rollbackLocalOffer(): Promise<void> {
    if (this.isClosed() || this.pc.signalingState !== "have-local-offer") return;
    try { await this.pc.setLocalDescription({ type: "rollback" }); }
    catch (err) { if (!this.isClosed()) console.warn(`[mesh] rollback failed for ${this.peerId}`, err); }
  }

  private startBitrateKbps(): number {
    return this.isSending || this.attachingCount > 0
      ? computeDynamicStartBitrateKbps(this.budget.getActiveViewerCount())
      : DEFAULT_START_BITRATE_KBPS;
  }

  private async commitLocalOffer(offer: RTCSessionDescriptionInit, wasSending: boolean, gen: number): Promise<void> {
    offer.sdp = mungeSdp(offer.sdp ?? "", this.startBitrateKbps());
    await this.pc.setLocalDescription(offer);
    if (this.isClosed()) return;
    if (wasSending && this.isStale(gen)) { this.offerPending = true; await this.rollbackLocalOffer(); return; }
    const sdp = this.pc.localDescription?.sdp;
    if (sdp) this.send({ k: "offer", sdp });
    this.syncWatchdog();
  }

  private async negotiate(): Promise<void> {
    if (this.isClosed() || this.hasStoppedCapture() || this.isOfferBlocked()) return;
    const seen = this.remoteOffers;
    const gen = this.captureGeneration;
    const wasSending = this.isSending;
    try {
      this.makingOffer = true;
      const offer = await this.pc.createOffer();
      if (this.isClosed()) return;
      if (wasSending && this.isStale(gen)) { this.offerPending = true; return; }
      if (seen !== this.remoteOffers || this.pc.signalingState !== "stable") return this.retryOffer();
      await this.commitLocalOffer(offer, wasSending, gen);
    } catch (err) {
      if (this.isClosed()) return;
      if (seen !== this.remoteOffers || this.pc.signalingState !== "stable") this.retryOffer();
      else console.error(`[mesh] negotiation failed with ${this.peerId}`, err);
    } finally {
      this.makingOffer = false;
      if (this.offerPending && !this.hasStoppedCapture()) this.retryOffer();
    }
  }

  /** Offer again once their offer has been answered (see negotiate). */
  private retryOffer(): void {
    this.offerPending = true;
    if (this.applyingOffer || this.pc.signalingState !== "stable") return;
    setTimeout(() => this.flushPendingOffer(), 0);
  }

  private flushPendingOffer(): void {
    if (!this.offerPending || this.hasStoppedCapture() || this.attachingCount > 0 || this.applyingOffer || this.makingOffer || this.isClosed() || this.pc.signalingState !== "stable") return;
    this.offerPending = false;
    void this.negotiate();
  }

  private syncWatchdog(): void {
    this.watchdog.sync({
      closed: this.isClosed(),
      isSending: this.isSending,
      polite: this.polite,
      remoteSharing: this.budget.isRemoteSharing(),
      connectionState: this.pc.connectionState,
      signalingState: this.pc.signalingState,
      hasRemoteDescription: this.pc.remoteDescription !== null,
    });
  }

  private restartIceForStall(): void {
    if (this.isClosed() || !this.isSending) return;
    this.pc.restartIce();
    this.retryOffer();
  }

  retryUnansweredOffer(): void {
    if (this.isClosed() || this.makingOffer || this.pc.signalingState !== "have-local-offer") return;
    if (this.isSending && this.pc.remoteDescription === null) { this.budget.onStalled(); return; }
    void this.enqueueSignal(async () => {
      if (this.isClosed() || this.makingOffer || this.pc.signalingState !== "have-local-offer") return;
      this.offerPending = true;
      await this.rollbackLocalOffer();
      if (this.isSending) this.flushPendingOffer();
      else this.syncWatchdog();
    });
  }

  private enqueueSignal(op: () => Promise<void>): Promise<void> {
    const prev = this.signalQueue;
    const run = prev === null ? op() : prev.then(op);
    const raced = Promise.race([run, this.closedPromise]);
    const settled = raced.catch(() => {});
    this.signalQueue = settled;
    void settled.then(() => { if (this.signalQueue === settled) this.signalQueue = null; });
    return raced;
  }

  handleSignal(data: SignalData): Promise<boolean> {
    let incompatible = false;
    return this.enqueueSignal(async () => {
      incompatible = await this.runHandleSignal(data);
    }).then(() => incompatible);
  }

  private async runHandleSignal(data: SignalData): Promise<boolean> {
    if (this.isClosed()) return false;
    if (data.k === "ice") { await this.addIce(data.candidate); return false; }
    if (data.k === "answer" && this.pc.signalingState !== "have-local-offer") return false;
    return this.applyDescription(data.k, data.sdp);
  }

  private async sendAnswer(): Promise<void> {
    const answer = await this.pc.createAnswer();
    if (this.isClosed()) return;
    answer.sdp = mungeSdp(answer.sdp ?? "", this.startBitrateKbps());
    await this.pc.setLocalDescription(answer);
    if (this.isClosed()) return;
    const out = this.pc.localDescription?.sdp;
    if (out) this.send({ k: "answer", sdp: out });
  }

  private async setRemoteSdp(kind: "offer" | "answer", sdp: string): Promise<"ok" | "handled" | "incompatible"> {
    try {
      await this.pc.setRemoteDescription({ type: kind, sdp: mungeSdp(sdp, this.startBitrateKbps()) });
    } catch (err) {
      if (kind === "offer" && !this.isClosed() && isIncompatibleSdpError(err)) return "incompatible";
      if (!this.isClosed()) console.error(`[mesh] setDescription(${kind}) failed for ${this.peerId}`, err);
      return "handled";
    }
    this.ignoreOffer = false;
    if (this.isClosed()) return "handled";
    this.remoteSessionId ??= parseSdpSessionId(sdp);
    return "ok";
  }

  private async finishRemoteSdp(kind: "offer" | "answer"): Promise<void> {
    try {
      await this.flushPendingIce();
      if (this.isClosed()) return;
      if (kind === "offer") await this.sendAnswer();
      else this.flushPendingOffer();
      this.syncWatchdog();
    } catch (err) {
      if (!this.isClosed()) console.error(`[mesh] answer failed for ${this.peerId}`, err);
    }
  }

  private async applyDescription(kind: "offer" | "answer", sdp: string): Promise<boolean> {
    // Standard perfect-negotiation glare handling. Both people hitting "share" at
    // the same instant is exactly the collision this prevents.
    const offerCollision = kind === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
    this.ignoreOffer = !this.polite && offerCollision;
    if (this.ignoreOffer) { this.pendingIce.clear(); return false; }
    // We are polite and theirs wins: setRemoteDescription rolls ours back. Whatever
    // ours carried (our video, say) still needs an offer, so make one after answering
    // rather than trusting Chrome to fire negotiationneeded again.
    if (offerCollision) this.offerPending = true;

    if (kind === "offer") { this.remoteOffers++; this.applyingOffer = true; }
    try {
      const status = await this.setRemoteSdp(kind, sdp);
      if (status !== "ok") return status === "incompatible";
      await this.finishRemoteSdp(kind);
      return false;
    } finally {
      if (kind === "offer") { this.applyingOffer = false; this.flushPendingOffer(); }
    }
  }

  private async addIce(candidate: IceCandidateInit): Promise<void> {
    if (this.ignoreOffer) return;
    if (this.pc.remoteDescription === null) { this.pendingIce.push(candidate); return; }
    await this.applyIceCandidate(candidate);
  }

  private async applyIceCandidate(candidate: IceCandidateInit): Promise<void> {
    try { await this.pc.addIceCandidate(candidate); }
    catch (err) { if (!this.ignoreOffer && !this.isClosed()) console.warn(`[mesh] addIceCandidate ${this.peerId}`, err); }
  }

  private async flushPendingIce(): Promise<void> {
    if (this.isClosed() || this.pc.remoteDescription === null) return;
    for (const candidate of this.pendingIce.drain()) {
      if (this.isClosed() || this.ignoreOffer) return;
      await this.applyIceCandidate(candidate);
    }
  }

  // ---- media -------------------------------------------------------------

  private onTrack(ev: RTCTrackEvent): void {
    // Latency knob, applied per receiver as tracks arrive.
    tuneReceiverLatency(ev.receiver, this.opts.jitterBufferTargetMs);

    const stream = ev.streams[0] ?? new MediaStream([ev.track]);
    if (ev.track.kind !== "audio" || this.remoteStream === null) this.remoteStream = stream;
    this.cb.onRemoteStream(this.peerId, stream);

    ev.track.addEventListener("ended", () => {
      if (ev.track.kind === "audio" || this.remoteStream !== stream) return;
      this.remoteStream = null;
      this.cb.onRemoteStreamGone(this.peerId);
    });
  }

  reemitRemoteStream(): void {
    if (this.isClosed() || this.remoteStream === null) return;
    const video = typeof this.remoteStream.getVideoTracks === "function" ? this.remoteStream.getVideoTracks()[0] : undefined;
    if (video?.readyState === "ended") return;
    this.cb.onRemoteStream(this.peerId, this.remoteStream);
  }

  get connectionState(): RTCPeerConnectionState { return this.pc.connectionState; }
  get signalingState(): RTCSignalingState { return this.pc.signalingState; }
  get isRemoteViewing(): boolean { return this.remoteWantsVideo; }
  getRemoteSessionId(): string | null { return this.remoteSessionId; }
  isNegotiatingOffer(): boolean { return this.makingOffer; }

  hasControlChannel(): boolean {
    return (
      (this.control !== null && this.control.readyState !== "closed") ||
      sdpHasDataChannel(this.pc.localDescription?.sdp ?? "") ||
      sdpHasDataChannel(this.pc.remoteDescription?.sdp ?? "")
    );
  }

  ensureControlChannel(): void {
    if (this.isClosed() || this.hasControlChannel()) return;
    this.bindControl(this.pc.createDataChannel("control", { ordered: true }), "local");
  }

  /**
   * Re-apply encoder settings after a live quality change.
   */
  reapplyEncoding(): Promise<void> {
    const gen = this.captureGeneration;
    return this.enqueueMedia(async () => {
      const sender = this.videoTransceiver?.sender;
      if (this.isStale(gen) || !this.isSending || !sender) return;
      try {
        const preset = resolveEffectivePreset(this.opts.preset, this.budget.getActiveViewerCount());
        await applyVideoEncoding(sender, preset, this.opts.degradation ?? DEFAULT_DEGRADATION_MODE);
        // applyVideoEncoding deliberately leaves `active` alone, so set it explicitly
        // in both directions rather than only pausing.
        if (!this.isStale(gen)) await this.setSenderActive(this.remoteWantsVideo);
      } catch (err) {
        if (!this.isStale(gen)) throw err;
      }
    });
  }

  /**
   * Re-apply codec preference and renegotiate in place so live codec changes take
   * effect immediately without stopping the share.
   */
  reapplyCodec(codec: CodecName): void {
    if (!this.isSending || !this.videoTransceiver || this.isClosed()) return;
    preferCodec(this.videoTransceiver, codec);
    this.lastNegotiatedCodec = codec;
    this.retryOffer();
  }

  private enqueueMedia(op: () => Promise<void>): Promise<void> {
    const run = this.mediaQueue.then(op);
    this.mediaQueue = run.catch(() => {});
    return run;
  }

  attachCapture(capture: CaptureResult, ensureControl = false): Promise<void> {
    const gen = ++this.captureGeneration;
    this.attachingCount++;
    if (ensureControl) this.ensureControlChannel();
    return Promise.race([
      this.enqueueMedia(() => this.runAttachCapture(capture, gen)),
      this.closedPromise,
    ]);
  }

  private async ensureSendTransceivers(capture: CaptureResult): Promise<void> {
    if (!this.videoTransceiver || !this.audioTransceiver) {
      // Fresh sendonly transceivers, not addTrack. When the far end is sharing too,
      // addTrack reuses the receive-only transceiver its offer created, and that
      // sender has no send encodings yet: setting ours is "Read-only field modified",
      // which stopped the whole share. So a viewer could not share back to a sharer.
      const send: RTCRtpTransceiverInit = { direction: "sendonly", streams: [capture.stream] };
      this.videoTransceiver = this.pc.addTransceiver(capture.video, send);
      preferCodec(this.videoTransceiver, this.opts.codec);
      this.lastNegotiatedCodec = this.opts.codec;
      // Always open an audio sender, even when capture.audio is null, so attaching or
      // replacing an audio track later never requires SDP renegotiation. Tagging it
      // with the video's stream keeps the two in one MediaStream on the far end, so
      // they play in sync.
      this.audioTransceiver = this.pc.addTransceiver(capture.audio ?? "audio", send);
      return;
    }
    await Promise.all([
      this.videoTransceiver.sender.replaceTrack(capture.video),
      this.audioTransceiver.sender.replaceTrack(capture.audio),
    ]);
  }

  private async applyInitialEncodings(video: RTCRtpSender, audio: RTCRtpSender): Promise<void> {
    const mode = this.opts.degradation ?? DEFAULT_DEGRADATION_MODE;
    const preset = resolveEffectivePreset(this.opts.preset, this.budget.getActiveViewerCount());
    const results = await Promise.allSettled([
      applyAudioEncoding(audio),
      applyVideoEncoding(video, preset, mode),
    ]);
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) throw rejected.reason;
  }

  private syncCodecIfChanged(): void {
    if (!this.videoTransceiver || this.lastNegotiatedCodec === this.opts.codec) return;
    preferCodec(this.videoTransceiver, this.opts.codec);
    this.lastNegotiatedCodec = this.opts.codec;
    this.offerPending = true;
  }

  private async runAttachCapture(capture: CaptureResult, gen: number): Promise<void> {
    try {
      if (this.isStale(gen)) return;
      await this.ensureSendTransceivers(capture);
      if (this.isStale(gen) || !this.videoTransceiver || !this.audioTransceiver) return;
      await this.applyInitialEncodings(this.videoTransceiver.sender, this.audioTransceiver.sender);
      if (this.isStale(gen)) return;
      this.isSending = true;
      if (this.pc.connectionState === "failed") this.pc.restartIce();
      await this.setSenderActive(this.remoteWantsVideo);
      if (this.isStale(gen)) return;
      this.syncCodecIfChanged();
      this.syncWatchdog();
    } catch (err) {
      // A link closed or superseded during setup can reject pending replaceTrack / setParameters calls.
      if (!this.isStale(gen)) throw err;
    } finally {
      this.attachingCount--;
      this.flushPendingOffer();
    }
  }

  private replaceTrackQueued(
    getSender: () => RTCRtpSender | null,
    track: MediaStreamTrack | null,
  ): Promise<void> {
    const gen = this.captureGeneration;
    return this.enqueueMedia(async () => {
      if (this.isStale(gen) || !this.isSending) return;
      try {
        await getSender()?.replaceTrack(track);
      } catch (err) {
        if (!this.isStale(gen)) throw err;
      }
    });
  }

  /** Swap the audio being sent without renegotiating. Null sends silence. */
  replaceAudio(track: MediaStreamTrack | null): Promise<void> {
    return this.replaceTrackQueued(() => this.audioTransceiver?.sender ?? null, track);
  }

  /**
   * Swap the video being sent without renegotiating. The encoder settings stay
   * attached to the sender, so they carry over to the new track.
   */
  replaceVideo(track: MediaStreamTrack): Promise<void> {
    return this.replaceTrackQueued(() => this.videoTransceiver?.sender ?? null, track);
  }

  detachCapture(): Promise<void> {
    this.captureGeneration++;
    this.isSending = false;
    this.syncWatchdog();
    return Promise.race([
      this.enqueueMedia(() => this.runDetachCapture()),
      this.closedPromise,
    ]);
  }

  private async runDetachCapture(): Promise<void> {
    if (this.isClosed()) return;
    const ops = [this.videoTransceiver, this.audioTransceiver]
      .filter((tx): tx is RTCRtpTransceiver => tx !== null)
      .map((tx) => tx.sender.replaceTrack(null).catch(() => {}));
    await Promise.race([Promise.allSettled(ops), this.closedPromise]);
  }

  rollbackRejectedOffer(): Promise<void> {
    return this.enqueueSignal(async () => {
      if (this.isClosed() || this.isSending || this.makingOffer || this.pc.signalingState !== "have-local-offer") return;
      this.offerPending = true;
      await this.rollbackLocalOffer();
      this.syncWatchdog();
    });
  }

  /**
   * Tell the far end whether we're currently rendering their video.
   *
   * The request is remembered and flushed on channel open. Tiles below the fold
   * fire their IntersectionObserver immediately on join, while the control channel
   * is still "connecting" — dropping that first `want:false` left the far end
   * uploading full-bitrate video for a tile the viewer never scrolls to, for the
   * whole session.
   */
  requestRemoteVideo(want: boolean): void {
    this.desiredView = want;
    this.flushViewRequest();
  }

  private flushViewRequest(): void {
    if (this.desiredView === null || this.control?.readyState !== "open") return;
    const msg: ControlMessage = { c: "view", want: this.desiredView };
    try {
      this.control.send(JSON.stringify(msg));
    } catch (err) {
      console.warn(`[mesh] could not send view state to ${this.peerId}`, err);
    }
  }

  private detachControl(ch: RTCDataChannel | null): void {
    if (!ch) return;
    ch.onopen = null; ch.onmessage = null; ch.onclose = null;
    ch.close();
  }

  private handleIncomingDataChannel(ch: RTCDataChannel): void {
    // Only the one channel this app opens. Reject glare duplicates on the impolite side so both peers converge on one channel.
    if (ch.label !== "control") { ch.close(); return; }
    if (this.controlOrigin === "local" && !this.polite && this.control?.readyState !== "closed") { ch.close(); return; }
    this.bindControl(ch, "remote");
  }

  private bindControl(ch: RTCDataChannel, origin: "local" | "remote"): void {
    if (this.control && this.control !== ch) { this.controlLimiter.close(); this.detachControl(this.control); }
    this.control = ch;
    this.controlOrigin = origin;
    let opened = ch.readyState === "open";
    ch.onopen = () => { opened = true; this.flushViewRequest(); };
    // The receiving side binds an already-open channel, so onopen will not fire.
    if (opened) this.flushViewRequest();
    ch.onclose = () => {
      if (this.control !== ch || this.closed || !opened) return;
      this.budget.onRemoteClosed();
    };
    ch.onmessage = (ev) => {
      this.controlLimiter.handle(ev.data, (msg) => {
        const prev = this.remoteWantsVideo;
        this.remoteWantsVideo = msg.want;
        void this.enqueueMedia(() => this.setSenderActive(msg.want));
        if (prev !== msg.want) this.budget.onRemoteViewingChange(msg.want);
      });
    };
  }

  /**
   * Send-side pausing. The largest single bandwidth lever available: a lone sharer in
   * an 8-person room needs ~56 Mbps up at the 8 Mbps presets (~84 Mbps at the default),
   * and not sending video that nobody is looking at removes most of that. At these room
   * sizes it is what keeps the mesh viable on an ordinary home uplink.
   */
  private async setSenderActive(active: boolean): Promise<void> {
    const sender = this.videoTransceiver?.sender;
    if (!this.isSending || !sender || this.isClosed()) return;
    const params = sender.getParameters();
    const e = params.encodings?.[0];
    if (!e || e.active === active) return;
    e.active = active;
    try {
      await sender.setParameters(params);
    } catch (err) {
      console.warn(`[mesh] setSenderActive ${this.peerId}`, err);
    }
  }

  close(): void {
    this.closed = true;
    this.offerPending = false;
    this.pendingIce.clear();
    this.captureGeneration++;
    this.isSending = false;
    this.remoteStream = null;
    this.watchdog.close();
    this.controlLimiter.close();
    this.detachControl(this.control);
    this.pc.onnegotiationneeded = null; this.pc.onicecandidate = null;
    this.pc.ontrack = null; this.pc.ondatachannel = null; this.pc.onconnectionstatechange = null;
    this.pc.close();
    this.resolveClosed?.();
  }
}
