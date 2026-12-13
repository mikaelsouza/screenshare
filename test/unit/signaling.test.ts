import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignalingClient } from "@src/signaling";

/** Records every socket the client opens, so reconnect behaviour is observable. */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  readonly url: string; constructor(url: string) { this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = 3; }

  open(): void { this.onopen?.(); }
  /** Simulate the server closing with a given code. */
  serverClose(code: number, reason = ""): void { this.readyState = 3; this.onclose?.({ code, reason }); }
}

const handlers = () => ({
  onWelcome: vi.fn(), onPeerJoined: vi.fn(), onPeerLeft: vi.fn(),
  onSignal: vi.fn(), onPeerState: vi.fn(), onError: vi.fn(), onStatus: vi.fn(),
});

describe("SignalingClient reconnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("location", { protocol: "https:", host: "example.com" });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("connects and joins on open", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("wss://example.com/ws/ABCDEFGH");
    ws.open();
    expect(JSON.parse(ws.sent[0]!)).toEqual({ t: "join", room: "ABCDEFGH", displayName: "alice" });
  });

  it("reconnects after a transient close", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.serverClose(1006); // abnormal / network blip
    vi.advanceTimersByTime(30_000);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
  });

  // Regression: the client reconnected on every close, including the fatal 1008 the
  // Durable Object sends for a full room — an unbounded reconnect/rejoin/reject loop,
  // each cycle a billable Worker request plus a DO wake-up.
  it("does not reconnect after a fatal 1008 close", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.serverClose(1008); // room-full / bad-room-code

    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("stays down after 1008 even if connect() is called again", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.serverClose(1008);
    c.connect();
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("does not reconnect when the client closed deliberately", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    FakeWebSocket.instances[0]!.open();
    c.close();
    FakeWebSocket.instances[0]!.serverClose(1000);
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("reports the room-full error to the UI before giving up", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ t: "error", code: "room-full", message: "Room is full" }) });
    ws.serverClose(1008);
    expect(h.onError).toHaveBeenCalledWith("room-full", "Room is full");
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("dispatches all incoming server messages to their respective handlers", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    // welcome
    ws.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        selfId: "me",
        peers: [{ id: "p1", name: "bob", sharing: false }],
      }),
    });
    expect(h.onWelcome).toHaveBeenCalledWith("me", [{ id: "p1", name: "bob", sharing: false }], {
      host: false,
      locked: false,
    });

    // peer-joined
    ws.onmessage?.({
      data: JSON.stringify({ t: "peer-joined", peer: { id: "p2", name: "charlie", sharing: true } }),
    });
    expect(h.onPeerJoined).toHaveBeenCalledWith({ id: "p2", name: "charlie", sharing: true }, undefined);

    // peer-left
    ws.onmessage?.({
      data: JSON.stringify({ t: "peer-left", id: "p2" }),
    });
    expect(h.onPeerLeft).toHaveBeenCalledWith("p2", undefined);

    // signal
    ws.onmessage?.({
      data: JSON.stringify({ t: "signal", from: "p1", data: { k: "offer", sdp: "v=0" } }),
    });
    expect(h.onSignal).toHaveBeenCalledWith("p1", { k: "offer", sdp: "v=0" });

    // peer-state
    ws.onmessage?.({
      data: JSON.stringify({ t: "peer-state", id: "p1", sharing: true }),
    });
    expect(h.onPeerState).toHaveBeenCalledWith("p1", true);

    // ping and pong are ignored
    ws.onmessage?.({ data: "ping" });
    ws.onmessage?.({ data: "pong" });

    // unparseable message is ignored without throwing and logs only payload length
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      ws.onmessage?.({ data: "not json" });
      expect(warnSpy).toHaveBeenCalledWith("[signaling] unparseable message", { length: 8 });
    } finally {
      warnSpy.mockRestore();
    }
    ws.onerror?.();
  });

  it("sends signals and state updates", () => {
    const sigClient = new SignalingClient("ABCDEFGH", "alice", handlers());
    sigClient.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    expect(JSON.parse(ws.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice",
    });

    ws.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });

    sigClient.signal("p1", { k: "answer", sdp: "v=0" });
    expect(JSON.parse(ws.sent[1]!)).toEqual({
      t: "signal",
      to: "p1",
      data: { k: "answer", sdp: "v=0" },
    });

    sigClient.setSharing(true);
    expect(JSON.parse(ws.sent[2]!)).toEqual({
      t: "state",
      sharing: true,
    });
  });

  it("uses ws: protocol when running on http:", () => {
    vi.stubGlobal("location", { protocol: "http:", host: "localhost:8787" });
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("ws://localhost:8787/ws/ABCDEFGH");
    c.close();
  });

  it("safely handles send when socket is not open", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    // Not connected yet
    expect(() => c.send({ t: "state", sharing: false })).not.toThrow();
  });

  it("closes and detaches prior socket when connect() is called again", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    expect(ws1.readyState).toBe(1);

    const oldMsgHandler = ws1.onmessage;
    const oldCloseHandler = ws1.onclose;

    // Call connect() again while ws1 is open
    c.connect();
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(ws1.readyState).toBe(3); // closed by detachSocket
    expect(ws1.onmessage).toBeNull();
    expect(ws1.onclose).toBeNull();

    // Advancing time does not ping on detached or connecting socket
    const ws1SentCount = ws1.sent.length;
    vi.advanceTimersByTime(60_000);
    expect(ws1.sent.length).toBe(ws1SentCount);

    // Even if late events were invoked on old handlers, they should be ignored
    oldMsgHandler?.({ data: JSON.stringify({ t: "peer-left", id: "p1" }) });
    expect(h.onPeerLeft).not.toHaveBeenCalled();

    // Late 1008 from server closing the replaced session does NOT make the client fatal
    oldCloseHandler?.({ code: 1008 });
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.length).toBeGreaterThan(0);

    c.close();
  });

  it("detaches prior connecting socket when connect() is called before open", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    const oldOpenHandler = ws1.onopen;

    // Call connect() again while ws1 is still connecting
    c.connect();
    const ws2 = FakeWebSocket.instances[1]!;
    expect(ws1.onopen).toBeNull();

    // Invoking old open handler does not trigger join or ping
    oldOpenHandler?.();
    expect(ws1.sent.length).toBe(0);

    // Opening ws2 works properly
    ws2.open();
    expect(ws2.sent.length).toBe(1);
    expect((JSON.parse(ws2.sent[0] ?? "{}") as { t: string }).t).toBe("join");

    c.close();
  });

  it("guards against error events on prior detached sockets", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    const oldErrorHandler = ws1.onerror;

    c.connect();
    expect(ws1.onerror).toBeNull();

    // Invoking old error handler does not trigger reconnect or error
    oldErrorHandler?.();
    vi.advanceTimersByTime(30_000);
    // Only 2 instances created (ws1 and ws2), no extra reconnect from ws1's error
    expect(FakeWebSocket.instances.length).toBe(2);

    c.close();
  });

  it("handles close() followed by connect() without staying closed", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    c.close();
    expect(ws1.readyState).toBe(3);

    // Call connect() after close()
    c.connect();
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.length).toBe(1);
    expect((JSON.parse(ws2.sent[0] ?? "{}") as { t: string }).t).toBe("join");

    // Server close triggers reconnect because closedByUs was reset
    ws2.serverClose(1006);
    vi.advanceTimersByTime(30_000);
    expect(FakeWebSocket.instances.length).toBe(3);

    c.close();
  });
});

