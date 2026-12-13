import { describe, expect, it, vi } from "vitest";
import { InviteController } from "@src/controllers/invite-controller";
import { PopoverToastController } from "@src/controllers/popover-toast-controller";
import { RecentRoomsController } from "@src/controllers/recent-rooms-controller";
import { SessionController } from "@src/controllers/session-controller";
import { TileController } from "@src/controllers/tile-controller";
import { readPersistedHostToken, writePersistedHostToken } from "@src/host-tokens";
import { tryLoadRecentRooms } from "@src/recent-rooms";
import type { UiElements } from "@src/views/dom";
import { RecentRoomsView } from "@src/views/recent-rooms-view";
import { buildSignalingHandlers, type RoomWiringContext } from "@src/views/room-wiring";
import type { TileView } from "@src/views/tile-view";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key) {
      return store.get(key) ?? null;
    },
    key(index) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key) {
      store.delete(key);
    },
    setItem(key, value) {
      store.set(key, value);
    },
  };
}

function makeWiringHarness(options?: {
  code?: string;
  lastHostToken?: string | undefined;
  getLastHostToken?: () => string | undefined;
}) {
  const code = options?.code ?? "WXYZ2345";
  const storage = createMemoryStorage();
  const sessStorage = createMemoryStorage();
  const tasks: Promise<unknown>[] = [];
  const lobbyErrors: Array<string | null> = [];
  let recentRooms!: RecentRoomsController;

  const session = new SessionController({
    getLocalStorage: () => storage,
    getSessionStorage: () => sessStorage,
    getLocks: () => null,
    runBackground: (t) => {
      tasks.push(t);
    },
    onForgetHostUiChange: () => {
      recentRooms.syncFromStorage();
    },
  });
  recentRooms = new RecentRoomsController({
    getLocalStorage: () => storage,
    getLocks: () => null,
    runBackground: (t) => {
      tasks.push(t);
    },
    hasSavedCreatorHostFor: (c) => session.hasSavedCreatorHostFor(c),
    onRemoveHostToken: (c, onlyIfMatching) => session.forgetCreatorHostToken(c, onlyIfMatching),
    onForgetAllHostTokens: () => session.forgetAllHostTokens(),
    onChange: vi.fn(),
  });

  const ctx: RoomWiringContext = {
    controllers: {
      session,
      recentRooms,
      invite: new InviteController({ onChange: vi.fn() }),
      tileCtrl: new TileController(),
      popovers: new PopoverToastController({ onJoinChipChange: vi.fn() }),
    },
    views: {
      ui: {
        roomInput: { value: code },
        nameInput: { value: "Tester" },
        roomNameInput: { value: "Tester" },
      } as unknown as UiElements,
      tileView: {
        videoPeerIds: () => [],
        getVideo: () => undefined,
        removeTile: vi.fn(),
        updateTileLabel: vi.fn(),
        renderSelfPreview: vi.fn(),
      } as unknown as TileView,
      health: { start: vi.fn(), clearAll: vi.fn() } as unknown as RoomWiringContext["views"]["health"],
      chat: {
        onMessage: vi.fn(),
        onRateLimited: vi.fn(),
        syncReady: vi.fn(),
        onFreshWelcome: vi.fn(),
      },
    },
    state: {
      peerLeftTimers: new Map(),
      getClient: () =>
        ({ isReady: true, isFatal: true, setSharing: vi.fn(), syncSharing: vi.fn(), signal: vi.fn(), sendLiveSignal: vi.fn() }) as unknown as ReturnType<
          RoomWiringContext["state"]["getClient"]
        >,
      getMesh: () => null,
      setMesh: vi.fn(),
      getCapture: () => null,
      isFocusedAndVisible: () => true,
    },
    actions: {
      setStatus: vi.fn(),
      setLobbyError: (msg) => {
        lobbyErrors.push(msg);
      },
      showTransientRoomNotice: vi.fn(),
      scrubRoomUrl: vi.fn(),
      teardownPeer: vi.fn(),
      renderInviteMenu: vi.fn(),
      renderRoster: vi.fn(),
      renderJoinChip: vi.fn(),
      syncViewState: vi.fn(),
      stopSharing: vi.fn().mockResolvedValue(undefined),
      leaveRoom: vi.fn(),
    },
  };

  const handlers = buildSignalingHandlers(
    ctx,
    code,
    session.joinGeneration,
    () => (options?.getLastHostToken ? options.getLastHostToken() : options?.lastHostToken),
  );

  return {
    code,
    storage,
    tasks,
    session,
    recentRooms,
    handlers,
    lobbyErrors,
  };
}

