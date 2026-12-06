import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { GroupDiscussionView } from "../../src/client-protocol/group-discussion.js";
import { HubServer } from "../../src/hub/server.js";
import { preparePairing } from "./fixtures/pairing-invite.js";
import { selectConversation, showDisconnectedBots, waitForClientOnline } from "./fixtures/mobile.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { holdMessage } from "./fixtures/message-actions.js";

// Synthetic two-Host fixture: a room Host with two local Bots and one Bot on a
// paired peer Host that joined the group by session.
async function fixture(root: string, clientDir = path.resolve("dist")) {
  const hub = await HubServer.start({ stateDir: path.join(root, "room"), clientDir });
  const peer = await HubServer.start({ stateDir: path.join(root, "peer"), origins: [hub.url] });
  await hub.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','研究助手','fixture'),('beta','写作助手','fixture')");
  await peer.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('shared','远端助手','fixture',1)");
  const localProfile = await hub.profile.read();
  await hub.profile.update({ name: "项目主机", revision: localProfile.revision });
  const profile = await peer.profile.read();
  await peer.profile.update({ name: "示例远端", revision: profile.revision });
  hub.crossHostGroups.registerPeer({ hostId: "example_peer", hostName: "示例远端", publicKey: peer.auth.publicKey, url: peer.url });
  peer.crossHostGroups.registerPeer({ hostId: "example_owner", hostName: "示例主机", publicKey: hub.auth.publicKey, url: hub.url });
  await peer.crossHostGroups.grantPeerBot(hub.auth.publicKey, "shared");
  const group = await hub.store.createConversation("owner", ["alpha", "beta"], "跨主机设置示例群", "example_group", { type: "group" });
  const member = await hub.crossHostGroups.addMember("owner", group.id, { hostId: "example_peer", botId: "shared" });
  return { hub, peer, group, member };
}

