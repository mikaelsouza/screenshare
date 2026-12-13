import { type IceCandidateInit, type PeerId, z } from "@shared/protocol";
import type { QualityPreset } from "./capture";
import { type CodecName, type DegradationMode, mungeOpusSdp, mungeVideoSdp } from "./quality";

export function mungeSdp(sdp: string, startBitrateKbps?: number): string {
  return mungeVideoSdp(mungeOpusSdp(sdp), startBitrateKbps);
}

export interface MeshOptions {
  iceServers: RTCIceServer[];
  preset: QualityPreset;
  codec: CodecName;
  degradation?: DegradationMode;
  /** Receive-side jitter buffer target, ms. 0 = lowest latency. */
  jitterBufferTargetMs: number;
}

export interface MeshCallbacks {
  onRemoteStream: (peerId: PeerId, stream: MediaStream) => void;
  onRemoteStreamGone: (peerId: PeerId) => void;
  onConnectionState: (peerId: PeerId, state: RTCPeerConnectionState) => void;
  onViewerLinkFailed?: (peerId: PeerId) => void;
}

/** Peer-to-peer control traffic. Deliberately NOT routed through the server. */
export type ControlMessage = { c: "view"; want: boolean };

/** Real control messages are ~25 bytes. Anything far larger is not ours. */
const MAX_CONTROL_MESSAGE_LENGTH = 256;

/** Per-peer inbound DataChannel control budget (view toggles) to drop high-frequency floods. */
const CONTROL_RATE_LIMIT_MAX = 20;
const CONTROL_RATE_LIMIT_WINDOW_MS = 1_000;

const ControlMessageSchema: z.ZodType<ControlMessage> = z.object({
  c: z.literal("view"),
  want: z.boolean(),
});

/**
 * Parse a control message from the far end, or null if it is not one.
 *
 * The far end is another browser in the room, not something we control, so the shape
 * is checked rather than cast: a `want` that is not a boolean would otherwise flow
 * straight into `encodings[0].active`.
 */
