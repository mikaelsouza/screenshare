/**
 * Peer connection manager.
 *
 * The mesh is not full: a link exists only while at least one end is sharing. A sharer
 * holds a connection to every other member; a viewer connects only to sharers, never to
 * other viewers. Media flows directly between browsers — the server sees signalling
 * only, then goes quiet. That is the whole point of the design, and it is why room size
 * is capped at all: upload cost is linear in room size and borne entirely by the
 * sharer's uplink. See MAX_ROOM_SIZE.
 */

import type { PeerId, SignalData } from "@shared/protocol";
import type { CaptureResult, QualityPreset } from "./capture";
import {
  type MeshCallbacks, type MeshOptions, VIEWER_FAILED_RECOVERY_MS, VIEWER_STALL_RECOVERY_MS,
  parseControlMessage, parseSdpSessionId, sdpHasDataChannel, sdpMediaLineCount,
} from "./mesh-control";
import { PeerLink } from "./peer-link";
import type { CodecName, DegradationMode } from "./quality";

export { type MeshCallbacks, type MeshOptions, parseControlMessage };

const MAX_RETIRED_SIDS = 8;
const REPLACE_WINDOW_MS = 10_000;
const MAX_AUTO_REPLACEMENTS = 6;
/** Fresh initial offers carry at most video + audio + optional control data channel. */
const MAX_INITIAL_OFFER_MLINES = 3;