describe("SignalingClient capacity refusals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("location", { protocol: "https:", host: "example.com" });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** What a refusal actually looks like: 101 handshake, so `open` fires, then close. */
  function refuse(code = 1013): void {
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.open();
    ws.serverClose(code);
    vi.advanceTimersByTime(30_000);
  }

  it("retries a 1013 refusal rather than treating it as terminal", () => {
    // Capacity is transient — usually a half-open socket the runtime has not reaped —
    // so a client refused for it must come back. 1008 would strand a user who did
    // nothing wrong, and a failed handshake (1006) would retry forever with no reason
    // ever shown.
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    refuse();
    expect(FakeWebSocket.instances.length).toBe(2);
  });

  it("gives up after repeated 1013s, and says why", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    for (let i = 0; i < 6; i++) refuse();
    const opened = FakeWebSocket.instances.length;
    expect(h.onError).toHaveBeenCalledWith("rate-limited", expect.stringContaining("capacity"));

    // And it stays given up: no further sockets after the last refusal.
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(opened);
  });

  it("forgets earlier refusals once a connection succeeds", () => {
    // Otherwise a long-lived session that hit capacity a few times over an evening
    // would eventually refuse to reconnect at all.
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    for (let i = 0; i < 4; i++) refuse();

    // A welcome, not a bare `open`, is what proves the connection worked.
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "a", peers: [] }) });

    // With the counter cleared, four more refusals must each still reconnect.
    // Without the reset the fifth cumulative refusal would have tripped the limit.
    const afterWelcome = FakeWebSocket.instances.length;
    for (let i = 0; i < 4; i++) refuse();
    expect(FakeWebSocket.instances.length).toBe(afterWelcome + 4);
  });

  it("sends the host token on every connect and passes the room state on", () => {
    const handlerMock = { ...handlers(), onRoomState: vi.fn() };
    let token: string | undefined;
    const sigClient = new SignalingClient("ABCDEFGH", "alice", handlerMock, () => ({ hostToken: token }));
    sigClient.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    expect(JSON.parse(ws.sent[0]!)).not.toHaveProperty("hostToken");

    ws.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "me", peers: [], host: true, hostToken: "tok", locked: false }),
    });
    expect(handlerMock.onWelcome).toHaveBeenCalledWith("me", [], { host: true, hostToken: "tok", locked: false });
    token = "tok";

    ws.onmessage?.({ data: JSON.stringify({ t: "room-state", locked: true }) });
    expect(handlerMock.onRoomState).toHaveBeenCalledWith(true, undefined);

    ws.serverClose(1006);
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect((JSON.parse(ws2.sent[0] ?? "{}") as { hostToken: string }).hostToken).toBe("tok");
    sigClient.close();
  });

  it("leaves the server's reason on screen when it refuses us", () => {
    const handlerMock = handlers();
    const sigClient = new SignalingClient("ABCDEFGH", "alice", handlerMock);
    sigClient.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ t: "error", code: "room-locked", message: "This room is locked" }) });
    ws.serverClose(1008);
    expect(handlerMock.onError).toHaveBeenCalledWith("room-locked", "This room is locked");
    // Reporting "closed" after the error replaced the explanation with "Connection closed…".
    expect(handlerMock.onStatus).not.toHaveBeenCalledWith("closed");
  });

  it("sends the rejoin ticket from the last welcome on the next join", () => {
    const handlerMock = handlers();
    let rejoin: string | undefined;
    const sigClient = new SignalingClient("ABCDEFGH", "alice", handlerMock, () => ({ rejoinToken: rejoin }));
    sigClient.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "me", peers: [], host: false, rejoinToken: "r1", locked: true }),
    });
    expect(handlerMock.onWelcome).toHaveBeenCalledWith("me", [], { host: false, rejoinToken: "r1", locked: true });
    rejoin = "r1";
    ws.serverClose(1006);
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect((JSON.parse(ws2.sent[0] ?? "{}") as { rejoinToken: string }).rejoinToken).toBe("r1");
    sigClient.close();
  });
});