export function parseControlMessage(data: unknown): ControlMessage | null {
  if (typeof data !== "string" || data.length > MAX_CONTROL_MESSAGE_LENGTH) return null;
  try {
    const parsed = ControlMessageSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class ControlRateLimiter {
  private windowStart = 0;
  private messageCount = 0;
  private deferredParseCount = 0;
  private deferredMsg: ControlMessage | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  allow(now: number = Date.now()): boolean {
    if (now < this.windowStart || now - this.windowStart >= CONTROL_RATE_LIMIT_WINDOW_MS) {
      this.windowStart = now;
      this.messageCount = 0;
      this.deferredParseCount = 0;
    }
    if (this.messageCount >= CONTROL_RATE_LIMIT_MAX) return false;
    this.messageCount++;
    return true;
  }

  msUntilReset(now: number = Date.now()): number {
    if (now < this.windowStart) return 0;
    return Math.max(0, CONTROL_RATE_LIMIT_WINDOW_MS - (now - this.windowStart));
  }

  /**
   * Process an inbound control payload within the rate limit. Excess valid
   * messages are coalesced (with a bounded parse cap per window) until the
   * window resets, so the final valid state is preserved and never clobbered
   * by subsequent invalid payloads.
   */
  handle(data: unknown, apply: (msg: ControlMessage) => void): void {
    if (this.allow()) {
      const msg = parseControlMessage(data);
      if (msg) {
        this.clearDeferred();
        apply(msg);
      }
      return;
    }
    if (this.deferredParseCount >= CONTROL_RATE_LIMIT_MAX) return;
    this.deferredParseCount++;
    const msg = parseControlMessage(data);
    if (!msg) return;
    this.deferredMsg = msg;
    this.scheduleFlush(apply);
  }

  private scheduleFlush(apply: (msg: ControlMessage) => void): void {
    if (this.timer !== null) return;
    const delay = Math.max(1, this.msUntilReset());
    this.timer = setTimeout(() => {
      this.timer = null;
      const msg = this.deferredMsg;
      if (msg === null) return;
      if (!this.allow()) {
        this.scheduleFlush(apply);
        return;
      }
      this.deferredMsg = null;
      apply(msg);
    }, delay);
  }

  private clearDeferred(): void {
    this.deferredMsg = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  close(): void {
    this.clearDeferred();
  }

  reset(): void {
    this.clearDeferred();
    this.windowStart = 0;
    this.messageCount = 0;
    this.deferredParseCount = 0;
  }
}

/**
 * Extract the SDP origin session ID (`o=<user> <session-id> ...`, RFC 8829).
 * Each RTCPeerConnection creates a unique session ID that stays constant across
 * renegotiations on that connection and changes whenever the peer creates a new PC.
 */
export function parseSdpSessionId(sdp: string): string | null {
  const match = /^o=\S+[ \t]+(\S+)/m.exec(sdp);
  return match?.[1] ?? null;
}

/** Whether an SDP offer/answer already negotiates an SCTP data channel section. */
export function sdpHasDataChannel(sdp: string): boolean {
  return /^m=application\b/m.test(sdp);
}

/** Count SDP `m=` media sections (`<= 3` for a fresh initial offer, `<= 5` mutual). */
export function sdpMediaLineCount(sdp: string): number {
  return (sdp.match(/^m=/gm) ?? []).length;
}

/**
 * Detect WebRTC SDP m-line / session mismatch errors thrown when a peer replaces
 * its RTCPeerConnection and sends a fresh offer to an older PeerConnection.
 */
export function isIncompatibleSdpError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "InvalidAccessError" ||
    err.name === "InvalidModificationError" ||
    /m-lines/i.test(err.message)
  );
}

const CONNECT_STALL_MS = 4_000;
const OFFER_TIMEOUT_MS = 5_000;
const POLITE_STALL_STAGGER_MS = 1_500;
export const VIEWER_FAILED_RECOVERY_MS = 2_500;
export const VIEWER_STALL_RECOVERY_MS: number = CONNECT_STALL_MS + POLITE_STALL_STAGGER_MS;
/**
 * Bounded fallback for viewer links stuck in "disconnected", "connecting", or "new"
 * without a WebSocket drop (e.g. asymmetric NAT/UDP blackhole where the sharer still
 * sees "connected"). Set strictly above the sharer's 4s restartIce + 4s replace window
 * and the 8s peer-left grace period so normal sharer recovery or departure completes first.
 */
const VIEWER_DISCONNECTED_RECOVERY_MS = 10_500;

interface StallWatchdogCallbacks {
  onRestartIce: () => void;
  onOfferTimeout: () => void;
  onEscalateReplace: () => void;
  onViewerFailed?: () => void;
}

interface StallWatchdogState {
  closed: boolean;
  isSending: boolean;
  localSharing?: boolean;
  polite: boolean;
  remoteSharing: boolean;
  connectionState: RTCPeerConnectionState;
  signalingState: RTCSignalingState;
  hasRemoteDescription: boolean;
}

type WatchdogMode =
  | "idle"
  | "offer"
  | "connect"
  | "viewer-failed"
  | "viewer-stall"
  | "viewer-disconnected";

function isViewerWatchdogMode(mode: WatchdogMode): boolean {
  return mode === "viewer-failed" || mode === "viewer-stall" || mode === "viewer-disconnected";
}

/**
 * Guards active links against getting wedged after glare rollback, lost offers,
 * silent remote teardown, or asymmetric viewer-side ICE disconnect/failure. Sharers
 * escalate from ICE restart to link replacement; viewers wait briefly for the sharer
 * to restart ICE or replace the link, then notify room-level recovery without sending offers.
 */
export class LinkStallWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private mode: WatchdogMode = "idle";
  private armedDeadline: number | null = null;
  private connectSince: number | null = null;
  private viewerUnhealthySince: number | null = null;
  private recoveryStep = 0;
  private offerRetries = 0;
  private viewerFailedFired = false;
  private allowViewerStall = false;
  private readonly cb: StallWatchdogCallbacks;

  constructor(cb: StallWatchdogCallbacks) {
    this.cb = cb;
  }

  private syncViewer(state: StallWatchdogState): void {
    this.offerRetries = 0;
    this.recoveryStep = 0;
    if (state.connectionState === "connected") {
      this.viewerFailedFired = false;
      this.allowViewerStall = false;
      this.clear();
      return;
    }
    if (
      !state.remoteSharing ||
      state.connectionState === "closed" ||
      state.signalingState !== "stable" ||
      this.viewerFailedFired
    ) {
      this.clear();
      return;
    }
    const now = performance.now();
    this.viewerUnhealthySince ??= now;
    const budgetMs = this.allowViewerStall ? VIEWER_STALL_RECOVERY_MS : VIEWER_DISCONNECTED_RECOVERY_MS;
    const budgetDeadline = this.viewerUnhealthySince + budgetMs;
    if (state.connectionState === "failed") {
      this.armDeadline("viewer-failed", Math.min(now + VIEWER_FAILED_RECOVERY_MS, budgetDeadline), now);
    } else {
      const nextMode = this.allowViewerStall ? "viewer-stall" : "viewer-disconnected";
      this.armDeadline(nextMode, budgetDeadline, now);
    }
  }

  private syncSharer(state: StallWatchdogState): void {
    this.viewerFailedFired = false;
    this.allowViewerStall = false;
    if (state.connectionState === "connected") {
      this.recoveryStep = 0;
      this.offerRetries = 0;
      this.clear();
      return;
    }
    if (state.signalingState === "stable" && state.hasRemoteDescription && this.recoveryStep < 2) {
      const now = performance.now();
      this.connectSince ??= now;
      const stagger = state.polite && state.remoteSharing && this.recoveryStep === 0 ? POLITE_STALL_STAGGER_MS : 0;
      const deadline = this.connectSince + CONNECT_STALL_MS + stagger;
      this.armDeadline("connect", deadline, now, this.recoveryStep === 0);
      return;
    }
    this.clear();
  }

  sync(state: StallWatchdogState): void {
    if (state.closed) {
      this.clear();
      return;
    }
    if (state.signalingState === "have-local-offer") {
      if (this.offerRetries >= 2) {
        this.clear();
        return;
      }
      this.arm("offer", OFFER_TIMEOUT_MS);
      return;
    }
    if (!state.isSending) {
      if (state.localSharing) {
        this.clear();
        return;
      }
      this.syncViewer(state);
      return;
    }
    this.syncSharer(state);
  }

  private onTimerFired(firedMode: WatchdogMode): void {
    if (firedMode === "offer") {
      if (this.offerRetries === 0) {
        this.offerRetries = 1;
        this.arm("offer", OFFER_TIMEOUT_MS);
        this.cb.onOfferTimeout();
        return;
      }
      this.offerRetries = 2;
      this.cb.onEscalateReplace();
      return;
    }
    if (isViewerWatchdogMode(firedMode)) {
      this.viewerFailedFired = true;
      this.allowViewerStall = false;
      this.cb.onViewerFailed?.();
      return;
    }
    if (this.recoveryStep === 0) {
      this.recoveryStep = 1;
      const now = performance.now();
      this.connectSince = now;
      this.arm("connect", CONNECT_STALL_MS, now + CONNECT_STALL_MS);
      this.cb.onRestartIce();
      return;
    }
    this.recoveryStep = 2;
    this.cb.onEscalateReplace();
  }

  private armDeadline(
    nextMode: Exclude<WatchdogMode, "idle">,
    deadline: number,
    now: number,
    allowExtend = false,
  ): void {
    if (
      this.timer !== null &&
      this.mode === nextMode &&
      this.armedDeadline !== null &&
      (deadline === this.armedDeadline || (!allowExtend && deadline > this.armedDeadline))
    ) {
      return;
    }
    this.arm(nextMode, Math.max(0, deadline - now), deadline);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.mode = "idle";
    this.armedDeadline = null;
  }

  private arm(nextMode: Exclude<WatchdogMode, "idle">, delayMs: number, deadline: number | null = null): void {
    if (this.timer !== null && this.mode === nextMode && deadline === null) return;
    this.clearTimer();
    if (nextMode !== "connect") this.connectSince = null;
    if (!isViewerWatchdogMode(nextMode)) this.viewerUnhealthySince = null;
    this.mode = nextMode;
    this.armedDeadline = deadline;
    this.timer = setTimeout(() => {
      const firedMode = this.mode;
      this.clear();
      this.onTimerFired(firedMode);
    }, delayMs);
  }

  clear(): void {
    this.clearTimer();
    this.connectSince = null;
    this.viewerUnhealthySince = null;
  }

  resetViewerRecovery(allowStall?: boolean): void {
    this.viewerFailedFired = false;
    this.offerRetries = 0;
    if (allowStall !== undefined) this.allowViewerStall = allowStall;
    if (isViewerWatchdogMode(this.mode)) this.clear();
  }

  close(): void {
    this.recoveryStep = 0;
    this.offerRetries = 0;
    this.viewerFailedFired = false;
    this.allowViewerStall = false;
    this.clear();
  }
}