test("desktop group items remain fully clickable beside the source Host on a crowded header", async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 622 });
  const root = await mkdtemp(path.join(os.tmpdir(), "group-items-header-"));
  const { hub, peer } = await fixture(root, process.env.TAROBIRD_HEADER_TEST_CLIENT_DIR);
  try {
    const title = "跨主机协作示例群 · 年度专题校对与制作协调";
    const group = await hub.store.createConversation("owner", ["alpha", "beta"], title, "busy_header", { type: "group" });
    const short = await hub.store.createConversation("owner", ["alpha"], "校对组", "short_header", { type: "group" });
    for (let i = 1; i <= 7; i++) await hub.store.createConversation("owner", [], `制作话题 ${i}`, `layout_topic_${i}`, { parentId: group.id });
    await pairAndOpenGroup(page, hub, group.title);
    await clickAppAction(page, "连接另一台主机");
    await page.getByLabel("主机名称", { exact: true }).fill("示例远端");
    await page.getByLabel("Hub 地址", { exact: true }).fill(peer.url);
    await preparePairing(page, peer);
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    await peer.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
    await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
    await waitForClientOnline(page);
    const active = page.locator(".host-workspace:not([hidden])");
    const button = active.getByRole("button", { name: "打开全群事项", exact: true });
    const openItems = async (id: string, title: string) => {
      await active.locator(`.sidebar .conversation-row[data-conversation-id="${id}"]`).click();
      const heading = active.getByRole("heading", { name: title, exact: true, level: 1 });
      await expect(heading).toBeAttached();
      await expect(active.locator(".conversation-header > .header-host-source")).toContainText("项目主机");
      const geometry = await button.evaluate(button => {
        const bounds = button.getBoundingClientRect();
        const badge = button.closest(".conversation-header")!.querySelector(".header-host-source")!.getBoundingClientRect();
        return {
          hits: [0.12, 0.5, 0.88].map(ratio => button.contains(document.elementFromPoint(bounds.left + bounds.width * ratio, bounds.top + bounds.height / 2))),
          overlapsBadge: Math.min(bounds.right, badge.right) > Math.max(bounds.left, badge.left)
            && Math.min(bounds.bottom, badge.bottom) > Math.max(bounds.top, badge.top),
        };
      });
      expect(geometry).toEqual({ hits: [true, true, true], overlapsBadge: false });
      await expect(heading).toBeVisible();
      await button.click();
      const panel = active.getByRole("dialog", { name: "群组活动", exact: true });
      await expect(panel.getByRole("region", { name: "全群事项", exact: true })).toBeVisible();
      await panel.getByRole("button", { name: "关闭群组活动", exact: true }).click();
    };
    await openItems(short.id, short.title);
    await openItems(group.id, group.title);
    const resize = active.getByRole("separator", { name: "调整侧栏宽度", exact: true });
    await resize.press("End");
    await expect(resize).toHaveAttribute("aria-valuenow", "480");
    await openItems(group.id, group.title);
  } finally {
    await page.close();
    await Promise.all([hub.close(), peer.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

async function pairAndOpenGroup(page: Page, hub: HubServer, title: string) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  await showDisconnectedBots(page);
  await selectConversation(page, title);
}

/** The details panel's member list links straight to the member section on both layouts. */
async function openMembersFromDetails(page: Page, phone: boolean) {
  if (phone) {
    await page.getByRole("button", { name: "更多聊天操作", exact: true }).click();
    await page.getByRole("button", { name: "对话详情", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "查看对话详情", exact: true }).click();
  }
  const roster = page.getByRole("list", { name: "群组成员", exact: true });
  await expect(roster.getByRole("listitem")).toHaveCount(3);
  // Every roster row carries a picture, the cross-Host member included.
  await expect(roster.locator(".profile-avatar")).toHaveCount(3);
  await expect(roster.locator('.profile-avatar[data-avatar="remote:example_peer:shared"]')).toHaveCount(1);
  await page.getByRole("button", { name: "管理成员", exact: true }).click();
  return page.getByRole("dialog", { name: "群组设置", exact: true });
}

for (const phone of [false, true]) {
  test.describe(phone ? "phone viewport" : "desktop", () => {
    test.use({ serviceWorkers: "block", ...(phone ? { viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true } : {}) });

    test("group settings show every member with a picture and route a cross-Host default responder", async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-settings-cross-host-"));
      const { hub, peer, group, member } = await fixture(root);
      try {
        await pairAndOpenGroup(page, hub, group.title);
        if (!phone) await expect(page.getByText("0 个话题 · 3 个 Bot", { exact: true })).toBeVisible();
        const settings = await openMembersFromDetails(page, phone);

        // Member rows: local Bots through this Host's profile, the peer Bot by its member key.
        const rows = settings.locator(".group-session-row");
        await expect(rows).toHaveCount(3);
        await expect(rows.filter({ hasText: "研究助手" }).locator('.profile-avatar[data-avatar="bot:alpha"]')).toBeVisible();
        const remoteRow = rows.filter({ hasText: "远端助手" });
        await expect(remoteRow.locator('.profile-avatar[data-avatar="remote:example_peer:shared"]')).toBeVisible();
        await expect(remoteRow.getByText("示例远端", { exact: true })).toBeVisible();
        // No remote configuration writes from here; this device is not paired with the peer.
        await expect(remoteRow.getByText("模型和思考强度由 示例远端 管理", { exact: true })).toBeVisible();
        await expect(remoteRow.getByRole("button", { name: /模型|思考强度/ })).toHaveCount(0);
        // A local member's per-room model entry is the existing owner-only override.
        await expect(rows.filter({ hasText: "研究助手" }).getByRole("button", { name: /^研究助手在本群的模型：/ })).toBeVisible();

        // Automatic discussions schedule the cross-Host member too.
        await settings.getByRole("radio", { name: /^轮流讨论/ }).check();
        const order = settings.locator(".group-discussion-order > li");
        await expect(order).toHaveCount(3);
        await expect(order.filter({ has: page.locator(`[data-avatar="${member.memberKey}"]`) })).toContainText("远端助手");
        await expect(settings.getByText("3 位参与者", { exact: true })).toBeVisible();
        const remotePortrait = order.locator(`[data-avatar="${member.memberKey}"]`);
        const portrait = await remotePortrait.boundingBox();
        expect(portrait).not.toBeNull();
        expect(Math.abs(portrait!.width - portrait!.height)).toBeLessThanOrEqual(1);
        await order.last().scrollIntoViewIfNeeded();
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-settings-order-${phone ? "phone" : "desktop"}.png`) });
        }

        // Designated: the peer Bot is selectable, and it stays a draft until Save.
        await settings.getByRole("radio", { name: /^指定 Bot 回复/ }).check();
        const picker = settings.getByRole("group", { name: "指定默认回复成员", exact: true });
        await expect(picker.getByRole("radio")).toHaveCount(3);
        await picker.getByRole("radio", { name: "远端助手 · 示例远端", exact: true }).check();
        expect((await hub.crossHostGroups.getState("owner", group.id, false)).designatedMemberKey ?? null).toBeNull();
        if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
          await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, `group-settings-default-${phone ? "phone" : "desktop"}.png`) });
        }
        await settings.getByRole("button", { name: "保存", exact: true }).click();
        await expect(settings).toHaveCount(0);
        expect((await hub.crossHostGroups.getState("owner", group.id, false)).designatedMemberKey).toBe(member.memberKey);
        expect((await hub.store.groupSettings("owner", group.id)).policy).toMatchObject({ mode: "designated", botOrder: ["alpha", "beta", member.memberKey] });

        // An un-@ message really reaches the peer Bot's bound session, and no local Bot.
        if (phone) await page.getByRole("button", { name: "返回聊天", exact: true }).click();
        else await page.getByRole("button", { name: "查看对话详情", exact: true }).click();
        const composer = page.getByRole("textbox", { name: "消息", exact: true });
        await composer.fill("Example question for the designated member");
        await page.getByRole("button", { name: "发送消息", exact: true }).click();
        await expect.poll(async () => (await hub.crossHostGroups.getState("owner", group.id, false)).questions
          .map(question => [question.memberKey, question.sessionId, question.status]), { timeout: 15000 }).toEqual([[member.memberKey, member.sessionId, "delivered"]]);
        expect(await hub.store.db.all("SELECT bot_id FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE conversation_id=?)", [group.id])).toEqual([]);
      } finally {
        await page.close();
        await hub.close();
        await peer.close();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
}

test.describe("desktop", () => {
  test.use({ serviceWorkers: "block" });
  for (const withSnapshot of [true, false]) {
    test(`keeps member keys in the speaking order while details load (${withSnapshot ? "known labels" : "unknown label"})`, async ({ page }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "group-order-labels-"));
      const { hub, peer, group, member } = await fixture(root);
      const secondPeer = await HubServer.start({ stateDir: path.join(root, "second-peer") });
      const release = Promise.withResolvers<void>();
      let closing = false;
      try {
        const secondHostName = "第二台远端";
        const profile = await secondPeer.profile.read();
        await secondPeer.profile.update({ name: secondHostName, revision: profile.revision });
        await secondPeer.store.db.run("INSERT INTO bots(id,name,secret_hash,online) VALUES('shared','远端助手','fixture',1)");
        hub.crossHostGroups.registerPeer({ hostId: "second_peer", hostName: secondHostName, publicKey: secondPeer.auth.publicKey, url: secondPeer.url });
        secondPeer.crossHostGroups.registerPeer({ hostId: "example_owner", hostName: "示例主机", publicKey: hub.auth.publicKey, url: hub.url });
        await secondPeer.crossHostGroups.grantPeerBot(hub.auth.publicKey, "shared");
        const other = await hub.crossHostGroups.addMember("owner", group.id, { hostId: "second_peer", botId: "shared" });
        const keys = ["alpha", "beta", member.memberKey, other.memberKey];
        const before = await hub.store.groupSettings("owner", group.id);
        await hub.store.updateGroup("owner", group.id, {
          title: group.title, botIds: group.botIds,
          expectedTitle: before.group.title, expectedBotIds: before.group.botIds, expectedRevision: before.revision,
          policy: { ...before.policy, mode: "sequential", botOrder: keys },
        });
        if (!withSnapshot) {
          await page.route(url => url.pathname === `/api/conversations/${group.id}/discussion`, async route => {
            if (route.request().method() !== "GET") return route.continue();
            const response = await route.fetch();
            const view: GroupDiscussionView | { unchanged: true } = await response.json();
            if ("unchanged" in view || !view.remoteMembers) return route.fulfill({ response });
            await route.fulfill({ response, json: { ...view, remoteMembers: view.remoteMembers.filter(row => row.memberKey !== other.memberKey) } });
          });
        }
        const snapshot = await hub.crossHostGroups.getState("owner", group.id, false);
        const members = withSnapshot
          ? snapshot.members.map(row => row.memberKey === other.memberKey ? { ...row, nameSnapshot: "已核对的助手" } : row)
          : snapshot.members.filter(row => row.memberKey !== other.memberKey);
        let memberRequestStarted = false;
        await page.route(url => url.pathname === `/api/groups/${group.id}/members`, async route => {
          if (route.request().method() !== "GET") return route.continue();
          memberRequestStarted = true;
          await release.promise;
          if (!closing) await route.fulfill({ json: { ...snapshot, members } });
        });
        await pairAndOpenGroup(page, hub, group.title);
        await expect(page.getByRole("button", { name: "群聊方式与讨论状态" })).toContainText("轮流讨论");
        const openSettings = () => page.getByRole("button", { name: "设置群聊方式", exact: true }).click();
        await openSettings();
        await expect.poll(() => memberRequestStarted).toBe(true);
        const settings = page.getByRole("dialog", { name: "群组设置", exact: true });
        const rows = settings.locator(".group-discussion-order > li");
        const firstRemote = rows.filter({ has: page.getByText("示例远端", { exact: true }) });
        const secondRemote = settings.locator(`.group-discussion-order > li[data-member="${other.memberKey}"]`);
        const currentKeys = () => rows.evaluateAll(items => items.map(item => item.getAttribute("data-member")));
        await expect(rows).toHaveCount(4);
        if (withSnapshot) {
          await expect(secondRemote).toContainText("远端助手");
          await expect(secondRemote).toContainText(secondHostName);
        } else {
          await expect(secondRemote).toContainText("第 4 位成员 · 名称待确认");
        }
        await expect(firstRemote).toContainText("远端助手");
        await expect(settings.locator(".group-discussion-order")).not.toContainText("shared");
        const moveLabel = withSnapshot ? `上移 远端助手 · ${secondHostName}` : "上移 第 4 位成员 · 名称待确认";
        await secondRemote.getByRole("button", { name: moveLabel, exact: true }).click();
        const reordered = ["local:alpha", "local:beta", other.memberKey, member.memberKey];
        await expect.poll(currentKeys).toEqual(reordered);
        if (withSnapshot) {
          release.resolve();
          await expect(secondRemote).toContainText("已核对的助手");
          await expect.poll(currentKeys).toEqual(reordered);
        }
        await settings.getByRole("button", { name: "保存", exact: true }).click();
        await expect(settings).toHaveCount(0);
        expect((await hub.store.groupSettings("owner", group.id)).policy.botOrder).toEqual(["alpha", "beta", other.memberKey, member.memberKey]);
        if (!withSnapshot) {
          release.resolve();
          await openSettings();
          await expect(settings.locator(".group-session-row")).toHaveCount(3);
          await expect(secondRemote).toContainText("第 3 位成员 · 名称待确认");
          await expect.poll(currentKeys).toEqual(reordered);
        }
      } finally {
        closing = true;
        release.resolve();
        await page.close();
        await Promise.all([hub.close(), peer.close(), secondPeer.close()]);
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("the default responder follows draft membership through removal, cancellation and save", async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "group-draft-members-"));
    const { hub, peer, group } = await fixture(root);
    try {
      await pairAndOpenGroup(page, hub, group.title);
      const settings = await openMembersFromDetails(page, false);
      const picker = settings.getByRole("group", { name: "指定默认回复成员", exact: true });
      const writer = picker.getByRole("radio", { name: /^写作助手 ·/ });
      const membership = settings.getByRole("checkbox", { name: "写作助手", exact: true });
      await settings.getByRole("radio", { name: /^指定 Bot 回复/ }).check();
      await writer.check();
      await membership.uncheck();
      await expect(writer).toHaveCount(0);
      await expect(settings.getByText(/保存后仅 @ 时回复/)).toBeVisible();
      await membership.check();
      await expect(writer).toBeChecked();
      await expect(settings.getByText(/保存后仅 @ 时回复/)).toHaveCount(0);
      await settings.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("dialog", { name: "放弃尚未保存的群组设置？" }).getByRole("button", { name: "放弃更改" }).click();
      expect((await hub.store.groupSettings("owner", group.id)).group.botIds).toContain("beta");

      await page.getByRole("button", { name: "管理成员", exact: true }).click();
      await settings.getByRole("radio", { name: /^指定 Bot 回复/ }).check();
      await writer.check();
      await membership.uncheck();
      await settings.getByRole("button", { name: "保存", exact: true }).click();
      await expect(settings).toHaveCount(0);
      const saved = await hub.store.groupSettings("owner", group.id);
      expect(saved.group.botIds).toEqual(["alpha"]);
      expect(saved.policy.mode).toBe("mentions");
      expect((await hub.crossHostGroups.getState("owner", group.id, false)).designatedMemberKey ?? null).toBeNull();
    } finally {
      await page.close();
      await Promise.all([hub.close(), peer.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("cancelling discards a picked default responder and member changes keep the save revision fresh", async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "group-settings-cross-host-cancel-"));
    const { hub, peer, group, member } = await fixture(root);
    try {
      await pairAndOpenGroup(page, hub, group.title);
      let settings = await openMembersFromDetails(page, false);
      await settings.getByRole("radio", { name: /^指定 Bot 回复/ }).check();
      await settings.getByRole("group", { name: "指定默认回复成员", exact: true }).getByRole("radio", { name: "远端助手 · 示例远端", exact: true }).check();
      await settings.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("dialog", { name: "放弃尚未保存的群组设置？", exact: true }).getByRole("button", { name: "放弃更改", exact: true }).click();
      await expect(settings).toHaveCount(0);
      expect((await hub.crossHostGroups.getState("owner", group.id, false)).designatedMemberKey ?? null).toBeNull();
      expect((await hub.store.groupSettings("owner", group.id)).policy.mode).toBe("mentions");

      // A new session for the peer member changes the settings revision; a later save must not conflict.
      settings = page.getByRole("dialog", { name: "群组设置", exact: true });
      await page.getByRole("button", { name: "管理成员", exact: true }).click();
      await settings.locator(".group-session-row").filter({ hasText: "远端助手" }).getByRole("button", { name: "换新会话", exact: true }).click();
      await expect(settings.getByText("已为该成员切换到新会话，旧会话历史保留。", { exact: true })).toBeVisible();
      await settings.getByRole("radio", { name: /^独立评议/ }).check();
      await settings.getByRole("button", { name: "保存", exact: true }).click();
      await expect(settings).toHaveCount(0);
      expect((await hub.store.groupSettings("owner", group.id)).policy).toMatchObject({ mode: "independent", botOrder: ["alpha", "beta", member.memberKey] });

      // Removing the default responder warns first (Orca: "Removing {{name}} changes Replies…").
      await page.getByRole("button", { name: "管理成员", exact: true }).click();
      await settings.getByRole("radio", { name: /^指定 Bot 回复/ }).check();
      await settings.getByRole("group", { name: "指定默认回复成员", exact: true }).getByRole("radio", { name: "远端助手 · 示例远端", exact: true }).check();
      await settings.getByRole("button", { name: "保存", exact: true }).click();
      await expect(settings).toHaveCount(0);
      await page.getByRole("button", { name: "管理成员", exact: true }).click();
      await settings.locator(".group-session-row").filter({ hasText: "远端助手" }).getByRole("button", { name: "移出", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "移出默认回复成员？", exact: true });
      await expect(confirm).toContainText("群聊将切换为仅 @ 时回复");
      await confirm.getByRole("button", { name: "取消", exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(settings.locator(".group-session-row").filter({ hasText: "远端助手" })).toHaveCount(1);
      expect((await hub.crossHostGroups.getState("owner", group.id, false)).designatedMemberKey).toBe(member.memberKey);
      await settings.locator(".group-session-row").filter({ hasText: "远端助手" }).getByRole("button", { name: "移出", exact: true }).click();
      await confirm.getByRole("button", { name: "移出并改为普通群聊", exact: true }).click();
      await expect(settings.getByRole("radio", { name: /^普通群聊/ })).toBeChecked();
      expect((await hub.store.groupSettings("owner", group.id))).toMatchObject({ policy: { mode: "mentions" }, designatedMemberKey: null });
    } finally {
      await page.close();
      await hub.close();
      await peer.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  test("stops a remote wait at the originating message and can address its late author", async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "group-remote-wait-"));
    const { hub, peer, group, member } = await fixture(root);
    try {
      await pairAndOpenGroup(page, hub, group.title);
      const composer = page.getByRole("textbox", { name: "消息", exact: true });
      await composer.fill(`@${member.memberKey} 请检查结尾`);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      const receipt = page.getByRole("list", { name: "远端成员的交付回执", exact: true });
      await expect(receipt).toContainText("等待远端回复", { timeout: 12_000 });
      await expect(page.locator(".composer-stop")).toHaveAccessibleName("停止此话题的所有成员");
      await receipt.getByRole("button", { name: /停止等待 远端助手/ }).click();
      await expect(receipt).toContainText("已停止等待", { timeout: 12_000 });
      await expect(receipt).toContainText("仍可能收到来自示例远端的回复。");
      const [question] = (await hub.crossHostGroups.getState("owner", group.id, false)).questions;
      expect(question?.stoppedUnanswered).toBe(true);
      await peer.crossHostGroups.recordRemoteBotReply(question!.requestId, "fixture_late_answer", "远端已检查结尾");
      await expect(receipt).toContainText("已回复 · 曾停止等待", { timeout: 12_000 });
      await expect(receipt).not.toContainText("仍可能收到来自示例远端的回复。");
      const answer = page.locator("article.message.bot").filter({ hasText: "远端已检查结尾" });
      await composer.fill("保留这条追问");
      await answer.hover();
      await answer.getByRole("button", { name: /^回复 远端助手/ }).click();
      await expect(composer).toHaveValue("保留这条追问");
      await expect(page.getByRole("button", { name: /让谁回复：远端助手.*示例远端/ })).toBeVisible();
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect.poll(async () => (await hub.crossHostGroups.getState("owner", group.id, false)).questions
        .find(item => item.id !== question!.id)).toMatchObject({ memberKey: member.memberKey, status: "delivered" });
    } finally {
      await page.close();
      await Promise.all([hub.close(), peer.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("the @ picker writes a remote member's label, not its member key, and still addresses that member", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-picker-label-"));
  const { hub, peer, group, member } = await fixture(root);
  try {
    // An older picker stored the member key itself in the message text.
    const { message: olderMessage } = await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "older_picker_key", text: `@${member.memberKey} 旧版提及`, mentions: [], attachments: [] });
    // A Bot reply and an owner quote both show an excerpt of that message.
    const reply = await hub.store.publishBotMessage("alpha", { conversationId: group.id, replyTo: olderMessage.id, blocks: [{ type: "text", text: "已收到旧版提及" }] });
    const { message: quoting } = await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "quote_older_picker_key", text: "引用旧版提及", replyTo: olderMessage.id, mentions: [], attachments: [] });
    await pairAndOpenGroup(page, hub, group.title);
    const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
    await expect(row(olderMessage.id)).toContainText("@远端助手 · 示例远端 旧版提及");
    await expect(row(olderMessage.id)).not.toContainText("remote:");
    await expect(row(reply.id).getByRole("button", { name: "查看回复对应的消息", exact: true })).toHaveText("回复：@远端助手 · 示例远端 旧版提及");
    await expect(row(quoting.id).locator(".message-reference")).toContainText("@远端助手 · 示例远端 旧版提及");
    for (const id of [reply.id, quoting.id]) await expect(row(id)).not.toContainText("remote:");
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await composer.fill("@远端");
    await page.getByRole("button", { name: "远端助手 · 示例远端", exact: true }).click();
    await expect(composer).toHaveValue("@远端助手\u00a0·\u00a0示例远端 ");
    await composer.press("End");
    await composer.pressSequentially("请检查结尾");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await hub.store.snapshot("owner", group.id)).messages
      .find(message => message.blocks.some(block => block.type === "text" && block.text.includes("请检查结尾"))))
      .toMatchObject({ groupRecipientKeys: [member.memberKey], blocks: [{ type: "text", text: "@远端助手\u00a0·\u00a0示例远端 请检查结尾" }] });
    const sent = page.locator("article.message").filter({ hasText: "请检查结尾" });
    await expect(sent).toContainText("@远端助手 · 示例远端 请检查结尾");
    await expect(sent).not.toContainText("remote:");
    await expect.poll(async () => (await hub.crossHostGroups.getState("owner", group.id, false)).questions
      .map(question => question.memberKey)).toEqual([member.memberKey]);
  } finally {
    await page.close();
    await hub.close();
    await peer.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** Sends the composer and returns the recipients the Host stored for that text. */
async function sendAndReadRecipients(page: Page, hub: HubServer, groupId: string, text: string) {
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  let keys: string[] | undefined;
  await expect.poll(async () => {
    const sent = (await hub.store.snapshot("owner", groupId)).messages.find(message => message.blocks.some(block => block.type === "text" && block.text === text));
    keys = sent ? sent.groupRecipientKeys ?? [] : undefined;
    return !!sent;
  }).toBe(true);
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");
  return keys;
}

test("「回复 {名}」 on a message addresses that one message; the recipient menu choice stays", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-reply-once-"));
  const { hub, peer, group } = await fixture(root);
  try {
    await hub.store.db.run("UPDATE bots SET online=1 WHERE id IN ('alpha','beta')");
    const { message: source } = await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "reply_once_source", text: "请看开场", mentions: [], attachments: [] });
    const answer = await hub.store.publishBotMessage("alpha", { conversationId: group.id, replyTo: source.id, blocks: [{ type: "text", text: "研究助手：开场需要压缩" }] });
    await pairAndOpenGroup(page, hub, group.title);
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    const chosen = page.getByRole("button", { name: /^让谁回复/ });
    const row = page.locator(`[data-message-id="${answer.id}"]`);
    const replyFromBubble = async () => { await row.hover(); await row.getByRole("button", { name: /^回复 研究助手/ }).click(); };
    const send = (text: string) => sendAndReadRecipients(page, hub, group.id, text);

    // The draft stays; only this message goes to the member.
    await composer.fill("第一条：按你的意见改");
    await replyFromBubble();
    await expect(composer).toHaveValue("第一条：按你的意见改");
    await expect(chosen).toHaveAccessibleName(/让谁回复：研究助手/);
    expect(await send("第一条：按你的意见改")).toEqual(["local:alpha"]);
    await expect(chosen).not.toHaveAccessibleName(/研究助手/);
    await composer.fill("第二条：普通消息");
    expect(await send("第二条：普通消息")).toEqual([]);

    // A choice made in the recipient menu is kept for later messages, as before.
    await chosen.click();
    const menu = page.getByRole("group", { name: "回复的 Bot", exact: true });
    await menu.getByRole("checkbox", { name: /写作助手/ }).click();
    await page.keyboard.press("Escape");
    await composer.fill("第三条");
    expect(await send("第三条")).toEqual(["local:beta"]);
    await composer.fill("第四条");
    expect(await send("第四条")).toEqual(["local:beta"]);

    // A message reply overrides it once, then the menu choice applies again.
    await composer.fill("第五条");
    await replyFromBubble();
    await expect(chosen).toHaveAccessibleName(/让谁回复：研究助手/);
    expect(await send("第五条")).toEqual(["local:alpha"]);
    await expect(chosen).toHaveAccessibleName(/让谁回复：写作助手/);
    await composer.fill("第六条");
    expect(await send("第六条")).toEqual(["local:beta"]);

    // The one-off target is part of the saved draft until it is sent.
    await replyFromBubble();
    // Reload only after the draft write has landed.
    await expect.poll(() => page.evaluate(async id => {
      const request = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      for (const entry of await indexedDB.databases()) {
        const db = await request(indexedDB.open(entry.name!));
        if (!db.objectStoreNames.contains("conversationDrafts")) { db.close(); continue; }
        const saved = await request(db.transaction("conversationDrafts").objectStore("conversationDrafts").get(id)) as { replyRecipient?: { id: string } } | undefined;
        db.close(); return saved?.replyRecipient?.id ?? null;
      }
      return null;
    }, group.id)).toBe("alpha");
    await page.reload(); await waitForClientOnline(page); await selectConversation(page, group.title);
    await expect(chosen).toHaveAccessibleName(/让谁回复：研究助手/);
    await composer.fill("第七条");
    expect(await send("第七条")).toEqual(["local:alpha"]);
    await expect(chosen).toHaveAccessibleName(/让谁回复：写作助手/);
  } finally {
    await page.close();
    await hub.close();
    await peer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.describe("phone viewport", () => {
  test.use({ serviceWorkers: "block", viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true });
  test("「回复 {名}」 from the message sheet addresses that one message", async ({ page }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "group-reply-once-phone-"));
    const { hub, peer, group } = await fixture(root);
    try {
      await hub.store.db.run("UPDATE bots SET online=1 WHERE id IN ('alpha','beta')");
      const { message: source } = await hub.store.sendMessage("owner", { conversationId: group.id, clientMsgId: "reply_once_phone_source", text: "请看开场", mentions: [], attachments: [] });
      const answer = await hub.store.publishBotMessage("alpha", { conversationId: group.id, replyTo: source.id, blocks: [{ type: "text", text: "研究助手：开场需要压缩" }] });
      await pairAndOpenGroup(page, hub, group.title);
      const composer = page.getByRole("textbox", { name: "消息", exact: true });
      const chosen = page.getByRole("button", { name: /^让谁回复/ });
      await composer.fill("手机：按你的意见改");
      await holdMessage(page, page.locator(`[data-message-id="${answer.id}"]`));
      await page.getByRole("dialog", { name: "消息操作", exact: true }).getByRole("button", { name: /^回复 研究助手/ }).click();
      await expect(composer).toHaveValue("手机：按你的意见改");
      await expect(chosen).toHaveAccessibleName(/让谁回复：研究助手/);
      expect(await sendAndReadRecipients(page, hub, group.id, "手机：按你的意见改")).toEqual(["local:alpha"]);
      await expect(chosen).not.toHaveAccessibleName(/研究助手/);
      await composer.fill("手机：普通消息");
      expect(await sendAndReadRecipients(page, hub, group.id, "手机：普通消息")).toEqual([]);
    } finally {
      await page.close();
      await hub.close();
      await peer.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("changes the room default from the conversation and preserves a concurrent choice", async ({ page }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "room-default-replies-"));
  const { hub, peer, group, member } = await fixture(root);
  try {
    await pairAndOpenGroup(page, hub, group.title);
    const open = page.getByRole("button", { name: "设置全群默认回复", exact: true });
    const dialog = page.getByRole("dialog", { name: "全群默认回复", exact: true });
    await open.click();
    const remoteChoice = dialog.getByRole("button", { name: /远端助手/ });
    await expect(remoteChoice).toBeVisible();
    if (process.env.GROUP_ACTIVITY_SCREENSHOTS) {
      await page.screenshot({ animations: "disabled", path: path.join(process.env.GROUP_ACTIVITY_SCREENSHOTS, "room-default-replies.png") });
    }
    await remoteChoice.click();
    await expect(dialog).toHaveCount(0);
    const first = await hub.store.groupSettings("owner", group.id);
    expect(first).toMatchObject({ policy: { mode: "designated" }, designatedMemberKey: member.memberKey });
    await open.click();
    await expect(remoteChoice).toHaveAttribute("aria-pressed", "true");
    // Another device selects a different default while this menu is open.
    await hub.store.updateGroup("owner", group.id, {
      title: group.title, expectedTitle: group.title, botIds: group.botIds, expectedBotIds: group.botIds,
      policy: first.policy, expectedRevision: first.revision, designatedMemberKey: "local:alpha", expectedDesignatedMemberKey: member.memberKey,
    });
    await dialog.getByRole("button", { name: "全员回复", exact: true }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect((await hub.store.groupSettings("owner", group.id)).designatedMemberKey).toBe("local:alpha");
    await dialog.getByRole("button", { name: "重新读取", exact: true }).click();
    await dialog.getByRole("button", { name: "全员回复", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await hub.store.groupSettings("owner", group.id)).policy.mode).toBe("parallel");
  } finally {
    await Promise.all([hub.close(), peer.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
