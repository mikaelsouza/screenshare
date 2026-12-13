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

interface StallWatchdogCallbacks {
  onRestartIce: () => void;
  onOfferTimeout: () => void;
  onEscalateReplace: () => void;
}

interface StallWatchdogState {
  closed: boolean;
  isSending: boolean;
  polite: boolean;
  remoteSharing: boolean;
  connectionState: RTCPeerConnectionState;
  signalingState: RTCSignalingState;
  hasRemoteDescription: boolean;
}

/**
 * Guards an active sender link against getting wedged after glare rollback
 * (Chrome leaving iceConnectionState === "new" with zero candidates) or a lost
 * offer / silent remote teardown. Escalates to full link replacement after one
 * bounded retry so links can never livelock on retired or incompatible sessions.
 */
export class LinkStallWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private mode: "idle" | "offer" | "connect" = "idle";
  private recoveryStep = 0;
  private offerRetries = 0;
  private readonly cb: StallWatchdogCallbacks;

  constructor(cb: StallWatchdogCallbacks) {
    this.cb = cb;
  }

  sync(state: StallWatchdogState): void {
    if (state.closed) {
      this.clear();
      return;
    }
    if (state.signalingState === "have-local-offer") {
      if (this.offerRetries >= 2) return;
      this.arm("offer", OFFER_TIMEOUT_MS);
      return;
    }
    if (!state.isSending) {
      this.offerRetries = 0;
      this.clear();
      return;
    }
    if (state.connectionState === "connected") {
      this.recoveryStep = 0;
      this.offerRetries = 0;
      this.clear();
      return;
    }
    if (state.signalingState === "stable" && state.hasRemoteDescription) {
      if (this.recoveryStep >= 2) return;
      const stagger = state.polite && state.remoteSharing && this.recoveryStep === 0 ? POLITE_STALL_STAGGER_MS : 0;
      this.arm("connect", CONNECT_STALL_MS + stagger);
      return;
    }
    this.clear();
  }

  private arm(nextMode: "offer" | "connect", delayMs: number): void {
    if (this.timer !== null && this.mode === nextMode) return;
    this.clear();
    this.mode = nextMode;
    this.timer = setTimeout(() => {
      const firedMode = this.mode;
      this.timer = null;
      this.mode = "idle";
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
      if (this.recoveryStep === 0) {
        this.recoveryStep = 1;
        this.arm("connect", CONNECT_STALL_MS);
        this.cb.onRestartIce();
        return;
      }
      this.recoveryStep = 2;
      this.cb.onEscalateReplace();
    }, delayMs);
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.mode = "idle";
  }

  close(): void {
    this.recoveryStep = 0;
    this.offerRetries = 0;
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

