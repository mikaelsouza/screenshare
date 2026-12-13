import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  baseUrl,
  INSTRUMENT,
  launchBrowser,
  startServer,
  stopServer,
  waitFor,
  type ServerHandle,
} from "./helpers.ts";

/**
 * The paths p2p.test.ts does not walk: a password-protected room made with Create,
 * joining after sharing has started, stopping and sharing again, two people sharing
 * at once, the host refreshing, and removal and locking.
 */
const PORT = 8891;
const BASE_URL = baseUrl(PORT);

let server: ServerHandle | undefined;
let browser: Browser | undefined;
let host: Page;
let late: Page;
let other: Page;
const contexts: BrowserContext[] = [];

const status = async (page: Page): Promise<string> => (await page.textContent("#status")) ?? "";

/** Frames decoded so far across every inbound video stream on the page. */
const decodedFrames = async (): Promise<number> => {
  let total = 0;
  for (const pc of window.__pcs) {
    if (pc.connectionState === "closed") continue;
    const report = await pc.getStats();
    report.forEach((statEntry: unknown) => {
      const rec = statEntry as { type?: string; kind?: string; framesDecoded?: number };
      if (rec.type === "inbound-rtp" && rec.kind === "video") total += rec.framesDecoded ?? 0;
    });
  }
  return total;
};