const MAX_PENDING_ICE = 64;

/** Bounded buffer for ICE candidates that arrive before remoteDescription is set. */
export class PendingIceBuffer {
  private queue: IceCandidateInit[] = [];

  push(candidate: IceCandidateInit): void {
    if (this.queue.length < MAX_PENDING_ICE) this.queue.push(candidate);
  }

  drain(): IceCandidateInit[] {
    if (this.queue.length === 0) return [];
    const items = this.queue;
    this.queue = [];
    return items;
  }

  clear(): void {
    this.queue = [];
  }
}

export interface PeerControlHooks {
  peerId: PeerId;
  polite: boolean;
  isClosed: () => boolean;
  canAcceptRemoteViewing?: () => boolean;
  onRemoteClosed: () => void;
  onRemoteViewingChange: (want: boolean, changed: boolean) => void;
}

/** Manages the single ordered `"control"` DataChannel for send-side viewer pause/resume. */
export class PeerControlChannel {
  private ch: RTCDataChannel | null = null;
  private origin: "local" | "remote" | null = null;
  private remoteWantsVideo = true;
  private desiredView: boolean | null = null;
  private readonly limiter = new ControlRateLimiter();
  private readonly hooks: PeerControlHooks;

  constructor(hooks: PeerControlHooks) {
    this.hooks = hooks;
  }

