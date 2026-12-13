import type { ClientMessage, ServerMessage } from "@shared/protocol";
import { timingSafeEqualStr } from "./room-crypto";
import {
  getMembers,
  sendSafe,
  type JoinedSocket,
  type RoomLifecycleHost,
} from "./room-lifecycle";
import {
  ACTIVE_HOST_ID_KEY,
  CONNECTED_TICKET_TTL_MS,
  EVER_JOINED_KEY,
  HOST_GONE_KEY,
  HOST_PROMOTED_KEY,
  LAST_HOST_ACTIVE_KEY,
  MAX_PREV_REJOIN_HASHES,
  MAX_STORED_ENTRIES,
  MEMBERS_KEY,
  PASSWORD_KEY,
  PROMOTED_HOST_KEY,
  PromotedHostSchema,
  ROOM_PASSWORD_KEY,
  ROTATION_REJOIN_GRACE_MS,
  capByExpiry,
  sanitiseName,
  type MemberEntry,
  type PeerAttachment,
  type PreMintedRotation,
} from "./room-models";
import {
  evaluateJoinPromotion,
  resolveResumeAttachment,
  type AdmissionDecision,
  type JoinPromotionOutcome,
} from "./room-policy";

function appendPrevRejoinHash(
  existing: readonly string[] | undefined,
  hash: string | undefined,
): string[] | undefined {
  if (!hash) return existing && existing.length > 0 ? [...existing] : undefined;
  const filtered = (existing ?? []).filter((h) => h !== hash);
  filtered.push(hash);
  return filtered.slice(-MAX_PREV_REJOIN_HASHES);
}

export function matchesRejoinHash(
  att: Pick<PeerAttachment, "rejoinHash" | "prevRejoinHashes">,
  offeredRejoinHash: string | null,
): boolean {
  if (offeredRejoinHash === null) return false;
  if (att.rejoinHash !== undefined && timingSafeEqualStr(att.rejoinHash, offeredRejoinHash)) return true;
  return att.prevRejoinHashes?.some((h) => timingSafeEqualStr(h, offeredRejoinHash)) === true;
}

function matchesSamePeerSession(
  att: Pick<PeerAttachment, "id" | "rejoinHash" | "prevRejoinHashes">,
  offeredRejoinHash: string | null,
  ticketPeerId?: string,
): boolean {
  return (
    matchesRejoinHash(att, offeredRejoinHash) ||
    (ticketPeerId !== undefined && att.id === ticketPeerId)
  );
}

/**
 * True when another host session (either currently connected or holding a live
 * disconnect ticket for `ACTIVE_HOST_ID_KEY`) owns host privileges in the room.
 * Background `resume: true` auto-reconnects must not evict or hijack an active host tab.
 */
export async function hasStaleResumeHostConflict(
  host: RoomLifecycleHost,
  others: readonly JoinedSocket[],
  offeredRejoinHash: string | null,
  isHost: boolean,
  ticketPeerId: string | undefined,
  now: number,
): Promise<boolean> {
  if (!isHost) return false;
  let hasActiveHost = false;
  for (const { att } of others) {
    if (att.host !== true) continue;
    hasActiveHost = true;
    if (!matchesSamePeerSession(att, offeredRejoinHash, ticketPeerId)) return true;
  }
  if (hasActiveHost) return false;
  const activeHostId = await host.ctx.storage.get<string>(ACTIVE_HOST_ID_KEY);
  if (activeHostId === undefined || ticketPeerId === activeHostId) return false;
  const members = await getMembers(host, now);
  const activeHostEntries = Object.values(members).filter((entry) => entry.id === activeHostId);
  if (activeHostEntries.length === 0) return false;
  if (
    offeredRejoinHash !== null &&
    activeHostEntries.some(
      (entry) => entry.prevRejoinHashes?.some((h) => timingSafeEqualStr(h, offeredRejoinHash)) === true,
    )
  ) {
    return false;
  }
  return true;
}

