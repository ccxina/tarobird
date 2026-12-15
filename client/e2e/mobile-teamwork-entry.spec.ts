import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "./fixtures/vite.js";
import type { TeamworkNode, TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { HubServer } from "../../src/hub/server.js";
import { mobileHome, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block", hasTouch: true });

const fixtureDir = () => mkdtemp(fileURLToPath(new URL("../../../phone-teamwork-", import.meta.url)));
const nav = (page: Page) => mobileHome(page).getByRole("navigation", { name: "主导航" });
const list = (page: Page) => page.locator(".mobile-teamwork-list").filter({ visible: true });
const phoneWorkflow = (page: Page) => page.locator(".teamwork-phone");
const nativeBack = (page: Page) => page.evaluate(() =>
  !window.dispatchEvent(new Event("tarocub-native-back", { cancelable: true })));

async function pair(page: Page, hub: HubServer) {
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).waitFor();
  const address = page.getByLabel("Hub 地址", { exact: true });
  if (await address.isVisible()) await address.fill(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: /^(下一步：)?配对此设备$/ }).click();
  const code = page.getByLabel("配对码", { exact: true });
  await hub.auth.approve(await code.innerText(), "local-owner");
  await code.waitFor({ state: "hidden", timeout: 15000 });
  await waitForClientOnline(page);
}

function botNode(hub: HubServer, hostName: string, nodeId: string, x: number) {
  return {
    id: nodeId, kind: "bot", hostId: messageHostId(hub.auth.publicKey), hostPublicKey: hub.auth.publicKey,
    hostName, botId: "fixture_bot", botName: "Fixture Bot", conversationTitle: "", role: "", x, y: 80,
  } satisfies TeamworkNode;
}

async function create(hub: HubServer, name: string, nodes: TeamworkNode[] = [], requestId?: string) {
  return hub.teamworks.create("owner", { requestId, config: { name, nodes, edges: [] } });
}

async function recordActiveRun(hub: HubServer, workflow: TeamworkWorkflow, pending: boolean) {
  const node = workflow.nodes[0]!;
  await hub.teamworks.saveRun("owner", workflow.id, {
    run: {
      id: pending ? "twr_phone_pending" : "twr_phone_running", workflowId: workflow.id, goal: "Fixture goal",
      triggerMode: "manual", questionPolicy: "pause_branch", status: "running", startedAt: Date.now(),
      nodeStates: {
        [node.id]: {
          status: pending ? "blocked" : "running", roundsCompleted: 0,
          pendingApproval: pending ? { messageId: "fixture_question" } : undefined,
        },
      },
      edgeStates: {}, resolvedQuestions: [],
    },
  });
}