interface ReplaceTracker {
  windowCount: number;
  windowStart: number;
  consecutive: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export class Mesh {
  private readonly links = new Map<PeerId, PeerLink>();
  private capture: CaptureResult | null = null;
  private captureSeq = 0;
  private closed = false;
  /**
   * Everyone else in the room, and whether they are sharing.
   *
   * Kept apart from `links` because a member is not necessarily connected. A peer
   * connection runs ICE, and ICE hands the far end your public address, so two
   * people are connected only while at least one of them is sharing. Two viewers
   * never connect to each other: there is nothing to send, and they would learn each
   * other's IP for no reason.
   */
  private readonly members = new Map<PeerId, { sharing: boolean }>();
  private readonly desiredViewing = new Map<PeerId, boolean>();
  private readonly retiredRemoteSids = new Map<PeerId, string[]>();
  private readonly replaceState = new Map<PeerId, ReplaceTracker>();
  private readonly missingViewerTimers = new Map<PeerId, ReturnType<typeof setTimeout>>();
  private readonly peerSignalQueues = new Map<PeerId, Promise<void>>();
  private readonly selfId: PeerId;
  private readonly opts: MeshOptions;
  private readonly sendSignal: (to: PeerId, data: SignalData) => void;
  private readonly cb: MeshCallbacks;

  constructor(selfId: PeerId, opts: MeshOptions, sendSignal: (to: PeerId, data: SignalData) => void, cb: MeshCallbacks) {
    this.selfId = selfId; this.opts = opts; this.sendSignal = sendSignal; this.cb = cb;
  }

  private attachCaptureBackground(peerId: PeerId, link: PeerLink, capture: CaptureResult, ensureControl = false): void {
    void link.attachCapture(capture, ensureControl).catch((err: unknown) => { console.warn(`[mesh] attachCapture ${peerId}`, err); });
  }

  private createLink(peerId: PeerId, answering: boolean): PeerLink {
    // The initiator opens the control channel, unless the other side is sharing
    // too and may be initiating as well; then the id order picks one of us.
    const createsControl = !answering && (this.members.get(peerId)?.sharing !== true || this.selfId >= peerId);
    const wrappedCb: MeshCallbacks = {
      onRemoteStream: (id, stream) => this.cb.onRemoteStream(id, stream),
      onRemoteStreamGone: (id) => this.cb.onRemoteStreamGone(id),
      onConnectionState: (id, state) => { if (state === "connected") this.onLinkConnected(id); this.cb.onConnectionState(id, state); },
    };
    const link = new PeerLink(this.selfId, peerId, this.opts, (data) => this.sendSignal(peerId, data), wrappedCb, createsControl, {
      getActiveViewerCount: () => this.activeViewerCount(),
      onRemoteViewingChange: (want) => this.syncSendingBudgets(want ? undefined : peerId),
      isRemoteSharing: () => this.members.get(peerId)?.sharing === true,
      isLocalSharing: () => this.capture !== null,
      onRemoteClosed: () => this.handleRemoteClosed(peerId, link),
      onStalled: () => this.handleLinkStalled(peerId, link),
      onViewerFailed: () => this.handleViewerLinkFailed(peerId, link),
    });
    const desired = this.desiredViewing.get(peerId);
    if (desired !== undefined) link.requestRemoteVideo(desired);
    return link;
  }

  /**
   * Open a link to a peer. Only the side that is sharing does this; the other side's
   * link is created by the sharer's first offer (handleSignal, `answering`).
   *
   * One initiator per link is the point. When the viewer also started a link on
   * seeing "sharing", both sides offered at once, and in that glare Chrome
   * sometimes left the sharer's video never negotiated: a viewer that joined fine
   * and simply never saw anything.
   */
  addPeer(peerId: PeerId, answering = false): void {
    if (peerId === this.selfId || this.links.has(peerId)) return;
    this.clearMissingViewerTimer(peerId);
    const link = this.createLink(peerId, answering);
    this.links.set(peerId, link);
    if (this.capture) {
      this.attachCaptureBackground(peerId, link, this.capture);
      this.syncSendingBudgets(peerId);
    }
  }

  private clearMissingViewerTimer(peerId: PeerId): void {
    const timer = this.missingViewerTimers.get(peerId);
    if (timer !== undefined) { clearTimeout(timer); this.missingViewerTimers.delete(peerId); }
  }

  private clearAllMissingViewerTimers(): void {
    for (const timer of this.missingViewerTimers.values()) clearTimeout(timer);
    this.missingViewerTimers.clear();
  }

  private armMissingViewerTimer(peerId: PeerId, delayMs: number): void {
    if (this.closed || !this.cb.onViewerLinkFailed || this.missingViewerTimers.has(peerId) || this.links.has(peerId)) return;
    if (!this.members.get(peerId)?.sharing) return;
    this.missingViewerTimers.set(peerId, setTimeout(() => {
      this.missingViewerTimers.delete(peerId);
      this.cb.onViewerLinkFailed?.(peerId);
    }, delayMs));
  }

  private retireRemoteSid(peerId: PeerId, sid: string | null): void {
    if (sid === null) return;
    const list = this.retiredRemoteSids.get(peerId) ?? [];
    if (!list.includes(sid)) {
      list.push(sid);
      if (list.length > MAX_RETIRED_SIDS) list.shift();
      this.retiredRemoteSids.set(peerId, list);
    }
  }

  private isRetiredRemoteSid(peerId: PeerId, sid: string): boolean { return this.retiredRemoteSids.get(peerId)?.includes(sid) === true; }

  private clearReplaceTimer(peerId: PeerId): void {
    const tracker = this.replaceState.get(peerId);
    if (tracker?.timer) { clearTimeout(tracker.timer); tracker.timer = null; }
  }

  private onLinkConnected(peerId: PeerId): void {
    this.clearMissingViewerTimer(peerId);
    const tracker = this.replaceState.get(peerId);
    if (tracker) { this.clearReplaceTimer(peerId); tracker.consecutive = 0; }
  }

  private resetReplaceState(peerId: PeerId): void { this.clearReplaceTimer(peerId); this.replaceState.delete(peerId); }

  private closeAndRetireLink(peerId: PeerId, link: PeerLink, skipRetireSid: string | null = null): void {
    const prevSid = link.getRemoteSessionId();
    if (prevSid !== null && prevSid !== skipRetireSid) this.retireRemoteSid(peerId, prevSid);
    link.close();
    if (this.links.get(peerId) === link) this.links.delete(peerId);
  }

  private canRecreateLink(peerId: PeerId): boolean { return !this.closed && this.members.has(peerId) && this.capture !== null && !this.links.has(peerId); }

  private consumeReplaceBudget(peerId: PeerId): { allowed: boolean; delayMs: number; tracker: ReplaceTracker } {
    const now = Date.now();
    const prev = this.replaceState.get(peerId);
    const inWindow = prev !== undefined && now - prev.windowStart < REPLACE_WINDOW_MS;
    if (inWindow && prev.windowCount >= MAX_AUTO_REPLACEMENTS) {
      return { allowed: false, delayMs: Math.max(1, REPLACE_WINDOW_MS - (now - prev.windowStart)), tracker: prev };
    }
    const windowCount = inWindow ? prev.windowCount : 0;
    const windowStart = inWindow ? prev.windowStart : now;
    const consecutive = inWindow ? prev.consecutive : 0;
    const delayMs = consecutive === 0 ? 0 : Math.min(4_000, 500 * (2 ** (consecutive - 1)));
    const tracker: ReplaceTracker = {
      windowCount: windowCount + 1,
      windowStart,
      consecutive: consecutive + 1,
      timer: prev?.timer ?? null,
    };
    this.replaceState.set(peerId, tracker);
    return { allowed: true, delayMs, tracker };
  }

  private scheduleReplaceTimer(peerId: PeerId, tracker: ReplaceTracker, delayMs: number, retryBudget: boolean): void {
    tracker.timer = setTimeout(() => {
      tracker.timer = null;
      if (!this.canRecreateLink(peerId)) return;
      if (retryBudget) this.scheduleLinkReplacement(peerId);
      else this.addPeer(peerId);
    }, delayMs);
  }

  private scheduleLinkReplacement(peerId: PeerId): void {
    if (!this.canRecreateLink(peerId) || this.replaceState.get(peerId)?.timer) return;
    const { allowed, delayMs, tracker } = this.consumeReplaceBudget(peerId);
    if (!allowed) {
      this.scheduleReplaceTimer(peerId, tracker, delayMs, true);
      return;
    }
    if (delayMs === 0) this.addPeer(peerId);
    else this.scheduleReplaceTimer(peerId, tracker, delayMs, false);
  }

  private finishSurvivingDeadLink(peerId: PeerId, threw: boolean): void {
    if (this.links.has(peerId)) return;
    if (this.capture !== null) { this.scheduleLinkReplacement(peerId); return; }
    if (!threw) this.cb.onRemoteStreamGone(peerId);
    if (this.members.get(peerId)?.sharing) this.armMissingViewerTimer(peerId, VIEWER_STALL_RECOVERY_MS);
  }

  private recoverDeadLink(peerId: PeerId, link: PeerLink): void {
    const hadMember = this.members.has(peerId);
    this.closeAndRetireLink(peerId, link);
    let threw = false;
    try {
      this.cb.onConnectionState(peerId, "closed");
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      if (!this.closed) {
        if (!this.members.has(peerId)) {
          this.syncSendingBudgets();
          if (hadMember && !threw) this.cb.onRemoteStreamGone(peerId);
        } else {
          this.finishSurvivingDeadLink(peerId, threw);
        }
      }
    }
  }

  private handleRemoteClosed(peerId: PeerId, link: PeerLink): void {
    if (this.closed || this.links.get(peerId) !== link) return;
    this.recoverDeadLink(peerId, link);
  }

  private handleLinkStalled(peerId: PeerId, link: PeerLink): void {
    if (this.closed || this.links.get(peerId) !== link || !this.members.has(peerId) || this.capture === null) return;
    this.recoverDeadLink(peerId, link);
  }

  private handleViewerLinkFailed(peerId: PeerId, link: PeerLink): void {
    if (this.links.get(peerId) !== link || this.capture !== null) return;
    this.cb.onViewerLinkFailed?.(peerId);
  }

  private async replaceLinkForOffer(peerId: PeerId, sdp: string): Promise<void> {
    const seqBefore = this.captureSeq;
    const incomingSid = parseSdpSessionId(sdp);
    const existing = this.links.get(peerId);
    if (existing) this.closeAndRetireLink(peerId, existing, incomingSid);
    this.clearReplaceTimer(peerId);
    this.clearMissingViewerTimer(peerId);
    const replacement = this.createLink(peerId, true);
    this.links.set(peerId, replacement);
    await replacement.handleSignal({ k: "offer", sdp });
    if (this.links.get(peerId) !== replacement) return;
    if (this.capture === null) {
      if (!replacement.hasRemoteDescription) {
        this.closeAndRetireLink(peerId, replacement, incomingSid);
        this.armMissingViewerTimer(peerId, VIEWER_STALL_RECOVERY_MS);
      }
      return;
    }
    const needControl = !sdpHasDataChannel(sdp) && this.selfId >= peerId;
    if (this.captureSeq === seqBefore) {
      this.attachCaptureBackground(peerId, replacement, this.capture, needControl);
      this.syncSendingBudgets(peerId);
    } else if (needControl) replacement.ensureControlChannel();
  }

  private async handleIncompatibleOffer(peerId: PeerId, link: PeerLink, sdp: string): Promise<void> {
    if (this.links.get(peerId) !== link || !this.members.has(peerId) || !this.wantsLink(peerId)) return;
    if (sdpMediaLineCount(sdp) > MAX_INITIAL_OFFER_MLINES) {
      if (this.capture !== null) {
        this.closeAndRetireLink(peerId, link);
        this.scheduleLinkReplacement(peerId);
      }
      return;
    }
    if (!this.consumeReplaceBudget(peerId).allowed) return;
    await this.replaceLinkForOffer(peerId, sdp);
  }

  removePeer(peerId: PeerId): void {
    this.resetReplaceState(peerId);
    this.clearMissingViewerTimer(peerId);
    this.desiredViewing.delete(peerId);
    const link = this.links.get(peerId);
    if (!link) return;
    this.closeAndRetireLink(peerId, link);
    this.cb.onRemoteStreamGone(peerId);
    this.syncSendingBudgets();
  }

  private activeViewerCount(): number {
    if (this.capture === null) return 1;
    let count = 0;
    for (const link of this.links.values()) {
      if (link.isRemoteViewing) count++;
    }
    return Math.max(1, count);
  }

  private syncSendingBudgets(excludePeerId?: PeerId): void {
    if (this.capture === null) return;
    for (const [id, link] of this.links) {
      if (id !== excludePeerId) {
        void link.reapplyEncoding().catch((err: unknown) => {
          console.warn(`[mesh] syncSendingBudgets ${id}`, err);
        });
      }
    }
  }

  /** A member of the room, connected to only if one of us is sharing. */
  addMember(peerId: PeerId, sharing: boolean): void {
    if (peerId === this.selfId) return;
    this.members.set(peerId, { sharing });
    if (this.capture) this.addPeer(peerId);
    else if (sharing && !this.links.has(peerId)) this.armMissingViewerTimer(peerId, VIEWER_STALL_RECOVERY_MS);
  }

  removeMember(peerId: PeerId): void {
    this.members.delete(peerId);
    this.desiredViewing.delete(peerId);
    this.retiredRemoteSids.delete(peerId);
    this.peerSignalQueues.delete(peerId);
    this.removePeer(peerId);
  }

  /** A member started or stopped sharing: connect, or drop a link nobody needs now. */
  setMemberSharing(peerId: PeerId, sharing: boolean): void {
    const m = this.members.get(peerId);
    if (!m) return;
    const wasSharing = m.sharing;
    m.sharing = sharing;
    if (!sharing) this.desiredViewing.delete(peerId);
    // Starting to share is not a reason to connect from here: their offer does that.
    if (!this.wantsLink(peerId)) {
      this.removePeer(peerId);
    } else if (!wasSharing && sharing) {
      // If the link stayed open while they stopped and resumed via replaceTrack,
      // ontrack will not fire again — re-emit the retained stream so the UI remounts the tile.
      const link = this.links.get(peerId);
      if (link) {
        link.syncWatchdog();
        link.reemitRemoteStream();
      } else if (this.capture === null) {
        this.armMissingViewerTimer(peerId, VIEWER_STALL_RECOVERY_MS);
      }
    } else if (!sharing && this.capture !== null) {
      // If we recreated a link before peer-state(false) arrived, the polite side
      // deferred control channel creation to them — open it now if SDP has no control section.
      const link = this.links.get(peerId);
      link?.ensureControlChannel();
      link?.clearDesiredRemoteVideo();
      link?.syncWatchdog();
    }
  }

  private wantsLink(peerId: PeerId): boolean {
    return this.capture !== null || this.members.get(peerId)?.sharing === true;
  }

  private async handleOfferSignal(from: PeerId, sdp: string): Promise<void> {
    const incomingSid = parseSdpSessionId(sdp);
    if (incomingSid !== null && this.isRetiredRemoteSid(from, incomingSid)) return;
    const isRenegotiationOffer = sdpMediaLineCount(sdp) > MAX_INITIAL_OFFER_MLINES;
    const existing = this.links.get(from);
    if (!existing) {
      if (!this.wantsLink(from)) return;
      if (isRenegotiationOffer) { this.scheduleLinkReplacement(from); return; }
      await this.replaceLinkForOffer(from, sdp);
      return;
    }
    const currentSid = existing.getRemoteSessionId();
    if (currentSid === null) {
      if (isRenegotiationOffer) return;
      if (await existing.handleSignal({ k: "offer", sdp })) await this.handleIncompatibleOffer(from, existing, sdp);
      return;
    }
    if (incomingSid !== null && incomingSid !== currentSid) {
      if (isRenegotiationOffer || !this.consumeReplaceBudget(from).allowed) return;
      await this.replaceLinkForOffer(from, sdp);
      return;
    }
    if (await existing.handleSignal({ k: "offer", sdp })) await this.handleIncompatibleOffer(from, existing, sdp);
  }

  private handleMismatchedAnswerSid(from: PeerId, existing: PeerLink, incomingSid: string): void {
    if (this.capture === null) return;
    if (existing.connectionState === "connected") {
      this.retireRemoteSid(from, incomingSid);
      return;
    }
    this.closeAndRetireLink(from, existing);
    this.scheduleLinkReplacement(from);
  }

  private async handleAnswerSignal(from: PeerId, sdp: string): Promise<void> {
    const incomingSid = parseSdpSessionId(sdp);
    const existing = this.links.get(from);
    if (!existing) {
      if (this.capture !== null) this.retireRemoteSid(from, incomingSid);
      return;
    }
    if (incomingSid !== null && this.isRetiredRemoteSid(from, incomingSid)) return;
    const currentSid = existing.getRemoteSessionId();
    if (currentSid !== null && incomingSid !== null && incomingSid !== currentSid) {
      this.handleMismatchedAnswerSid(from, existing, incomingSid);
      return;
    }
    if (
      this.capture !== null &&
      currentSid === null &&
      incomingSid !== null &&
      existing.signalingState === "stable" &&
      !existing.isNegotiatingOffer()
    ) {
      this.retireRemoteSid(from, incomingSid);
      return;
    }
    await existing.handleSignal({ k: "answer", sdp });
  }

  private enqueuePeerSignal(from: PeerId, op: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const prev = this.peerSignalQueues.get(from);
    const run = prev === undefined ? op() : prev.then(() => (this.closed ? undefined : op()));
    const settled = run.catch(() => {});
    this.peerSignalQueues.set(from, settled);
    void settled.then(() => {
      if (this.peerSignalQueues.get(from) === settled) this.peerSignalQueues.delete(from);
    });
    return run;
  }

  handleSignal(from: PeerId, data: SignalData): Promise<void> {
    return this.enqueuePeerSignal(from, async () => {
      if (!this.members.has(from)) return;
      // The sharer's link on this side is created by its first offer. A sharer
      // announces sharing before it offers, and the server relays in order, so its
      // peer-state is already here. The server only relays signals from peers joined
      // to this room.
      if (data.k === "offer") return this.handleOfferSignal(from, data.sdp);
      if (data.k === "answer") return this.handleAnswerSignal(from, data.sdp);
      await this.links.get(from)?.handleSignal(data);
    });
  }

  private reconcileUnhealthyLink(id: PeerId, link: PeerLink, allowViewerStall: boolean): boolean {
    if (this.capture !== null) {
      this.closeAndRetireLink(id, link);
      this.cb.onRemoteStreamGone(id);
      return false;
    }
    // Keep usable viewer links open (without retiring the sharer's live SDP session ID)
    // so both 3-m-line and 5-m-line restartIce() offers and answer SID matching succeed.
    if (link.connectionState === "closed" || !link.hasRemoteDescription) {
      this.closeAndRetireLink(id, link, link.getRemoteSessionId());
      this.cb.onRemoteStreamGone(id);
      return true;
    }
    if (link.signalingState === "have-local-offer") link.retryUnansweredOffer();
    link.rearmWatchdog(allowViewerStall);
    return false;
  }

  private reconcileExistingLinks(): void {
    for (const [id, link] of [...this.links.entries()]) {
      if (!this.wantsLink(id)) this.removePeer(id);
      else if (link.connectionState !== "connected") {
        if (this.reconcileUnhealthyLink(id, link, true)) this.armMissingViewerTimer(id, VIEWER_FAILED_RECOVERY_MS);
      } else if (link.signalingState === "have-local-offer") link.retryUnansweredOffer();
    }
  }

  /**
   * Reconcile links after an in-place WebSocket resume (`resume: true`, same selfId).
   * Healthy connected links continue uninterrupted; unhealthy sharer links are
   * replaced and unhealthy/missing viewer links stay open or arm bounded recovery timers.
   */
  reconcileAfterResume(): void {
    for (const id of [...this.replaceState.keys()]) this.resetReplaceState(id);
    this.reconcileExistingLinks();
    if (this.capture !== null) {
      for (const id of this.members.keys()) if (!this.links.has(id)) this.addPeer(id);
      return;
    }
    for (const [id, m] of this.members) {
      if (m.sharing && !this.links.has(id)) this.armMissingViewerTimer(id, VIEWER_STALL_RECOVERY_MS);
    }
  }

  /**
   * Reconcile an unhealthy or missing link when a known peer resumes in place (`replaces === peer.id`).
   * Sharers replace unhealthy links immediately; viewers keep usable links open so live
   * sharer offers/restarts succeed, or arm bounded recovery if the link is dead or missing.
   */
  reconnectPeerIfUnhealthy(peerId: PeerId): void {
    if (!this.members.has(peerId)) return;
    this.resetReplaceState(peerId);
    const link = this.links.get(peerId);
    if (link && link.connectionState !== "connected") {
      if (this.reconcileUnhealthyLink(peerId, link, true)) this.armMissingViewerTimer(peerId, VIEWER_FAILED_RECOVERY_MS);
    } else if (link?.signalingState === "have-local-offer") link.retryUnansweredOffer();
    if (!this.links.has(peerId)) {
      if (this.capture !== null) this.addPeer(peerId);
      else if (this.members.get(peerId)?.sharing) this.armMissingViewerTimer(peerId, VIEWER_STALL_RECOVERY_MS);
    }
  }

  /** True when every currently sharing remote member (outside `exclude`) has a connected link. */
  allSharingPeersConnected(exclude?: { has(id: PeerId): boolean }): boolean {
    for (const [id, m] of this.members) {
      if (exclude?.has(id)) continue;
      if (m.sharing && this.links.get(id)?.connectionState !== "connected") return false;
    }
    return true;
  }

  /** True when viewing (not sharing) and at least one sharing peer (outside `exclude`) lacks a connected link. */
  hasUnhealthyViewerLink(exclude?: { has(id: PeerId): boolean }): boolean {
    return this.capture === null && !this.allSharingPeersConnected(exclude);
  }

  /**
   * Start sharing to every member, or pass null to stop.
   *
   * Starting connects to every member; stopping drops the links to members who are
   * not sharing themselves, since those existed only to carry our stream.
   */
  async setCapture(capture: CaptureResult | null): Promise<void> {
    this.captureSeq++;
    for (const id of [...this.replaceState.keys()]) this.resetReplaceState(id);
    if (capture) {
      this.clearAllMissingViewerTimers();
      // Create missing links before storing this.capture so addPeer does not fire
      // an un-awaited attachCapture; then attach (and await) every link once.
      this.capture = null;
      for (const id of this.members.keys()) this.addPeer(id);
      this.capture = capture;
      await Promise.all([...this.links.values()].map((l) => l.attachCapture(capture)));
    } else {
      this.capture = null;
      for (const [id, m] of this.members) {
        if (!m.sharing) this.removePeer(id);
        else if (!this.links.has(id)) this.armMissingViewerTimer(id, VIEWER_STALL_RECOVERY_MS);
      }
      await Promise.all([...this.links.values()].map((l) => l.detachCapture()));
    }
  }

  /**
   * Swap the shared audio for every peer. Also updates the capture itself, so a peer
   * who joins later is sent the current source rather than the original one.
   */
  async setAudioTrack(track: MediaStreamTrack | null): Promise<void> {
    if (!this.capture) return;
    this.capture.audio = track;
    await Promise.all([...this.links.values()].map((l) => l.replaceAudio(track)));
  }

  /**
   * Swap the shared video for every peer, e.g. when the captured window is replaced
   * by another one mid-share. Like setAudioTrack, it updates the capture too, so a
   * peer who joins later is sent the current window rather than the original one.
   */
  async setVideoTrack(track: MediaStreamTrack): Promise<void> {
    if (!this.capture) return;
    this.capture.video = track;
    await Promise.all([...this.links.values()].map((l) => l.replaceVideo(track)));
  }

  setViewing(peerId: PeerId, viewing: boolean): void {
    if (this.closed) return;
    const member = this.members.get(peerId);
    if (!(member ? member.sharing : this.links.has(peerId))) return;
    this.desiredViewing.set(peerId, viewing);
    this.links.get(peerId)?.requestRemoteVideo(viewing);
  }

  clearViewing(peerId: PeerId): void {
    this.desiredViewing.delete(peerId);
    this.links.get(peerId)?.clearDesiredRemoteVideo();
  }

  /** Change quality for every peer without renegotiating. */
  async setPreset(preset: QualityPreset): Promise<void> {
    this.opts.preset = preset;
    await Promise.all([...this.links.values()].map((l) => l.reapplyEncoding()));
  }

  /** Change stream degradation priority for every peer without renegotiating. */
  async setDegradation(degradation: DegradationMode): Promise<void> {
    this.opts.degradation = degradation;
    await Promise.all([...this.links.values()].map((l) => l.reapplyEncoding()));
  }

  /** Change preferred video codec for every peer and renegotiate active links in place. */
  setCodec(codec: CodecName): void {
    this.opts.codec = codec;
    for (const link of this.links.values()) link.reapplyCodec(codec);
  }

  /** Whether the peer is currently requesting video frames over the control channel. */
  isPeerViewing(peerId: PeerId): boolean { return this.links.get(peerId)?.isRemoteViewing === true; }
  getConnection(peerId: PeerId): RTCPeerConnection | undefined { return this.links.get(peerId)?.pc; }
  peers(): PeerId[] { return [...this.links.keys()]; }
  memberIds(): PeerId[] { return [...this.members.keys()]; }

  hasConnectedLink(peerId: PeerId): boolean {
    const state = this.links.get(peerId)?.connectionState;
    return state === "connected" || state === "connecting";
  }

  rollbackRejectedOffers(): Promise<void> {
    return Promise.all([...this.links.values()].map((l) => l.rollbackRejectedOffer())).then(() => {});
  }

  close(): void {
    this.closed = true;
    this.clearAllMissingViewerTimers();
    for (const id of [...this.replaceState.keys()]) this.resetReplaceState(id);
    this.desiredViewing.clear();
    this.retiredRemoteSids.clear();
    this.peerSignalQueues.clear();
    for (const l of this.links.values()) l.close();
    this.links.clear();
  }
}