describe("SignalingClient keepalive and session resumption", () => {
  let docListeners: Record<string, () => void>;
  let winListeners: Record<string, () => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("location", { protocol: "https:", host: "example.com" });

    docListeners = {};
    winListeners = {};
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: (ev: string, fn: () => void) => { docListeners[ev] = fn; },
      removeEventListener: (ev: string) => { delete docListeners[ev]; },
    });
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: () => void) => { winListeners[ev] = fn; },
      removeEventListener: (ev: string) => { delete winListeners[ev]; },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends pings every 15 seconds when open", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    vi.advanceTimersByTime(15_000);
    expect(ws.sent).toContain("ping");
    c.close();
  });

  it("sends resume: true and sharing state on reconnect after being welcomed", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();

    // Welcome arrives and peer starts sharing
    ws1.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });
    c.setSharing(true);

    // Socket blips
    ws1.serverClose(1006);
    vi.advanceTimersByTime(20_000);

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    const joinMsg = JSON.parse(ws2.sent[0]!) as { resume: boolean; sharing: boolean };
    expect(joinMsg.resume).toBe(true);
    expect(joinMsg.sharing).toBe(true);
    c.close();
  });

  it("drops ephemeral signal messages during reconnect, carries offline state/rename in join, and flushes only in-flight deltas on welcome", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });

    // Socket drops
    ws1.serverClose(1006);

    // Send signals, repeated state toggles, and renames while disconnected
    c.signal("p2", { k: "offer", sdp: "dead-pc-offer-1" });
    c.setSharing(true);
    c.signal("p2", { k: "offer", sdp: "dead-pc-offer-2" });
    c.setSharing(false);
    c.setSharing(true);
    c.rename("alice-old");
    c.rename("alice-final");

    // Reconnect socket opens: join already carries final sharing=true & displayName="alice-final"
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(ws2.sent.length).toBe(1);
    expect(JSON.parse(ws2.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice-final",
      resume: true,
      sharing: true,
    });

    // Same-self welcome arrives -> zero dead offers and zero redundant state/rename frames
    ws2.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });
    expect(ws2.sent.length).toBe(1);
    c.close();
  });

  it("triggers proactive reconnect if watchdog detects dead socket (>65s) while visible", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();

    // No messages received for 75s
    vi.advanceTimersByTime(75_000);

    // Watchdog should have triggered reconnect
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
    c.close();
  });

  it("handles visibilitychange and online events to ping or reconnect immediately", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();

    // Visibility change when open sends ping
    const sentBefore = ws1.sent.length;
    docListeners["visibilitychange"]?.();
    expect(ws1.sent.length).toBe(sentBefore + 1);
    expect(ws1.sent[ws1.sent.length - 1]).toBe("ping");

    // Close socket to simulate offline
    ws1.serverClose(1006);

    // Online event triggers immediate reconnect without waiting for backoff timer
    winListeners["online"]?.();
    expect(FakeWebSocket.instances.length).toBe(2);

    c.close();
    // Cleaned up listeners
    expect(docListeners["visibilitychange"]).toBeUndefined();
    expect(winListeners["online"]).toBeUndefined();
  });

  it("never replays bursts of offline ICE/offer signals on reconnect so rate limits and PeerConnections stay healthy", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });

    // Socket drops
    ws1.serverClose(1006);

    // Burst of 70 signals + 10 state flips while disconnected (ends on sharing=false)
    for (let i = 0; i < 70; i++) {
      c.signal("p2", { k: "ice", candidate: { candidate: `cand-${i}`, sdpMid: "0", sdpMLineIndex: 0 } });
      if (i < 10) c.setSharing(i % 2 === 0);
    }

    // Reconnect socket opens
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();

    // Welcome arrives
    ws2.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });

    // Only join { resume: true, sharing: false } sent; all 70 offline signals and redundant state(false) dropped
    expect(ws2.sent.length).toBe(1);
    expect(JSON.parse(ws2.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice",
      resume: true,
      sharing: false,
    });
    c.close();
  });

  it("does not reconnect on visibility or online events if connect() has not been called yet", () => {
    new SignalingClient("ABCDEFGH", "alice", handlers());
    expect(FakeWebSocket.instances.length).toBe(0);

    docListeners["visibilitychange"]?.();
    expect(FakeWebSocket.instances.length).toBe(0);

    winListeners["online"]?.();
    expect(FakeWebSocket.instances.length).toBe(0);
  });

  it("does not abort or reconnect a socket that is currently in WebSocket.CONNECTING state", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    expect(FakeWebSocket.instances.length).toBe(1);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.readyState = 0; // Simulate WebSocket.CONNECTING

    // Rapid successive wakeup events while handshake is in-flight
    docListeners["visibilitychange"]?.();
    winListeners["online"]?.();

    // Still only the single socket in-flight — handshake not aborted
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(ws1.readyState).toBe(0);
    c.close();
  });

  it("flushes in-flight state and rename deltas before onWelcome handler executes without replaying offline signals", () => {
    const sentDuringWelcome: string[] = [];
    const h = handlers();

    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });

    // Socket drops
    ws1.serverClose(1006);

    // Set onWelcome spy now to observe flush order on reconnection welcome
    h.onWelcome = vi.fn(() => {
      const ws2 = FakeWebSocket.instances[1]!;
      sentDuringWelcome.push(...ws2.sent);
    });

    // Reconnection socket opens and sends join { sharing: false, displayName: "alice" }
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();

    // Signal (must be dropped) + state & rename changed AFTER join was sent, BEFORE welcome arrives
    c.signal("p2", { k: "offer", sdp: "queued-offer" });
    c.setSharing(true);
    c.rename("alice-updated");

    // Welcome arrives
    ws2.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }),
    });

    // Verify in-flight state & rename deltas flushed BEFORE onWelcome executed, and signal was never sent
    expect(sentDuringWelcome.length).toBe(3); // join + state + rename
    expect(JSON.parse(sentDuringWelcome[1]!)).toEqual({ t: "state", sharing: true });
    expect(JSON.parse(sentDuringWelcome[2]!)).toEqual({ t: "rename", displayName: "alice-updated" });
    c.close();
  });

  it("supports kick, setLocked, connect during pending reconnect, and wakeup edge cases", () => {
    const client = new SignalingClient("ABCDEFGH", "alice", handlers());
    client.connect();
    const [ws1] = FakeWebSocket.instances;
    if (!ws1) throw new Error("Expected ws1");
    ws1.open();
    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });

    client.kick("00000000-0000-4000-8000-000000000000");
    client.setLocked(true);
    expect(JSON.parse(ws1.sent[1] ?? "{}")).toEqual({ t: "kick", id: "00000000-0000-4000-8000-000000000000" });
    expect(JSON.parse(ws1.sent[2] ?? "{}")).toEqual({ t: "lock", locked: true });

    // Wakeup when lastReceivedAt > 65s ago while socket still OPEN
    vi.setSystemTime(Date.now() + 70_000);
    winListeners["online"]?.();
    expect(FakeWebSocket.instances.length).toBe(2);
    const wsMid = FakeWebSocket.instances[1];
    if (!wsMid) throw new Error("Expected wsMid");
    wsMid.open();
    wsMid.send = () => {
      throw new Error("broken");
    };
    winListeners["online"]?.();
    expect(FakeWebSocket.instances.length).toBe(3);

    // Calling connect() while reconnectTimer is pending clears reconnectTimer
    const wsLast = FakeWebSocket.instances[2];
    if (!wsLast) throw new Error("Expected wsLast");
    wsLast.open();
    wsLast.serverClose(1006);
    client.connect();
    expect(FakeWebSocket.instances.length).toBe(4);
    client.close();
  });

  it("reconnects immediately when ws.send(PING) throws an exception", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();

    // Mock send to throw on ping
    ws1.send = (data: string) => {
      if (data === "ping") throw new Error("Socket broken");
    };

    vi.advanceTimersByTime(15_000);
    expect(FakeWebSocket.instances.length).toBe(2);
    c.close();
  });

  it("sends password on join and supports rotatePassword, rename, and new PR 1 server messages", () => {
    const h = {
      ...handlers(),
      onRoomState: vi.fn(),
      onRoomPassword: vi.fn(),
      onPeerRenamed: vi.fn(),
      onHostPromoted: vi.fn(),
    };
    const c = new SignalingClient("ABCDEFGH", "alice", h, () => ({
      password: "SECRET23456789AB",
      hostToken: "htok",
    }));
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    expect(JSON.parse(ws.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice",
      password: "SECRET23456789AB",
      hostToken: "htok",
    });

    ws.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        selfId: "me",
        peers: [],
        host: true,
        password: "SECRET23456789AB",
        hostToken: "htok",
        locked: false,
      }),
    });

    c.rotatePassword();
    c.rename("alice-2");
    expect(JSON.parse(ws.sent[1]!)).toEqual({ t: "rotate-password" });
    expect(JSON.parse(ws.sent[2]!)).toEqual({ t: "rename", displayName: "alice-2" });

    ws.onmessage?.({
      data: JSON.stringify({
        t: "peer-joined",
        peer: { id: "p2", name: "bob", sharing: false },
        replaces: "p0",
      }),
    });
    expect(h.onPeerJoined).toHaveBeenCalledWith({ id: "p2", name: "bob", sharing: false }, "p0");

    ws.onmessage?.({
      data: JSON.stringify({ t: "peer-left", id: "p2", kicked: true }),
    });
    expect(h.onPeerLeft).toHaveBeenCalledWith("p2", true);

    ws.onmessage?.({
      data: JSON.stringify({ t: "room-password", password: "NEWPASS23456789A", rejoinToken: "rtok2" }),
    });
    expect(h.onRoomPassword).toHaveBeenCalledWith("NEWPASS23456789A", "rtok2");

    ws.onmessage?.({
      data: JSON.stringify({ t: "peer-renamed", id: "p3", name: "bob-new" }),
    });
    expect(h.onPeerRenamed).toHaveBeenCalledWith("p3", "bob-new");

    ws.onmessage?.({
      data: JSON.stringify({ t: "host-promoted", hostId: "me", hostToken: "htok2", password: "NEWPASS23456789A" }),
    });
    expect(h.onHostPromoted).toHaveBeenCalledWith("me", "htok2", "NEWPASS23456789A");

    ws.onmessage?.({
      data: JSON.stringify({ t: "room-state", locked: false, password: "NEWPASS23456789A" }),
    });
    expect(h.onRoomState).toHaveBeenCalledWith(false, "NEWPASS23456789A");
    c.close();
  });

  it("synthesizes bad-password on bare 1008 close without prior error frame and does not double-fire after fatal error", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.serverClose(1008, "Invite expired");
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith("bad-password", "Invite expired");

    const h2 = handlers();
    const c2 = new SignalingClient("ABCDEFGH", "alice", h2);
    c2.connect();
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.onmessage?.({ data: JSON.stringify({ t: "error", code: "kicked", message: "Removed" }) });
    ws2.serverClose(1008, "Removed");
    expect(h2.onError).toHaveBeenCalledTimes(1);
    expect(h2.onError).toHaveBeenCalledWith("kicked", "Removed");
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances.length).toBe(2);
  });

  it("keeps the dead-socket watchdog active when sharing in a backgrounded tab, unlike passive hidden tabs", () => {
    const doc = {
      visibilityState: "hidden",
      addEventListener: (ev: string, fn: () => void) => { docListeners[ev] = fn; },
      removeEventListener: (ev: string) => { delete docListeners[ev]; },
    };
    vi.stubGlobal("document", doc);

    const passive = new SignalingClient("ABCDEFGH", "alice", handlers());
    passive.connect();
    FakeWebSocket.instances[0]!.open();
    vi.advanceTimersByTime(75_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    passive.close();

    const sharer = new SignalingClient("ABCDEFGH", "bob", handlers());
    sharer.setSharing(true);
    sharer.connect();
    FakeWebSocket.instances[1]!.open();
    vi.advanceTimersByTime(75_000);
    expect(FakeWebSocket.instances.length).toBe(3);
    sharer.close();
  });

  it("buffers pre-welcome state/rename until initial welcome, handles fresh-welcome sharing restoration, and never queues signals", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();

    // Before initial welcome, signaling is not ready: signals are dropped, state/rename coalesce behind join.
    expect(c.isReady).toBe(false);
    c.signal("p2", { k: "offer", sdp: "o1" });
    c.setSharing(true);
    c.rename("alice-renamed");
    expect(ws1.sent).toHaveLength(1);

    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    expect(c.isReady).toBe(true);
    expect(ws1.sent).toHaveLength(3);
    expect(JSON.parse(ws1.sent[1]!)).toEqual({ t: "state", sharing: true });
    expect(JSON.parse(ws1.sent[2]!)).toEqual({ t: "rename", displayName: "alice-renamed" });

    // Disconnect while sharing=true, queue a stale signal, and receive a fresh welcome (!sameSelf):
    // server forced sharing=false on fresh join, so state(true) MUST flush while signal is dropped.
    ws1.serverClose(1006);
    c.signal("p2", { k: "offer", sdp: "stale-offer" });
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1-new", peers: [] }) });
    expect(ws2.sent).toHaveLength(2);
    expect(JSON.parse(ws2.sent[1]!)).toEqual({ t: "state", sharing: true });

    // Disconnect, setSharing(false) while offline, receive fresh welcome (!sameSelf):
    // server already defaults fresh join to sharing=false -> zero spurious state(false).
    ws2.serverClose(1006);
    c.setSharing(false);
    vi.advanceTimersByTime(20_000);
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    ws3.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1-fresh2", peers: [] }) });
    expect(ws3.sent).toHaveLength(1);
    c.close();
  });

  it("handles pre-connect setSharing, direct send() state/rename sync, mid-flush throw/close resilience, and clean close() session reset", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    // Pre-connect setSharing(true) flushes on initial welcome
    c.setSharing(true);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    expect(ws1.sent).toHaveLength(2);
    expect(JSON.parse(ws1.sent[1]!)).toEqual({ t: "state", sharing: true });

    // Direct send({ t: "state" | "rename" }) syncs internal sharing/displayName for later reconnects
    c.send({ t: "state", sharing: false });
    c.send({ t: "rename", displayName: "alice-direct" });
    ws1.serverClose(1006);
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(JSON.parse(ws2.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice-direct",
      resume: true,
      sharing: false,
    });

    // Mid-flush ws.send() throw does not crash, re-queues pending updates, schedules backoff reconnect, and skips onWelcome on dead ws2
    c.setSharing(true);
    c.rename("alice-retry");
    const origSend = ws2.send.bind(ws2);
    ws2.send = (data: string) => {
      if (data.includes('"t":"state"')) throw new Error("socket died mid-flush");
      origSend(data);
    };
    const welcomeBefore = h.onWelcome.mock.calls.length;
    expect(() => ws2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) })).not.toThrow();
    expect(h.onWelcome).toHaveBeenCalledTimes(welcomeBefore);
    expect(FakeWebSocket.instances.length).toBe(2);
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances.length).toBe(3);
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    expect(JSON.parse(ws3.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice-retry",
      resume: true,
      sharing: true,
    });

    // Welcome delivered while socket is CLOSING is ignored
    ws3.readyState = FakeWebSocket.CLOSING;
    ws3.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    expect(h.onWelcome).toHaveBeenCalledTimes(welcomeBefore);

    // close() resets session state so subsequent connect() starts a clean fresh join without resume/sharing leak
    c.close();
    c.connect();
    const ws4 = FakeWebSocket.instances[3]!;
    ws4.open();
    expect(JSON.parse(ws4.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice-retry",
    });
    c.close();
  });

  it("defers welcomed commit until flush succeeds, preserves rotated credentials, backs off on ws.send throws, and guards re-entrant renames", () => {
    // 1. Initial welcome whose flush throws must NOT set welcomed=true (no bogus resume:true, MAX_INITIAL_RETRIES enforced)
    const h1 = handlers();
    const c1 = new SignalingClient("ABCDEFGH", "alice", h1);
    c1.setSharing(true);
    c1.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.send = () => {
      throw new Error("flush throw");
    };
    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    expect(h1.onWelcome).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(JSON.parse(ws2.sent[0]!)).toEqual({ t: "join", room: "ABCDEFGH", displayName: "alice" });
    c1.close();

    // 2. Repeated ws.send() throws on join back off and terminate cleanly at MAX_INITIAL_RETRIES (8)
    FakeWebSocket.instances = [];
    const h2 = handlers();
    const c2 = new SignalingClient("ABCDEFGH", "bob", h2);
    c2.connect();
    for (let i = 0; i < 8; i++) {
      const ws = FakeWebSocket.instances[i]!;
      ws.send = () => {
        throw new Error("broken transport");
      };
      ws.open();
      if (i < 7) {
        expect(FakeWebSocket.instances).toHaveLength(i + 1);
        vi.advanceTimersByTime(20_000);
      }
    }
    expect(c2.isFatal).toBe(true);
    expect(h2.onError).toHaveBeenCalledWith("connection-failed", expect.any(String));
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(8);

    // 3. Reconnect welcome carrying rotated rejoinToken + password + one-time promoted hostToken whose flush aborts preserves all credentials
    FakeWebSocket.instances = [];
    let storedRejoin = "rtok-1";
    let storedPassword = "PASS1";
    const h3 = handlers();
    const c3 = new SignalingClient("ABCDEFGH", "carol", h3, () => ({
      rejoinToken: storedRejoin,
      password: storedPassword,
    }));
    c3.connect();
    const a1 = FakeWebSocket.instances[0]!;
    a1.open();
    a1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [], rejoinToken: "rtok-1" }) });
    c3.setSharing(true);
    a1.serverClose(1006);
    vi.advanceTimersByTime(20_000);
    const a2 = FakeWebSocket.instances[1]!;
    a2.open();
    a2.send = () => {
      throw new Error("died mid-flush");
    };
    a2.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        selfId: "p2",
        peers: [],
        host: true,
        hostToken: "htok-promoted-1",
        rejoinToken: "rtok-2",
        password: "PASS2",
      }),
    });
    vi.advanceTimersByTime(20_000);
    const a3 = FakeWebSocket.instances[2]!;
    a3.open();
    expect(JSON.parse(a3.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "carol",
      password: "PASS2",
      hostToken: "htok-promoted-1",
      rejoinToken: "rtok-2",
      resume: true,
      sharing: true,
    });
    // Subsequent welcome recognizes host=true without re-sending one-time hostToken; SignalingClient forwards cached hostToken into RoomInfo
    storedRejoin = "rtok-3";
    storedPassword = "PASS3";
    a3.onmessage?.({
      data: JSON.stringify({ t: "welcome", selfId: "p2", peers: [], host: true, rejoinToken: "rtok-3" }),
    });
    expect(h3.onWelcome).toHaveBeenLastCalledWith("p2", [], {
      host: true,
      hostToken: "htok-promoted-1",
      rejoinToken: "rtok-3",
      locked: false,
    });
    c3.close();

    // 4. Re-entrant rename + reconnect inside flushPostWelcome unwind does NOT get clobbered by stale queued rename
    FakeWebSocket.instances = [];
    let reconnectInClosed = false;
    const h4 = handlers();
    const c4 = new SignalingClient("ABCDEFGH", "dave", h4);
    h4.onStatus = vi.fn((status) => {
      if (status === "closed" && reconnectInClosed) {
        reconnectInClosed = false;
        c4.rename("dave-newer");
        c4.connect();
        FakeWebSocket.instances.at(-1)!.open();
      }
    });
    c4.connect();
    const b1 = FakeWebSocket.instances[0]!;
    b1.open();
    b1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    b1.serverClose(1006);
    vi.advanceTimersByTime(20_000);
    const b2 = FakeWebSocket.instances[1]!;
    b2.open();
    c4.setSharing(true);
    c4.rename("dave-old");
    reconnectInClosed = true;
    const origB2Send = b2.send.bind(b2);
    b2.send = (data: string) => {
      if (data.includes('"t":"state"')) {
        b2.serverClose(1006);
        return;
      }
      origB2Send(data);
    };
    b2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    const b3 = FakeWebSocket.instances[2]!;
    expect(JSON.parse(b3.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "dave-newer",
      resume: true,
      sharing: true,
    });
    b3.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
    // Must NOT emit a stale rename("dave-old") reverting "dave-newer"
    expect(b3.sent).toHaveLength(1);
    c4.close();
  });

  it("returns whether rotatePassword() actually transmitted on a welcomed open socket", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    expect(c.rotatePassword()).toBe(false);

    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    expect(c.rotatePassword()).toBe(false);

    ws.open();
    expect(c.rotatePassword()).toBe(false);

    ws.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [], host: true }) });
    expect(c.rotatePassword()).toBe(true);
    expect(JSON.parse(ws.sent[1]!)).toEqual({ t: "rotate-password" });

    ws.serverClose(1006);
    expect(c.rotatePassword()).toBe(false);
    c.close();
  });

  it("marks fatal and detaches listeners on 1008 close following a non-fatal rate-limited error", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });

    ws.onmessage?.({
      data: JSON.stringify({ t: "error", code: "rate-limited", message: "Too many messages" }),
    });
    expect(c.isFatal).toBe(false);

    ws.serverClose(1008, "Rate limit exceeded");
    expect(c.isFatal).toBe(true);
    expect(h.onError).toHaveBeenCalledWith("rate-limited", "Too many messages");
    expect(docListeners["visibilitychange"]).toBeUndefined();
    expect(winListeners["online"]).toBeUndefined();

    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("stops retrying after MAX_INITIAL_RETRIES pre-welcome 1006 disconnects", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();

    for (let i = 0; i < 8; i++) {
      const ws = FakeWebSocket.instances[i]!;
      ws.open();
      ws.serverClose(1006);
      if (i < 7) {
        vi.advanceTimersByTime(20_000);
      }
    }

    expect(FakeWebSocket.instances.length).toBe(8);
    expect(c.isFatal).toBe(true);
    expect(h.onError).toHaveBeenCalledWith("connection-failed", expect.any(String));

    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(8);
  });

  it("tracks isReady, ignores raw ping/pong frames without warning, and handles 1008/1009/stale-socket events", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = handlers();
      const c = new SignalingClient("ABCDEFGH", "alice", h);
      expect(c.isReady).toBe(false);
      c.connect();
      expect(h.onStatus).toHaveBeenCalledWith("connecting");

      const ws1 = FakeWebSocket.instances[0]!;
      ws1.open();
      expect(h.onStatus).toHaveBeenCalledWith("open");
      expect(c.isReady).toBe(false);

      // Raw ping/pong keepalive frames are silently ignored
      ws1.onmessage?.({ data: "ping" });
      ws1.onmessage?.({ data: "pong" });
      expect(warnSpy).not.toHaveBeenCalled();

      // Welcome makes isReady true
      ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p1", peers: [] }) });
      expect(c.isReady).toBe(true);

      // Normal 1006 close transitions status to closed and schedules reconnect
      ws1.serverClose(1006);
      expect(c.isReady).toBe(false);
      expect(h.onStatus).toHaveBeenCalledWith("closed");

      // Reconnect opens ws2; stale error/close on ws1 are ignored
      vi.advanceTimersByTime(20_000);
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.open();
      ws1.onerror?.();
      ws1.serverClose(1008, "stale");
      expect(c.isFatal).toBe(false);

      // Explicit close() cancels a newly scheduled reconnect timer
      ws2.serverClose(1006);
      c.close();
      vi.advanceTimersByTime(60_000);
      expect(FakeWebSocket.instances.length).toBe(2);

      // 1009 MESSAGE_TOO_BIG without prior error triggers fallback bad-password fatal error
      const h2 = handlers();
      const c2 = new SignalingClient("ABCDEFGH", "bob", h2);
      c2.connect();
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.open();
      ws3.serverClose(1009, "");
      expect(c2.isFatal).toBe(true);
      expect(h2.onError).toHaveBeenCalledWith("bad-password", "Invalid or expired room invite.");

      // 1008 with custom reason and no prior error uses ev.reason
      const h3 = handlers();
      const c3 = new SignalingClient("ABCDEFGH", "carol", h3);
      c3.connect();
      const ws4 = FakeWebSocket.instances[3]!;
      ws4.open();
      ws4.serverClose(1008, "Custom rejection reason");
      expect(c3.isFatal).toBe(true);
      expect(h3.onError).toHaveBeenCalledWith("bad-password", "Custom rejection reason");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("dispatches chat messages, handles omitted onChat, keeps chat-rate-limited non-fatal, and never queues sendChat", () => {
    const h = { ...handlers(), onChat: vi.fn() };
    const c = new SignalingClient("ABCDEFGH", "alice", h);

    // sendChat returns false before connect()
    expect(c.sendChat("too early")).toBe(false);

    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    // sendChat returns false while connecting / before welcome
    expect(c.sendChat("still connecting")).toBe(false);
    ws1.open();
    expect(c.sendChat("pre-welcome")).toBe(false);
    expect(ws1.sent).toHaveLength(1); // only join

    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
    expect(c.sendChat("hello room")).toBe(true);
    expect(JSON.parse(ws1.sent[1]!)).toEqual({ t: "chat", text: "hello room" });

    // Dispatches incoming chat payload without leaking discriminant `t`
    ws1.onmessage?.({
      data: JSON.stringify({ t: "chat", id: "m1", from: "p2", name: "bob", text: "hi!", ts: 12345 }),
    });
    expect(h.onChat).toHaveBeenCalledTimes(1);
    expect(h.onChat).toHaveBeenCalledWith({ id: "m1", from: "p2", name: "bob", text: "hi!", ts: 12345 });

    // Non-fatal chat-rate-limited error leaves socket open and usable
    ws1.onmessage?.({
      data: JSON.stringify({ t: "error", code: "chat-rate-limited", message: "Slow down" }),
    });
    expect(h.onError).toHaveBeenCalledWith("chat-rate-limited", "Slow down");
    expect(c.isFatal).toBe(false);
    expect(c.isReady).toBe(true);
    expect(c.sendChat("after rate limit")).toBe(true);

    // Disconnect: sendChat returns false and is NEVER queued across reconnect
    ws1.serverClose(1006);
    expect(c.sendChat("dropped while offline")).toBe(false);
    c.setSharing(true);

    vi.advanceTimersByTime(20_000);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });

    // Reconnect carries sharing=true directly in join, NOT the dropped chat message or a redundant state frame
    expect(ws2.sent).toHaveLength(1);
    expect(JSON.parse(ws2.sent[0]!)).toEqual({
      t: "join",
      room: "ABCDEFGH",
      displayName: "alice",
      resume: true,
      sharing: true,
    });

    c.close();
    expect(c.sendChat("after close")).toBe(false);

    // Omitted onChat does not throw
    const cNoChat = new SignalingClient("ABCDEFGH", "bob", handlers());
    cNoChat.connect();
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    ws3.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p2", peers: [] }) });
    expect(() =>
      ws3.onmessage?.({
        data: JSON.stringify({ t: "chat", id: "m2", from: "p1", name: "alice", text: "yo", ts: 999 }),
      }),
    ).not.toThrow();
    cNoChat.close();
  });
});

