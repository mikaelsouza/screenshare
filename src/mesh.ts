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
import { type MeshCallbacks, type MeshOptions, parseControlMessage } from "./mesh-control";
import { PeerLink } from "./peer-link";
import type { CodecName, DegradationMode } from "./quality";

export { type MeshCallbacks, type MeshOptions, parseControlMessage };

export class Mesh {
  private readonly links = new Map<PeerId, PeerLink>();
  private capture: CaptureResult | null = null;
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
  private readonly selfId: PeerId;
  private readonly opts: MeshOptions;
  private readonly sendSignal: (to: PeerId, data: SignalData) => void;
  private readonly cb: MeshCallbacks;

  constructor(selfId: PeerId, opts: MeshOptions, sendSignal: (to: PeerId, data: SignalData) => void, cb: MeshCallbacks) {
    this.selfId = selfId;
    this.opts = opts;
    this.sendSignal = sendSignal;
    this.cb = cb;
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
    // The initiator opens the control channel, unless the other side is sharing
    // too and may be initiating as well; then the id order picks one of us.
    const createsControl = !answering && (this.members.get(peerId)?.sharing !== true || this.selfId >= peerId);
    const link = new PeerLink(
      this.selfId,
      peerId,
      this.opts,
      (data) => this.sendSignal(peerId, data),
      this.cb,
      createsControl,
      {
        getActiveViewerCount: () => this.activeViewerCount(),
        onRemoteViewingChange: (want) => this.syncSendingBudgets(want ? undefined : peerId),
      },
    );
    this.links.set(peerId, link);
    if (this.capture) {
      void link.attachCapture(this.capture);
      this.syncSendingBudgets(peerId);
    }
  }

  removePeer(peerId: PeerId): void {
    const link = this.links.get(peerId);
    if (!link) return;
    link.close();
    this.links.delete(peerId);
    this.cb.onRemoteStreamGone(peerId);
    if (this.capture !== null && this.links.size > 0) this.syncSendingBudgets();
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
  }

  removeMember(peerId: PeerId): void {
    this.members.delete(peerId);
    this.removePeer(peerId);
  }

  /** A member started or stopped sharing: connect, or drop a link nobody needs now. */
  setMemberSharing(peerId: PeerId, sharing: boolean): void {
    const m = this.members.get(peerId);
    if (!m) return;
    const wasSharing = m.sharing;
    m.sharing = sharing;
    // Starting to share is not a reason to connect from here: their offer does that.
    if (!this.wantsLink(peerId)) {
      this.removePeer(peerId);
    } else if (!wasSharing && sharing) {
      // If the link stayed open while they stopped and resumed via replaceTrack,
      // ontrack will not fire again — re-emit the retained stream so the UI remounts the tile.
      this.links.get(peerId)?.reemitRemoteStream();
    }
  }

  private wantsLink(peerId: PeerId): boolean {
    return this.capture !== null || this.members.get(peerId)?.sharing === true;
  }

  async handleSignal(from: PeerId, data: SignalData): Promise<void> {
    if (!this.members.has(from)) return;
    // The sharer's link on this side is created by its first offer. A sharer
    // announces sharing before it offers, and the server relays in order, so its
    // peer-state is already here. The server only relays signals from peers joined
    // to this room.
    if (!this.links.has(from)) {
      // Only an offer starts a link, and only from someone sharing (or to us while we
      // share). A late candidate or answer for a link we already closed would
      // otherwise bring it back as a zombie with no control channel.
      if (data.k !== "offer") return;
      if (!this.capture && this.members.get(from)?.sharing !== true) return;
      this.addPeer(from, true);
    }
    await this.links.get(from)?.handleSignal(data);
  }

  /**
   * Start sharing to every member, or pass null to stop.
   *
   * Starting connects to every member; stopping drops the links to members who are
   * not sharing themselves, since those existed only to carry our stream.
   */
  async setCapture(capture: CaptureResult | null): Promise<void> {
    if (capture) {
      // Create missing links before storing this.capture so addPeer does not fire
      // an un-awaited attachCapture; then attach (and await) every link once.
      this.capture = null;
      for (const id of this.members.keys()) this.addPeer(id);
      this.capture = capture;
      await Promise.all([...this.links.values()].map((l) => l.attachCapture(capture)));
    } else {
      this.capture = null;
      for (const [id, m] of this.members) if (!m.sharing) this.removePeer(id);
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
    this.links.get(peerId)?.requestRemoteVideo(viewing);
  }

  /**
   * Change quality for every peer without renegotiating.
   */
  async setPreset(preset: QualityPreset): Promise<void> {
    this.opts.preset = preset;
    await Promise.all([...this.links.values()].map((l) => l.reapplyEncoding()));
  }

  /**
   * Change stream degradation priority for every peer without renegotiating.
   */
  async setDegradation(degradation: DegradationMode): Promise<void> {
    this.opts.degradation = degradation;
    await Promise.all([...this.links.values()].map((l) => l.reapplyEncoding()));
  }

  /**
   * Change preferred video codec for every peer and renegotiate active links in place.
   */
  setCodec(codec: CodecName): void {
    this.opts.codec = codec;
    for (const link of this.links.values()) link.reapplyCodec(codec);
  }

  /**
   * Whether the peer is currently requesting video frames over the control channel.
   */
  isPeerViewing(peerId: PeerId): boolean {
    return this.links.get(peerId)?.isRemoteViewing === true;
  }

  getConnection(peerId: PeerId): RTCPeerConnection | undefined {
    return this.links.get(peerId)?.pc;
  }

  peers(): PeerId[] {
    return [...this.links.keys()];
  }

  memberIds(): PeerId[] {
    return [...this.members.keys()];
  }

  hasConnectedLink(peerId: PeerId): boolean {
    const link = this.links.get(peerId);
    if (!link) return false;
    const state = link.connectionState;
    return state === "connected" || state === "connecting";
  }

  rollbackRejectedOffers(): Promise<void> {
    return Promise.all([...this.links.values()].map((l) => l.rollbackRejectedOffer())).then(() => {});
  }

  close(): void {
    for (const l of this.links.values()) l.close();
    this.links.clear();
  }
}
