import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubServer } from "../../src/hub/server.js";
import { openMobileHome, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });

async function pair(page: Page, hub: HubServer, phone: boolean) {
  await page.goto(hub.url);
  await preparePairing(page, hub);
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await hub.auth.approve(await page.getByLabel("配对码", { exact: true }).innerText(), "local-owner");
  await page.getByLabel("配对码", { exact: true }).waitFor({ state: "hidden" });
  if (!phone) await waitForClientOnline(page);
  else await openMobileHome(page);
}

async function openNewBot(page: Page, phone: boolean) {
  await page.getByRole("button", { name: "新建", exact: true }).filter({ visible: true }).click();
  if (phone) await page.getByRole("menuitem", { name: "新建 Bot", exact: true }).click();
  else await page.getByRole("button", { name: /^新建 Bot/ }).filter({ visible: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建 Bot", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const width of [1360, 320]) {
  test(`New Bot browses Host folders, labels existing Bot workspaces, warns on sharing, and keeps default private option (${width}px)`, async ({ browser }) => {
    test.setTimeout(90_000);
    const phone = width <= 760;
    const root = await mkdtemp(path.join(os.tmpdir(), `new-bot-workspace-${width}-`));
    const projectsRoot = path.join(root, "projects");
    const sharedDir = path.join(projectsRoot, "shared-app");
    const savedDir = path.join(projectsRoot, "saved-docs");
    const browsedDir = path.join(projectsRoot, "fresh-repo");
    const privateDir = path.join(root, "hub", "bots", "private_bot", "workspace");
    await Promise.all([
      mkdir(sharedDir, { recursive: true }),
      mkdir(savedDir, { recursive: true }),
      mkdir(browsedDir, { recursive: true }),
      mkdir(privateDir, { recursive: true }),
    ]);

    const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    try {
      await hub.store.db.run(
        "INSERT INTO bots(id,name,secret_hash,engine,online,workspace_path) VALUES('codex_a','Codex Bot','fixture','codex',1,?)",
        [path.resolve(sharedDir)],
      );
      await hub.store.db.run(
        "INSERT INTO bots(id,name,secret_hash,engine,online,workspace_path) VALUES('private_bot','Private Bot','fixture','codex',1,?)",
        [privateDir],
      );
      await hub.savedWorkspaces.add("owner", { path: savedDir, name: "Saved Docs" });

      const catalog = {
        workspacePathRoot: path.resolve(path.sep),
        managedPrivateWorkspaces: [{ botId: "private_bot", path: privateDir }],
        engines: [
          { id: "codex", available: true, models: [{ id: "gpt-6-astra", efforts: ["high"] }], defaultModel: "gpt-6-astra", defaultEffort: "high" },
          { id: "deepseek", available: true, models: [{ id: "dsh/model", efforts: [""] }], defaultModel: "dsh/model", defaultEffort: "" },
        ],
      };
      const createdPayloads: Array<Record<string, unknown>> = [];
      await page.route(/\/api\/bots(\/catalog)?(\?|$)/, async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/bots/catalog") {
          await route.fulfill({ status: 200, json: catalog });
          return;
        }
        if (url.pathname === "/api/bots" && route.request().method() === "POST") {
          const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
          createdPayloads.push(body);
          await route.fulfill({
            status: 201,
            json: {
              id: `bot_created_${createdPayloads.length}`,
              name: body.name,
              engine: body.engine,
              model: body.model ?? "",
              effort: body.effort ?? "",
              online: 1,
              workspacePath: body.workspace || path.join(root, "hub", "bots", `bot_created_${createdPayloads.length}`, "workspace"),
            },
          });
          return;
        }
        await route.continue();
      });

      let saveAttempts = 0;
      await page.route(`${hub.url}/api/workspaces`, async (route) => {
        if (route.request().method() === "POST" && ++saveAttempts === 1 && phone) {
          await route.fulfill({ status: 409, json: { error: "saved_workspaces_limit" } });
          return;
        }
        await route.continue();
      });

      await pair(page, hub, phone);
      const dialog = await openNewBot(page, phone);
      await expect(dialog.getByLabel("引擎", { exact: true })).toHaveValue("codex");

      // 1. Default private workspace is selected initially; saved and other Bots' workspaces are one-tap choices.
      const defaultChip = dialog.getByRole("button", { name: "Bot 自带工作区", exact: true });
      await expect(defaultChip).toHaveAttribute("aria-pressed", "true");
      const savedChip = dialog.getByRole("button", { name: "Saved Docs", exact: true });
      await expect(savedChip).toBeVisible();
      const botChip = dialog.getByRole("button", { name: /shared-app.*Codex Bot/ });
      await expect(botChip).toBeVisible();
      await expect(dialog.getByRole("button", { name: /workspace.*Private Bot/ })).toHaveCount(0);

      // 2. Picking another Bot's workspace shows a clear non-blocking shared-workspace note naming that Bot.
      await botChip.click();
      await expect(botChip).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.locator(".new-bot-shared-workspace")).toContainText("Codex Bot 也在使用这个工作区；同时改同一批文件可能互相覆盖。");
      await dialog.getByLabel("Bot 名称", { exact: true }).fill("DeepSeek Shared");
      await dialog.getByLabel("引擎", { exact: true }).selectOption("deepseek");
      await expect(dialog.getByRole("button", { name: "创建 Bot", exact: true })).toBeEnabled();

      // A manually typed alias identifies the same workspace before browsing.
      await dialog.locator("details summary", { hasText: "高级设置" }).click();
      const manual = dialog.getByLabel("工作区（可选）", { exact: true });
      await manual.fill(privateDir);
      await expect(dialog.getByText("这是 Private Bot 的私有工作区，含该 Bot 的指令文件。")).toBeVisible();
      await dialog.getByRole("button", { name: "浏览文件夹…", exact: true }).click();
      await expect(dialog.locator(".workspace-browser-used-bar")).toContainText("这是 Private Bot 的私有工作区");
      await dialog.getByRole("button", { name: "收起目录", exact: true }).click();
      await manual.fill(`${browsedDir}${path.sep}..${path.sep}shared-app`);
      await expect(botChip).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.locator(".new-bot-shared-workspace")).toContainText("Codex Bot");
      await dialog.locator("details summary", { hasText: "高级设置" }).click();
      await botChip.click();

      // 3. No horizontal overflow even in narrow 320px dialog.
      expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

      // 4. Browse folders on the Host without typing a path, observe Codex Bot badge, pick fresh-repo, and save it as a saved workspace.
      await dialog.getByRole("button", { name: "浏览文件夹…", exact: true }).click();
      const browserBox = dialog.locator(".workspace-browser");
      await expect(browserBox).toBeVisible();
      // Navigate to projectsRoot via browse route seed: open fresh-repo from projectsRoot by starting browse from sharedDir -> parent -> fresh-repo.
      await expect(browserBox.locator(".workspace-browser-path")).toHaveText(path.resolve(sharedDir));
      await expect(browserBox.locator(".workspace-browser-used-bar")).toContainText("Codex Bot");
      await browserBox.getByRole("button", { name: "返回上一级目录", exact: true }).click();
      await expect(browserBox.locator(".workspace-browser-path")).toHaveText(path.resolve(projectsRoot));
      await expect(browserBox.locator(".workspace-browser-entry", { hasText: "shared-app" })).toContainText("Codex Bot");
      await browserBox.locator(".workspace-browser-entry", { hasText: "fresh-repo" }).getByRole("button", { name: "选择", exact: true }).click();
      await expect(browserBox).toHaveCount(0);
      await expect(dialog.locator(".new-bot-shared-workspace")).toHaveCount(0);
      await expect(dialog.locator(".workspace-chip-hint")).toHaveText(path.resolve(browsedDir));

      const saveCheck = dialog.getByRole("checkbox", { name: "保存为常用工作区", exact: true });
      await expect(saveCheck).toBeVisible();
      await saveCheck.check();
      await dialog.getByRole("button", { name: "创建 Bot", exact: true }).click();
      await expect(dialog.getByRole("heading", { name: "DeepSeek Shared 已创建", exact: true })).toBeVisible();

      expect(createdPayloads[0]).toMatchObject({
        name: "DeepSeek Shared",
        engine: "deepseek",
        workspace: path.resolve(browsedDir),
      });
      if (phone) {
        await expect(dialog.getByRole("alert")).toContainText("Bot 已创建，目录尚未收藏。常用工作区数量已达上限");
        expect(createdPayloads).toHaveLength(1);
        expect((await hub.savedWorkspaces.list("owner")).map((item) => item.path)).not.toContain(path.resolve(browsedDir));
        await dialog.getByRole("button", { name: "重试收藏工作区", exact: true }).click();
        await expect(dialog.getByRole("alert")).toHaveCount(0);
        expect(createdPayloads).toHaveLength(1);
      }
      expect(saveAttempts).toBe(phone ? 2 : 1);
      await expect.poll(async () => (await hub.savedWorkspaces.list("owner")).map((item) => item.path)).toContain(path.resolve(browsedDir));

      // 5. Reopen New Bot and confirm leaving default selected creates with empty workspace (private Bot workspace).
      await dialog.getByRole("button", { name: "关闭新建对话", exact: true }).click();
      const dialog2 = await openNewBot(page, phone);
      await expect(dialog2.getByRole("button", { name: "Bot 自带工作区", exact: true })).toHaveAttribute("aria-pressed", "true");
      await dialog2.getByLabel("Bot 名称", { exact: true }).fill("Private Helper");
      await dialog2.getByRole("button", { name: "创建 Bot", exact: true }).click();
      await expect(dialog2.getByRole("heading", { name: "Private Helper 已创建", exact: true })).toBeVisible();
      expect(createdPayloads[1]).toMatchObject({ name: "Private Helper", workspace: "" });
    } finally {
      await context.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("New Bot recovers from invalid browse path, trims manual workspace input, and fits narrow 320px dark mode with long shared names", async ({ browser }) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "new-bot-workspace-edge-"));
  const sharedDir = path.join(root, "super-long-monorepo-workspace-folder-for-narrow-phone-check");
  const manualDir = path.join(root, "manual-target");
  await Promise.all([
    mkdir(sharedDir, { recursive: true }),
    mkdir(manualDir, { recursive: true }),
  ]);

  const hub = await HubServer.start({ stateDir: path.join(root, "hub"), clientDir: path.resolve("dist") });
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,online,workspace_path) VALUES('codex_long','Codex Architecture Bot','fixture','codex',1,?),('claude_long','Claude Review Helper','fixture','claude',1,?)",
      [path.resolve(sharedDir), path.resolve(sharedDir)],
    );

    let browseRequests = 0;
    const createdPayloads: Array<Record<string, unknown>> = [];
    await page.route(/\/api\/workspaces\/browse(\?|$)/, async (route) => {
      browseRequests += 1;
      await route.continue();
    });
    await page.route(/\/api\/bots(\/catalog)?(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/bots/catalog") {
        await route.fulfill({
          status: 200,
          json: {
            workspacePathRoot: path.resolve(path.sep),
            managedPrivateWorkspaces: [],
            engines: [{ id: "codex", available: true, models: [{ id: "gpt-6-astra", efforts: ["high"] }], defaultModel: "gpt-6-astra", defaultEffort: "high" }],
          },
        });
        return;
      }
      if (url.pathname === "/api/bots" && route.request().method() === "POST") {
        const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
        createdPayloads.push(body);
        await route.fulfill({
          status: 201,
          json: { id: "bot_edge_1", name: body.name, engine: body.engine, model: body.model ?? "", effort: body.effort ?? "", online: 1, workspacePath: body.workspace || "" },
        });
        return;
      }
      await route.continue();
    });

    await pair(page, hub, true);
    const dialog = await openNewBot(page, true);

    // 1. Two Bots sharing a long directory name fit cleanly in 320px dark mode without overflow.
    const sharedChip = dialog.getByRole("button", { name: /super-long-monorepo-workspace-folder/ });
    await sharedChip.click();
    expect((await sharedChip.locator("svg").boundingBox())?.width).toBe(13);
    await expect(dialog.locator(".new-bot-shared-workspace")).toContainText("Codex Architecture Bot");
    await expect(dialog.locator(".new-bot-shared-workspace")).toContainText("Claude Review Helper");
    await dialog.getByRole("button", { name: "浏览文件夹…", exact: true }).click();
    const browserBox = dialog.locator(".workspace-browser");
    await expect(browserBox.locator(".workspace-browser-used-bar")).toContainText("Codex Architecture Bot");
    await expect(browserBox.locator(".workspace-browser-used-bar")).toContainText("Claude Review Helper");
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await dialog.getByRole("button", { name: "收起目录", exact: true }).click();

    // 2. Typing an invalid path in Advanced Settings -> Browse shows error -> Home recovers cleanly with bounded requests.
    await dialog.locator("details summary", { hasText: "高级设置" }).click();
    const manualInput = dialog.getByLabel("工作区（可选）", { exact: true });
    await manualInput.fill(path.join(root, "does-not-exist-404"));
    const countBeforeError = browseRequests;
    await dialog.getByRole("button", { name: "浏览文件夹…", exact: true }).click();
    await expect(dialog.locator(".workspace-browser-error")).toContainText("无法浏览主机上的该目录");
    await dialog.locator(".workspace-browser").getByRole("button", { name: "回到主目录", exact: true }).click();
    await expect(dialog.locator(".workspace-browser-path")).not.toHaveText("");
    await expect(dialog.locator(".workspace-browser-error")).toHaveCount(0);
    expect(browseRequests - countBeforeError).toBeLessThanOrEqual(4);
    await dialog.getByRole("button", { name: "收起目录", exact: true }).click();

    // 3. Manually typed workspace path with surrounding whitespace is trimmed on submit.
    await manualInput.fill(`  ${path.resolve(manualDir)}  `);
    await dialog.getByLabel("Bot 名称", { exact: true }).fill("Trimmed Path Bot");
    await dialog.getByRole("button", { name: "创建 Bot", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "Trimmed Path Bot 已创建", exact: true })).toBeVisible();
    expect(createdPayloads[0]).toMatchObject({
      name: "Trimmed Path Bot",
      workspace: path.resolve(manualDir),
    });
  } finally {
    await context.close();
    await hub.close();
    await rm(root, { recursive: true, force: true });
  }
});