export function findSupersededPeers(
  others: readonly JoinedSocket[],
  offeredRejoinHash: string | null,
  isHost: boolean,
  ticketPeerId?: string,
): JoinedSocket[] {
  return others.filter(
    ({ att }) => matchesSamePeerSession(att, offeredRejoinHash, ticketPeerId) || (isHost && att.host === true),
  );
}

export interface FinalizeAttachmentInput {
  attachment: PeerAttachment;
  clientMsg: Extract<ClientMessage, { t: "join" }>;
  admission: Extract<AdmissionDecision, { ok: true }>;
  supersededSocket: JoinedSocket | undefined;
  offeredRejoinHash: string | null;
  isResume: boolean;
  resumedInPlace: boolean;
  effectiveIsHost: boolean;
  newRejoinHash: string;
}

function computeNextPrevRejoinHashes(input: FinalizeAttachmentInput): string[] | undefined {
  const { attachment, clientMsg, admission, supersededSocket, offeredRejoinHash, isResume, resumedInPlace } = input;
  if (isResume && (resumedInPlace || admission.memberTicket?.id === attachment.id)) {
    const base = resumedInPlace
      ? appendPrevRejoinHash(supersededSocket?.att.prevRejoinHashes, supersededSocket?.att.rejoinHash)
      : undefined;
    return appendPrevRejoinHash(base, offeredRejoinHash ?? undefined);
  }
  return clientMsg.resume === true && offeredRejoinHash !== null ? [offeredRejoinHash] : undefined;
}

export function finalizeJoinedAttachment(input: FinalizeAttachmentInput): void {
  const { attachment, clientMsg, admission, supersededSocket, isResume, effectiveIsHost, newRejoinHash } = input;
  attachment.name = sanitiseName(clientMsg.displayName);
  attachment.joined = true;
  if (!isResume) attachment.sharing = false;
  attachment.host = effectiveIsHost;
  attachment.creatorHost =
    admission.isCreatorHost || admission.memberTicket?.creatorHost === true || supersededSocket?.att.creatorHost === true;
  const prev = computeNextPrevRejoinHashes(input);
  if (prev) attachment.prevRejoinHashes = prev;
  else delete attachment.prevRejoinHashes;
  attachment.rejoinHash = newRejoinHash;
}

export function broadcastJoinOutcome(
  attachment: PeerAttachment,
  resumedInPlace: boolean,
  prevPeerState: { sharing: boolean; name: string; host: boolean } | undefined,
  isHost: boolean,
  replacesId: string | undefined,
  others: readonly JoinedSocket[],
): void {
  if (resumedInPlace && prevPeerState) {
    if (attachment.sharing !== prevPeerState.sharing) {
      const stateMsg: ServerMessage = { t: "peer-state", id: attachment.id, sharing: attachment.sharing };
      for (const { ws } of others) sendSafe(ws, stateMsg);
    }
    if (attachment.name !== prevPeerState.name) {
      const renameMsg: ServerMessage = { t: "peer-renamed", id: attachment.id, name: attachment.name };
      for (const { ws } of others) sendSafe(ws, renameMsg);
    }
    if (isHost && !prevPeerState.host) {
      const promoteMsg: ServerMessage = { t: "host-promoted", hostId: attachment.id };
      for (const { ws } of others) sendSafe(ws, promoteMsg);
    }
    return;
  }
  const joinedMsg: ServerMessage = {
    t: "peer-joined",
    peer: {
      id: attachment.id,
      name: attachment.name,
      sharing: attachment.sharing,
      ...(isHost ? { host: true } : {}),
    },
    ...(replacesId !== undefined ? { replaces: replacesId } : {}),
  };
  for (const { ws } of others) sendSafe(ws, joinedMsg);
}