  get isRemoteViewing(): boolean {
    return this.remoteWantsVideo;
  }

  hasChannel(localSdp: string, remoteSdp: string): boolean {
    return (
      (this.ch !== null && this.ch.readyState !== "closed") ||
      sdpHasDataChannel(localSdp) ||
      sdpHasDataChannel(remoteSdp)
    );
  }

  openLocal(pc: RTCPeerConnection): void {
    this.bind(pc.createDataChannel("control", { ordered: true }), "local");
  }

  handleIncoming(ch: RTCDataChannel): void {
    if (ch.label !== "control") { ch.close(); return; }
    if (this.origin === "local" && !this.hooks.polite && this.ch?.readyState !== "closed") { ch.close(); return; }
    this.bind(ch, "remote");
  }

  requestRemoteVideo(want: boolean): void {
    this.desiredView = want;
    this.flushViewRequest();
  }

  clearDesiredView(): void {
    this.desiredView = null;
  }

  resetRemoteViewing(): void {
    this.limiter.reset();
    this.remoteWantsVideo = true;
  }

  private flushViewRequest(): void {
    if (this.desiredView === null || this.ch?.readyState !== "open") return;
    const msg: ControlMessage = { c: "view", want: this.desiredView };
    try {
      this.ch.send(JSON.stringify(msg));
    } catch (err) {
      console.warn(`[mesh] could not send view state to ${this.hooks.peerId}`, err);
    }
  }

  private detach(ch: RTCDataChannel | null): void {
    if (!ch) return;
    ch.onopen = null; ch.onmessage = null; ch.onclose = null;
    ch.close();
  }

  private bind(ch: RTCDataChannel, origin: "local" | "remote"): void {
    if (this.ch && this.ch !== ch) { this.limiter.close(); this.detach(this.ch); }
    this.ch = ch;
    this.origin = origin;
    let opened = ch.readyState === "open";
    ch.onopen = () => { opened = true; this.flushViewRequest(); };
    if (opened) this.flushViewRequest();
    ch.onclose = () => {
      if (this.ch !== ch || this.hooks.isClosed() || !opened) return;
      this.hooks.onRemoteClosed();
    };
    ch.onmessage = (ev) => {
      if (this.hooks.canAcceptRemoteViewing && !this.hooks.canAcceptRemoteViewing()) return;
      this.limiter.handle(ev.data, (msg) => {
        if (this.hooks.canAcceptRemoteViewing && !this.hooks.canAcceptRemoteViewing()) return;
        const prev = this.remoteWantsVideo;
        this.remoteWantsVideo = msg.want;
        this.hooks.onRemoteViewingChange(msg.want, prev !== msg.want);
      });
    };
  }

  close(): void {
    this.limiter.close();
    this.detach(this.ch);
  }
}