test("phone lists saved workflows across real paired Hosts and opens the exact origin without switching chat Hosts", async ({ page }) => {
  const root = await fixtureDir();
  const a = await HubServer.start({ stateDir: path.join(root, "a"), clientDir: path.resolve("dist") });
  let b: HubServer | undefined;
  try {
    b = await HubServer.start({ stateDir: path.join(root, "b"), origins: [a.url] });
    await a.profile.update({ name: "Fixture Alpha", revision: (await a.profile.read()).revision });
    await b.profile.update({ name: "Fixture Bravo", revision: (await b.profile.read()).revision });
    await page.setViewportSize({ width: 320, height: 690 });
    await page.goto(a.url);
    await pair(page, a);

    const tabs = nav(page).getByRole("button");
    await expect(tabs).toHaveText(["消息", "Bot", "工作流", "我的"]);
    for (const button of await tabs.all()) {
      const box = await button.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(320);
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    const workflows = /\/api\/teamworks(?:\?.*)?$/;
    await page.route(workflows, route => route.abort());
    await nav(page).getByRole("button", { name: "工作流", exact: true }).click();
    await expect(list(page).getByText("工作流暂时无法读取", { exact: true })).toBeVisible();
    await expect(list(page).getByRole("button", { name: "重试" })).toBeVisible();
    // A refresh can succeed before a user clicks Retry. Allow one automatic polling cycle.
    await page.unroute(workflows);
    await expect(list(page).getByText("暂无已保存的工作流", { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(list(page).getByRole("button", { name: "重试" })).toHaveCount(0);

    const duplicateRequest = "phone_cross_host_fixture";
    const running = await create(a, "Alpha Running", [botNode(a, "Fixture Alpha", "alpha_node", 40)], duplicateRequest);
    await recordActiveRun(a, running, false);
    const pending = await create(b, "Bravo Pending", [
      botNode(b, "Fixture Bravo", "bravo_node_1", 40),
      botNode(b, "Fixture Bravo", "bravo_node_2", 320),
      botNode(a, "Fixture Alpha", "alpha_node", 600),
    ], duplicateRequest);
    await recordActiveRun(b, pending, true);
    expect(pending.id).toBe(running.id);
    await create(a, "Alpha Idle");

    await nav(page).getByRole("button", { name: "我的", exact: true }).click();
    await mobileHome(page).getByRole("button", { name: "设备与网络", exact: true }).click();
    await page.getByRole("dialog", { name: "设备与网络", exact: true })
      .getByRole("button", { name: /^此设备连接另一台主机/ }).click();
    await pair(page, b);

    await nav(page).getByRole("button", { name: "消息", exact: true }).click();
    await mobileHome(page).locator("button.mh-host-trigger").click();
    await mobileHome(page).getByRole("menuitemradio", { name: "Fixture Alpha", exact: true }).click();
    const alphaWorkspace = page.locator(`.host-workspace[data-active-host="${messageHostId(a.auth.publicKey)}"]`);
    await expect(alphaWorkspace).toBeVisible();

    const writes: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname.startsWith("/api/teamworks") && request.method() !== "GET") writes.push(request.method());
    });
    await nav(page).getByRole("button", { name: "工作流", exact: true }).click();
    await expect(list(page).locator("strong")).toHaveText(["Bravo Pending", "Alpha Running", "Alpha Idle"]);
    const pendingRow = list(page).getByRole("button", { name: /Bravo Pending/ });
    await expect(pendingRow).toContainText("2 个 Bot · 2 台主机");
    await expect(pendingRow).toContainText("待处理");
    await expect(list(page).getByRole("button", { name: /Alpha Running/ })).toContainText("执行中");
    await expect(mobileHome(page).getByRole("button", { name: "新建", exact: true })).toHaveCount(0);
    const detail = page.waitForResponse(response => new URL(response.url()).pathname === `/api/teamworks/${pending.id}` && response.ok());
    await pendingRow.click();
    expect((await (await detail).json()).workflow.latestRun.goal).toBe("Fixture goal");
    await expect(phoneWorkflow(page).locator(".teamwork-phone-header strong")).toHaveText("Bravo Pending");

    await page.setViewportSize({ width: 900, height: 500 });
    await expect(phoneWorkflow(page).locator(".teamwork-phone-header strong")).toHaveText("Bravo Pending");
    await expect(page.getByRole("textbox", { name: "工作流名称", exact: true })).toHaveCount(0);
    expect(await nativeBack(page)).toBe(true);
    await expect(list(page).getByRole("button", { name: /Bravo Pending/ })).toBeVisible();

    await page.setViewportSize({ width: 320, height: 690 });
    await expect(alphaWorkspace).toBeVisible();
    await expect(nav(page).getByRole("button", { name: "工作流", exact: true })).toHaveAttribute("aria-current", "page");
    await b.close();
    await expect(list(page).getByRole("button", { name: /Bravo Pending/ })).toHaveCount(0);
    await expect(list(page).getByRole("button", { name: /Alpha Running/ })).toBeVisible();
    await expect(list(page)).toHaveAttribute("aria-busy", "false");
    await expect(list(page).getByRole("status")).toHaveCount(0);
    await expect(list(page).getByRole("button", { name: "重试" })).toHaveCount(0);
    expect(writes).toEqual([]);

    expect(await nativeBack(page)).toBe(true);
    await expect(mobileHome(page).locator(".mh-host-trigger")).toContainText("Fixture Alpha");
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect(page.getByRole("button", { name: "打开 Team work", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "工作流", exact: true })).toHaveCount(0);
  } finally {
    await page.close();
    await Promise.all([a.close(), b?.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

for (const platform of ["ios", "android"]) {
  test(`wide ${platform} opens the read-only list from the sidebar and returns to the original layout`, async ({ page }) => {
    const root = await fixtureDir();
    // Keep browser pairing and the real Hub transport while exercising the
    // native platform branch of App navigation on a wide viewport.
    const vite = await createServer({
      optimizeDeps: { entries: ["index.html"] },
      plugins: [{
        name: "fixture-native-teamwork-platform", enforce: "pre", transform(code, id) {
          // Only the shell sees a native form factor. The test browser has no
          // Capacitor network or secure storage bridge to handle pairing.
          if (id.endsWith("/src/HostApp.tsx")) return code.replaceAll("nativePlatform()", JSON.stringify(platform));
        },
      }],
      server: { host: "127.0.0.1", port: 0 },
    });
    let hub: HubServer | undefined;
    try {
      await vite.listen();
      const url = vite.resolvedUrls!.local[0]!;
      hub = await HubServer.start({ stateDir: path.join(root, "host"), origins: [new URL(url).origin] });
      await create(hub, "Wide Fixture");
      await page.setViewportSize({ width: 1024, height: 650 });
      await page.goto(url);
      await pair(page, hub);
      const sidebar = page.locator(".host-workspace:not([hidden]) .sidebar");
      await expect(sidebar.getByRole("button", { name: "打开 Team work", exact: true })).toHaveCount(0);
      await sidebar.getByRole("button", { name: "工作流", exact: true }).click();
      await list(page).getByRole("button", { name: /Wide Fixture/ }).click();
      await expect(phoneWorkflow(page).locator(".teamwork-phone-header strong")).toHaveText("Wide Fixture");
      await phoneWorkflow(page).getByRole("button", { name: "返回工作流列表", exact: true }).click();
      await expect(list(page).getByRole("button", { name: /Wide Fixture/ })).toBeVisible();
      expect(await nativeBack(page)).toBe(true);
      await expect(sidebar.getByRole("button", { name: "工作流", exact: true })).toBeVisible();
    } finally {
      await page.close();
      await Promise.all([hub?.close(), vite.close()]);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("workflow tab acknowledges only visible occurrences and keeps the actual rows intact", async ({ page }) => {
  const root = await fixtureDir();
  const hub = await HubServer.start({ stateDir: root, clientDir: path.resolve("dist") });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const workflow = await create(hub, "Phone badge", [botNode(hub, "Studio", "first", 30), botNode(hub, "Studio", "second", 300)]);
    const startedAt = Date.now() - 30_000;
    const write = async (id: string, state: "running" | "failed" | "completed", question?: string, age = 0) => {
      const finishedAt = state === "running" ? undefined : Date.now() - age;
      await hub.teamworks.saveRun("owner", workflow.id, { run: {
        id, workflowId: workflow.id, startedAt: startedAt + Number(id.slice(-1)), finishedAt, status: state,
        goal: "Demo", triggerMode: "manual", questionPolicy: "pause_branch", edgeStates: {}, resolvedQuestions: [],
        nodeStates: Object.fromEntries(workflow.nodes.map(node => [node.id, {
          status: question ? "blocked" : state, roundsCompleted: 0, finishedAt,
          pendingApproval: question ? { messageId: question + node.id, ...(node.id === "first" ? { kind: "text_reply", detail: "Review?" } : {}) } : undefined,
        }])),
      } });
      await page.evaluate(() => window.dispatchEvent(new Event("tarobird:teamworks-changed")));
    };
    await page.goto(hub.url);
    await pair(page, hub);
    const tab = nav(page).getByRole("button", { name: "工作流", exact: true });
    const messages = nav(page).getByRole("button", { name: "消息", exact: true });
    const mark = tab.locator(".mh-workflow-badge");
    await expect(tab).toBeVisible();
    await expect(mark).toHaveCount(0);
    await write("twr_mobile_1", "running");
    await expect(mark).toHaveAttribute("data-state", "running");
    const compact = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/teamworks" && url.searchParams.get("summary") === "1" && response.ok();
    });
    await write("twr_mobile_1", "running", "q1");
    await expect(mark).toHaveAttribute("data-state", "pending");
    await expect(mark).toHaveText("2");
    await expect(tab).toHaveAccessibleDescription("2 项待处理");
    expect((await (await compact).json()).items[0].latestRun.goal).toBe("");
    await tab.tap();
    await expect(list(page)).toContainText("等你回复");
    await messages.tap();
    await expect(mark).toHaveCount(0);
    await write("twr_mobile_1", "running", "q2");
    await expect(mark).toHaveText("2");
    await write("twr_mobile_1", "failed");
    await expect(mark).toHaveAttribute("data-state", "failed");
    await expect(mark).toHaveText("1");
    await tab.tap();
    await expect(list(page)).toContainText("失败");
    await expect(mark).toHaveCount(0);
    await messages.tap();
    await page.reload();
    await waitForClientOnline(page);
    await expect(tab).toBeVisible();
    await expect(mark).toHaveCount(0);
    await write("twr_mobile_2", "completed");
    await expect(mark).toHaveAttribute("data-state", "completed");
    await tab.tap();
    await expect(list(page)).toContainText("已完成");
    await messages.tap();
    await expect(mark).toHaveCount(0);
    await write("twr_mobile_3", "completed", undefined, 9_000);
    await expect(mark).toHaveAttribute("data-state", "completed");
    await expect(mark).toHaveCount(0);
    await tab.tap();
    await expect(list(page)).toContainText("已完成");
  } finally {
    await page.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