export function sendWelcomeMessage(
  ws: WebSocket,
  attachment: PeerAttachment,
  others: readonly JoinedSocket[],
  admission: Extract<AdmissionDecision, { ok: true }>,
  promo: JoinPromotionOutcome,
  newRejoinToken: string,
): void {
  const canSeePassword = promo.effectiveIsHost || !admission.locked;
  sendSafe(ws, {
    t: "welcome",
    selfId: attachment.id,
    peers: others.map(({ att }) => ({
      id: att.id,
      name: att.name,
      sharing: att.sharing,
      ...(att.host ? { host: true } : {}),
    })),
    host: promo.effectiveIsHost,
    ...(promo.reissuedHostToken !== undefined ? { hostToken: promo.reissuedHostToken } : {}),
    ...(canSeePassword && admission.roomPassword ? { password: admission.roomPassword } : {}),
    rejoinToken: newRejoinToken,
    locked: admission.locked,
  });
}

export async function resolveAndApplyJoinPromotion(
  storage: DurableObjectStorage,
  admission: Extract<AdmissionDecision, { ok: true }>,
  supersededSocket: JoinedSocket | undefined,
  replacesId: string | undefined,
  hasOtherActiveHost = false,
): Promise<JoinPromotionOutcome> {
  const [rawPromoted, activeHostId] = await Promise.all([
    storage.get<unknown>(PROMOTED_HOST_KEY),
    storage.get<string>(ACTIVE_HOST_ID_KEY),
  ]);
  const promotedParsed = PromotedHostSchema.safeParse(rawPromoted);
  const returningActiveHost =
    admission.returning &&
    !hasOtherActiveHost &&
    replacesId !== undefined &&
    activeHostId !== undefined &&
    replacesId === activeHostId;
  const promo = evaluateJoinPromotion({
    admissionIsHost: admission.isHost,
    admissionReturning: admission.returning,
    supersededWasHost: supersededSocket?.att.host === true || returningActiveHost,
    replacesId,
    hasRawPromoted: rawPromoted !== undefined,
    promoted: promotedParsed.success ? promotedParsed.data : null,
  });
  if (promo.clearPromotedHost) await storage.delete(PROMOTED_HOST_KEY);
  if (promo.markHostPromoted) await storage.put(HOST_PROMOTED_KEY, true);
  return promo;
}

export interface EvictionCallbacks {
  deletePeerState(peerId: string): void;
  clearGone(peerId: string): void;
  handleLeaveNoSync(ws: WebSocket): Promise<void>;
}

export async function evictSupersededPeers(
  host: RoomLifecycleHost,
  cb: EvictionCallbacks,
  ws: WebSocket,
  attachment: PeerAttachment,
  isResume: boolean,
  superseded: readonly JoinedSocket[],
): Promise<void> {
  const replaceErr: ServerMessage = {
    t: "error",
    code: "session-replaced",
    message: "Your session was replaced from another tab.",
  };
  if (isResume && superseded.length > 0) {
    for (const { ws: oldWs, att: oldAtt } of superseded) {
      const origOldId = oldAtt.id;
      if (origOldId !== attachment.id) {
        cb.deletePeerState(origOldId);
        for (const { ws: peerWs } of host.joinedPeers(ws)) {
          if (peerWs !== oldWs) sendSafe(peerWs, { t: "peer-left", id: origOldId });
        }
      }
      oldAtt.id = crypto.randomUUID();
      oldAtt.joined = false;
      try {
        oldWs.serializeAttachment(oldAtt);
      } catch {
        /* ignore */
      }
      host.refused.add(oldWs);
      host.forgetBudget(oldWs);
      sendSafe(oldWs, replaceErr);
      try {
        oldWs.close(1008, "Session replaced");
      } catch {
        /* ignore */
      }
    }
    cb.clearGone(attachment.id);
    return;
  }
  for (const { ws: oldWs } of superseded) {
    host.refused.add(oldWs);
    host.forgetBudget(oldWs);
    sendSafe(oldWs, replaceErr);
    await cb.handleLeaveNoSync(oldWs);
    try {
      oldWs.close(1008, "Session replaced");
    } catch {
      /* ignore */
    }
  }
}

