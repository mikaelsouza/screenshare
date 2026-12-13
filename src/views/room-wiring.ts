import type { ChatMessage, PeerId, PeerInfo } from "@shared/protocol";
import { QUALITY_PRESETS, type CaptureResult } from "../capture";
import type { InviteController } from "../controllers/invite-controller";
import type { PopoverToastController } from "../controllers/popover-toast-controller";
import type { RecentRoomsController } from "../controllers/recent-rooms-controller";
import type { SessionController } from "../controllers/session-controller";
import { SELF_TILE, type TileController } from "../controllers/tile-controller";
import { Mesh } from "../mesh";
import type { SignalingClient, SignalingHandlers, RoomInfo } from "../signaling";
import type { UiElements } from "./dom";
import type { HealthPoller } from "./health-view";
import { currentCodec, currentDegradation, currentPreset } from "./quality-view";
import type { TileView } from "./tile-view";

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
const RECONNECT_GRACE_MS = 8_000;

export interface RoomWiringContext {
  controllers: {
    session: SessionController;
    recentRooms: RecentRoomsController;
    invite: InviteController;
    tileCtrl: TileController;
    popovers: PopoverToastController;
  };
  views: {
    ui: UiElements;
    tileView: TileView;
    health: HealthPoller;
    chat: {
      onMessage: (msg: ChatMessage) => void;
      onRateLimited: (friendly: string) => void;
      syncReady: (ready: boolean) => void;
      onFreshWelcome: () => void;
    };
  };
  state: {
    peerLeftTimers: Map<PeerId, ReturnType<typeof setTimeout>>;
    getClient: () => SignalingClient | null;
    getMesh: () => Mesh | null;
    setMesh: (mesh: Mesh | null) => void;
    getCapture: () => CaptureResult | null;
    isFocusedAndVisible: () => boolean;
  };
  actions: {
    setStatus: (text: string, kind?: "info" | "warn" | "error") => void;
    setLobbyError: (message: string | null) => void;
    showTransientRoomNotice: (message: string) => void;
    scrubRoomUrl: () => void;
    teardownPeer: (peerId: PeerId) => void;
    renderInviteMenu: () => void;
    renderRoster: () => void;
    renderJoinChip: () => void;
    syncViewState: () => void;
    stopSharing: () => Promise<void>;
    leaveRoom: () => void;
  };
}

function syncResumedPeer(
  ctx: RoomWiringContext,
  p: PeerInfo,
  prevMemberIds: ReadonlySet<PeerId>,
  prevMeshIds: ReadonlySet<PeerId>,
  activeMesh: Mesh,
  newPeers: PeerInfo[],
): void {
  const { session, tileCtrl, popovers } = ctx.controllers;
  const { tileView } = ctx.views;
  const wasKnown = prevMemberIds.has(p.id) || prevMeshIds.has(p.id);
  tileCtrl.setName(p.id, p.name);
  session.members.set(p.id, { name: p.name, sharing: p.sharing, host: p.host === true });
  if (tileView.getVideo(p.id)) tileView.updateTileLabel(p.id, p.name);
  if (!p.sharing) tileView.removeTile(p.id);
  if (prevMeshIds.has(p.id)) activeMesh.setMemberSharing(p.id, p.sharing);
  else newPeers.push(p);
  if (!wasKnown && !popovers.wasRecentDeparture(p.id)) {
    popovers.enqueueArrivalUnchecked({ id: p.id, name: p.name });
  }
}

function handleInPlaceResume(
  ctx: RoomWiringContext,
  code: string,
  selfIdFromServer: PeerId,
  peers: PeerInfo[],
  room: RoomInfo,
  activeMesh: Mesh,
): void {
  const { session, popovers } = ctx.controllers;
  const { tileView } = ctx.views;
  const { state, actions } = ctx;
  session.isHost = room.host;
  session.roomLocked = room.locked;

  const prevMemberIds = new Set(session.members.keys());
  const prevMeshIds = new Set(activeMesh.memberIds());
  const welcomePeerIds = new Set(peers.map((p) => p.id));
  welcomePeerIds.delete(selfIdFromServer);
  for (const id of new Set([...prevMemberIds, ...prevMeshIds, ...activeMesh.peers()])) {
    if (!welcomePeerIds.has(id)) {
      actions.teardownPeer(id);
      popovers.removeUnread(id);
    }
  }

  const cap = state.getCapture();
  state.getClient()?.syncSharing(Boolean(cap));
  if (cap && !tileView.getVideo(SELF_TILE)) tileView.renderSelfPreview(cap.stream);

  session.members.clear();
  const newPeers: PeerInfo[] = [];
  for (const p of peers) {
    if (p.id === selfIdFromServer) continue;
    syncResumedPeer(ctx, p, prevMemberIds, prevMeshIds, activeMesh, newPeers);
  }
  activeMesh.reconcileAfterResume();
  for (const p of newPeers) activeMesh.addMember(p.id, p.sharing);
  actions.renderJoinChip();
  if (popovers.joinChipArrivals.length > 0) popovers.armJoinChipTimer(state.isFocusedAndVisible());

  actions.setStatus(session.connectedRoomStatusText(code), "info");
}

