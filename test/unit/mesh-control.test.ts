import { describe, expect, it, vi } from "vitest";
import {
  type ControlMessage, ControlRateLimiter, isIncompatibleSdpError, LinkStallWatchdog,
  parseControlMessage, parseSdpSessionId, PeerControlChannel, PendingIceBuffer, sdpHasDataChannel, sdpMediaLineCount,
} from "@src/mesh-control";

describe("mesh-control", () => {
  it("enforces exact 256-byte length boundary on parseControlMessage", () => {
    const base = JSON.stringify({ c: "view", want: true });
    const exact256 = base + " ".repeat(256 - base.length);
    const over256 = base + " ".repeat(257 - base.length);

    expect(exact256.length).toBe(256);
    expect(over256.length).toBe(257);
    expect(parseControlMessage(exact256)).toEqual({ c: "view", want: true });
    expect(parseControlMessage(over256)).toBeNull();
  });

  it("computes msUntilReset accurately including backward clock jumps", () => {
    const limiter = new ControlRateLimiter();
    expect(limiter.allow(5_000)).toBe(true);
    expect(limiter.msUntilReset(5_000)).toBe(1_000);
    expect(limiter.msUntilReset(5_350)).toBe(650);
    expect(limiter.msUntilReset(6_000)).toBe(0);
    expect(limiter.msUntilReset(6_500)).toBe(0);
    // Backward wall-clock jump returns 0 immediately
    expect(limiter.msUntilReset(4_999)).toBe(0);
  });

  it("cancels pending deferred flush on close() and when superseded by an allowed valid message", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ControlRateLimiter();
      const applied: ControlMessage[] = [];
      const apply = (m: ControlMessage): void => { applied.push(m); };

      // 1. close() cancels pending deferred timer (and does not call clearTimeout when idle)
      const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
      limiter.close();
      expect(clearTimeoutSpy).not.toHaveBeenCalled();

      for (let i = 0; i < 20; i++) {
        limiter.handle(JSON.stringify({ c: "view", want: false }), apply);
      }
      limiter.handle(JSON.stringify({ c: "view", want: true }), apply);
      expect(applied).toHaveLength(20);
      limiter.close();
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      clearTimeoutSpy.mockRestore();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(applied).toHaveLength(20);

      // 2. An allowed valid message after window reset supersedes and clears any pending deferred message
      const limiter2 = new ControlRateLimiter();
      const applied2: ControlMessage[] = [];
      const apply2 = (m: ControlMessage): void => { applied2.push(m); };
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

      for (let i = 0; i < 20; i++) {
        limiter2.handle(JSON.stringify({ c: "view", want: false }), apply2);
      }
      // Multiple overflow messages only schedule a single timer
      limiter2.handle(JSON.stringify({ c: "view", want: true }), apply2);
      limiter2.handle(JSON.stringify({ c: "view", want: false }), apply2);
      limiter2.handle(JSON.stringify({ c: "view", want: true }), apply2);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      setTimeoutSpy.mockRestore();

      // Advance system clock past window without firing timer yet, send allowed want:false
      vi.setSystemTime(Date.now() + 1_000);
      limiter2.handle(JSON.stringify({ c: "view", want: false }), apply2);
      expect(applied2).toHaveLength(21);
      expect(applied2.at(-1)).toEqual({ c: "view", want: false });

      // Advancing timers must not replay the superseded deferred want:true
      await vi.advanceTimersByTimeAsync(2_000);
      expect(applied2).toHaveLength(21);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps deferred parses per window at 20 and reschedules if timer fires early", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ControlRateLimiter();
      const applied: ControlMessage[] = [];
      const apply = (m: ControlMessage): void => { applied.push(m); };

      // 1. Exhaust 20 immediate + 20 deferred parses (20th overflow is want:true), 21st overflow is dropped
      for (let i = 0; i < 20; i++) {
        limiter.handle(JSON.stringify({ c: "view", want: false }), apply);
      }
      for (let i = 0; i < 19; i++) {
        limiter.handle(JSON.stringify({ c: "view", want: false }), apply);
      }
      limiter.handle(JSON.stringify({ c: "view", want: true }), apply); // 20th deferred parse (accepted)
      limiter.handle(JSON.stringify({ c: "view", want: false }), apply); // 21st deferred parse (dropped)

      await vi.advanceTimersByTimeAsync(1_050);
      expect(applied.at(-1)).toEqual({ c: "view", want: true });

      // 2. Simulate early timer wakeup (Date.now() still inside the window) -> reschedules and delivers once window resets
      const limiter2 = new ControlRateLimiter();
      const applied2: ControlMessage[] = [];
      const apply2 = (m: ControlMessage): void => { applied2.push(m); };
      let fakeNow = 10_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
      try {
        for (let i = 0; i < 20; i++) {
          limiter2.handle(JSON.stringify({ c: "view", want: false }), apply2);
        }
        limiter2.handle(JSON.stringify({ c: "view", want: true }), apply2);
        // Fire the 1000ms timer while Date.now() is still 10_999 (1ms early)
        fakeNow = 10_999;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(applied2).toHaveLength(20);
        // Now cross the 1000ms window and advance the rescheduled 1ms timer
        fakeNow = 11_000;
        await vi.advanceTimersByTimeAsync(5);
        expect(applied2).toHaveLength(21);
        expect(applied2.at(-1)).toEqual({ c: "view", want: true });
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses SDP origin session IDs, data channels, media sections, and incompatible SDP errors", () => {
    const sdp = [
      "v=0",
      "o=- 4912387419283741 2 IN IP4 127.0.0.1",
      "s=-",
      "m=video 9 UDP/TLS/RTP/SAVPF 96",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    ].join("\r\n");

    expect(parseSdpSessionId(sdp)).toBe("4912387419283741");
    expect(parseSdpSessionId("v=0\r\no=alice   777 2 IN IP4 127.0.0.1\r\n")).toBe("777");
    expect(parseSdpSessionId("v=0\r\no=-\t777 2 IN IP4 127.0.0.1\r\n")).toBe("777");
    expect(parseSdpSessionId("v=0\r\nfoo=bar 123\r\n")).toBeNull();
    expect(parseSdpSessionId("v=0\r\no=-\r\ns=-\r\n")).toBeNull();
    expect(parseSdpSessionId("v=0\r\ns=-\r\n")).toBeNull();
    expect(sdpHasDataChannel(sdp)).toBe(true);
    expect(sdpHasDataChannel("v=0\r\na=note m=application\r\n")).toBe(false);
    expect(sdpHasDataChannel("v=0\r\nm=video 9\r\n")).toBe(false);
    expect(sdpMediaLineCount(sdp)).toBe(3);
    expect(sdpMediaLineCount("v=0\r\na=note m=video 9\r\nm=video 9\r\n")).toBe(1);
    expect(sdpMediaLineCount("v=0\r\n")).toBe(0);

    const accessErr = new Error("mismatch");
    accessErr.name = "InvalidAccessError";
    const modErr = new Error("mismatch");
    modErr.name = "InvalidModificationError";
    expect(isIncompatibleSdpError(accessErr)).toBe(true);
    expect(isIncompatibleSdpError(modErr)).toBe(true);
    expect(isIncompatibleSdpError(new Error("The order of m-lines does not match"))).toBe(true);
    expect(isIncompatibleSdpError(new Error("bad sdp"))).toBe(false);
    expect(isIncompatibleSdpError("not-an-error")).toBe(false);
    expect(isIncompatibleSdpError({ name: "InvalidAccessError", message: "m-lines" })).toBe(false);
  });

  it("caps PendingIceBuffer at 64 entries and drains or clears cleanly", () => {
    const buf = new PendingIceBuffer();
    expect(buf.drain()).toEqual([]);
    for (let i = 0; i < 70; i++) {
      buf.push({ candidate: `cand-${i}`, sdpMid: "0", sdpMLineIndex: 0 });
    }
    const drained = buf.drain();
    expect(drained).toHaveLength(64);
    expect(drained[0]?.candidate).toBe("cand-0");
    expect(drained[63]?.candidate).toBe("cand-63");
    expect(buf.drain()).toEqual([]);

    buf.push({ candidate: "temp", sdpMid: "0", sdpMLineIndex: 0 });
    buf.clear();
    expect(buf.drain()).toEqual([]);
  });

  it("escalates stalled sender links from ICE restart to link replacement and retries then escalates unanswered offers even when connected", async () => {
    vi.useFakeTimers();
    try {
      const onRestartIce = vi.fn();
      const onOfferTimeout = vi.fn();
      const onEscalateReplace = vi.fn();
      const dog = new LinkStallWatchdog({ onRestartIce, onOfferTimeout, onEscalateReplace });

      // 1. Connected + have-local-offer arms offer timeout (5s) -> retries once, then escalates to replace at +5s even without external sync
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(onOfferTimeout).not.toHaveBeenCalled();
      expect(onEscalateReplace).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).not.toHaveBeenCalled();

      // Even if rollback failed / state stayed have-local-offer, watchdog re-armed and escalates at +5s
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(1);

      // Once offerRetries >= 2, syncing again in have-local-offer does not spin forever
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(1);

      // Reaching connected && stable clears armed timers and resets offerRetries
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      // Transitioning to connected+stable mid-timer cancels the pending offer timer
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);

      // 2. Polite mutual sharer staggers initial ICE restart to 5.5s, then escalates to replace at +4s
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: true,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: true,
      });
      // Re-syncing in the same mode does not reset the pending timer
      await vi.advanceTimersByTimeAsync(4_500);
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: true,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: true,
      });
      expect(onRestartIce).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onRestartIce).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(1);

      // On recoveryStep === 1 (already restarted once), re-arming connect uses 4s (not 5.5s stagger)
      dog.clear();
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: true,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Once at recoveryStep >= 2, syncing again does not schedule more restarts until connected
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: true,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onRestartIce).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Reaching connected resets recoveryStep; polite peer with remoteSharing=false uses 4s (no stagger)
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: false,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: true, polite: true, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onRestartIce).toHaveBeenCalledTimes(2);

      // Non-stable signalingState (have-remote-offer) or missing remoteDescription clears active timer
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "new", signalingState: "have-remote-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: false,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Syncing with closed: true cancels an active timer; syncing with isSending: false cancels an active timer
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: true, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: false, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Arm a fresh active timeout immediately before dog.close() and verify close() cancels it and resets step counters
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onRestartIce).toHaveBeenCalledTimes(2);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Because close() reset recoveryStep to 0, re-arming fires onRestartIce (not onEscalateReplace)
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onRestartIce).toHaveBeenCalledTimes(3);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);

      // Stopping share (!isSending) while still in have-local-offer keeps offer timeout armed so orphaned offers roll back
      dog.sync({
        closed: false, isSending: false, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(2);
      // Returning to stable while !isSending resets offerRetries and clears armed timer
      dog.sync({
        closed: false, isSending: false, polite: false, remoteSharing: true,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);
      dog.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles viewer-failed (2.5s), post-resume viewer-stall (5.5s), viewer-disconnected (10.5s), resetViewerRecovery, role isolation, and cross-mode timer clears", async () => {
    vi.useFakeTimers();
    try {
      const onRestartIce = vi.fn();
      const onOfferTimeout = vi.fn();
      const onEscalateReplace = vi.fn();
      const onViewerFailed = vi.fn();
      const dog = new LinkStallWatchdog({ onRestartIce, onOfferTimeout, onEscalateReplace, onViewerFailed });

      // 1. Fresh viewer-failed fires at exact 2.5s once, and exhausted viewerFailedFired does not re-fire
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "failed", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(2_499);
      expect(onViewerFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(1);

      // Exhausted viewerFailedFired does not re-fire and clears cross-mode offer timer on return to stable
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "failed", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "failed", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onOfferTimeout).not.toHaveBeenCalled();
      expect(onViewerFailed).toHaveBeenCalledTimes(1);

      // 2. Post-resume allowStall=true arms 5.5s viewer-stall on connecting/disconnected/new (not closed),
      //    and resetViewerRecovery() without arg preserves allowStall while restarting countdown
      dog.resetViewerRecovery(true);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "closed", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onViewerFailed).toHaveBeenCalledTimes(1);

      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(3_000);
      // Incoming sharer ICE-restart offer resets timer without wiping allowViewerStall
      dog.resetViewerRecovery();
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(5_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(2);

      // 3. Role switch to sharer resets viewer flags cleanly and does not inherit viewerFailedFired into recoveryStep
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onRestartIce).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onEscalateReplace).toHaveBeenCalledTimes(1);

      // Exhausted recoveryStep >= 2 clears stale cross-mode offer timer when returning to stable
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "disconnected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: true,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onOfferTimeout).not.toHaveBeenCalled();

      // Exhausted offerRetries >= 2 clears stale connect timer on transition back to have-local-offer
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(2);
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: true, polite: false, remoteSharing: false,
        connectionState: "disconnected", signalingState: "have-local-offer", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onRestartIce).toHaveBeenCalledTimes(1);

      // 4. Non-sharing remote or non-stable signaling clears viewer timer; connected resets allowViewerStall
      dog.resetViewerRecovery(true);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: false,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onViewerFailed).toHaveBeenCalledTimes(2);

      // Connected clears allowViewerStall so subsequent connecting uses 10.5s viewer-disconnected (NOT 5.5s viewer-stall)
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connected", signalingState: "stable", hasRemoteDescription: true,
      });
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(10_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(3);

      // 5. resetViewerRecovery(false) clears allowViewerStall, cancels active viewer timer, and resets offerRetries
      dog.resetViewerRecovery(true);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "failed", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(1_500);
      dog.resetViewerRecovery(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onViewerFailed).toHaveBeenCalledTimes(3);

      // With allowViewerStall cleared to false, connecting/disconnected/new fire at exact 10,500ms
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "connecting", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "new", signalingState: "stable", hasRemoteDescription: false,
      });
      await vi.advanceTimersByTimeAsync(2_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(4);

      // Canceling an active viewer-disconnected timer via resetViewerRecovery(false) leaves 0 pending calls
      dog.resetViewerRecovery(false);
      dog.sync({
        closed: false, isSending: false, polite: true, remoteSharing: true,
        connectionState: "disconnected", signalingState: "stable", hasRemoteDescription: true,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      dog.resetViewerRecovery(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onViewerFailed).toHaveBeenCalledTimes(4);
      dog.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds cross-mode viewer flapping, suppresses viewer mode during localSharing, handles clock jumps, and updates polite sharer stagger", async () => {
    vi.useFakeTimers();
    try {
      const onRestartIce = vi.fn();
      const onOfferTimeout = vi.fn();
      const onEscalateReplace = vi.fn();
      const onViewerFailed = vi.fn();
      const dog = new LinkStallWatchdog({ onRestartIce, onOfferTimeout, onEscalateReplace, onViewerFailed });
      const base = {
        closed: false, isSending: false, polite: true, remoteSharing: true,
        signalingState: "stable" as RTCSignalingState, hasRemoteDescription: true,
      };

      // 1. Cross-mode flapping (disconnected <-> failed) cannot extend past 10,500ms budget
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(9_000);
      dog.sync({ ...base, connectionState: "failed" }); // capped to remaining 1,500ms (not 2,500ms)
      await vi.advanceTimersByTimeAsync(1_000); // t=10,000ms
      expect(onViewerFailed).not.toHaveBeenCalled();
      dog.sync({ ...base, connectionState: "disconnected" }); // remaining 500ms
      await vi.advanceTimersByTimeAsync(499);
      expect(onViewerFailed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(1);

      // 2. Post-resume allowStall=true flapping (connecting <-> failed) capped at 5,500ms
      dog.resetViewerRecovery(true);
      dog.sync({ ...base, connectionState: "connecting" });
      await vi.advanceTimersByTimeAsync(4_500);
      dog.sync({ ...base, connectionState: "failed" }); // capped to remaining 1,000ms
      await vi.advanceTimersByTimeAsync(999);
      expect(onViewerFailed).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(2);

      // 3. Redundant failed sync does NOT extend 2,500ms viewer-failed deadline
      dog.resetViewerRecovery(false);
      dog.sync({ ...base, connectionState: "failed" });
      await vi.advanceTimersByTimeAsync(1_500);
      dog.sync({ ...base, connectionState: "failed" });
      await vi.advanceTimersByTimeAsync(999);
      expect(onViewerFailed).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(3);

      // 4. localSharing: true suppresses viewer watchdog and never poisons viewerFailedFired
      dog.resetViewerRecovery(false);
      dog.sync({ ...base, localSharing: true, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(onViewerFailed).toHaveBeenCalledTimes(3);
      dog.sync({ ...base, localSharing: false, connectionState: "failed" });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onViewerFailed).toHaveBeenCalledTimes(4);

      // 5. Leaving signalingState="stable" (have-remote-offer or have-local-offer) clears viewerUnhealthySince
      dog.resetViewerRecovery(false);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(9_000);
      dog.sync({ ...base, signalingState: "have-remote-offer", connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(5_000);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(10_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(5);

      // Interrupting viewer-disconnected with have-local-offer clears viewerUnhealthySince; redundant offer sync does NOT reset 5s timer
      dog.resetViewerRecovery(false);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(9_000);
      dog.sync({ ...base, signalingState: "have-local-offer", connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(3_000);
      dog.sync({ ...base, signalingState: "have-local-offer", connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(onOfferTimeout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onOfferTimeout).toHaveBeenCalledTimes(1);
      // resetViewerRecovery(false) while active offer timer is running preserves the offer timer
      dog.resetViewerRecovery(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(onEscalateReplace).not.toHaveBeenCalled();
      dog.sync({ ...base, signalingState: "stable", connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(10_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(6);

      // 6. Monotonic performance.now() is immune to forward (+15s) and backward (-8s) wall-clock jumps
      dog.resetViewerRecovery(false);
      vi.setSystemTime(100_000);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(100);
      vi.setSystemTime(115_100);
      dog.sync({ ...base, connectionState: "failed" });
      await vi.advanceTimersByTimeAsync(2_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(7);

      dog.resetViewerRecovery(false);
      vi.setSystemTime(200_000);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(9_000);
      vi.setSystemTime(201_000);
      dog.sync({ ...base, connectionState: "failed" });
      await vi.advanceTimersByTimeAsync(1_000);
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(499);
      expect(onViewerFailed).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(8);

      // 7. Role switches (viewer->sharer->viewer and sharer->viewer->sharer) and connected reset anchors cleanly
      dog.sync({ ...base, connectionState: "connected" });
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(5_000);
      dog.sync({ ...base, connectionState: "connected" });
      dog.sync({ ...base, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(10_499);
      expect(onViewerFailed).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(onViewerFailed).toHaveBeenCalledTimes(9);

      dog.sync({ ...base, isSending: true, polite: false, remoteSharing: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(2_000);
      // resetViewerRecovery(false) while sharer connect timer is active preserves connect timer
      dog.resetViewerRecovery(false);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(onRestartIce).not.toHaveBeenCalled();
      // Switching sharer -> viewer -> sharer resets connectSince for a fresh 4s window
      dog.sync({ ...base, isSending: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(5_000);
      dog.sync({ ...base, isSending: true, polite: false, remoteSharing: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(onRestartIce).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onRestartIce).toHaveBeenCalledTimes(1);

      // 8. Polite sharer connect timer updates deadline down (5.5s -> 4.0s), up (4.0s -> 5.5s), and past-deadline (0ms)
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: true, connectionState: "connected" });
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: true, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(1_000);
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(onRestartIce).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(onRestartIce).toHaveBeenCalledTimes(2);

      // Step 2 (recoveryStep === 1) does NOT extend when redundant sync arrives
      await vi.advanceTimersByTimeAsync(2_000);
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: true, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(onEscalateReplace).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onEscalateReplace).toHaveBeenCalledTimes(1);

      // Polite sharer stagger lengthening (4.0s -> 5.5s) and past-deadline shortening (4.5s -> 0ms)
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: false, connectionState: "connected" });
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(1_000);
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: true, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(3_500); // t=4,500ms, past un-staggered 4s deadline
      dog.sync({ ...base, isSending: true, polite: true, remoteSharing: false, connectionState: "disconnected" });
      await vi.advanceTimersByTimeAsync(0);
      expect(onRestartIce).toHaveBeenCalledTimes(3);

      // resetViewerRecovery(true) resets exhausted offerRetries too
      dog.sync({ ...base, isSending: true, connectionState: "disconnected", signalingState: "have-local-offer" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(2);
      dog.resetViewerRecovery(true);
      dog.sync({ ...base, isSending: false, connectionState: "disconnected", signalingState: "have-local-offer" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onOfferTimeout).toHaveBeenCalledTimes(3);

      dog.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets ControlRateLimiter counters and gates inbound PeerControlChannel messages with canAcceptRemoteViewing", async () => {
    vi.useFakeTimers();
    try {
      const limiter = new ControlRateLimiter();
      const seen: boolean[] = [];
      for (let i = 0; i < 20; i++) limiter.handle(JSON.stringify({ c: "view", want: false }), (m) => seen.push(m.want));
      for (let i = 0; i < 20; i++) limiter.handle(JSON.stringify({ c: "view", want: true }), (m) => seen.push(m.want));
      expect(seen).toHaveLength(20);
      // Resetting cancels deferred flush and restores the full 20-message budget immediately
      limiter.reset();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(seen).toHaveLength(20);
      limiter.handle(JSON.stringify({ c: "view", want: false }), (m) => seen.push(m.want));
      expect(seen).toHaveLength(21);

      let accepting = false;
      const changes: Array<{ want: boolean; changed: boolean }> = [];
      const ctrl = new PeerControlChannel({
        peerId: "peer-b",
        polite: true,
        isClosed: () => false,
        canAcceptRemoteViewing: () => accepting,
        onRemoteClosed: () => {},
        onRemoteViewingChange: (want, changed) => changes.push({ want, changed }),
      });

      const sent: string[] = [];
      const ch = {
        label: "control",
        readyState: "connecting" as RTCDataChannelState,
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        onclose: null as (() => void) | null,
        send: (data: string) => sent.push(data),
        close: () => { ch.readyState = "closed"; },
      };
      ctrl.handleIncoming(ch as unknown as RTCDataChannel);

      // clearDesiredView prevents a buffered request from flushing on channel open
      ctrl.requestRemoteVideo(false);
      ctrl.clearDesiredView();
      ch.readyState = "open";
      ch.onopen?.();
      expect(sent).toEqual([]);

      // While not accepting, bursts are ignored without consuming rate-limit budget
      for (let i = 0; i < 40; i++) ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(changes).toEqual([]);
      expect(ctrl.isRemoteViewing).toBe(true);

      // Once accepting, immediate messages apply and deferred flushes respect canAcceptRemoteViewing
      accepting = true;
      for (let i = 0; i < 20; i++) ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      ch.onmessage?.({ data: JSON.stringify({ c: "view", want: true }) });
      expect(ctrl.isRemoteViewing).toBe(false);
      accepting = false;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(ctrl.isRemoteViewing).toBe(false);

      // resetRemoteViewing restores isRemoteViewing=true and full rate-limit budget for next share
      ctrl.resetRemoteViewing();
      expect(ctrl.isRemoteViewing).toBe(true);
      accepting = true;
      ch.onmessage?.({ data: JSON.stringify({ c: "view", want: false }) });
      expect(ctrl.isRemoteViewing).toBe(false);
      ctrl.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