/** Wait until the page's decoded frame count grows past `from`: video is flowing now. */
async function framesGrow(page: Page, label: string, from: number | null = null): Promise<number> {
  const start = from ?? (await page.evaluate(decodedFrames));
  await waitFor(page, decodedFrames, { label: `${label}: any decoded frames`, timeout: 45_000, interval: 1000 });
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const now = await page.evaluate(decodedFrames);
    if (now > start + 10) return now;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${label}: decoded frames stuck at ${start}`);
}

async function newPage(name: string): Promise<Page> {
  if (!browser) throw new Error("Browser not initialized");
  const ctx = await browser.newContext();
  await ctx.addInitScript(INSTRUMENT);
  contexts.push(ctx);
  const page = await ctx.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error(`[${name}]`, msg.text());
  });
  await page.goto(BASE_URL);
  await page.fill("#display-name", name);
  return page;
}

async function joinWith(page: Page, code: string): Promise<void> {
  await page.fill("#room-code", code);
  await page.click("#join");
}

async function openRoster(page: Page): Promise<void> {
  const hidden = await page.evaluate(() => document.getElementById("roster")?.hidden ?? true);
  if (hidden) await page.click("#roster-btn");
}

async function openInvite(page: Page): Promise<void> {
  const hidden = await page.evaluate(() => document.getElementById("invite-menu")?.hidden ?? true);
  if (hidden) await page.click("#invite-btn");
}

async function readHostInvite(page: Page): Promise<string> {
  await openInvite(page);
  if ((await page.textContent("#invite-show-btn")) === "Show") {
    await page.click("#invite-show-btn");
  }
  const value = ((await page.textContent("#invite-code-value")) ?? "").trim();
  await page.click("#invite-btn");
  return value;
}

const inRoom = (): boolean => Boolean(document.getElementById("status")?.textContent?.includes("In room"));

await describe("edge cases in a real browser", { concurrency: 1 }, async () => {
  let code = "";
  let inviteCode = "";

  before(async () => {
    server = await startServer(PORT);
    browser = await launchBrowser();
    host = await newPage("host");
    late = await newPage("late");
    other = await newPage("other");
  });

  afterEach(async (testCtx) => {
    // On failure, show what each page was saying: the status line is the app's own account.
    if (process.env["E2E_DEBUG"]) {
      const pages: Array<[string, Page]> = [
        ["host", host],
        ["late", late],
        ["other", other],
      ];
      for (const [peerName, peerPage] of pages) {
        const st = await peerPage.textContent("#status").catch(() => "?");
        const err = await peerPage.textContent("#lobby-error").catch(() => "?");
        const roster = await peerPage.textContent("#roster").catch(() => "?");
        console.log(
          `# ${testCtx.name} :: ${peerName}: status=${JSON.stringify(st)} err=${JSON.stringify(err)} roster=${JSON.stringify(roster)}`,
        );
      }
    }
  });

  after(async () => {
    await browser?.close();
    await stopServer(server);
  });

  await it("creates a room with Create and displays the invite menu", async () => {
    await host.click("#create");
    await waitFor(host, inRoom, { label: "host in the new room" });
    assert.equal(await host.evaluate(() => window.location.hash), "", "URL hash must stay empty after Create");
    assert.equal(await host.inputValue("#room-code"), "", "#room-code input should clear on join");

    // 1-click Copy invite link in the split button: menu stays closed, 0px horizontal shift.
    await host.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
    const beforeCopyWidth = await host.evaluate(
      () => document.getElementById("invite-copy-link")?.getBoundingClientRect().width ?? 0,
    );
    assert.ok(beforeCopyWidth > 0, "#invite-copy-link should have non-zero width");
    assert.equal(
      await host.evaluate(() => document.getElementById("invite-menu")?.hidden),
      true,
      "#invite-menu should start hidden",
    );
    await host.click("#invite-copy-link");
    await waitFor(
      host,
      () =>
        document.getElementById("invite-link-feedback")?.textContent === "Copied!" &&
        Boolean(document.getElementById("invite-copy-link")?.classList.contains("invite-feedback-ok")),
      { label: "#invite-copy-link shows Copied! feedback" },
    );
    const afterCopy = await host.evaluate(() => ({
      menuHidden: document.getElementById("invite-menu")?.hidden ?? false,
      afterWidth: document.getElementById("invite-copy-link")?.getBoundingClientRect().width ?? 0,
    }));
    assert.equal(afterCopy.menuHidden, true, "#invite-menu must remain hidden after 1-click copy");
    assert.ok(
      Math.abs(afterCopy.afterWidth - beforeCopyWidth) < 0.5,
      `#invite-copy-link width shifted during Copied! flash: ${String(beforeCopyWidth)} -> ${String(afterCopy.afterWidth)}`,
    );

    // Clipboard failure on #invite-copy-link must auto-open #invite-menu so Show is immediately visible.
    try {
      await host.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("clipboard denied")) },
        });
        Object.defineProperty(document, "execCommand", {
          configurable: true,
          value: () => false,
        });
      });
      await host.click("#invite-copy-link");
      await waitFor(host, () => document.getElementById("invite-menu")?.hidden === false, {
        label: "#invite-menu auto-opens on clipboard failure",
      });
      assert.equal(await host.isVisible("#invite-show-btn"), true, "#invite-show-btn must be visible on copy failure");
      await host.click("#invite-btn"); // close popover before continuing
    } finally {
      await host.evaluate(() => {
        Reflect.deleteProperty(navigator, "clipboard");
        Reflect.deleteProperty(document, "execCommand");
      });
    }

    await openInvite(host);
    const masked = ((await host.textContent("#invite-code-value")) ?? "").trim();
    assert.match(masked, /^[A-Z2-9]{8}-\u2022{16}$/, "invite code must be masked by default");
    assert.equal(await host.isVisible("#invite-rotate-btn"), true, "host should see Rotate button");
    await host.click("#invite-show-btn");
    inviteCode = ((await host.textContent("#invite-code-value")) ?? "").trim();
    assert.match(inviteCode, /^[A-Z2-9]{8}-[A-Z2-9]{16}$/);
    code = inviteCode.slice(0, 8);
    await host.click("#invite-btn"); // close popover

    await openRoster(host);
    assert.equal(await host.isVisible("#lock-btn"), true, "the creator should be host");
    await host.click("#roster-btn"); // close so incoming join lights unread dot
  });

  await it("shows inline lobby errors for invalid/wrong invites, lets valid invite in, and lights join awareness", async () => {
    await joinWith(other, "BAD");
    await waitFor(
      other,
      () => {
        const el = document.getElementById("lobby-error");
        return Boolean(el && !el.hidden && /invalid/i.test(el.textContent ?? ""));
      },
      { label: "invalid invite error in #lobby-error" },
    );
    await joinWith(other, code);
    await waitFor(
      other,
      () => {
        const el = document.getElementById("lobby-error");
        return Boolean(el && !el.hidden && /CODE-SECRET/i.test(el.textContent ?? ""));
      },
      { label: "missing secret error in #lobby-error" },
    );
    await joinWith(other, `${code}-23456789ABCDEFGH`);
    await waitFor(
      other,
      () => {
        const el = document.getElementById("lobby-error");
        return Boolean(el && !el.hidden && /Invalid or expired room invite/i.test(el.textContent ?? ""));
      },
      { label: "wrong secret error in #lobby-error" },
    );
    assert.equal(await other.evaluate(() => window.__pcs.length), 0);

    // Joining with the full CODE-SECRET invite succeeds and clears both #lobby-error and #status.
    await host.bringToFront();
    await joinWith(other, inviteCode);
    await waitFor(other, inRoom, { label: "other in the room with the valid invite" });
    assert.equal(await other.evaluate(() => Boolean(document.getElementById("status")?.hidden)), true);
    assert.equal(await other.evaluate(() => Boolean(document.getElementById("lobby-error")?.hidden)), true);

    await waitFor(
      host,
      () => !document.getElementById("roster-unread-dot")?.hidden && !document.getElementById("join-chip")?.hidden,
      { label: "host to see unread dot and join chip" },
    );
    await openRoster(host);
    assert.equal(
      await host.evaluate(() => Boolean(document.getElementById("roster-unread-dot")?.hidden)),
      true,
      "opening roster clears unread dot",
    );
    await host.click("#roster-btn");
  });

  await it("delivers video to someone who joins after sharing started and auto-remasks invite secret on share", async () => {
    await openInvite(host);
    await host.click("#invite-show-btn");
    assert.equal(await host.textContent("#invite-show-btn"), "Hide");
    await host.click("#share");
    await waitFor(
      host,
      () => (document.getElementById("invite-code-value")?.textContent ?? "").includes("\u2022"),
      { label: "starting share auto-remasks revealed secret" },
    );
    // The picker is asked for a window and never this tab, so a share does not
    // default to the whole screen or show the app to itself.
    const [opts] = await host.evaluate(() => window.__gdmOpts);
    const optsRecord = opts as Record<string, unknown> | undefined;
    assert.equal(optsRecord?.["selfBrowserSurface"], "exclude");
    assert.equal(optsRecord?.["windowAudio"], "window");
    assert.equal(optsRecord?.["systemAudio"], "include");
    const videoOpts = opts?.video as MediaTrackConstraints | undefined;
    assert.equal(videoOpts?.displaySurface, "window");
    await framesGrow(other, "other viewer");
    await joinWith(late, inviteCode);
    await waitFor(late, inRoom, { label: "late joiner in the room" });
    await framesGrow(late, "late joiner");
  });

  await it("delivers video again after the sharer stops and shares again", async () => {
    await host.click("#share"); // stop
    await waitFor(host, () => window.__pcs.every((pc) => pc.connectionState === "closed"), {
      label: "links to close after stopping",
    });
    await host.click("#share"); // share again
    await framesGrow(late, "late joiner after re-share", 0);
    await framesGrow(other, "other viewer after re-share", 0);
  });

  await it("carries video both ways when two people share at once, and pauses when scrolled out of stage", async () => {
    await late.click("#share");
    // The host now receives from late while still sending to everyone.
    await framesGrow(host, "host receiving from the second sharer");
    await framesGrow(late, "second sharer still receiving the host");
    // The viewer who does not share gets both.
    await waitFor(
      other,
      () =>
        [...document.querySelectorAll<HTMLVideoElement>(".tile video")].filter(
          (videoEl) => videoEl.srcObject instanceof MediaStream && videoEl.srcObject.getVideoTracks().length > 0,
        ).length >= 2,
      { label: "viewer to show two shared screens", timeout: 45_000 },
    );

    // Push the first remote tile on `other` outside `#stage`'s viewport so IntersectionObserver
    // marks it non-intersecting and pauses the sharer's outbound encoding for `other`:
    await other.evaluate(() => {
      const tile = document.querySelector<HTMLElement>(".tile:has(.tile-controls)");
      if (tile) tile.style.transform = "translateY(3000px)";
    });
    await waitFor(
      host,
      () =>
        window.__pcs
          .filter((pc) => pc.connectionState !== "closed")
          .flatMap((pc) => pc.getSenders())
          .filter((sender) => sender.track?.kind === "video")
          .some((sender) => sender.getParameters().encodings[0]?.active === false),
      { label: "sharer to pause outbound encoding when viewer tile is outside stage viewport", timeout: 15_000 },
    );
    // Restore the tile into `#stage` viewport and verify outbound encoding resumes:
    await other.evaluate(() => {
      const tile = document.querySelector<HTMLElement>(".tile:has(.tile-controls)");
      if (tile) tile.style.transform = "";
    });
    await waitFor(
      host,
      () =>
        window.__pcs
          .filter((pc) => pc.connectionState !== "closed")
          .flatMap((pc) => pc.getSenders())
          .filter((sender) => sender.track?.kind === "video")
          .every((sender) => sender.getParameters().encodings[0]?.active !== false),
      { label: "sharer to resume outbound encoding when viewer tile re-enters stage viewport", timeout: 15_000 },
    );

    await late.click("#share"); // stop again for the rest of the suite
  });

  await it("keeps the host a host across a page refresh", async () => {
    await host.reload();
    // A refresh auto-rejoins via sessionStorage.activeRoom and stored hostToken without URL hash.
    await waitFor(host, inRoom, { label: "host back in the room" });
    await openRoster(host);
    await waitFor(host, () => !document.getElementById("lock-btn")?.hidden, { label: "host controls after refresh" });
    // The others see exactly one host role-badge, not a ghost of the old socket.
    await waitFor(
      other,
      () =>
        [...document.querySelectorAll("#roster-list .role-badge")].filter((el) => el.textContent === "host")
          .length === 1,
      { label: "one host in the viewer's list" },
    );
  });

  await it("auto-rotates invite on removal, blocks removed member's old & new invite, and locks newcomers out", async () => {
    // The refresh above ended the host's share; nobody is sharing now.
    assert.equal(await host.textContent("#share"), "Share screen");
    await openRoster(host);
    await waitFor(host, () => document.querySelectorAll("#roster-list button").length === 2, {
      label: "Remove buttons for both others",
    });
    const kickTitle = await host.getAttribute("#roster-list li:has-text('late') button.kick-btn", "title");
    assert.ok(
      kickTitle && /rotate the invite link/i.test(kickTitle),
      `expected Remove tooltip to explain invite rotation, got ${JSON.stringify(kickTitle)}`,
    );
    const oldInvite = inviteCode;
    await host.click("#roster-list li:has-text('late') button");
    await waitFor(
      host,
      () => {
        const st = document.getElementById("status");
        return Boolean(
          st &&
            !st.hidden &&
            st.dataset["kind"] === "warn" &&
            (st.textContent ?? "").includes("invite link rotated"),
        );
      },
      { label: "host sees warning notice that invite link rotated after removal" },
    );
    await waitFor(
      late,
      () => {
        const err = document.getElementById("lobby-error");
        return Boolean(err && !err.hidden && (err.textContent ?? "").includes("removed"));
      },
      { label: "late to be told in #lobby-error it was removed" },
    );
    // Removal cuts the media, not just the list entry.
    await waitFor(late, () => window.__pcs.every((pc) => pc.connectionState === "closed"), {
      label: "the removed person's connections to close",
    });
    // Old invite link fails immediately due to auto-rotation on kick.
    await joinWith(late, oldInvite);
    await waitFor(
      late,
      () => {
        const err = document.getElementById("lobby-error");
        return Boolean(err && !err.hidden && /Invalid or expired room invite/i.test(err.textContent ?? ""));
      },
      { label: "kicked member using old link sees invalid invite" },
    );

    inviteCode = await readHostInvite(host);
    assert.notEqual(inviteCode, oldInvite, "removing a peer must rotate the room secret");
    // Even with the newly rotated invite, the removed IP is refused.
    await joinWith(late, inviteCode);
    await waitFor(
      late,
      () => {
        const err = document.getElementById("lobby-error");
        return Boolean(err && !err.hidden && (err.textContent ?? "").includes("removed"));
      },
      { label: "rejoin with new invite to be refused as removed" },
    );
    assert.equal((await status(late)).includes("In room"), false);

    await openRoster(host);
    await host.click("#lock-btn");
    await waitFor(host, () => document.getElementById("lock-btn")?.textContent === "Unlock room", {
      label: "room locked",
    });
    // Locked non-host member cannot view or copy the invite secret while locked.
    await openInvite(other);
    await waitFor(
      other,
      () =>
        !document.getElementById("invite-locked-note")?.hidden &&
        (document.getElementById("invite-copy-link") as HTMLButtonElement | null)?.disabled === true &&
        (document.getElementById("invite-copy-link") as HTMLButtonElement | null)?.title ===
          "Room is locked \u2014 unlock to invite" &&
        (document.getElementById("invite-show-btn") as HTMLButtonElement | null)?.disabled === true,
      { label: "other sees invite disabled while room locked" },
    );
    await other.click("#invite-btn");

    // A newcomer with the rotated invite must still be refused while locked (or IP-banned).
    const newcomer = await newPage("newcomer");
    await joinWith(newcomer, inviteCode);
    await waitFor(
      newcomer,
      () => {
        const err = document.getElementById("lobby-error");
        return Boolean(err && !err.hidden && /locked|removed/.test(err.textContent ?? ""));
      },
      { label: "newcomer to be refused" },
    );
    assert.equal(await newcomer.evaluate(() => window.__pcs.length), 0);
    await waitFor(other, () => document.querySelectorAll("#roster-list li").length === 2, {
      label: "other still in the room with the host",
    });
  });

  await it("lets a member back into the locked room after a refresh", async () => {
    // A refresh is a reconnect. The locked room must recognise a member who was
    // already in via its rejoinToken, even though every page here shares the removed person's address.
    await other.reload();
    await waitFor(other, inRoom, { label: "member back in the locked room" });
    await waitFor(other, () => (document.getElementById("roster-title")?.textContent ?? "").includes("locked"), {
      label: "member to see the room is locked",
    });
    await waitFor(other, () => (document.getElementById("roster-btn")?.textContent ?? "").includes("Locked"), {
      label: "member top-bar button to show Locked indicator",
    });
  });

  await it("unlocks, rotates invites on demand, and stops sharing when the sharer is removed", async () => {
    await openRoster(host);
    await host.click("#lock-btn"); // unlock
    await waitFor(host, () => document.getElementById("lock-btn")?.textContent === "Lock room", { label: "unlocked" });

    // Other member regains copyable invite secret once unlocked, and host can rotate on demand.
    await openInvite(other);
    await waitFor(
      other,
      () =>
        Boolean(document.getElementById("invite-locked-note")?.hidden) &&
        (document.getElementById("invite-copy-link") as HTMLButtonElement | null)?.disabled === false &&
        (document.getElementById("invite-copy-link") as HTMLButtonElement | null)?.title === "Copy invite link",
      { label: "other regains invite controls after unlock" },
    );
    await other.click("#invite-btn");

    const beforeRotate = inviteCode;
    await openInvite(host);
    await host.click("#invite-rotate-btn");
    await waitFor(host, () => document.getElementById("invite-rotate-btn")?.textContent === "Rotated!", {
      label: "host sees Rotated! feedback",
    });
    await host.click("#invite-show-btn");
    await waitFor(
      host,
      () => /^[A-Z2-9]{8}-[A-Z2-9]{16}$/.test(document.getElementById("invite-code-value")?.textContent?.trim() ?? ""),
      { label: "rotated invite code is revealed" },
    );
    inviteCode = ((await host.textContent("#invite-code-value")) ?? "").trim();
    assert.notEqual(inviteCode, beforeRotate, "Rotate must mint a new invite secret");
    await host.click("#invite-btn");

    // The removal ban is by address and every page here is 127.0.0.1, so the second
    // person to remove has to be someone already inside: the other member.
    await other.click("#share");
    await waitFor(host, () => document.querySelectorAll("#roster-list .badge").length === 1, {
      label: "host to see other sharing",
    });
    await openRoster(host);
    await host.click("#roster-list li:has-text('other') button");
    await waitFor(
      other,
      () => {
        const err = document.getElementById("lobby-error");
        return Boolean(err && !err.hidden && (err.textContent ?? "").includes("removed"));
      },
      { label: "other to be told in #lobby-error it was removed" },
    );
    // The screen capture itself is stopped, not left running for the next room.
    await waitFor(other, () => document.getElementById("share")?.textContent === "Share screen", {
      label: "the share button to reset",
    });
    await waitFor(
      other,
      () => (window.__gdmStreams ?? []).every((st) => st.getTracks().every((track) => track.readyState === "ended")),
      { label: "every captured track to be stopped" },
    );
    // Removing `other` also auto-rotated the room secret; read the latest invite before leaving.
    inviteCode = await readHostInvite(host);
  });

  await it("maintains 52px bars, header button order, and zero horizontal overflow across viewport resizes", async () => {
    const viewports: Array<[number, number]> = [
      [1440, 900],
      [1024, 768],
      [800, 600],
      [390, 844],
    ];
    try {
      for (const [width, height] of viewports) {
        await host.setViewportSize({ width, height });
        const metrics = await host.evaluate(() => {
          const headerRect = document.querySelector("header.app-bar")?.getBoundingClientRect();
          const controlsRect = document.getElementById("controls")?.getBoundingClientRect();
          const inviteCopyEl = document.getElementById("invite-copy-link");
          const inviteCopyRect = inviteCopyEl?.getBoundingClientRect();
          const inviteCopyLabel = inviteCopyEl?.querySelector<HTMLElement>(".invite-copy-label");
          const inviteCopyLabelRect = inviteCopyLabel?.getBoundingClientRect();
          const inviteBtnRect = document.getElementById("invite-btn")?.getBoundingClientRect();
          const rosterBtnRect = document.getElementById("roster-btn")?.getBoundingClientRect();
          return {
            headerHeight: Math.round(headerRect?.height ?? 0),
            controlsHeight: Math.round(controlsRect?.height ?? 0),
            inviteLeftOfRoster: Boolean(inviteBtnRect && rosterBtnRect && inviteBtnRect.right <= rosterBtnRect.left),
            inviteCopyWidth: Math.round(inviteCopyRect?.width ?? 0),
            inviteCopyHeight: Math.round(inviteCopyRect?.height ?? 0),
            inviteCopyLabelDisplay: inviteCopyLabel ? getComputedStyle(inviteCopyLabel).display : "",
            inviteCopyLabelWidth: Math.round(inviteCopyLabelRect?.width ?? 0),
            inviteCopyLabelHeight: Math.round(inviteCopyLabelRect?.height ?? 0),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.equal(metrics.headerHeight, 52, `header height at ${String(width)}x${String(height)}`);
        assert.equal(metrics.controlsHeight, 52, `controls height at ${String(width)}x${String(height)}`);
        assert.equal(metrics.inviteLeftOfRoster, true, `header button order at ${String(width)}x${String(height)}`);
        assert.ok(
          metrics.scrollWidth <= metrics.innerWidth,
          `horizontal overflow at ${String(width)}x${String(height)}: ${String(metrics.scrollWidth)} > ${String(metrics.innerWidth)}`,
        );
        if (width <= 680) {
          assert.equal(
            metrics.inviteCopyWidth,
            32,
            `#invite-copy-link width at ${String(width)}x${String(height)} should collapse to 32px`,
          );
          assert.equal(
            metrics.inviteCopyHeight,
            32,
            `#invite-copy-link height at ${String(width)}x${String(height)} should be 32px`,
          );
          assert.notEqual(
            metrics.inviteCopyLabelDisplay,
            "none",
            `.invite-copy-label must remain in the accessibility tree at ${String(width)}x${String(height)}`,
          );
          assert.ok(
            metrics.inviteCopyLabelWidth <= 1 && metrics.inviteCopyLabelHeight <= 1,
            `.invite-copy-label must be visually hidden at ${String(width)}x${String(height)}, got ${String(metrics.inviteCopyLabelWidth)}x${String(metrics.inviteCopyLabelHeight)}`,
          );
        }
      }
    } finally {
      await host.setViewportSize({ width: 1280, height: 720 });
    }
  });

  await it("wraps streaming footer controls cleanly on narrow viewports without overlapping Stop sharing or clipping popovers", async () => {
    const viewports: Array<[number, number]> = [
      [800, 600],
      [600, 720],
      [500, 720],
      [390, 844],
    ];
    try {
      await host.click("#share");
      await waitFor(host, () => document.getElementById("share")?.textContent === "Stop sharing", {
        label: "host starts sharing for narrow footer test",
      });
      await host.hover('.tile[data-peer="__self"]');
      await host.click('.tile[data-peer="__self"] .tile-hide-self');
      await waitFor(host, () => document.getElementById("toggle-preview")?.hidden === false, {
        label: "#toggle-preview visible for worst-case footer width",
      });

      for (const [width, height] of viewports) {
        await host.setViewportSize({ width, height });
        const metrics = await host.evaluate(() => {
          const ids = ["preset-btn", "codec-btn", "degradation-btn", "toggle-preview", "mute-audio", "share"];
          const controlsRect = document.getElementById("controls")?.getBoundingClientRect();
          const buttons = ids.map((id) => {
            const el = document.getElementById(id);
            if (!el || el.hidden) throw new Error(`Missing visible footer button #${id}`);
            const rect = el.getBoundingClientRect();
            const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const unobstructed = Boolean(topEl && (topEl === el || el.contains(topEl)));
            return {
              id,
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
              unobstructed,
            };
          });
          return {
            controlsHeight: Math.round(controlsRect?.height ?? 0),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            buttons,
          };
        });

        assert.ok(
          metrics.scrollWidth <= metrics.innerWidth,
          `streaming horizontal overflow at ${String(width)}x${String(height)}: ${String(metrics.scrollWidth)} > ${String(metrics.innerWidth)}`,
        );
        if (width >= 800) {
          assert.equal(metrics.controlsHeight, 52, `streaming desktop footer height at ${String(width)}x${String(height)}`);
        }
        for (const btn of metrics.buttons) {
          assert.equal(btn.unobstructed, true, `#${btn.id} was obstructed at ${String(width)}x${String(height)}`);
          assert.ok(
            btn.left >= -0.5 && btn.right <= metrics.innerWidth + 0.5,
            `#${btn.id} overflowed viewport at ${String(width)}x${String(height)}`,
          );
        }
        for (let i = 0; i < metrics.buttons.length; i++) {
          for (let j = i + 1; j < metrics.buttons.length; j++) {
            const a = metrics.buttons[i]!;
            const b = metrics.buttons[j]!;
            const overlaps = a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
            assert.equal(overlaps, false, `#${a.id} overlapped #${b.id} at ${String(width)}x${String(height)}`);
          }
        }

        await host.click("#degradation-btn");
        const pop = await host.evaluate(() => {
          const menu = document.getElementById("degradation-menu");
          if (!menu || menu.hidden) throw new Error("Expected #degradation-menu to open");
          const rect = menu.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        });
        assert.ok(pop.left >= -0.5 && pop.right <= pop.innerWidth + 0.5, `#degradation-menu clipped at ${String(width)}x${String(height)}`);
        assert.ok(pop.scrollWidth <= pop.innerWidth, `#degradation-menu caused overflow at ${String(width)}x${String(height)}`);
        await host.click("#degradation-btn");
      }

      // At 390x844, clicking #mute-audio and #share ("Stop sharing") must work directly without interception.
      await host.click("#mute-audio");
      assert.equal(await host.getAttribute("#mute-audio", "aria-pressed"), "true");
      await host.click("#share");
      await waitFor(host, () => document.getElementById("share")?.textContent === "Share screen", {
        label: "host stops sharing from 390x844 viewport",
      });
      const afterStopHeight = await host.evaluate(() => Math.round(document.getElementById("controls")?.getBoundingClientRect().height ?? 0));
      assert.equal(afterStopHeight, 52, "footer returns to 52px after stopping share at 390x844");
    } finally {
      const stillSharing = await host.evaluate(() => document.getElementById("share")?.textContent === "Stop sharing").catch(() => false);
      if (stillSharing) await host.click("#share").catch(() => {});
      await host.setViewportSize({ width: 1280, height: 720 });
    }
  });

  await it("keeps header controls unobstructed when status warnings and locked indicator appear across viewports", async () => {
    const viewports: Array<[number, number]> = [
      [1024, 768],
      [900, 600],
      [800, 600],
      [680, 800],
      [500, 720],
      [390, 844],
    ];
    try {
      // Trigger a cross-platform warning status via clipboard denial, then lock the room
      // so #status and the longest #roster-btn label ("… · Locked ▾") appear together.
      await host.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("clipboard denied")) },
        });
        Object.defineProperty(document, "execCommand", {
          configurable: true,
          value: () => false,
        });
      });
      await host.click("#invite-copy-link");
      await waitFor(
        host,
        () => {
          const st = document.getElementById("status");
          return Boolean(st && !st.hidden && st.dataset["kind"] === "warn");
        },
        { label: "warning #status banner to appear" },
      );
      if (await host.evaluate(() => document.getElementById("invite-menu")?.hidden === false)) {
        await host.click("#invite-btn");
      }

      await openRoster(host);
      await host.click("#lock-btn");
      await waitFor(host, () => (document.getElementById("roster-btn")?.textContent ?? "").includes("Locked"), {
        label: "header roster button to include Locked indicator",
      });
      await host.click("#roster-btn");

      for (const [width, height] of viewports) {
        await host.setViewportSize({ width, height });
        const check = await host.evaluate(() => {
          const ids = ["brand-home", "status", "invite-copy-link", "invite-btn", "roster-btn", "chat-btn"];
          const rects: Array<{ id: string; left: number; top: number; right: number; bottom: number; width: number; height: number }> = [];
          for (const id of ids) {
            const el = document.getElementById(id);
            if (!el || el.hidden) continue;
            const r = el.getBoundingClientRect();
            rects.push({ id, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
          }
          const overlaps: string[] = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i]!;
              const b = rects[j]!;
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (ox > 1 && oy > 1) overlaps.push(`${a.id} x ${b.id}`);
            }
          }
          const blocked: string[] = [];
          for (const id of ["brand-home", "invite-btn", "roster-btn", "chat-btn"]) {
            const el = document.getElementById(id);
            if (!el || el.hidden) continue;
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== el && !el.contains(hit))) {
              blocked.push(`${id} hit=${hit?.id || hit?.tagName || "null"}`);
            }
          }
          const headerRect = document.querySelector("header.app-bar")?.getBoundingClientRect();
          const statusRect = document.getElementById("status")?.getBoundingClientRect();
          return {
            headerHeight: Math.round(headerRect?.height ?? 0),
            headerBottom: headerRect?.bottom ?? 0,
            statusTop: statusRect?.top ?? 0,
            statusWidth: Math.round(statusRect?.width ?? 0),
            statusHidden: Boolean(document.getElementById("status")?.hidden),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            overlaps,
            blocked,
          };
        });

        assert.equal(check.headerHeight, 52, `header height at ${String(width)}x${String(height)}`);
        assert.equal(check.statusHidden, false, `#status should remain visible at ${String(width)}x${String(height)}`);
        assert.ok(
          check.scrollWidth <= check.innerWidth,
          `horizontal overflow at ${String(width)}x${String(height)}: ${String(check.scrollWidth)} > ${String(check.innerWidth)}`,
        );
        assert.deepEqual(check.overlaps, [], `header overlaps at ${String(width)}x${String(height)}`);
        assert.deepEqual(check.blocked, [], `blocked header buttons at ${String(width)}x${String(height)}`);
        if (width <= 680) {
          assert.ok(
            check.statusTop >= check.headerBottom,
            `#status should float below header at ${String(width)}x${String(height)} (top=${String(check.statusTop)}, headerBottom=${String(check.headerBottom)})`,
          );
          assert.ok(
            check.statusWidth >= width - 40,
            `#status should stay legible at ${String(width)}x${String(height)}, got width ${String(check.statusWidth)}`,
          );
        } else {
          assert.ok(
            check.statusWidth >= 40,
            `#status should remain readable in desktop header at ${String(width)}x${String(height)}, got width ${String(check.statusWidth)}`,
          );
        }
      }

      // At 390x844, overlays (#roster and #chat-panel) must stack above the floating #status banner.
      await openRoster(host);
      const rosterAboveStatus = await host.evaluate(() => {
        const statusZ = Number(getComputedStyle(document.getElementById("status")!).zIndex) || 0;
        const rosterZ = Number(getComputedStyle(document.getElementById("roster")!).zIndex) || 0;
        const r = document.getElementById("roster")!.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 20);
        return { rosterZ, statusZ, hitInsideRoster: Boolean(hit && document.getElementById("roster")!.contains(hit)) };
      });
      assert.ok(rosterAboveStatus.rosterZ > rosterAboveStatus.statusZ, "roster popover must stack above mobile #status");
      assert.equal(rosterAboveStatus.hitInsideRoster, true, "roster popover must receive pointer events over #status");
      await host.click("#roster-btn");

      await host.click("#chat-btn");
      await waitFor(host, () => document.getElementById("chat-panel")?.hidden === false, {
        label: "mobile chat panel to open",
      });
      const chatAboveStatus = await host.evaluate(() => {
        const statusZ = Number(getComputedStyle(document.getElementById("status")!).zIndex) || 0;
        const chatZ = Number(getComputedStyle(document.getElementById("chat-panel")!).zIndex) || 0;
        const r = document.getElementById("chat-panel")!.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 20);
        return { chatZ, statusZ, hitInsideChat: Boolean(hit && document.getElementById("chat-panel")!.contains(hit)) };
      });
      assert.ok(chatAboveStatus.chatZ > chatAboveStatus.statusZ, "mobile chat panel must stack above #status");
      assert.equal(chatAboveStatus.hitInsideChat, true, "mobile chat panel must receive pointer events over #status");
      await host.click("#chat-close");
    } finally {
      await host.setViewportSize({ width: 1280, height: 720 });
      await host.evaluate(() => {
        Reflect.deleteProperty(navigator, "clipboard");
        Reflect.deleteProperty(document, "execCommand");
      });
      if (await host.evaluate(() => document.getElementById("chat-panel")?.hidden === false)) {
        await host.click("#chat-close");
      }
      if (await host.evaluate(() => document.getElementById("invite-menu")?.hidden === false)) {
        await host.click("#invite-btn");
      }
      await openRoster(host);
      if ((await host.textContent("#lock-btn")) === "Unlock room") {
        await host.click("#lock-btn");
        await waitFor(host, () => document.getElementById("lock-btn")?.textContent === "Lock room", {
          label: "room unlocked after header layout test",
        });
      }
      if (await host.evaluate(() => document.getElementById("roster")?.hidden === false)) {
        await host.click("#roster-btn");
      }
    }
  });

  await it("returns to the lobby when clicking the top-left Screenshare brand title", async () => {
    assert.equal(
      await host.evaluate(() => (document.getElementById("brand-home") as HTMLButtonElement | null)?.disabled),
      false,
      "#brand-home must be enabled while in a room",
    );
    await host.click("#brand-home");
    await waitFor(
      host,
      () =>
        document.getElementById("lobby")?.hidden === false &&
        document.getElementById("room-bar")?.hidden === true &&
        (document.getElementById("brand-home") as HTMLButtonElement | null)?.disabled === true &&
        window.location.hash === "",
      { label: "host to return to the lobby when clicking #brand-home" },
    );
  });

  await it("preserves host controls across Return to lobby and sessionStorage reset when revisiting the invite link", async () => {
    // Rejoin first, then explicitly click Return to lobby (#brand-home) inside this test so clearRoomSession() is exercised directly.
    await joinWith(host, inviteCode);
    await waitFor(host, inRoom, { label: "host enters room before clicking Return to lobby" });
    await host.click("#brand-home");
    await waitFor(
      host,
      () => document.getElementById("lobby")?.hidden === false && document.getElementById("room-bar")?.hidden === true,
      { label: "host returns to lobby via #brand-home" },
    );

    // clearRoomSession() must not wipe localStorage host-rooms, and sessionStorage should never retain a redundant host: copy.
    const afterLobby = await host.evaluate((roomCode) => ({
      legacyHostSession: sessionStorage.getItem(`host:${roomCode}`),
      persistedHosts: localStorage.getItem("host-rooms") ?? "",
      clearSavedVisible: document.getElementById("recent-rooms-clear") !== null,
    }), code);
    assert.equal(afterLobby.legacyHostSession, null, "sessionStorage must not keep a redundant host: copy");
    assert.ok(afterLobby.persistedHosts.includes(code), "Return to lobby must keep host-rooms entry in localStorage");
    assert.equal(afterLobby.clearSavedVisible, true, "Clear saved rooms should be visible while saved rooms exist");

    await joinWith(host, inviteCode);
    await waitFor(host, inRoom, { label: "host re-enters room via invite after Return to lobby" });
    await openRoster(host);
    await waitFor(host, () => !document.getElementById("lock-btn")?.hidden, {
      label: "host retains #lock-btn after Return to lobby",
    });

    // Simulate closing the browser/desktop app (clearing tab-scoped sessionStorage while preserving localStorage).
    await host.evaluate(() => {
      sessionStorage.clear();
    });
    await host.goto("about:blank");
    await host.goto(`${BASE_URL}/#${inviteCode}`);
    await waitFor(host, inRoom, { label: "host re-enters room via invite link after sessionStorage reset" });
    assert.equal(await host.evaluate(() => window.location.hash), "", "URL hash must be scrubbed on revisit");
    await openRoster(host);
    await waitFor(host, () => !document.getElementById("lock-btn")?.hidden, {
      label: "host retains #lock-btn via persisted localStorage hostToken",
    });

    // Verify localStorage stores only hostToken metadata and never the invite secret or sessionStorage host: copy.
    const [, secretPart = ""] = inviteCode.split("-");
    assert.ok(secretPart.length > 0);
    const storageSnapshot = await host.evaluate((roomCode) => ({
      storedRaw: localStorage.getItem("host-rooms") ?? "",
      legacyHostSession: sessionStorage.getItem(`host:${roomCode}`),
    }), code);
    assert.ok(storageSnapshot.storedRaw.includes(code), "localStorage host-rooms should track the hosted room code");
    assert.equal(storageSnapshot.storedRaw.includes(secretPart), false, "localStorage must never store the invite secret");
    assert.equal(storageSnapshot.legacyHostSession, null, "sessionStorage must not retain host: key");

    // Verify the explicit Forget host button inside Invite ▾ removes persisted host access on this device.
    await openInvite(host);
    await waitFor(host, () => document.getElementById("invite-forget-host")?.hidden === false, {
      label: "#invite-forget-host button is visible for saved creator room",
    });
    await host.click("#invite-forget-host");
    await waitFor(
      host,
      () => localStorage.getItem("host-rooms") === null,
      { label: "localStorage host-rooms cleared after clicking Forget host on this device" },
    );
    await waitFor(
      host,
      () => (document.getElementById("status")?.textContent ?? "").includes("Removed saved host access"),
      { label: "status confirms host access removed on this device" },
    );
    await host.click("#brand-home");
    await waitFor(
      host,
      () =>
        document.getElementById("lobby")?.hidden === false &&
        document.querySelector(".recent-room-badge")?.textContent === "Guest",
      { label: "saved room badge demotes to Guest once host token is forgotten" },
    );

    // Create another room to test Clear saved rooms, including purging legacy host: entries from sessionStorage.
    await host.click("#create");
    await waitFor(host, inRoom, { label: "host creates second room" });
    await host.click("#brand-home");
    await waitFor(
      host,
      () =>
        document.getElementById("lobby")?.hidden === false &&
        document.getElementById("recent-rooms-clear") !== null,
      { label: "Clear saved rooms is visible for newly created room" },
    );
    await host.evaluate(() => {
      sessionStorage.setItem("host:MNPQRSTU", "legacy-token");
      sessionStorage.setItem("unrelatedKey", "keep");
    });
    await host.click("#recent-rooms-clear");
    await waitFor(
      host,
      () =>
        localStorage.getItem("host-rooms") === null &&
        localStorage.getItem("recent-rooms") === null &&
        sessionStorage.getItem("host:MNPQRSTU") === null &&
        sessionStorage.getItem("unrelatedKey") === "keep" &&
        document.getElementById("recent-rooms-clear") === null &&
        document.querySelectorAll(".recent-room-row").length === 0 &&
        document.getElementById("recent-rooms-optout") !== null,
      { label: "Clear saved rooms clears host-rooms, recent-rooms, and legacy host: entries while keeping unrelated sessionStorage keys" },
    );
  });

  await it("allows sharing immediately in a new room even while an abandoned screen picker from the previous room is still pending", async () => {
    // Prepare Room 2 with `late` waiting inside.
    if (await late.evaluate(() => document.getElementById("room-bar")?.hidden === false)) {
      await late.click("#brand-home");
      await waitFor(late, () => document.getElementById("lobby")?.hidden === false, { label: "late returns to lobby" });
    }
    await late.click("#create");
    await waitFor(late, inRoom, { label: "late creates room 2" });
    const room2Invite = await readHostInvite(late);

    // Host creates Room 1 and wraps getDisplayMedia so call #1 stays pending until explicitly released.
    await host.click("#create");
    await waitFor(host, inRoom, { label: "host creates room 1" });
    await host.evaluate(() => {
      const orig = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      let calls = 0;
      let releaseFirst: (() => void) | null = null;
      (window as unknown as { __releaseStalePicker?: () => void }).__releaseStalePicker = () => releaseFirst?.();
      Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
        configurable: true,
        value: async (opts?: DisplayMediaStreamOptions) => {
          calls++;
          if (calls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return orig(opts);
        },
      });
    });

    try {
      // Trigger picker #1 in Room 1 (stays pending), then return to lobby and join Room 2.
      await host.click("#share");
      await host.click("#brand-home");
      await waitFor(host, () => document.getElementById("lobby")?.hidden === false, {
        label: "host leaves room 1 while picker is pending",
      });

      await joinWith(host, room2Invite);
      await waitFor(host, inRoom, { label: "host joins room 2" });

      // Clicking Share screen in Room 2 must start sharing immediately despite Room 1's pending picker.
      await host.click("#share");
      await waitFor(host, () => document.getElementById("share")?.textContent === "Stop sharing", {
        label: "host starts sharing immediately in room 2",
      });
      await framesGrow(late, "late receives live video from host in room 2");

      // Now release Room 1's stale picker: it must stop its own leaked tracks without disrupting Room 2's share.
      await host.evaluate(() => {
        (window as unknown as { __releaseStalePicker?: () => void }).__releaseStalePicker?.();
      });
      await host.waitForTimeout(300);

      const postSettle = await host.evaluate(() => {
        const liveStreams = (window.__gdmStreams ?? []).filter((s) => s.getTracks().some((t) => t.readyState === "live"));
        return {
          shareText: document.getElementById("share")?.textContent ?? "",
          selfTiles: document.querySelectorAll('.tile[data-peer="__self"]').length,
          liveStreamCount: liveStreams.length,
        };
      });
      assert.equal(postSettle.shareText, "Stop sharing", "stale picker resolution must not stop room 2 share");
      assert.equal(postSettle.selfTiles, 1, "self preview tile must remain active in room 2");
      assert.equal(postSettle.liveStreamCount, 1, "stale Room 1 stream tracks must be stopped with no leak");
      await framesGrow(late, "late continues receiving video after stale picker settles");
    } finally {
      await host.evaluate(() => {
        (window as unknown as { __releaseStalePicker?: () => void }).__releaseStalePicker?.();
      }).catch(() => {});
      if (await host.evaluate(() => document.getElementById("share")?.textContent === "Stop sharing").catch(() => false)) {
        await host.click("#share").catch(() => {});
      }
    }
  });

  await it("serves /privacy.html with strict CSP headers and zero CSP violations", async () => {
    const manualRes = await fetch(`${BASE_URL}/privacy.html`, { redirect: "manual" });
    assert.equal(manualRes.status, 307);
    assert.equal(manualRes.headers.get("location"), "/privacy");
    const res = await fetch(`${BASE_URL}/privacy.html`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(csp.includes("require-trusted-types-for 'script'"), `expected strict CSP header, got ${JSON.stringify(csp)}`);
    const html = await res.text();
    assert.ok(html.includes("Privacy Policy"));
    assert.ok(html.includes("Webmikas"));

    if (!browser) throw new Error("Browser not initialized");
    const ctx = await browser.newContext();
    try {
      await ctx.addInitScript(INSTRUMENT);
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      await page.goto(`${BASE_URL}/privacy.html`);
      const heading = await page.textContent("h1");
      assert.ok(heading?.includes("Privacy Policy"), `expected Privacy Policy heading, got ${JSON.stringify(heading)}`);
      assert.deepEqual(await page.evaluate(() => window.__csp), [], "privacy page hit a CSP violation");
      assert.deepEqual(consoleErrors, [], `privacy page logged console errors: ${consoleErrors.join("; ")}`);
    } finally {
      await ctx.close();
    }
  });

  await it("refuses a stale offline host tab background auto-reconnect instead of evicting an active host tab", async () => {
    if (!browser) throw new Error("Browser not initialized");
    const ctxAlice = await browser.newContext();
    const ctxBob = await browser.newContext();
    try {
      await ctxAlice.addInitScript(INSTRUMENT);
      await ctxAlice.addInitScript(() => {
        const sockets: WebSocket[] = [];
        let blockUntil = 0;
        const NativeWS = window.WebSocket;
        const WrappedWS = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
          const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
          sockets.push(ws);
          if (Date.now() < blockUntil) {
            queueMicrotask(() => {
              try { ws.close(); } catch { /* ignore */ }
            });
          }
          const origSend = ws.send.bind(ws);
          ws.send = (data: Parameters<WebSocket["send"]>[0]): void => {
            if (Date.now() < blockUntil) return;
            origSend(data);
          };
          return ws;
        } as unknown as typeof WebSocket;
        WrappedWS.prototype = NativeWS.prototype;
        Object.setPrototypeOf(WrappedWS, NativeWS);
        window.WebSocket = WrappedWS;
        Reflect.set(window, "__dropTabWs", (ms: number): number => {
          blockUntil = Date.now() + ms;
          let count = 0;
          for (const s of sockets) {
            if (s.readyState <= WebSocket.OPEN) {
              count++;
              try { s.close(); } catch { /* ignore */ }
            }
          }
          return count;
        });
      });
      await ctxBob.addInitScript(INSTRUMENT);

      const tab1 = await ctxAlice.newPage();
      const bob = await ctxBob.newPage();

      await tab1.goto(BASE_URL);
      await tab1.fill("#display-name", "Alice");
      await tab1.click("#create");
      await waitFor(tab1, inRoom, { label: "host tab1 creates room" });
      const freshInvite = await readHostInvite(tab1);

      await bob.goto(BASE_URL);
      await bob.fill("#display-name", "Bob");
      await joinWith(bob, freshInvite);
      await waitFor(bob, inRoom, { label: "bob joins host room" });
      await bob.click("#share");
      await framesGrow(tab1, "tab1 receives bob stream before offline blip");

      // Tab 1 suffers a brief WebSocket drop and enters SignalingClient background auto-reconnect (resume: true).
      const dropped = await tab1.evaluate(() => {
        const fn = Reflect.get(window, "__dropTabWs") as ((ms: number) => number) | undefined;
        return fn ? fn(3000) : 0;
      });
      assert.ok(dropped >= 1, "expected tab1 to have an open WebSocket to drop");
      await waitFor(
        tab1,
        () => {
          const text = document.getElementById("status")?.textContent ?? "";
          return text.includes("Connection closed") || text.includes("Connection connecting");
        },
        { label: "tab1 enters background auto-reconnect", timeout: 10_000 },
      );

      // User opens Tab 2 in the same browser profile (shares localStorage host-rooms) -> Tab 2 becomes active host.
      const tab2 = await ctxAlice.newPage();
      await tab2.goto(`${BASE_URL}/#${freshInvite}`);
      await waitFor(tab2, inRoom, { label: "host tab2 enters room" });
      await openRoster(tab2);
      await waitFor(tab2, () => !document.getElementById("lock-btn")?.hidden, {
        label: "tab2 has host controls",
      });
      await framesGrow(tab2, "tab2 receives bob stream");

      // Tab 1's background auto-reconnect fires once the 1.8s outage clears -> MUST be refused, leaving Tab 2 live.
      await waitFor(
        tab1,
        () =>
          document.getElementById("lobby")?.hidden === false &&
          (document.getElementById("lobby-error")?.textContent ?? "").includes("another tab"),
        { label: "stale tab1 refused back to lobby with session-replaced message", timeout: 15_000 },
      );

      // Tab 2 stays live in room as host and continues decoding video frames from Bob.
      const tab2InRoom = await tab2.evaluate(inRoom);
      assert.equal(tab2InRoom, true, "active host tab2 must remain in room after stale tab1 auto-reconnect");
      await framesGrow(tab2, "tab2 continues receiving bob stream undisturbed");

      assert.deepEqual(await tab1.evaluate(() => window.__csp), [], "tab1 hit a CSP violation");
      assert.deepEqual(await tab2.evaluate(() => window.__csp), [], "tab2 hit a CSP violation");
      assert.deepEqual(await bob.evaluate(() => window.__csp), [], "bob hit a CSP violation");
    } finally {
      await ctxAlice.close();
      await ctxBob.close();
    }
  });

  await it("keeps the lobby card vertically centered on tall screens and safely scrollable without top clipping on short viewports", async () => {
    if (!browser) throw new Error("Browser not initialized");
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    try {
      await ctx.addInitScript(INSTRUMENT);
      const page = await ctx.newPage();
      await page.goto(BASE_URL);
      await page.waitForSelector("#lobby:not([hidden])");

      // Tall viewport with 0 recent rooms: card stays vertically centered inside #lobby.
      const tallMetrics = await page.evaluate(() => {
        const lobby = document.getElementById("lobby")!.getBoundingClientRect();
        const card = document.querySelector(".lobby-card")!.getBoundingClientRect();
        return {
          topGap: card.top - lobby.top,
          bottomGap: lobby.bottom - card.bottom,
        };
      });
      assert.ok(
        Math.abs(tallMetrics.topGap - tallMetrics.bottomGap) <= 2,
        `expected centered lobby card on 1280x720, got topGap=${String(tallMetrics.topGap)} bottomGap=${String(tallMetrics.bottomGap)}`,
      );

      // Seed 5 saved recent rooms + an inline lobby error to make .lobby-card taller than short viewports.
      await page.evaluate(() => {
        const now = Date.now();
        const codes = ["ABCD2345", "EFGH6789", "JKMN2345", "NPQR6789", "STUV2345"];
        const entries = codes.map((roomCode, i) => ({
          code: roomCode,
          password: "PASSWORD12345678",
          role: i % 2 === 0 ? "host" : "guest",
          label: `Saved Room #${i + 1}`,
          peerNames: ["Alice", "Bob", "Carol"],
          lastJoinedAt: now - i * 3600_000,
        }));
        localStorage.setItem("recent-rooms", JSON.stringify(entries));
        window.dispatchEvent(new StorageEvent("storage", { key: "recent-rooms" }));
      });
      await page.fill("#room-code", "BAD");
      await page.click("#join");
      await waitFor(
        page,
        () =>
          document.querySelectorAll(".recent-room-row").length >= 3 &&
          (document.getElementById("lobby-error")?.textContent ?? "").length > 0,
        { label: "saved recent rooms and inline error to render in lobby" },
      );

      for (const [width, height] of [
        [900, 600],
        [390, 540],
        [360, 640],
      ] as Array<[number, number]>) {
        await page.setViewportSize({ width, height });
        const topCheck = await page.evaluate(() => {
          const lobby = document.getElementById("lobby")!;
          lobby.scrollTop = 0;
          const header = document.querySelector("header.app-bar")!.getBoundingClientRect();
          const card = document.querySelector(".lobby-card")!.getBoundingClientRect();
          const title = document.querySelector(".lobby-card h2")!;
          const titleRect = title.getBoundingClientRect();
          const nameInput = document.getElementById("display-name")!;
          const nameRect = nameInput.getBoundingClientRect();
          const hitTitle = document.elementFromPoint(titleRect.left + 12, titleRect.top + titleRect.height / 2);
          const hitName = document.elementFromPoint(nameRect.left + 12, nameRect.top + nameRect.height / 2);
          return {
            headerBottom: header.bottom,
            cardTop: card.top,
            titleTop: titleRect.top,
            nameTop: nameRect.top,
            titleClickable: Boolean(hitTitle && (hitTitle === title || title.contains(hitTitle))),
            nameClickable: Boolean(hitName && (hitName === nameInput || nameInput.contains(hitName))),
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        assert.ok(
          topCheck.cardTop >= topCheck.headerBottom - 0.5,
          `lobby-card top clipped behind header at ${String(width)}x${String(height)}: cardTop=${String(topCheck.cardTop)} < headerBottom=${String(topCheck.headerBottom)}`,
        );
        assert.ok(topCheck.titleTop >= topCheck.headerBottom, `lobby heading clipped at ${String(width)}x${String(height)}`);
        assert.ok(topCheck.nameTop >= topCheck.headerBottom, `display-name clipped at ${String(width)}x${String(height)}`);
        assert.equal(topCheck.titleClickable, true, `lobby heading obstructed at ${String(width)}x${String(height)}`);
        assert.equal(topCheck.nameClickable, true, `display-name obstructed at ${String(width)}x${String(height)}`);
        assert.ok(topCheck.overflowX <= 0, `horizontal overflow at ${String(width)}x${String(height)}: +${String(topCheck.overflowX)}px`);

        // Scrolling #lobby to the bottom must cleanly reveal #recent-rooms-clear inside the viewport.
        const bottomCheck = await page.evaluate(() => {
          const lobby = document.getElementById("lobby")!;
          lobby.scrollTop = lobby.scrollHeight;
          const clearBtn = document.getElementById("recent-rooms-clear")!;
          const rect = clearBtn.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            bottom: rect.bottom,
            vh: window.innerHeight,
            clickable: Boolean(hit && (hit === clearBtn || clearBtn.contains(hit))),
          };
        });
        assert.ok(
          bottomCheck.bottom <= bottomCheck.vh + 1,
          `#recent-rooms-clear stayed clipped below viewport after scrolling at ${String(width)}x${String(height)}`,
        );
        assert.equal(bottomCheck.clickable, true, `#recent-rooms-clear not clickable at bottom at ${String(width)}x${String(height)}`);
      }

      assert.deepEqual(await page.evaluate(() => window.__csp), [], "lobby test hit a CSP violation");
    } finally {
      await ctx.close();
    }
  });

  await it("falls back to native unmuted audio when boosted AudioContext suspends and unmutes cleanly via .tile-mute after autoplay block", async () => {
    if (!browser) throw new Error("Browser not initialized");
    const sharerCtx = await browser.newContext();
    const boostViewerCtx = await browser.newContext();
    const autoplayViewerCtx = await browser.newContext();
    try {
      await sharerCtx.addInitScript(INSTRUMENT);
      await boostViewerCtx.addInitScript(INSTRUMENT);
      await boostViewerCtx.addInitScript(() => {
        const w = window as unknown as {
          __audioContexts: AudioContext[];
          __gainNodes: GainNode[];
        };
        w.__audioContexts = [];
        w.__gainNodes = [];
        const NativeAC = window.AudioContext;
        const WrappedAC = function (this: AudioContext, opts?: AudioContextOptions): AudioContext {
          const ctx = opts ? new NativeAC(opts) : new NativeAC();
          w.__audioContexts.push(ctx);
          const origCreateGain = ctx.createGain.bind(ctx);
          ctx.createGain = () => {
            const g = origCreateGain();
            w.__gainNodes.push(g);
            return g;
          };
          return ctx;
        } as unknown as typeof AudioContext;
        WrappedAC.prototype = NativeAC.prototype;
        window.AudioContext = WrappedAC;
      });
      await autoplayViewerCtx.addInitScript(INSTRUMENT);
      await autoplayViewerCtx.addInitScript(() => {
        let activated = false;
        const markActivated = (): void => {
          activated = true;
        };
        window.addEventListener("pointerdown", markActivated, true);
        window.addEventListener("click", markActivated, true);
        const origPlay = Reflect.get(HTMLMediaElement.prototype, "play");
        HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
          if (!activated && !this.muted) {
            return Promise.reject(
              new DOMException("play() failed because the user didn't interact with the document first.", "NotAllowedError"),
            );
          }
          if (!activated && this.muted) {
            return new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                origPlay.call(this).then(resolve, reject);
              }, 60);
            });
          }
          return origPlay.call(this);
        };
      });

      const sharerPage = await sharerCtx.newPage();
      const boostViewer = await boostViewerCtx.newPage();
      const autoplayViewer = await autoplayViewerCtx.newPage();

      await sharerPage.goto(BASE_URL);
      await sharerPage.fill("#display-name", "AudioHost");
      await sharerPage.click("#create");
      await waitFor(sharerPage, inRoom, { label: "AudioHost to create room" });
      const audioInvite = await readHostInvite(sharerPage);
      await sharerPage.click("#share");
      await waitFor(
        sharerPage,
        () => document.getElementById("share")?.textContent === "Stop sharing",
        { label: "AudioHost to start sharing" },
      );

      // 1. Boost viewer joins via click (user activation), boosts to 175%, suspends AudioContext, then resumes.
      await boostViewer.goto(BASE_URL);
      await boostViewer.fill("#display-name", "BoostViewer");
      await joinWith(boostViewer, audioInvite);
      await waitFor(boostViewer, inRoom, { label: "BoostViewer to join room" });
      await framesGrow(boostViewer, "BoostViewer receiving AudioHost");

      const boostSlider = boostViewer.locator(".tile:not([data-peer='__self__']) .tile-volume").first();
      await boostSlider.evaluate((el) => {
        const input = el as HTMLInputElement;
        input.value = "175";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

      await waitFor(
        boostViewer,
        () => {
          const w = window as unknown as { __audioContexts: AudioContext[]; __gainNodes: GainNode[] };
          const v = document.querySelector<HTMLVideoElement>(".tile:not([data-peer='__self__']) video");
          const ctx = w.__audioContexts.at(-1);
          const gain = w.__gainNodes.at(-1);
          return Boolean(v && ctx?.state === "running" && v.muted && gain && Math.abs(gain.gain.value - 1.75) < 0.05);
        },
        { label: "BoostViewer to engage 1.75x Web Audio boost" },
      );

      // Simulate OS sleep / headset switch / background interruption suspending AudioContext.
      await boostViewer.evaluate(async () => {
        const w = window as unknown as { __audioContexts: AudioContext[] };
        await w.__audioContexts.at(-1)?.suspend();
      });
      await waitFor(
        boostViewer,
        () => {
          const w = window as unknown as { __audioContexts: AudioContext[]; __gainNodes: GainNode[] };
          const v = document.querySelector<HTMLVideoElement>(".tile:not([data-peer='__self__']) video");
          const ctx = w.__audioContexts.at(-1);
          const gain = w.__gainNodes.at(-1);
          return Boolean(
            v &&
              ctx?.state === "suspended" &&
              !v.muted &&
              v.volume === 1 &&
              gain &&
              gain.gain.value === 0,
          );
        },
        { label: "BoostViewer to fall back to unmuted native audio when AudioContext suspends" },
      );

      // Resuming AudioContext must automatically switch back to 1.75x Web Audio boost via statechange.
      await boostViewer.evaluate(async () => {
        const w = window as unknown as { __audioContexts: AudioContext[] };
        await w.__audioContexts.at(-1)?.resume();
      });
      await waitFor(
        boostViewer,
        () => {
          const w = window as unknown as { __audioContexts: AudioContext[]; __gainNodes: GainNode[] };
          const v = document.querySelector<HTMLVideoElement>(".tile:not([data-peer='__self__']) video");
          const ctx = w.__audioContexts.at(-1);
          const gain = w.__gainNodes.at(-1);
          return Boolean(v && ctx?.state === "running" && v.muted && gain && Math.abs(gain.gain.value - 1.75) < 0.05);
        },
        { label: "BoostViewer to restore 1.75x Web Audio boost when AudioContext resumes" },
      );

      // 2. Autoplay viewer joins via invite URL with zero prior user gesture under strict autoplay policy.
      await autoplayViewer.goto(`${BASE_URL}/#${audioInvite}`);
      await waitFor(autoplayViewer, inRoom, { label: "AutoplayViewer to auto-join via URL" });
      await framesGrow(autoplayViewer, "AutoplayViewer receiving AudioHost");

      await waitFor(
        autoplayViewer,
        () => {
          const prompt = document.querySelector<HTMLElement>(".tile:not([data-peer='__self__']) .tile-unmute");
          const muteBtn = document.querySelector<HTMLButtonElement>(".tile:not([data-peer='__self__']) .tile-mute");
          const v = document.querySelector<HTMLVideoElement>(".tile:not([data-peer='__self__']) video");
          return Boolean(
            prompt &&
              prompt.dataset["blocked"] === "false" &&
              v?.muted &&
              muteBtn?.getAttribute("aria-label")?.startsWith("Unmute "),
          );
        },
        { label: "AutoplayViewer to show Click-to-unmute and Unmute button label" },
      );

      // Clicking the tile's .tile-mute button while autoplay-muted must unmute cleanly (not toggle user-muted).
      await autoplayViewer.locator(".tile:not([data-peer='__self__']) .tile-mute").first().click({ force: true });
      await waitFor(
        autoplayViewer,
        () => {
          const prompt = document.querySelector(".tile:not([data-peer='__self__']) .tile-unmute");
          const muteBtn = document.querySelector<HTMLButtonElement>(".tile:not([data-peer='__self__']) .tile-mute");
          const v = document.querySelector<HTMLVideoElement>(".tile:not([data-peer='__self__']) video");
          return Boolean(!prompt && v && !v.muted && !v.paused && muteBtn?.getAttribute("aria-label")?.startsWith("Mute "));
        },
        { label: "AutoplayViewer .tile-mute click to unmute stream and dismiss prompt" },
      );

      for (const [label, p] of [
        ["AudioHost", sharerPage],
        ["BoostViewer", boostViewer],
        ["AutoplayViewer", autoplayViewer],
      ] as const) {
        assert.deepEqual(await p.evaluate(() => window.__csp), [], `${label} hit a CSP violation`);
      }
    } finally {
      await sharerCtx.close();
      await boostViewerCtx.close();
      await autoplayViewerCtx.close();
    }
  });

  await it("raised no CSP or Trusted Types violation on any page", async () => {
    const pages: Array<[string, Page]> = [
      ["host", host],
      ["late", late],
      ["other", other],
    ];
    for (const [name, page] of pages) {
      assert.deepEqual(await page.evaluate(() => window.__csp), [], `${name} hit a CSP violation`);
    }
  });
});