const VIEWER_REJOIN_COOLDOWN_MS = 15_000;
const MAX_VIEWER_REJOIN_ATTEMPTS = 2;

interface FreshWelcomeHooks {
  preserveSessionUi: boolean;
  isStale: () => boolean;
  onLinkConnected: () => void;
  onViewerLinkFailed: (peerId: PeerId) => void;
}

function resetFreshWelcomeUi(
  ctx: RoomWiringContext,
  selfIdFromServer: PeerId,
  peers: PeerInfo[],
  preserveSessionUi: boolean,
): void {
  const { tileCtrl, popovers } = ctx.controllers;
  const { tileView, chat } = ctx.views;
  const keepPausedIds = new Set<PeerId>();
  if (preserveSessionUi) {
    const keepIds = new Set(peers.map((p) => p.id));
    keepIds.delete(selfIdFromServer);
    tileCtrl.pruneListening(keepIds);
    for (const p of peers) if (p.id !== selfIdFromServer && p.sharing && tileCtrl.isPaused(p.id)) keepPausedIds.add(p.id);
    for (const id of [...popovers.unreadPeerIds]) if (!keepIds.has(id)) popovers.removeUnread(id);
  } else {
    tileCtrl.clearListening();
    popovers.resetRoom();
    chat.onFreshWelcome();
  }
  for (const id of tileView.videoPeerIds()) if (id !== SELF_TILE) tileView.removeTile(id, { preservePaused: keepPausedIds.has(id) });
  tileCtrl.prunePaused(keepPausedIds);
}

function handleFreshWelcome(
  ctx: RoomWiringContext, code: string, selfIdFromServer: PeerId,
  peers: PeerInfo[], room: RoomInfo, hooks: FreshWelcomeHooks,
): void {
  const { session, tileCtrl } = ctx.controllers;
  const { tileView, health } = ctx.views;
  const { state, actions } = ctx;
  state.getMesh()?.close();
  health.clearAll();
  tileCtrl.clearOutboundStats();
  session.members.clear();
  session.selfId = null;
  resetFreshWelcomeUi(ctx, selfIdFromServer, peers, hooks.preserveSessionUi);
  if (tileView.getVideo(SELF_TILE)) tileCtrl.setName(SELF_TILE, "You");
  session.isHost = room.host;
  session.roomLocked = room.locked;
  tileCtrl.resetWiredStreams();

  const newMesh = new Mesh(
    selfIdFromServer,
    {
      iceServers: ICE_SERVERS, preset: QUALITY_PRESETS[currentPreset()],
      codec: currentCodec(), degradation: currentDegradation(), jitterBufferTargetMs: 150,
    },
    (to, data) => { state.getClient()?.sendLiveSignal(to, data); },
    {
      onRemoteStream: (peerId, stream) => {
        if (hooks.isStale() || state.getMesh() !== newMesh || session.members.get(peerId)?.sharing !== true) return;
        const video = tileView.tileFor(peerId);
        if (video.srcObject !== stream) video.srcObject = stream;
        if (tileCtrl.markStreamWired(stream)) {
          stream.addEventListener("addtrack", () => tileView.applyAudio(peerId));
          stream.addEventListener("removetrack", () => tileView.applyAudio(peerId));
        }
        tileView.applyAudio(peerId);
        tileView.startPlayback(video, peerId);
        tileView.applyViewing(peerId);
        actions.syncViewState();
      },
      onRemoteStreamGone: (peerId) => {
        if (hooks.isStale() || state.getMesh() !== newMesh) return;
        const keepPaused = session.members.get(peerId)?.sharing === true && tileCtrl.isPaused(peerId);
        tileView.removeTile(peerId, { preservePaused: keepPaused });
        if (!keepPaused) newMesh.clearViewing(peerId);
      },
      onConnectionState: (peerId, connState) => {
        if (hooks.isStale() || state.getMesh() !== newMesh) return;
        if (connState === "connected") hooks.onLinkConnected();
        const graceTimer = state.peerLeftTimers.get(peerId);
        if ((connState === "failed" || connState === "closed") && graceTimer !== undefined) {
          clearTimeout(graceTimer);
          state.peerLeftTimers.delete(peerId);
          actions.teardownPeer(peerId);
          hooks.onLinkConnected();
        }
        if (connState === "failed") console.warn(`[main] connection to ${peerId} failed`);
      },
      onViewerLinkFailed: (peerId) => {
        if (hooks.isStale() || state.getMesh() !== newMesh) return;
        hooks.onViewerLinkFailed(peerId);
      },
    },
  );
  state.setMesh(newMesh);
  session.selfId = selfIdFromServer;
  for (const p of peers) {
    if (p.id === selfIdFromServer) continue;
    tileCtrl.setName(p.id, p.name);
    session.members.set(p.id, { name: p.name, sharing: p.sharing, host: p.host === true });
    newMesh.addMember(p.id, p.sharing);
    if (p.sharing && tileCtrl.isPaused(p.id)) newMesh.setViewing(p.id, false);
  }
  actions.setStatus(session.connectedRoomStatusText(code), "info");
  const cap = state.getCapture();
  if (cap) {
    state.getClient()?.syncSharing(true);
    if (!tileView.getVideo(SELF_TILE)) tileView.renderSelfPreview(cap.stream);
    void newMesh.setCapture(cap).catch((err: unknown) => {
      if (state.getMesh() !== newMesh || state.getCapture() !== cap) return;
      console.error("[main] failed to reattach capture to peers", err);
      actions.setStatus("Could not start sharing to peers. Screen capture stopped.", "error");
      void actions.stopSharing();
    });
  }
}