export function applyResumeState(
  attachment: PeerAttachment,
  clientMsg: Extract<ClientMessage, { t: "join" }>,
  supersededSocket: JoinedSocket | undefined,
  memberTicket: MemberEntry | undefined,
  activePeerIds: ReadonlySet<string>,
  onIdReplaced: (oldId: string, newId: string) => void,
): void {
  const tempJoinId = attachment.id;
  const res = resolveResumeAttachment({
    currentId: tempJoinId,
    clientSharing: clientMsg.sharing,
    superseded: supersededSocket?.att,
    memberTicket,
    activePeerIds,
  });
  if (res.id !== tempJoinId) {
    attachment.id = res.id;
    onIdReplaced(tempJoinId, res.id);
  }
  attachment.sharing = res.sharing;
}

function seedRotationGraceMembers(
  now: number,
  rawMembers: Record<string, MemberEntry>,
  remainingActiveHashes: ReadonlySet<string>,
  remainingActiveIds: ReadonlySet<string>,
  purgeDisconnected: boolean,
): { nextMembers: Record<string, MemberEntry>; graceHashes: Set<string> } {
  const nextMembers: Record<string, MemberEntry> = {};
  const graceHashes = new Set<string>();
  for (const [hash, entry] of Object.entries(rawMembers)) {
    const keepActiveGrace =
      entry.rotationGrace === true && entry.id !== undefined && remainingActiveIds.has(entry.id);
    if (purgeDisconnected && !remainingActiveHashes.has(hash) && !keepActiveGrace) continue;
    nextMembers[hash] = {
      ...entry,
      until: Math.min(entry.until, now + ROTATION_REJOIN_GRACE_MS),
      rotationGrace: true,
    };
    if (remainingActiveHashes.has(hash) || keepActiveGrace) graceHashes.add(hash);
  }
  return { nextMembers, graceHashes };
}

function buildConnectedMemberEntry(now: number, att: PeerAttachment): MemberEntry {
  const joinedAt = att.joinedAt ?? att.openedAt;
  return {
    until: now + CONNECTED_TICKET_TTL_MS,
    id: att.id,
    ...(att.sharing ? { sharing: true } : {}),
    ...(att.ip ? { ip: att.ip } : {}),
    ...(joinedAt !== undefined ? { joinedAt } : {}),
    ...(att.creatorHost ? { creatorHost: true } : {}),
  };
}

export async function applyRotationInTransaction(
  host: RoomLifecycleHost,
  now: number,
  locked: boolean,
  peers: readonly JoinedSocket[],
  rawMembers: Record<string, MemberEntry>,
  creds: PreMintedRotation,
  opts: { purgeDisconnected: boolean; extraWrites?: Record<string, unknown>; deferNotifications?: boolean },
): Promise<() => void> {
  const remainingActiveHashes = new Set<string>();
  const remainingActiveIds = new Set<string>();
  for (const { att } of peers) {
    remainingActiveIds.add(att.id);
    if (att.rejoinHash) remainingActiveHashes.add(att.rejoinHash);
  }
  const { nextMembers, graceHashes } = seedRotationGraceMembers(
    now,
    rawMembers,
    remainingActiveHashes,
    remainingActiveIds,
    opts.purgeDisconnected,
  );
  const pendingUpdates: Array<{ ws: WebSocket; att: PeerAttachment; hash: string; msg: ServerMessage }> = [];
  const protectedHashes = new Set<string>(graceHashes);
  let ticketIdx = 0;
  for (const { ws: peerWs, att } of peers) {
    const minted = creds.tickets[ticketIdx++];
    if (!minted) continue;
    nextMembers[minted.hash] = buildConnectedMemberEntry(now, att);
    protectedHashes.add(minted.hash);
    const canSeeSecret = att.host === true || !locked;
    pendingUpdates.push({
      ws: peerWs,
      att,
      hash: minted.hash,
      msg: {
        t: "room-password",
        ...(canSeeSecret ? { password: creds.newPassword } : {}),
        rejoinToken: minted.token,
      },
    });
  }
  await host.ctx.storage.put({
    ...opts.extraWrites,
    [PASSWORD_KEY]: creds.newPasswordHash,
    [ROOM_PASSWORD_KEY]: creds.newPassword,
    [MEMBERS_KEY]: capByExpiry(nextMembers, (m) => m.until, MAX_STORED_ENTRIES, protectedHashes),
  });
  for (const { ws: peerWs, att, hash } of pendingUpdates) {
    const prev = appendPrevRejoinHash(att.prevRejoinHashes, att.rejoinHash);
    if (prev) att.prevRejoinHashes = prev;
    att.rejoinHash = hash;
    try { peerWs.serializeAttachment(att); } catch { /* ignore */ }
  }
  const flushNotifications = (): void => {
    for (const { ws: peerWs, msg } of pendingUpdates) sendSafe(peerWs, msg);
  };
  if (!opts.deferNotifications) flushNotifications();
  return flushNotifications;
}