describe("room-wiring recent rooms integration", () => {
  it("refreshes recent-rooms password on room-password even while roomLocked is true", async () => {
    const h = makeWiringHarness({ code: "MNPQ2345", lastHostToken: "tok-host" });
    h.session.saveCreatorHostToken("MNPQ2345", "tok-host");

    h.handlers.onWelcome("self-1", [], {
      host: true,
      locked: false,
      password: "INITIAL_PASS_111",
    });
    expect(h.recentRooms.getRooms()[0]?.password).toBe("INITIAL_PASS_111");

    // room-state(locked=true) with no password retains last known password
    h.handlers.onRoomState?.(true, undefined);
    expect(h.session.roomLocked).toBe(true);
    expect(h.recentRooms.getRooms()[0]?.password).toBe("INITIAL_PASS_111");

    // Host rotates invite / kicks peer while locked -> room-password updates recent-rooms
    h.handlers.onRoomPassword?.("ROTATED_PASS_222", "rejoin-2");
    expect(h.recentRooms.getRooms()[0]?.password).toBe("ROTATED_PASS_222");

    // room-password without password while locked retains rotated password
    h.handlers.onRoomPassword?.(undefined, "rejoin-3");
    expect(h.recentRooms.getRooms()[0]?.password).toBe("ROTATED_PASS_222");

    // Forgetting host demotes to guest and keeps the rotated password
    h.session.forgetCreatorHostToken("MNPQ2345");
    h.recentRooms.handleCreatorHostForgotten("MNPQ2345");
    await Promise.all(h.tasks);

    expect(h.recentRooms.getRooms()[0]?.role).toBe("guest");
    expect(h.recentRooms.getRooms()[0]?.password).toBe("ROTATED_PASS_222");
    expect(tryLoadRecentRooms(h.storage).entries[0]?.password).toBe("ROTATED_PASS_222");
  });

  it("reports Removed CODE notice, removes matching presented legacy token, and calls forgetCreatorHostToken once on bad-password/kicked", async () => {
    for (const [errCode, expectedSubstr] of [
      ["bad-password", "Invalid or expired room invite"],
      ["kicked", "removed"],
    ] as const) {
      let presentedToken: string | undefined;
      const h = makeWiringHarness({
        code: "WXYZ2345",
        getLastHostToken: () => presentedToken,
      });
      writePersistedHostToken(h.storage, "WXYZ2345", "legacy-host-tok", Date.now());
      h.session.syncCreatorTokensFromStorage();
      h.recentRooms.syncFromStorage();
      // Mirrors main.ts getAuth(): connecting reads hostTokenFor(code) into lastPresentedHostToken
      presentedToken = h.session.hostTokenFor("WXYZ2345");
      expect(presentedToken).toBe("legacy-host-tok");
      expect(h.recentRooms.getRooms().map((r) => r.code)).toEqual(["WXYZ2345"]);

      const forgetSpy = vi.spyOn(h.session, "forgetCreatorHostToken");
      h.handlers.onError(errCode, errCode);
      await Promise.all(h.tasks);
      h.recentRooms.syncFromStorage();

      expect(forgetSpy).toHaveBeenCalledTimes(1);
      expect(forgetSpy).toHaveBeenCalledWith("WXYZ2345", "legacy-host-tok");
      const lastErr = h.lobbyErrors[h.lobbyErrors.length - 1] ?? "";
      expect(lastErr).toContain(expectedSubstr);
      expect(lastErr).toContain("Removed WXYZ2345 from saved rooms.");
      expect(h.recentRooms.getRooms()).toEqual([]);
      expect(readPersistedHostToken(h.storage, "WXYZ2345")).toBeUndefined();
      expect(tryLoadRecentRooms(h.storage).entries).toEqual([]);
    }
  });

  it("preserves another tab's creator host token when an unauthenticated guest (lastHostToken=undefined) gets bad-password or kicked", async () => {
    for (const errCode of ["bad-password", "kicked"] as const) {
      const h = makeWiringHarness({ code: "WXYZ2345", lastHostToken: undefined });
      h.recentRooms.recordJoin({ code: "WXYZ2345", password: "WRONG_PASS_12345" });
      await Promise.all(h.tasks);

      // Concurrent Tab B creates/saves a valid creator token while Tab A connected as a guest
      writePersistedHostToken(h.storage, "WXYZ2345", "tok-tab-b", Date.now());
      const forgetSpy = vi.spyOn(h.session, "forgetCreatorHostToken");

      h.handlers.onError(errCode, errCode);
      await Promise.all(h.tasks);

      expect(forgetSpy).not.toHaveBeenCalled();
      expect(readPersistedHostToken(h.storage, "WXYZ2345")).toBe("tok-tab-b");
      expect(tryLoadRecentRooms(h.storage).entries).toEqual([]);
      expect(h.lobbyErrors[h.lobbyErrors.length - 1] ?? "").toContain("Removed WXYZ2345 from saved rooms.");
    }
  });

  it("preserves newer cross-tab host-rooms token when fatal kicked or bad-password used a superseded lastHostToken", async () => {
    for (const errCode of ["kicked", "bad-password"] as const) {
      const h = makeWiringHarness({ code: "WXYZ2345", lastHostToken: "tok-old" });
      writePersistedHostToken(h.storage, "WXYZ2345", "tok-old", Date.now());
      h.session.syncCreatorTokensFromStorage();
      h.recentRooms.recordJoin({ code: "WXYZ2345", password: "ROOM_PASS_123456" });
      await Promise.all(h.tasks);

      // Another tab rotates/saves a newer creator token in host-rooms
      writePersistedHostToken(h.storage, "WXYZ2345", "tok-new", Date.now() + 1000);

      h.handlers.onError(errCode, errCode);
      await Promise.all(h.tasks);

      expect(readPersistedHostToken(h.storage, "WXYZ2345")).toBe("tok-new");
      expect(tryLoadRecentRooms(h.storage).entries).toEqual([]);
      expect(h.recentRooms.getRooms()).toHaveLength(1);
      expect(h.recentRooms.getRooms()[0]?.password).toBeUndefined();
      expect(h.lobbyErrors[h.lobbyErrors.length - 1] ?? "").toContain("Removed WXYZ2345 from saved rooms.");
    }

    // Matching lastHostToken removes the token
    const hMatch = makeWiringHarness({ code: "MNPQ2345", lastHostToken: "tok-new" });
    writePersistedHostToken(hMatch.storage, "MNPQ2345", "tok-new", Date.now());
    hMatch.session.syncCreatorTokensFromStorage();
    hMatch.recentRooms.recordJoin({ code: "MNPQ2345", password: "ROOM_PASS_123456" });
    await Promise.all(hMatch.tasks);
    hMatch.handlers.onError("kicked", "kicked");
    await Promise.all(hMatch.tasks);
    expect(readPersistedHostToken(hMatch.storage, "MNPQ2345")).toBeUndefined();
  });

  it("renders subtle opt-out footer in empty mode (0 rooms) and handles empty <-> disabled <-> few transitions", () => {
    withFakeRecentRoomsDom(({ root, lobbyCard, view, findById, findAllByClass }) => {
      view.render({
        disabled: false,
        totalCount: 0,
        filteredRooms: [],
        searchQuery: "",
        editingCode: null,
      });

      expect(root.hidden).toBe(false);
      expect(lobbyCard.classes.has("has-recent-rooms")).toBe(false);
      const optOut = findById(root, "recent-rooms-optout");
      expect(optOut).not.toBeNull();
      expect(optOut?.checked).toBe(false);
      expect(findById(root, "recent-rooms-clear")).toBeNull();
      expect(findAllByClass(root, "lobby-divider")).toHaveLength(0);

      // Transition empty -> disabled -> empty
      view.render({
        disabled: true,
        totalCount: 0,
        filteredRooms: [],
        searchQuery: "",
        editingCode: null,
      });
      expect(findById(root, "recent-rooms-enable")).not.toBeNull();
      expect(findById(root, "recent-rooms-optout")).toBeNull();

      view.render({
        disabled: false,
        totalCount: 0,
        filteredRooms: [],
        searchQuery: "",
        editingCode: null,
      });
      expect(findById(root, "recent-rooms-optout")).not.toBeNull();
      expect(findById(root, "recent-rooms-clear")).toBeNull();

      // Transition empty -> few -> empty
      const t0 = 1_700_000_000_000;
      view.render({
        disabled: false,
        totalCount: 1,
        filteredRooms: [{ code: "AAAA2345", role: "host", lastJoinedAt: t0, peerNames: [] }],
        searchQuery: "",
        editingCode: null,
      });
      expect(lobbyCard.classes.has("has-recent-rooms")).toBe(true);
      expect(findById(root, "recent-rooms-clear")).not.toBeNull();
      expect(findAllByClass(root, "lobby-divider")).toHaveLength(1);

      view.render({
        disabled: false,
        totalCount: 0,
        filteredRooms: [],
        searchQuery: "",
        editingCode: null,
      });
      expect(lobbyCard.classes.has("has-recent-rooms")).toBe(false);
      expect(findById(root, "recent-rooms-optout")).not.toBeNull();
      expect(findById(root, "recent-rooms-clear")).toBeNull();
      expect(findAllByClass(root, "lobby-divider")).toHaveLength(0);
    });
  });

  it("restores focus to .recent-room-edit-btn on rename Save/Escape only when focus was inside the rename row", () => {
    withFakeRecentRoomsDom(({ root, view, docState, callbacks, findRenameInput, findById, findAllByClass }) => {
      const t0 = 1_700_000_000_000;
      const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "One" };
      const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [] };
      const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [] };

      // 1. Focus on input -> Escape on wrap cancels and restores focus to AAAA2345's editBtn
      view.render({
        disabled: false,
        totalCount: 2,
        filteredRooms: [r1, r2],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input1 = findRenameInput(root);
      expect(docState.activeElement).toBe(input1);

      const wrap = findAllByClass(root, "recent-room-rename")[0];
      expect(wrap).toBeDefined();
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      wrap?.dispatch("keydown", { key: "Escape", preventDefault, stopPropagation });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      expect(callbacks.onCancelRename).toHaveBeenCalledTimes(1);

      view.render({
        disabled: false,
        totalCount: 2,
        filteredRooms: [r1, r2],
        searchQuery: "",
        editingCode: null,
      });
      const editBtnsAfterEsc = findAllByClass(root, "recent-room-edit-btn");
      expect(editBtnsAfterEsc[0]?.focusCalls).toBe(1);
      expect(docState.activeElement).toBe(editBtnsAfterEsc[0]);

      // 2. Focus on Save or Cancel button -> Save/Cancel restores focus to editBtn
      for (const btnText of ["Save", "Cancel"] as const) {
        view.render({
          disabled: false,
          totalCount: 2,
          filteredRooms: [r1, r2],
          searchQuery: "",
          editingCode: "AAAA2345",
        });
        const actionBtn = findAllByClass(root, "recent-btn-xs").find((b) => b.textContent === btnText);
        expect(actionBtn).toBeDefined();
        actionBtn?.focus();
        expect(docState.activeElement).toBe(actionBtn);

        view.render({
          disabled: false,
          totalCount: 2,
          filteredRooms: [r1, r2],
          searchQuery: "",
          editingCode: null,
        });
        const editBtns = findAllByClass(root, "recent-room-edit-btn");
        expect(editBtns[0]?.focusCalls).toBe(1);
        expect(docState.activeElement).toBe(editBtns[0]);
      }

      // 3. Focus elsewhere (#recent-rooms-search) -> editingCode -> null does NOT steal focus
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const searchInput = findById(root, "recent-rooms-search");
      searchInput?.focus();
      expect(docState.activeElement).toBe(searchInput);

      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: null,
      });
      const editBtnsSearch = findAllByClass(root, "recent-room-edit-btn");
      expect(editBtnsSearch[0]?.focusCalls).toBe(0);
      expect(docState.activeElement).toBe(searchInput);

      // 4. Edited row absent from filteredRooms on editingCode -> null does not throw or steal focus
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      expect(() => {
        view.render({
          disabled: false,
          totalCount: 3,
          filteredRooms: [r2, r3],
          searchQuery: "BBBB",
          editingCode: null,
        });
      }).not.toThrow();
      expect(findAllByClass(root, "recent-room-edit-btn").every((b) => b.focusCalls === 0)).toBe(true);
    });
  });

  it("preserves unsaved rename draft, focus, and caret across simulated cross-tab updates in RecentRoomsView", () => {
    withFakeRecentRoomsDom(({ root, view, docState, findRenameInput }) => {
      const t0 = 1_700_000_000_000;
      const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "Saved" };
      const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [] };
      const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [] };

      // Start inline rename on AAAA2345 (2 rooms -> "few" mode)
      view.render({
        disabled: false,
        totalCount: 2,
        filteredRooms: [r1, r2],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input1 = findRenameInput(root);
      expect(input1).not.toBeNull();
      expect(input1?.focusCalls).toBe(1);
      expect(input1?.selectCalls).toBe(1);

      // User edits draft and places caret at index 4
      if (input1) {
        input1.value = "Draft Name";
        input1.selectionStart = 4;
        input1.selectionEnd = 4;
      }

      // Simulated cross-tab storage update adds a 3rd room ("few" -> "many" mode transition) while editingCode stays active
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [{ ...r1, label: "OtherTab" }, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input2 = findRenameInput(root);
      expect(input2).not.toBeNull();
      expect(input2).not.toBe(input1);
      expect(input2?.value).toBe("Draft Name");
      expect(docState.activeElement).toBe(input2);
      expect(input2?.selectionRestores).toEqual([[4, 4]]);

      // Simulated external deletion clears editingCode -> rename input removed and draft state cleared
      view.render({
        disabled: false,
        totalCount: 2,
        filteredRooms: [r2, r3],
        searchQuery: "",
        editingCode: null,
      });
      expect(findRenameInput(root)).toBeNull();
    });
  });

  it("preserves unsaved rename draft and keeps focus on #recent-rooms-search when filter hides and unhides the edited row", () => {
    withFakeRecentRoomsDom(({ root, view, docState, findRenameInput, findById }) => {
      const t0 = 1_700_000_000_000;
      const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "OldLabel" };
      const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [] };
      const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [] };

      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input1 = findRenameInput(root);
      expect(input1).not.toBeNull();
      if (input1) {
        input1.value = "UnsavedDraft";
        input1.selectionStart = 2;
        input1.selectionEnd = 7;
      }

      const searchInput = findById(root, "recent-rooms-search");
      expect(searchInput).not.toBeNull();
      searchInput?.focus();
      expect(docState.activeElement).toBe(searchInput);

      // User filters out AAAA2345 while keeping focus in #recent-rooms-search
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r2],
        searchQuery: "BBBB",
        editingCode: "AAAA2345",
      });
      expect(findRenameInput(root)).toBeNull();
      expect(docState.activeElement).toBe(searchInput);

      // User clears filter -> AAAA2345 reappears with draft and selection intact, without stealing focus
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input2 = findRenameInput(root);
      expect(input2).not.toBeNull();
      expect(input2?.value).toBe("UnsavedDraft");
      expect(input2?.selectionRestores).toEqual([[2, 7]]);
      expect(input2?.focusCalls).toBe(0);
      expect(input2?.selectCalls).toBe(0);
      expect(docState.activeElement).toBe(searchInput);
    });
  });

  it("preserves unsaved rename draft when cross-tab metadata hides edited row under active searchQuery and does not steal focus when cleared", () => {
    withFakeRecentRoomsDom(({ root, view, docState, findRenameInput, findById }) => {
      const t0 = 1_700_000_000_000;
      const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "MatchLabel" };
      const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [] };
      const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [] };

      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1],
        searchQuery: "Match",
        editingCode: "AAAA2345",
      });
      const input1 = findRenameInput(root);
      expect(input1).not.toBeNull();
      expect(docState.activeElement).toBe(input1);
      if (input1) input1.value = "MyLocalRename";

      // Cross-tab metadata update changes label to "OtherLabel", hiding row under searchQuery="Match"
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [],
        searchQuery: "Match",
        editingCode: "AAAA2345",
      });
      expect(findRenameInput(root)).toBeNull();

      // User focuses #recent-rooms-search to clear the filter
      const searchInput = findById(root, "recent-rooms-search");
      expect(searchInput).not.toBeNull();
      searchInput?.focus();
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [{ ...r1, label: "OtherLabel" }, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input2 = findRenameInput(root);
      expect(input2).not.toBeNull();
      expect(input2?.value).toBe("MyLocalRename");
      expect(input2?.focusCalls).toBe(0);
      expect(docState.activeElement).toBe(searchInput);
    });
  });

  it("clears retained hidden rename draft on external deletion or switching editingCode", () => {
    withFakeRecentRoomsDom(({ root, view, findRenameInput, findById }) => {
      const t0 = 1_700_000_000_000;
      const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "Alpha" };
      const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [], label: "Beta" };
      const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [], label: "Gamma" };

      // Case 1: external deletion (editingCode: null) while hidden clears draft
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const input1 = findRenameInput(root);
      if (input1) input1.value = "StaleDraft";
      findById(root, "recent-rooms-search")?.focus();
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r2],
        searchQuery: "BBBB",
        editingCode: "AAAA2345",
      });
      view.render({
        disabled: false,
        totalCount: 2,
        filteredRooms: [r2, r3],
        searchQuery: "",
        editingCode: null,
      });
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [{ ...r1, label: "FreshAlpha" }, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const afterDeleteInput = findRenameInput(root);
      expect(afterDeleteInput?.value).toBe("FreshAlpha");
      expect(afterDeleteInput?.focusCalls).toBe(1);
      expect(afterDeleteInput?.selectCalls).toBe(1);

      // Case 2: switching editingCode while hidden discards previous room's retained draft
      if (afterDeleteInput) afterDeleteInput.value = "DraftA";
      findById(root, "recent-rooms-search")?.focus();
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r3],
        searchQuery: "CCCC",
        editingCode: "AAAA2345",
      });
      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r3],
        searchQuery: "CCCC",
        editingCode: "CCCC2345",
      });
      const inputC = findRenameInput(root);
      expect(inputC?.value).toBe("Gamma");
      expect(inputC?.focusCalls).toBe(1);
      expect(inputC?.selectCalls).toBe(1);

      view.render({
        disabled: false,
        totalCount: 3,
        filteredRooms: [r1, r2, r3],
        searchQuery: "",
        editingCode: "AAAA2345",
      });
      const freshA = findRenameInput(root);
      expect(freshA?.value).toBe("Alpha");
    });
  });

  it("does not throw on render when minimal Fake DOM input lacks select() and setSelectionRange()", () => {
    withFakeRecentRoomsDom(
      ({ root, view, findRenameInput }) => {
        const t0 = 1_700_000_000_000;
        const r1 = { code: "AAAA2345", role: "host" as const, lastJoinedAt: t0, peerNames: [], label: "One" };
        const r2 = { code: "BBBB2345", role: "guest" as const, lastJoinedAt: t0 - 1000, peerNames: [] };
        const r3 = { code: "CCCC2345", role: "guest" as const, lastJoinedAt: t0 - 2000, peerNames: [] };

        expect(() => {
          view.render({
            disabled: false,
            totalCount: 2,
            filteredRooms: [r1, r2],
            searchQuery: "",
            editingCode: "AAAA2345",
          });
        }).not.toThrow();

        const input1 = findRenameInput(root);
        expect(input1).not.toBeNull();
        if (input1) input1.value = "MinimalDraft";

        expect(() => {
          view.render({
            disabled: false,
            totalCount: 3,
            filteredRooms: [r1, r2, r3],
            searchQuery: "",
            editingCode: "AAAA2345",
          });
        }).not.toThrow();

        const input2 = findRenameInput(root);
        expect(input2?.value).toBe("MinimalDraft");
      },
      { minimalInput: true },
    );
  });

  it("reconciles mesh links on in-place resume (sending syncSharing before offers) and reconnects unhealthy links on same-id peer-joined", () => {
    const callOrder: string[] = [];
    const syncSharing = vi.fn((sharing: boolean) => callOrder.push(`syncSharing:${String(sharing)}`));
    const activeMesh = {
      memberIds: vi.fn(() => ["peer-b"]),
      peers: vi.fn(() => ["peer-b"]),
      addMember: vi.fn((id: string) => callOrder.push(`addMember:${id}`)),
      setMemberSharing: vi.fn((id: string, sharing: boolean) => callOrder.push(`setMemberSharing:${id}:${String(sharing)}`)),
      reconcileAfterResume: vi.fn(() => callOrder.push("reconcileAfterResume")),
      reconnectPeerIfUnhealthy: vi.fn((id: string) => callOrder.push(`reconnectPeerIfUnhealthy:${id}`)),
      allSharingPeersConnected: vi.fn(() => true),
      close: vi.fn(),
    };

    const h = makeWiringHarness({ code: "RSMN2345" });
    h.session.selfId = "self-1";
    const cap = { stream: {} as MediaStream, video: {} as MediaStreamTrack, audio: null };
    const ctx: RoomWiringContext = {
      controllers: {
        session: h.session,
        recentRooms: h.recentRooms,
        invite: new InviteController({ onChange: vi.fn() }),
        tileCtrl: new TileController(),
        popovers: new PopoverToastController({ onJoinChipChange: vi.fn() }),
      },
      views: {
        ui: {
          roomInput: { value: "RSMN2345" },
          nameInput: { value: "Alice" },
          roomNameInput: { value: "Alice" },
        } as unknown as UiElements,
        tileView: {
          videoPeerIds: () => [],
          getVideo: () => undefined,
          removeTile: vi.fn(),
          updateTileLabel: vi.fn(),
          renderSelfPreview: vi.fn(),
        } as unknown as TileView,
        health: { start: vi.fn(), clearAll: vi.fn() } as unknown as RoomWiringContext["views"]["health"],
        chat: {
          onMessage: vi.fn(),
          onRateLimited: vi.fn(),
          syncReady: vi.fn(),
          onFreshWelcome: vi.fn(),
        },
      },
      state: {
        peerLeftTimers: new Map(),
        getClient: () =>
          ({ isReady: true, isFatal: false, syncSharing, sendLiveSignal: vi.fn() }) as unknown as ReturnType<
            RoomWiringContext["state"]["getClient"]
          >,
        getMesh: () => activeMesh as unknown as ReturnType<RoomWiringContext["state"]["getMesh"]>,
        setMesh: vi.fn(),
        getCapture: () => cap,
        isFocusedAndVisible: () => true,
      },
      actions: {
        setStatus: vi.fn(),
        setLobbyError: vi.fn(),
        showTransientRoomNotice: vi.fn(),
        scrubRoomUrl: vi.fn(),
        teardownPeer: vi.fn(),
        renderInviteMenu: vi.fn(),
        renderRoster: vi.fn(),
        renderJoinChip: vi.fn(),
        syncViewState: vi.fn(),
        stopSharing: vi.fn().mockResolvedValue(undefined),
        leaveRoom: vi.fn(),
      },
    };
    const handlers = buildSignalingHandlers(ctx, "RSMN2345", h.session.joinGeneration, () => undefined);

    // 1. In-place resume (same selfId): syncSharing(true) runs first, existing peers reconcile BEFORE newly joined peers are added (no double-PC churn)
    handlers.onWelcome(
      "self-1",
      [
        { id: "self-1", name: "Alice", sharing: true },
        { id: "peer-b", name: "Bob", sharing: true },
        { id: "peer-c", name: "Carol", sharing: false },
      ],
      { host: true, locked: false },
    );
    expect(callOrder).toEqual([
      "syncSharing:true",
      "setMemberSharing:peer-b:true",
      "reconcileAfterResume",
      "addMember:peer-c",
    ]);

    // 2. peer-joined with replaces === peer.id invokes reconnectPeerIfUnhealthy
    callOrder.length = 0;
    handlers.onPeerJoined({ id: "peer-b", name: "Bob", sharing: true }, "peer-b");
    expect(activeMesh.reconnectPeerIfUnhealthy).toHaveBeenCalledWith("peer-b");

    // 3. peer-joined without same-id replaces does NOT call reconnectPeerIfUnhealthy
    activeMesh.reconnectPeerIfUnhealthy.mockClear();
    handlers.onPeerJoined({ id: "peer-b", name: "Bob", sharing: true }, undefined);
    expect(activeMesh.reconnectPeerIfUnhealthy).not.toHaveBeenCalled();
  });

  it("handles viewer recovery cooldown retries, multi-sharer budget resets, preserveSessionUi pruning, clock skew, and onDispose cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    class MinimalPc {
      static instances: MinimalPc[] = [];
      connectionState: RTCPeerConnectionState = "new";
      signalingState: RTCSignalingState = "stable";
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      onconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;
      onnegotiationneeded: (() => void) | null = null;
      constructor() { MinimalPc.instances.push(this); }
      async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
        this.remoteDescription = desc;
        if (desc.type === "offer") this.signalingState = "have-remote-offer";
      }
      async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: "answer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n" }; }
      async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
        this.localDescription = desc;
        if (desc.type === "answer") this.signalingState = "stable";
      }
      async addIceCandidate(): Promise<void> {}
      close(): void { this.connectionState = "closed"; this.signalingState = "closed"; }
    }
    vi.stubGlobal("RTCPeerConnection", MinimalPc);
    try {
      const h = makeWiringHarness({ code: "RCVR2345" });
      let currentMesh: ReturnType<RoomWiringContext["state"]["getMesh"]> = null;
      const tileCtrl = new TileController();
      const popovers = new PopoverToastController({ onJoinChipChange: vi.fn() });
      const onFreshWelcomeChat = vi.fn();
      let allowReconnectFresh = true;
      const reconnectFresh = vi.fn(() => allowReconnectFresh);
      const clientStub = {
        isReady: true,
        isFatal: false,
        syncSharing: vi.fn(),
        sendLiveSignal: vi.fn(),
        reconnectFresh,
      };
      const ctx: RoomWiringContext = {
        controllers: {
          session: h.session,
          recentRooms: h.recentRooms,
          invite: new InviteController({ onChange: vi.fn() }),
          tileCtrl,
          popovers,
        },
        views: {
          ui: { roomInput: { value: "" }, nameInput: { value: "Viewer" }, roomNameInput: { value: "Viewer" } } as unknown as UiElements,
          tileView: {
            videoPeerIds: () => [],
            getVideo: () => undefined,
            removeTile: vi.fn(),
            updateTileLabel: vi.fn(),
            renderSelfPreview: vi.fn(),
          } as unknown as TileView,
          health: { start: vi.fn(), clearAll: vi.fn() } as unknown as RoomWiringContext["views"]["health"],
          chat: { onMessage: vi.fn(), onRateLimited: vi.fn(), syncReady: vi.fn(), onFreshWelcome: onFreshWelcomeChat },
        },
        state: {
          peerLeftTimers: new Map(),
          getClient: () => clientStub as unknown as ReturnType<RoomWiringContext["state"]["getClient"]>,
          getMesh: () => currentMesh,
          setMesh: (m) => { currentMesh = m; },
          getCapture: () => null,
          isFocusedAndVisible: () => true,
        },
        actions: {
          setStatus: vi.fn(),
          setLobbyError: vi.fn(),
          showTransientRoomNotice: vi.fn(),
          scrubRoomUrl: vi.fn(),
          teardownPeer: vi.fn((peerId: string) => {
            currentMesh?.removeMember(peerId);
            h.session.members.delete(peerId);
          }),
          renderInviteMenu: vi.fn(),
          renderRoster: vi.fn(),
          renderJoinChip: vi.fn(),
          syncViewState: vi.fn(),
          stopSharing: vi.fn().mockResolvedValue(undefined),
          leaveRoom: vi.fn(),
        },
      };
      const handlers = buildSignalingHandlers(ctx, "RCVR2345", h.session.joinGeneration, () => undefined);

      // Initial fresh welcome with Sharer A and departing Peer Z
      handlers.onWelcome(
        "v-1",
        [
          { id: "v-1", name: "Viewer", sharing: false },
          { id: "sharer-a", name: "Alice", sharing: true },
          { id: "peer-z", name: "Zoe", sharing: false },
        ],
        { host: false, locked: false },
      );
      expect(onFreshWelcomeChat).toHaveBeenCalledTimes(1);
      tileCtrl.setVolumeFromSlider("sharer-a", 140);
      tileCtrl.setVolumeFromSlider("peer-z", 50);
      popovers.enqueueArrivalUnchecked({ id: "sharer-a", name: "Alice" });
      popovers.enqueueArrivalUnchecked({ id: "peer-z", name: "Zoe" });

      // 1. reconnectFresh() returning false must NOT burn retry budget or arm cooldown
      allowReconnectFresh = false;
      await currentMesh!.handleSignal("sharer-a", { k: "offer", sdp: "v=0\r\no=- 11 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" });
      const pc1 = MinimalPc.instances.at(-1)!;
      pc1.connectionState = "failed";
      pc1.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(reconnectFresh).toHaveBeenCalledTimes(1);

      // Re-enabling reconnectFresh succeeds immediately (no 15s cooldown burned!)
      allowReconnectFresh = true;
      currentMesh!.reconcileAfterResume();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(reconnectFresh).toHaveBeenCalledTimes(2);

      // 2. Recovery fresh welcome preserves chat + sharer-a listening/unread while pruning departed peer-z
      handlers.onWelcome(
        "v-2",
        [
          { id: "v-2", name: "Viewer", sharing: false },
          { id: "sharer-a", name: "Alice", sharing: true },
          { id: "sharer-b", name: "Bob", sharing: true },
        ],
        { host: false, locked: false },
      );
      expect(onFreshWelcomeChat).toHaveBeenCalledTimes(1);
      expect(tileCtrl.listeningFor("sharer-a").volume).toBeCloseTo(1.4);
      expect(tileCtrl.listeningFor("peer-z").volume).toBe(1);
      expect(popovers.unreadPeerIds.has("sharer-a")).toBe(true);
      expect(popovers.unreadPeerIds.has("peer-z")).toBe(false);

      // 3. Second failure inside 15s cooldown schedules viewerRecoveryTimer (fires at remaining cooldown);
      //    sharer-a connecting while sharer-b is still missing does NOT reset retry budget
      await currentMesh!.handleSignal("sharer-a", { k: "offer", sdp: "v=0\r\no=- 12 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" });
      const pcA2 = MinimalPc.instances.at(-1)!;
      pcA2.connectionState = "connected";
      pcA2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(5_500); // sharer-b missing-viewer timer fires inside 15s cooldown
      expect(reconnectFresh).toHaveBeenCalledTimes(2); // deferred by cooldown timer
      await vi.advanceTimersByTimeAsync(9_500); // cooldown expires -> 2nd recovery attempt fires
      expect(reconnectFresh).toHaveBeenCalledTimes(3);

      // 4. onStatus("closed") clears viewerRecoveryPending so subsequent normal welcome resets chat cleanly
      handlers.onStatus("closed");
      handlers.onWelcome(
        "v-3",
        [
          { id: "v-3", name: "Viewer", sharing: false },
          { id: "sharer-a", name: "Alice", sharing: true },
          { id: "sharer-b", name: "Bob", sharing: true },
        ],
        { host: false, locked: false },
      );
      expect(onFreshWelcomeChat).toHaveBeenCalledTimes(2);

      // Budget is now exhausted (2 attempts). Connect sharer-a, then replace broken sharer-b as non-sharing -> resets budget!
      await currentMesh!.handleSignal("sharer-a", { k: "offer", sdp: "v=0\r\no=- 13 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n" });
      const pcA3 = MinimalPc.instances.at(-1)!;
      pcA3.connectionState = "connected";
      pcA3.onconnectionstatechange?.();
      handlers.onPeerJoined({ id: "sharer-b2", name: "Bob", sharing: false }, "sharer-b");

      // Backward clock skew guard: moving system time backward still allows immediate recovery after budget reset
      vi.setSystemTime(new Date("2026-06-01T11:00:00Z"));
      pcA3.connectionState = "failed";
      pcA3.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(reconnectFresh).toHaveBeenCalledTimes(4);

      // 5. Arm cooldown retry timer and verify handlers.onDispose() clears it cleanly (zero dangling timers)
      currentMesh!.reconcileAfterResume();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      currentMesh!.close();
      handlers.onDispose?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("preserves viewer pause across transient stream drops and preserveSessionUi recovery while clearing non-paused viewing and stopped sharers", async () => {
    const h = makeWiringHarness({ code: "PAUS2345" });
    const sentSignals: Array<{ to: string; data: unknown }> = [];

    class FakePc {
      static instances: FakePc[] = [];
      connectionState = "connected";
      signalingState = "stable";
      localDescription: { sdp: string } | null = null;
      remoteDescription: { sdp: string } | null = null;
      onnegotiationneeded: (() => void) | null = null;
      onicecandidate: ((e: { candidate: null }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      ontrack: ((e: { track: { kind: string; addEventListener: () => void }; receiver: object; streams: object[] }) => void) | null = null;
      ondatachannel: ((e: { channel: unknown }) => void) | null = null;
      constructor() { FakePc.instances.push(this); }
      async setRemoteDescription(d: { sdp: string }): Promise<void> { this.remoteDescription = d; }
      async createAnswer(): Promise<{ type: string; sdp: string }> { return { type: "answer", sdp: "v=0\r\nm=video 9\r\n" }; }
      async setLocalDescription(d: { sdp: string }): Promise<void> { this.localDescription = d; }
      close(): void { this.signalingState = "closed"; this.connectionState = "closed"; }
    }
    vi.stubGlobal("RTCPeerConnection", FakePc);
    try {
      let currentMesh: ReturnType<RoomWiringContext["state"]["getMesh"]> = null;
      const tileCtrl = new TileController();
      const popovers = new PopoverToastController({ onJoinChipChange: vi.fn() });
      const mountedVideos = new Map<string, { srcObject: unknown }>();
      const applyViewing = vi.fn();
      const removeTile = vi.fn((peerId: string, opts?: { preservePaused?: boolean }) => {
        mountedVideos.delete(peerId);
        if (opts?.preservePaused !== true) tileCtrl.setPaused(peerId, false);
      });
      const clientStub = {
        isReady: true,
        isFatal: false,
        syncSharing: vi.fn(),
        sendLiveSignal: (to: string, data: unknown) => sentSignals.push({ to, data }),
        reconnectFresh: vi.fn(() => true),
      };
      const ctx: RoomWiringContext = {
        controllers: { session: h.session, recentRooms: h.recentRooms, invite: new InviteController({ onChange: vi.fn() }), tileCtrl, popovers },
        views: {
          ui: { roomInput: { value: "" }, nameInput: { value: "Bob" }, roomNameInput: { value: "Bob" } } as unknown as UiElements,
          tileView: {
            videoPeerIds: () => [...mountedVideos.keys()],
            getVideo: (id: string) => mountedVideos.get(id),
            tileFor: (id: string) => {
              let v = mountedVideos.get(id);
              if (!v) { v = { srcObject: null }; mountedVideos.set(id, v); }
              return v;
            },
            applyAudio: vi.fn(),
            startPlayback: vi.fn(),
            applyViewing,
            removeTile,
            updateTileLabel: vi.fn(),
            renderSelfPreview: vi.fn(),
          } as unknown as TileView,
          health: { start: vi.fn(), clearAll: vi.fn() } as unknown as RoomWiringContext["views"]["health"],
          chat: { onMessage: vi.fn(), onRateLimited: vi.fn(), syncReady: vi.fn(), onFreshWelcome: vi.fn() },
        },
        state: {
          peerLeftTimers: new Map(),
          getClient: () => clientStub as unknown as ReturnType<RoomWiringContext["state"]["getClient"]>,
          getMesh: () => currentMesh,
          setMesh: (m) => { currentMesh = m; },
          getCapture: () => null,
          isFocusedAndVisible: () => true,
        },
        actions: {
          setStatus: vi.fn(),
          setLobbyError: vi.fn(),
          showTransientRoomNotice: vi.fn(),
          scrubRoomUrl: vi.fn(),
          teardownPeer: vi.fn((peerId: string) => { currentMesh?.removeMember(peerId); h.session.members.delete(peerId); }),
          renderInviteMenu: vi.fn(),
          renderRoster: vi.fn(),
          renderJoinChip: vi.fn(),
          syncViewState: vi.fn(),
          stopSharing: vi.fn().mockResolvedValue(undefined),
          leaveRoom: vi.fn(),
        },
      };

      const handlers = buildSignalingHandlers(ctx, "PAUS2345", h.session.joinGeneration, () => undefined);
      handlers.onWelcome(
        "bob-1",
        [
          { id: "bob-1", name: "Bob", sharing: false },
          { id: "alice", name: "Alice", sharing: true },
          { id: "carol", name: "Carol", sharing: true },
        ],
        { host: false, locked: false },
      );

      // Connect Alice (manually paused) and Carol (offscreen only, not paused)
      await currentMesh!.handleSignal("alice", { k: "offer", sdp: "v=0\r\no=- 101 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcAlice1 = FakePc.instances.at(-1)!;
      pcAlice1.ontrack?.({ track: { kind: "video", addEventListener: () => {} }, receiver: {}, streams: [{ addEventListener: vi.fn() }] });
      expect(applyViewing).toHaveBeenCalledWith("alice");
      tileCtrl.setPaused("alice", true);
      currentMesh!.setViewing("alice", false);

      await currentMesh!.handleSignal("carol", { k: "offer", sdp: "v=0\r\no=- 201 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcCarol1 = FakePc.instances.at(-1)!;
      pcCarol1.ontrack?.({ track: { kind: "video", addEventListener: () => {} }, receiver: {}, streams: [{ addEventListener: vi.fn() }] });
      currentMesh!.setViewing("carol", false); // offscreen only (not manually paused)

      const makeDc = () => {
        const dc = {
          label: "control", readyState: "open", sent: [] as string[],
          onopen: null as (() => void) | null, onclose: null as (() => void) | null,
          onmessage: null as ((e: { data: unknown }) => void) | null,
          send: (d: string) => dc.sent.push(d), close: () => { dc.readyState = "closed"; },
        };
        return dc;
      };
      const dcA1 = makeDc();
      const dcC1 = makeDc();
      pcAlice1.ondatachannel?.({ channel: dcA1 });
      pcCarol1.ondatachannel?.({ channel: dcC1 });
      dcA1.onclose?.();
      dcC1.onclose?.();

      // Alice was paused -> preservePaused=true & desiredViewing retained; Carol was not paused -> preservePaused=false & clearViewing called
      expect(removeTile).toHaveBeenCalledWith("alice", { preservePaused: true });
      expect(removeTile).toHaveBeenCalledWith("carol", { preservePaused: false });
      expect(tileCtrl.isPaused("alice")).toBe(true);
      expect(tileCtrl.isPaused("carol")).toBe(false);

      // Re-offer from both: Alice's new DC immediately flushes want:false; Carol's new DC sends nothing stale
      await currentMesh!.handleSignal("alice", { k: "offer", sdp: "v=0\r\no=- 102 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const dcA2 = makeDc();
      FakePc.instances.at(-1)!.ondatachannel?.({ channel: dcA2 });
      expect(dcA2.sent).toEqual([JSON.stringify({ c: "view", want: false })]);

      await currentMesh!.handleSignal("carol", { k: "offer", sdp: "v=0\r\no=- 202 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const dcC2 = makeDc();
      FakePc.instances.at(-1)!.ondatachannel?.({ channel: dcC2 });
      expect(dcC2.sent).toEqual([]);

      // In-place resume where unmounted paused Alice stopped sharing clears pause
      mountedVideos.delete("alice");
      handlers.onWelcome(
        "bob-1",
        [
          { id: "bob-1", name: "Bob", sharing: false },
          { id: "alice", name: "Alice", sharing: false },
          { id: "carol", name: "Carol", sharing: true },
        ],
        { host: false, locked: false },
      );
      expect(tileCtrl.isPaused("alice")).toBe(false);

      // onPeerJoined with !sharing clears pause even for a peer not yet in activeMesh
      tileCtrl.setPaused("dave", true);
      handlers.onPeerJoined({ id: "dave", name: "Dave", sharing: false });
      expect(tileCtrl.isPaused("dave")).toBe(false);

      // Viewer recovery (preserveSessionUi=true) preserves pause ONLY for still-sharing peers and pre-seeds newMesh
      vi.useFakeTimers();
      try {
        tileCtrl.setPaused("carol", true);
        tileCtrl.setPaused("alice", true); // not sharing -> must be pruned
        const pcC2 = FakePc.instances.at(-1)!;
        pcC2.connectionState = "failed";
        pcC2.onconnectionstatechange?.();
        await vi.advanceTimersByTimeAsync(2_500);
        expect(clientStub.reconnectFresh).toHaveBeenCalledTimes(1);

        handlers.onWelcome(
          "bob-2",
          [
            { id: "bob-2", name: "Bob", sharing: false },
            { id: "alice", name: "Alice", sharing: false },
            { id: "carol", name: "Carol", sharing: true },
          ],
          { host: false, locked: false },
        );
        expect(tileCtrl.isPaused("carol")).toBe(true);
        expect(tileCtrl.isPaused("alice")).toBe(false);

        await currentMesh!.handleSignal("carol", { k: "offer", sdp: "v=0\r\no=- 203 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
        const dcC3 = makeDc();
        FakePc.instances.at(-1)!.ondatachannel?.({ channel: dcC3 });
        expect(dcC3.sent).toEqual([JSON.stringify({ c: "view", want: false })]);
      } finally {
        vi.useRealTimers();
      }
      currentMesh!.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tears down abruptly departing peers cleanly without spurious viewer reconnectFresh, preserves recovery budget, and enforces stale/welcomeSeq/dispose guards", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    class FakeDc {
      label = "control";
      readyState = "open";
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      send(): void {}
      close(): void { this.readyState = "closed"; }
    }
    class FakePc {
      static instances: FakePc[] = [];
      connectionState: RTCPeerConnectionState = "new";
      signalingState: RTCSignalingState = "stable";
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      onnegotiationneeded: (() => void) | null = null;
      onicecandidate: ((e: { candidate: null }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      ontrack: ((e: { track: { kind: string; addEventListener: () => void }; receiver: object; streams: object[] }) => void) | null = null;
      ondatachannel: ((e: { channel: FakeDc }) => void) | null = null;
      constructor() { FakePc.instances.push(this); }
      async setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> { this.remoteDescription = d; }
      async createAnswer(): Promise<RTCSessionDescriptionInit> { return { type: "answer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n" }; }
      async setLocalDescription(d: RTCSessionDescriptionInit): Promise<void> { this.localDescription = d; }
      async addIceCandidate(): Promise<void> {}
      close(): void { this.signalingState = "closed"; this.connectionState = "closed"; }
    }
    vi.stubGlobal("RTCPeerConnection", FakePc);
    try {
      const h = makeWiringHarness({ code: "DPRT2345" });
      let currentMesh: ReturnType<RoomWiringContext["state"]["getMesh"]> = null;
      const peerLeftTimers = new Map<string, ReturnType<typeof setTimeout>>();
      const reconnectFresh = vi.fn(() => true);
      const removeTile = vi.fn();
      const tileFor = vi.fn(() => ({ srcObject: null }));
      // Deliberately do NOT delete peerLeftTimers inside teardownPeer to verify room-wiring owns clearing it!
      const teardownPeer = vi.fn((peerId: string) => {
        currentMesh?.removeMember(peerId);
        h.session.members.delete(peerId);
      });
      const clientStub = { isReady: true, isFatal: false, syncSharing: vi.fn(), sendLiveSignal: vi.fn(), reconnectFresh };
      const ctx: RoomWiringContext = {
        controllers: {
          session: h.session,
          recentRooms: h.recentRooms,
          invite: new InviteController({ onChange: vi.fn() }),
          tileCtrl: new TileController(),
          popovers: new PopoverToastController({ onJoinChipChange: vi.fn() }),
        },
        views: {
          ui: { roomInput: { value: "" }, nameInput: { value: "Carol" }, roomNameInput: { value: "Carol" } } as unknown as UiElements,
          tileView: {
            videoPeerIds: () => [],
            getVideo: () => undefined,
            tileFor,
            applyAudio: vi.fn(),
            startPlayback: vi.fn(),
            applyViewing: vi.fn(),
            removeTile,
            updateTileLabel: vi.fn(),
            renderSelfPreview: vi.fn(),
          } as unknown as TileView,
          health: { start: vi.fn(), clearAll: vi.fn() } as unknown as RoomWiringContext["views"]["health"],
          chat: { onMessage: vi.fn(), onRateLimited: vi.fn(), syncReady: vi.fn(), onFreshWelcome: vi.fn() },
        },
        state: {
          peerLeftTimers,
          getClient: () => clientStub as unknown as ReturnType<RoomWiringContext["state"]["getClient"]>,
          getMesh: () => currentMesh,
          setMesh: (m) => { currentMesh = m; },
          getCapture: () => null,
          isFocusedAndVisible: () => true,
        },
        actions: {
          setStatus: vi.fn(),
          setLobbyError: vi.fn(),
          showTransientRoomNotice: vi.fn(),
          scrubRoomUrl: vi.fn(),
          teardownPeer,
          renderInviteMenu: vi.fn(),
          renderRoster: vi.fn(),
          renderJoinChip: vi.fn(),
          syncViewState: vi.fn(),
          stopSharing: vi.fn().mockResolvedValue(undefined),
          leaveRoom: vi.fn(),
        },
      };
      const handlers = buildSignalingHandlers(ctx, "DPRT2345", h.session.joinGeneration, () => undefined);

      // 1. Abrupt sharer exit (peer-left -> DC onclose) tears down Bob immediately with ZERO reconnectFresh and single teardownPeer
      handlers.onWelcome(
        "carol",
        [
          { id: "carol", name: "Carol", sharing: false },
          { id: "alice", name: "Alice", sharing: true },
          { id: "bob", name: "Bob", sharing: true },
        ],
        { host: false, locked: false },
      );
      await currentMesh!.handleSignal("alice", { k: "offer", sdp: "v=0\r\no=- 10 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcAlice = FakePc.instances.at(-1)!;
      pcAlice.connectionState = "connected";
      pcAlice.onconnectionstatechange?.();

      await currentMesh!.handleSignal("bob", { k: "offer", sdp: "v=0\r\no=- 20 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcBob = FakePc.instances.at(-1)!;
      pcBob.connectionState = "connected";
      pcBob.onconnectionstatechange?.();
      const dcBob = new FakeDc();
      pcBob.ondatachannel?.({ channel: dcBob });

      handlers.onPeerLeft("bob", false);
      expect(peerLeftTimers.has("bob")).toBe(true);
      dcBob.onclose?.();
      expect(peerLeftTimers.has("bob")).toBe(false);
      expect(teardownPeer).toHaveBeenCalledTimes(1);
      expect(teardownPeer).toHaveBeenCalledWith("bob");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reconnectFresh).not.toHaveBeenCalled();
      expect(teardownPeer).toHaveBeenCalledTimes(1);

      // 2. Abrupt departure via viewer-stall watchdog while in peerLeftTimers tears down once, zero reconnectFresh
      handlers.onPeerJoined({ id: "bob2", name: "Bob2", sharing: true });
      await currentMesh!.handleSignal("bob2", { k: "offer", sdp: "v=0\r\no=- 21 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcBob2 = FakePc.instances.at(-1)!;
      pcBob2.connectionState = "connecting";
      pcBob2.onconnectionstatechange?.();
      handlers.onPeerJoined({ id: "bob2", name: "Bob2", sharing: true }, "bob2"); // enables allowViewerStall
      handlers.onPeerLeft("bob2", false);
      teardownPeer.mockClear();
      await vi.advanceTimersByTimeAsync(5_500);
      expect(teardownPeer).toHaveBeenCalledTimes(1);
      expect(teardownPeer).toHaveBeenCalledWith("bob2");
      expect(peerLeftTimers.has("bob2")).toBe(false);
      expect(reconnectFresh).not.toHaveBeenCalled();

      // 3. Broken sharer in peerLeftTimers must NOT reset viewerRejoinAttempts=0 (prevents bypassing MAX=2)
      //    AND viewerRecoveryTimer skips departing sharer while still firing onPeerState(id, true) rearm!
      handlers.onPeerJoined({ id: "broken", name: "Broken", sharing: true });
      await currentMesh!.handleSignal("broken", { k: "offer", sdp: "v=0\r\no=- 30 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcBroken1 = FakePc.instances.at(-1)!;
      pcBroken1.connectionState = "failed";
      pcBroken1.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(reconnectFresh).toHaveBeenCalledTimes(1); // Attempt 1

      // Fresh welcome after attempt 1; broken sharer fails inside 15s cooldown -> arms viewerRecoveryTimer
      handlers.onWelcome(
        "carol-2",
        [
          { id: "carol-2", name: "Carol", sharing: false },
          { id: "alice", name: "Alice", sharing: true },
          { id: "broken", name: "Broken", sharing: true },
        ],
        { host: false, locked: false },
      );
      await currentMesh!.handleSignal("alice", { k: "offer", sdp: "v=0\r\no=- 11 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcAlice2 = FakePc.instances.at(-1)!;
      pcAlice2.connectionState = "connected";
      pcAlice2.onconnectionstatechange?.();
      await currentMesh!.handleSignal("broken", { k: "offer", sdp: "v=0\r\no=- 31 2 IN IP4 127.0.0.1\r\ns=-\r\nm=video 9\r\n" });
      const pcBroken2 = FakePc.instances.at(-1)!;
      pcBroken2.connectionState = "connecting";
      pcBroken2.onconnectionstatechange?.();
      // Force viewer-failed to arm 15s cooldown timer, advance 10s, then put broken into peerLeftTimers BEFORE cooldown expires at +15s
      pcBroken2.connectionState = "failed";
      pcBroken2.onconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(2_500);
      await vi.advanceTimersByTimeAsync(8_000);
      pcBroken2.connectionState = "connecting";
      handlers.onPeerLeft("broken", false);
      // Cooldown expires 4.5s later (< 8s grace!) while broken is STILL in peerLeftTimers -> NO spurious reconnectFresh!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(peerLeftTimers.has("broken")).toBe(true);
      expect(reconnectFresh).toHaveBeenCalledTimes(1);

      // onPeerState("broken", true) clears peerLeftTimers and rearms watchdog -> Attempt 2 fires!
      handlers.onPeerState("broken", true);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(reconnectFresh).toHaveBeenCalledTimes(2); // Attempt 2 (budget now exhausted)

      // While broken is in peerLeftTimers, unrelated viewer join must NOT reset viewerRejoinAttempts=0
      handlers.onPeerLeft("broken", false);
      handlers.onPeerJoined({ id: "viewer-x", name: "ViewerX", sharing: false });
      handlers.onPeerJoined({ id: "broken", name: "Broken", sharing: true }, "broken");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(reconnectFresh).toHaveBeenCalledTimes(2);

      // 4. Stale / replaced Mesh callbacks and in-place resume clearViewerRecoveryTimer + onDispose clear peerLeftTimers
      const prevMesh = currentMesh!;
      const pcStale = FakePc.instances.at(-1)!;
      handlers.onPeerLeft("alice", false);
      expect(peerLeftTimers.has("alice")).toBe(true);
      handlers.onDispose?.();
      expect(peerLeftTimers.size).toBe(0);
      teardownPeer.mockClear();
      removeTile.mockClear();
      tileFor.mockClear();
      // Even while state.getMesh() === prevMesh, disposed/stale guard blocks all 4 Mesh callbacks
      pcStale.ontrack?.({ track: { kind: "video", addEventListener: () => {} }, receiver: {}, streams: [{ addEventListener: vi.fn() }] });
      pcStale.connectionState = "failed";
      pcStale.onconnectionstatechange?.();
      expect(tileFor).not.toHaveBeenCalled();
      expect(teardownPeer).not.toHaveBeenCalled();
      prevMesh.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

interface FakeRecentDomEl {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  hidden: boolean;
  checked: boolean;
  disabled: boolean;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  dataset: Record<string, string>;
  children: FakeRecentDomEl[];
  classes: Set<string>;
  focusCalls: number;
  selectCalls: number;
  selectionRestores: Array<[number, number]>;
  classList: {
    add: (name: string) => void;
    toggle: (name: string, force?: boolean) => void;
  };
  append: (...nodes: FakeRecentDomEl[]) => void;
  replaceChildren: (...nodes: FakeRecentDomEl[]) => void;
  setAttribute: (_k: string, _v: string) => void;
  addEventListener: (type: string, fn: (ev: unknown) => void) => void;
  dispatch: (type: string, ev?: unknown) => void;
  focus: () => void;
  select?: () => void;
  setSelectionRange?: (start: number, end: number) => void;
}

function withFakeRecentRoomsDom(
  fn: (ctx: {
    root: FakeRecentDomEl;
    lobbyCard: FakeRecentDomEl;
    view: RecentRoomsView;
    docState: { activeElement: FakeRecentDomEl | null };
    callbacks: {
      onRejoin: ReturnType<typeof vi.fn>;
      onStartRename: ReturnType<typeof vi.fn>;
      onCommitRename: ReturnType<typeof vi.fn>;
      onCancelRename: ReturnType<typeof vi.fn>;
      onRemove: ReturnType<typeof vi.fn>;
      onClearAll: ReturnType<typeof vi.fn>;
      onSetDisabled: ReturnType<typeof vi.fn>;
      onSearchChange: ReturnType<typeof vi.fn>;
    };
    findRenameInput: (root: FakeRecentDomEl) => FakeRecentDomEl | null;
    findById: (root: FakeRecentDomEl, id: string) => FakeRecentDomEl | null;
    findAllByClass: (root: FakeRecentDomEl, cls: string) => FakeRecentDomEl[];
  }) => void,
  options?: { minimalInput?: boolean },
): void {
  const docState: { activeElement: FakeRecentDomEl | null } = { activeElement: null };
  const makeEl = (tag: string): FakeRecentDomEl => {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const node: FakeRecentDomEl = {
      id: "",
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      checked: false,
      disabled: false,
      value: "",
      selectionStart: null,
      selectionEnd: null,
      dataset: {},
      children: [],
      classes,
      focusCalls: 0,
      selectCalls: 0,
      selectionRestores: [],
      classList: {
        add: (name) => {
          classes.add(name);
          node.className = `${node.className} ${name}`.trim();
        },
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
      },
      append: (...nodes) => {
        node.children.push(...nodes);
      },
      replaceChildren: (...nodes) => {
        node.children = [...nodes];
      },
      setAttribute: () => {},
      addEventListener: (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      dispatch: (type, ev) => {
        for (const listener of listeners.get(type) ?? []) listener(ev);
      },
      focus: () => {
        node.focusCalls += 1;
        docState.activeElement = node;
      },
    };
    if (!options?.minimalInput) {
      node.select = () => {
        node.selectCalls += 1;
      };
      node.setSelectionRange = (start, end) => {
        node.selectionStart = start;
        node.selectionEnd = end;
        node.selectionRestores.push([start, end]);
      };
    }
    return node;
  };

  const findRenameInput = (root: FakeRecentDomEl): FakeRecentDomEl | null => {
    for (const child of root.children) {
      if (child.tagName === "INPUT" && child.className.includes("recent-room-rename-input")) return child;
      const nested = findRenameInput(child);
      if (nested) return nested;
    }
    return null;
  };

  const findById = (root: FakeRecentDomEl, id: string): FakeRecentDomEl | null => {
    for (const child of root.children) {
      if (child.id === id) return child;
      const nested = findById(child, id);
      if (nested) return nested;
    }
    return null;
  };

  const findAllByClass = (root: FakeRecentDomEl, cls: string): FakeRecentDomEl[] => {
    const out: FakeRecentDomEl[] = [];
    for (const child of root.children) {
      if (child.className.split(/\s+/).includes(cls)) out.push(child);
      out.push(...findAllByClass(child, cls));
    }
    return out;
  };

  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    get activeElement() {
      return docState.activeElement;
    },
    createElement: (tag: string) => makeEl(tag),
  };

  try {
    const lobbyCard = makeEl("div");
    const root = makeEl("div");
    const callbacks = {
      onRejoin: vi.fn(),
      onStartRename: vi.fn(),
      onCommitRename: vi.fn(),
      onCancelRename: vi.fn(),
      onRemove: vi.fn(),
      onClearAll: vi.fn(),
      onSetDisabled: vi.fn(),
      onSearchChange: vi.fn(),
    };
    const view = new RecentRoomsView(
      lobbyCard as unknown as HTMLElement,
      root as unknown as HTMLElement,
      callbacks,
    );
    fn({ root, lobbyCard, view, docState, callbacks, findRenameInput, findById, findAllByClass });
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
}