export function buildSignalingHandlers(
  ctx: RoomWiringContext,
  code: string,
  activeGen: number,
  getLastPresentedHostToken: () => string | undefined,
): SignalingHandlers {
  const { session, recentRooms, invite, tileCtrl, popovers } = ctx.controllers;
  const { ui, tileView, health, chat } = ctx.views;
  const { state, actions } = ctx;
  let hasWelcomed = false;
  let disposed = false;
  let welcomeSeq = 0;
  let pendingKickRotationName: string | null = null;
  let inWelcome = false;
  let viewerRecoveryPending = false;
  let viewerRejoinAttempts = 0;
  let lastViewerRejoinAt: number | null = null;
  let viewerRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const isStale = (): boolean => disposed || activeGen !== session.joinGeneration;
  const clearViewerRecoveryTimer = (): void => {
    if (viewerRecoveryTimer !== null) { clearTimeout(viewerRecoveryTimer); viewerRecoveryTimer = null; }
  };
  const clearPeerLeftTimer = (id: PeerId): void => {
    const timer = state.peerLeftTimers.get(id);
    if (timer !== undefined) { clearTimeout(timer); state.peerLeftTimers.delete(id); }
  };
  const clearAllPeerLeftTimers = (): void => {
    for (const timer of state.peerLeftTimers.values()) clearTimeout(timer);
    state.peerLeftTimers.clear();
  };
  const teardownPeerClean = (id: PeerId): void => { clearPeerLeftTimer(id); actions.teardownPeer(id); };
  const syncViewerRecoveryBudget = (): void => {
    if (state.getMesh()?.allSharingPeersConnected() === true) { viewerRejoinAttempts = 0; clearViewerRecoveryTimer(); }
  };
  const runDeferredViewerRecovery = (originSeq: number, originMesh: Mesh | null): void => {
    if (originSeq !== welcomeSeq || originMesh === null || state.getMesh() !== originMesh) return;
    if (originMesh.hasUnhealthyViewerLink(state.peerLeftTimers)) requestViewerRecovery();
  };
  const requestViewerRecovery = (): void => {
    if (isStale() || state.getCapture() !== null) return;
    const seq = welcomeSeq;
    const originMesh = state.getMesh();
    if (inWelcome) { queueMicrotask(() => runDeferredViewerRecovery(seq, originMesh)); return; }
    const client = state.getClient();
    if (!client?.isReady || viewerRejoinAttempts >= MAX_VIEWER_REJOIN_ATTEMPTS) return;
    const now = Date.now();
    const elapsed = lastViewerRejoinAt === null || now < lastViewerRejoinAt ? VIEWER_REJOIN_COOLDOWN_MS : now - lastViewerRejoinAt;
    if (elapsed < VIEWER_REJOIN_COOLDOWN_MS) {
      if (viewerRecoveryTimer === null) {
        viewerRecoveryTimer = setTimeout(() => { viewerRecoveryTimer = null; runDeferredViewerRecovery(seq, originMesh); }, VIEWER_REJOIN_COOLDOWN_MS - elapsed);
      }
      return;
    }
    clearViewerRecoveryTimer();
    viewerRecoveryPending = true;
    if (!client.reconnectFresh()) { viewerRecoveryPending = false; return; }
    viewerRejoinAttempts += 1;
    lastViewerRejoinAt = now;
  };
  const handleViewerLinkFailed = (peerId: PeerId): void => {
    if (isStale()) return;
    if (state.peerLeftTimers.has(peerId)) { teardownPeerClean(peerId); syncViewerRecoveryBudget(); return; }
    requestViewerRecovery();
  };

  return {
    onDispose: () => {
      disposed = true;
      clearViewerRecoveryTimer();
      clearAllPeerLeftTimers();
      viewerRecoveryPending = false;
    },

    onStatus: (status) => {
      if (isStale()) return;
      session.clearTransientNoticeState();
      if (status === "open") {
        actions.setStatus(`In room ${code}`, "info");
      } else {
        if (status === "closed") viewerRecoveryPending = false;
        pendingKickRotationName = null;
        session.clearPendingKicks();
        actions.setStatus(`Connection ${status}…`, "warn");
      }
      chat.syncReady(Boolean(state.getClient()?.isReady));
      if (session.selfId !== null) actions.renderInviteMenu();
    },

    onWelcome: (selfIdFromServer, peers, room) => {
      if (isStale()) return;
      const wasFirstWelcome = !hasWelcomed;
      hasWelcomed = true;
      welcomeSeq += 1;
      pendingKickRotationName = null;
      const rejectedStoredHostToken =
        !room.host && wasFirstWelcome && getLastPresentedHostToken() !== undefined;
      invite.cancelRotate();
      session.clearTransientNoticeState();
      ui.roomInput.value = "";
      actions.setLobbyError(null);
      actions.scrubRoomUrl();

      clearViewerRecoveryTimer();
      clearAllPeerLeftTimers();
      session.clearPendingKicks();

      session.applyWelcomeCredentials(code, room, getLastPresentedHostToken());
      invite.hideIfRevealed();

      const currentMesh = state.getMesh();
      const preserveSessionUi = viewerRecoveryPending && currentMesh !== null;
      viewerRecoveryPending = false;
      inWelcome = true;
      try {
        if (currentMesh !== null && session.selfId !== null && session.selfId === selfIdFromServer) {
          handleInPlaceResume(ctx, code, selfIdFromServer, peers, room, currentMesh);
          syncViewerRecoveryBudget();
        } else {
          handleFreshWelcome(ctx, code, selfIdFromServer, peers, room, {
            preserveSessionUi,
            isStale,
            onLinkConnected: syncViewerRecoveryBudget,
            onViewerLinkFailed: handleViewerLinkFailed,
          });
        }
      } finally {
        inWelcome = false;
      }
      recentRooms.recordJoin({
        code,
        ...(room.password !== undefined ? { password: room.password } : {}),
        peerNames: [...session.members.values()].map((m) => m.name),
      });
      if (rejectedStoredHostToken) {
        actions.showTransientRoomNotice("Joined as participant \u2014 another member is hosting this session.");
      }
      actions.renderInviteMenu();
      actions.syncViewState();
      chat.syncReady(Boolean(state.getClient()?.isReady));
      health.start();
      actions.renderRoster();
    },

    onPeerJoined: (peer, replaces) => {
      if (isStale()) return;
      if (replaces && replaces !== peer.id) { teardownPeerClean(replaces); popovers.removeUnread(replaces); }
      const wasDeparting = state.peerLeftTimers.has(peer.id);
      clearPeerLeftTimer(peer.id);
      tileCtrl.setName(peer.id, peer.name);
      session.members.set(peer.id, { name: peer.name, sharing: peer.sharing, host: peer.host === true });
      recentRooms.updatePeers(code, [...session.members.values()].map((m) => m.name));
      if (!peer.sharing) tileView.removeTile(peer.id);
      const activeMesh = state.getMesh();
      if (activeMesh) {
        if (activeMesh.memberIds().includes(peer.id)) {
          activeMesh.setMemberSharing(peer.id, peer.sharing);
          if (replaces === peer.id || wasDeparting) activeMesh.reconnectPeerIfUnhealthy(peer.id);
        } else {
          activeMesh.addMember(peer.id, peer.sharing);
        }
        syncViewerRecoveryBudget();
      }
      popovers.recordArrival({ id: peer.id, name: peer.name }, { replaces, isFocusedAndVisible: state.isFocusedAndVisible() });
      actions.setStatus(`${peer.name} joined room ${code}`, "info");
      actions.renderRoster();
    },

    onPeerLeft: (id, kicked) => {
      if (isStale()) return;
      const kickedName = session.consumePendingKick(id);
      if (kickedName !== null && kicked && session.isHost) {
        pendingKickRotationName = kickedName;
        actions.showTransientRoomNotice(`Removed ${kickedName}.`);
      }
      if (!kicked) popovers.recordDeparture(id);
      popovers.removeUnread(id);
      if (kicked || !state.getMesh()?.hasConnectedLink(id)) { teardownPeerClean(id); syncViewerRecoveryBudget(); return; }
      clearPeerLeftTimer(id);
      state.peerLeftTimers.set(id, setTimeout(() => {
        state.peerLeftTimers.delete(id);
        if (isStale()) return;
        actions.teardownPeer(id);
        syncViewerRecoveryBudget();
      }, RECONNECT_GRACE_MS));
    },

    onSignal: (from, data) => { if (!isStale()) void state.getMesh()?.handleSignal(from, data); },

    onPeerState: (id, sharing) => {
      if (isStale()) return;
      const wasDeparting = state.peerLeftTimers.has(id);
      clearPeerLeftTimer(id);
      if (!sharing) tileView.removeTile(id);
      const m = session.members.get(id);
      if (m) m.sharing = sharing;
      const activeMesh = state.getMesh();
      activeMesh?.setMemberSharing(id, sharing);
      if (wasDeparting && sharing) activeMesh?.reconnectPeerIfUnhealthy(id);
      if (!sharing) syncViewerRecoveryBudget();
      actions.renderRoster();
    },

    onRoomState: (locked, password) => {
      if (isStale()) return;
      session.applyRoomState(locked, password);
      recentRooms.updatePassword(code, password, locked);
      if (locked) invite.onRoomLocked();
      actions.renderRoster();
      actions.renderInviteMenu();
    },

    onRoomPassword: (password, rejoinToken) => {
      if (isStale()) return;
      session.applyRoomPassword(code, password, rejoinToken);
      recentRooms.updatePassword(code, password, false);
      invite.completeRotate();
      if (password && pendingKickRotationName !== null && session.isHost) {
        const kickedName = pendingKickRotationName;
        pendingKickRotationName = null;
        actions.showTransientRoomNotice(`Removed ${kickedName} \u2014 invite link rotated. Share the new link with Copy invite link.`);
      }
      actions.renderInviteMenu();
    },

    onPeerRenamed: (id, name) => {
      if (isStale()) return;
      tileCtrl.setName(id, name);
      const m = session.members.get(id);
      if (m) m.name = name;
      if (id === session.selfId) {
        ui.nameInput.value = name;
        ui.roomNameInput.value = name;
      } else {
        recentRooms.updatePeers(code, [...session.members.values()].map((m) => m.name));
      }
      tileView.updateTileLabel(id, name);
      actions.renderRoster();
    },

    onHostPromoted: (hostId, hostToken, password) => {
      if (isStale()) return;
      session.applyHostPromoted(code, hostId, hostToken, password);
      actions.renderRoster();
      actions.renderInviteMenu();
    },

    onChat: (msg) => {
      if (isStale()) return;
      chat.onMessage(msg);
    },

    onError: (codeErr, message) => {
      if (isStale()) return;
      if (codeErr === "not-sharing") void state.getMesh()?.rollbackRejectedOffers();
      const activeClient = state.getClient();
      const classified = session.classifyError(code, codeErr, message, Boolean(activeClient?.isFatal));
      if (classified.severity === "fatal") {
        clearViewerRecoveryTimer();
        viewerRecoveryPending = false;
        const lastHostToken = getLastPresentedHostToken();
        void actions.stopSharing();
        const removedRecent = recentRooms.handleFatalError(code, codeErr, lastHostToken);
        session.applyFatalErrorCleanup(code, codeErr, hasWelcomed, lastHostToken, codeErr !== "kicked");
        actions.leaveRoom();
        const lobbyMsg =
          removedRecent && (codeErr === "kicked" || codeErr === "bad-password")
            ? `${classified.friendly} Removed ${code} from saved rooms.`
            : classified.friendly;
        actions.setLobbyError(lobbyMsg);
        actions.setStatus("", "info");
        return;
      }
      if (classified.clearPendingKicks) {
        session.clearPendingKicks();
        actions.renderRoster();
      }
      if (classified.severity === "warn") actions.setStatus(classified.friendly, "warn");
      else if (classified.severity === "error") actions.setStatus(classified.friendly, "error");
      else if (codeErr === "chat-rate-limited") chat.onRateLimited(classified.friendly);
    },
  };
}