function pruneSupersededMembers(
  members: Record<string, MemberEntry>,
  superseded: readonly JoinedSocket[],
  displacedHostId: string | undefined,
): void {
  for (const { att } of superseded) {
    if (att.rejoinHash) delete members[att.rejoinHash];
    for (const prevHash of att.prevRejoinHashes ?? []) delete members[prevHash];
  }
  if (displacedHostId === undefined) return;
  for (const [hash, entry] of Object.entries(members)) {
    if (entry.id === displacedHostId) delete members[hash];
  }
}

export interface PersistMemberInput {
  attachment: PeerAttachment;
  offeredRejoinHash: string | null;
  newRejoinHash: string;
  isHost: boolean;
  isResume: boolean;
  resumedInPlace: boolean;
  ticketPeerId: string | undefined;
  superseded: readonly JoinedSocket[];
  now: number;
}

export async function persistMemberRecord(host: RoomLifecycleHost, input: PersistMemberInput): Promise<void> {
  const { attachment, offeredRejoinHash, newRejoinHash, isHost, isResume, resumedInPlace, ticketPeerId, superseded, now } =
    input;
  const members = await getMembers(host, now);
  const prevActiveHostId =
    !isResume && isHost ? await host.ctx.storage.get<string>(ACTIVE_HOST_ID_KEY) : undefined;
  const displacedHostId =
    prevActiveHostId !== undefined && prevActiveHostId !== attachment.id ? prevActiveHostId : undefined;
  pruneSupersededMembers(members, superseded, displacedHostId);

  const keepResumeGrace =
    isResume && offeredRejoinHash !== null && (resumedInPlace || ticketPeerId === attachment.id);
  if (offeredRejoinHash) {
    if (keepResumeGrace) {
      members[offeredRejoinHash] = {
        ...buildConnectedMemberEntry(now, attachment),
        until: now + ROTATION_REJOIN_GRACE_MS,
        rotationGrace: true,
      };
    } else {
      delete members[offeredRejoinHash];
    }
  }
  members[newRejoinHash] = buildConnectedMemberEntry(now, attachment);
  const protectedHashes = host.activeRejoinHashes();
  protectedHashes.add(newRejoinHash);
  if (keepResumeGrace && offeredRejoinHash) protectedHashes.add(offeredRejoinHash);
  await host.ctx.storage.put({
    [MEMBERS_KEY]: capByExpiry(members, (m) => m.until, MAX_STORED_ENTRIES, protectedHashes),
    [EVER_JOINED_KEY]: true,
    ...(isHost ? { [ACTIVE_HOST_ID_KEY]: attachment.id } : {}),
    ...(attachment.creatorHost === true ? { [LAST_HOST_ACTIVE_KEY]: now } : {}),
  });
  if (isHost) await host.ctx.storage.delete(HOST_GONE_KEY);
}