describe("SignalingClient mutation & edge-case coverage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("location", { protocol: "https:", host: "example.com" });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("omits empty tokens on join and accurately populates optional RoomInfo fields on welcome", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h, () => ({
      password: "",
      hostToken: undefined,
      rejoinToken: "",
    }));
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    const joinPayload = JSON.parse(ws.sent[0]!) as Record<string, unknown>;
    expect(Object.keys(joinPayload).sort()).toEqual(["displayName", "room", "t"]);

    ws.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        selfId: "me",
        peers: [],
        host: true,
        locked: true,
        password: "secret",
        hostToken: "htok",
        rejoinToken: "rtok",
      }),
    });
    expect(h.onWelcome).toHaveBeenCalledWith("me", [], {
      host: true,
      locked: true,
      password: "secret",
      hostToken: "htok",
      rejoinToken: "rtok",
    });

    const h2 = handlers();
    const c2 = new SignalingClient("ABCDEFGH", "bob", h2);
    c2.connect();
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "p2", peers: [] }) });
    const room = h2.onWelcome.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(room).toEqual({ host: false, locked: false });
    expect("password" in room).toBe(false);
    expect("hostToken" in room).toBe(false);
    expect("rejoinToken" in room).toBe(false);
    c.close();
    c2.close();
  });

  it("replays last non-fatal error when followed by a 1008 close", () => {
    const h = handlers();
    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    ws.onmessage?.({ data: JSON.stringify({ t: "error", code: "rate-limited", message: "Slow down" }) });
    ws.serverClose(1008);

    expect(h.onError).toHaveBeenCalledTimes(2);
    expect(h.onError).toHaveBeenNthCalledWith(1, "rate-limited", "Slow down");
    expect(h.onError).toHaveBeenNthCalledWith(2, "rate-limited", "Slow down");
    expect(c.isFatal).toBe(true);
  });

  it("enforces exact MAX_CAPACITY_RETRIES (5) and MAX_INITIAL_RETRIES (8) boundaries", () => {
    const hCap = handlers();
    const cCap = new SignalingClient("ABCDEFGH", "alice", hCap);
    for (let i = 0; i < 5; i++) {
      cCap.connect();
      const ws = FakeWebSocket.instances[i]!;
      ws.open();
      ws.serverClose(1013);
      expect(cCap.isFatal).toBe(false);
    }
    vi.advanceTimersByTime(30_000);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(5);
    const ws6 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    ws6.open();
    ws6.serverClose(1013);
    expect(cCap.isFatal).toBe(true);
    expect(hCap.onError).toHaveBeenCalledWith(
      "rate-limited",
      "The room is still at capacity. Try again in a minute.",
    );
    const countBefore = FakeWebSocket.instances.length;
    cCap.connect();
    expect(FakeWebSocket.instances).toHaveLength(countBefore);

    FakeWebSocket.instances = [];
    const hInit = handlers();
    const cInit = new SignalingClient("ABCDEFGH", "bob", hInit);
    cInit.connect();
    for (let i = 0; i < 7; i++) {
      const ws = FakeWebSocket.instances[i]!;
      ws.serverClose(1006);
      expect(cInit.isFatal).toBe(false);
      vi.advanceTimersByTime(30_000);
    }
    FakeWebSocket.instances[7]!.serverClose(1006);
    expect(cInit.isFatal).toBe(true);
    expect(hInit.onError).toHaveBeenCalledWith(
      "connection-failed",
      "Could not connect to that room. Check your connection and try again.",
    );
  });

  it("tracks isReady, ignores stale sockets, and cleans up timers on connect() and close()", () => {
    const winListeners = new Map<string, Set<() => void>>();
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        winListeners.get(ev)?.delete(fn);
      },
    });

    const h = handlers();
    const cEarly = new SignalingClient("ABCDEFGH", "early", h);
    expect(() => cEarly.close()).not.toThrow();

    const c = new SignalingClient("ABCDEFGH", "alice", h);
    c.connect();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
    expect(c.isReady).toBe(true);

    // Ready state reflects underlying WebSocket.readyState
    ws1.readyState = FakeWebSocket.CLOSED;
    expect(c.isReady).toBe(false);
    ws1.readyState = FakeWebSocket.OPEN;
    expect(c.isReady).toBe(true);

    // Replacing active socket ignores oldWs.onclose and stops old pings
    c.connect();
    const ws2 = FakeWebSocket.instances[1]!;
    ws1.serverClose(1006);
    expect(h.onStatus).not.toHaveBeenCalledWith("closed");
    vi.advanceTimersByTime(15_000);
    expect(ws1.sent.filter((m) => m === "ping")).toHaveLength(0);

    // Closing a welcomed socket resets isReady and stops pings
    ws2.open();
    ws2.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
    expect(c.isReady).toBe(true);
    ws2.serverClose(1006);
    expect(c.isReady).toBe(false);
    const sentAtClose = ws2.sent.length;
    vi.advanceTimersByTime(15_000);
    // Reconnect happened by 15s, old ws2 should not receive pings
    expect(ws2.sent.slice(sentAtClose).filter((m) => m === "ping")).toHaveLength(0);

    // Pending reconnect timer is cancelled when connect() is called manually
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    ws3.serverClose(1006);
    c.connect();
    const countAfterManual = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(countAfterManual);

    // close() after disconnect cancels pending reconnect, clears pending state/rename, and ignores online events
    const ws4 = FakeWebSocket.instances[countAfterManual - 1]!;
    ws4.open();
    ws4.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
    ws4.serverClose(1006);
    c.signal("p2", { k: "offer", sdp: "v=0" });
    c.setSharing(true);
    c.rename("stale-name");
    c.close();
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(countAfterManual);
    for (const fn of winListeners.get("online") ?? []) fn();
    expect(FakeWebSocket.instances).toHaveLength(countAfterManual);

    c.connect();
    const ws5 = FakeWebSocket.instances[countAfterManual]!;
    ws5.open();
    ws5.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
    expect(ws5.sent).toHaveLength(1); // only join; old queued state/rename was cleared
    c.close();
  });

  it("ignores optional room-event frames when handlers are omitted", () => {
    const c = new SignalingClient("ABCDEFGH", "alice", handlers());
    c.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });

    expect(() => {
      ws.onmessage?.({ data: JSON.stringify({ t: "room-state", locked: true }) });
      ws.onmessage?.({ data: JSON.stringify({ t: "room-password", password: "abc" }) });
      ws.onmessage?.({ data: JSON.stringify({ t: "peer-renamed", id: "p2", name: "robert" }) });
      ws.onmessage?.({ data: JSON.stringify({ t: "host-promoted", hostId: "me" }) });
    }).not.toThrow();
    c.close();
  });

  it("handles visibility/online wakeup, exact 65s watchdog boundary, and backoff jitter", () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    let visibilityState = "hidden";
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        winListeners.get(ev)?.delete(fn);
      },
    });

    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const randSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    try {
      const h = handlers();
      const c = new SignalingClient("ABCDEFGH", "alice", h);
      c.connect();
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.open();
      ws1.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });

      // Attempt 0 backoff with random()=1: 500 * 2^0 * (0.7 + 0.6) = 650ms
      ws1.serverClose(1006);
      // Hidden visibilitychange does not reconnect
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      expect(FakeWebSocket.instances).toHaveLength(1);

      vi.advanceTimersByTime(600);
      expect(FakeWebSocket.instances).toHaveLength(1);
      vi.advanceTimersByTime(60);
      expect(FakeWebSocket.instances).toHaveLength(2);

      // Attempt 1 backoff with random()=1: 500 * 2^1 * 1.3 = 1300ms
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.open();
      ws2.serverClose(1006);
      vi.advanceTimersByTime(1200);
      expect(FakeWebSocket.instances).toHaveLength(2);
      vi.advanceTimersByTime(110);
      expect(FakeWebSocket.instances).toHaveLength(3);

      // window online triggers reconnectNow and cancels pending reconnect timer
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.open();
      ws3.serverClose(1006);
      for (const fn of winListeners.get("online") ?? []) fn();
      expect(FakeWebSocket.instances).toHaveLength(4);
      vi.advanceTimersByTime(20_000);
      expect(FakeWebSocket.instances).toHaveLength(4);

      // Exact 65_000ms boundary sends PING instead of reconnecting (> 65_000, not >= 65_000)
      const ws4 = FakeWebSocket.instances[3]!;
      ws4.open();
      ws4.onmessage?.({ data: JSON.stringify({ t: "welcome", selfId: "me", peers: [] }) });
      visibilityState = "visible";
      const baseTime = Date.now();
      vi.setSystemTime(baseTime + 65_000);
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      expect(FakeWebSocket.instances).toHaveLength(4);
      expect(ws4.sent.filter((m) => m === "ping").length).toBeGreaterThanOrEqual(1);

      // Also test ping interval at exact 65_000ms without advancing system clock past 65_000ms
      ws4.onmessage?.({ data: JSON.stringify({ t: "peer-state", id: "p2", sharing: false }) });
      vi.advanceTimersByTime(14_999);
      vi.setSystemTime(Date.now() + 50_000);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(4);
      c.close();
    } finally {
      randSpy.mockRestore();
    }
  });
});




