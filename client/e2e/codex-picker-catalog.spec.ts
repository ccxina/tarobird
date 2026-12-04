import { expect, test, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { HubServer } from "../../src/hub/server.js";
import { attachGateway } from "../../src/gateway/service.js";
import { createCoreServiceRuntime } from "../../src/core/runtime.js";
import { hashSecret } from "../../src/hub/auth.js";
import { composerModelFixture } from "./fixtures/composer-model.js";
import { clickAppAction } from "./fixtures/desktop-actions.js";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";
import { preparePairing } from "./fixtures/pairing-invite.js";

test.use({ serviceWorkers: "block" });
const menu = (page: Page) => page.locator(".composer-settings-menu");
const trigger = (page: Page) => page.locator(".host-workspace:not([hidden]) .composer-model-trigger");
const alternatives = (page: Page) => menu(page).locator("button[aria-pressed]:enabled");
const choice = (page: Page, model: string) => menu(page).getByRole("button", { name: new RegExp(`^${model}(?: |$)`) });
const routePattern = /\/api\/(?:bots\/alpha\/codex-model|conversations\/[^/?]+\/model)(?:\?|$)/;

test("a held first read opens a quiet cold Codex menu and submits no speculative write", async ({page}) => {
  const release = Promise.withResolvers<void>();
  let writes = 0, inactive = 0;
  await page.route(routePattern, async route => {
    if (route.request().method() === "PUT") writes++;
    if (route.request().url().includes("?refresh=1")) await release.promise;
    await route.continue();
  });
  await page.route("**/api/bots/beta/codex-model*", async route => { inactive++; await route.continue(); });
  const f = await composerModelFixture(page);
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(menu(page)).toBeVisible();
    await expect(menu(page).getByRole("status")).toHaveText("正在读取…");
    await expect(alternatives(page)).toHaveCount(0);
    expect(await f.probes()).toBe(0);
    expect({writes, inactive}).toEqual({writes:0, inactive:0});
    release.resolve();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await choice(page, "gpt-6-luna").click();
    await expect(menu(page)).toHaveCount(0);
    expect((await f.hub.store.conversation("owner", f.direct.id)).modelOverrides?.alpha).toBe("gpt-6-luna");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol", effort:"high"});
    expect({writes, inactive}).toEqual({writes:1, inactive:0});
    expect(await f.probes()).toBe(1);
  } finally { release.resolve(); await f.dispose(); }
});

test("a saved provider catalog is usable in a new chat and after reloading with the live check held", async ({page}) => {
  const release = Promise.withResolvers<void>();
  const f = await composerModelFixture(page);
  let refreshes = 0;
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.keyboard.press("Escape");
    await selectConversation(page, f.other.title);
    const file = path.join(f.root, "alpha", "codex-picker-catalog.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...saved, readAt: Date.now() - 6 * 60_000 }));
    await page.route(routePattern, async route => {
      if (route.request().url().includes("?refresh=1")) { refreshes++; await release.promise; }
      await route.continue().catch(() => undefined);
    });
    const chat = await f.hub.store.createConversation("owner", ["alpha"], "新对话模型", "new_chat");
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);
    await expect.poll(() => refreshes).toBeGreaterThan(0);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    expect(await f.probes()).toBe(1);
    await page.keyboard.press("Escape");

    await page.reload();
    await waitForClientOnline(page);
    await expect(page.getByRole("heading", {name:chat.title, exact:true, level:1})).toBeVisible();
    await trigger(page).click();
    await choice(page, "fixture-alpha-model").click();
    await expect(menu(page)).toHaveCount(0);
    expect((await f.hub.store.conversation("owner", chat.id)).modelOverrides?.alpha).toBe("fixture-alpha-model");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol"});
    expect(await f.probes()).toBe(1);
  } finally { await f.dispose(); release.resolve(); }
});

test("an opaque account gets a fresh catalog in each composer and can still save", async ({page}) => {
  const f = await composerModelFixture(page);
  const release = Promise.withResolvers<void>();
  try {
    await writeFile(path.join(f.codexHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.keyboard.press("Escape");
    await selectConversation(page, f.other.title);

    const chat = await f.hub.store.createConversation("owner", ["alpha"], "新的隔离目录对话", "opaque_view");
    let waiting = 0;
    await page.route(routePattern, async route => {
      if (route.request().url().includes("?refresh=1")) { waiting++; await release.promise; }
      await route.continue().catch(() => undefined);
    });
    await page.reload();
    await waitForClientOnline(page);
    await selectConversation(page, chat.title);
    await expect.poll(() => waiting).toBe(1);
    await trigger(page).click();
    await expect(menu(page)).toBeVisible();
    await expect(alternatives(page)).toHaveCount(0);

    release.resolve();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await choice(page, "fixture-alpha-model").click();
    await expect(menu(page)).toHaveCount(0);
    expect((await f.hub.store.conversation("owner", chat.id)).modelOverrides?.alpha).toBe("fixture-alpha-model");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol"});
  } finally { release.resolve(); await f.dispose(); }
});

test("an account change revokes visible choices and a failed new probe cannot supply fallback rows", async ({page}) => {
  const release = Promise.withResolvers<void>();
  const f = await composerModelFixture(page);
  let writes = 0;
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeVisible();
    await page.route(routePattern, async route => {
      if (route.request().method() === "PUT") writes++;
      if (route.request().url().includes("?refresh=1")) await release.promise;
      await route.continue();
    });
    await writeFile(path.join(f.codexHome, "probe-mode"), "error");
    await f.setAccount("beta");
    await expect(choice(page, "fixture-alpha-model")).toHaveCount(0);
    await expect(alternatives(page)).toHaveCount(0);
    release.resolve();
    await expect(menu(page).getByRole("alert")).toContainText("未能完整读取主机的 Codex CLI 模型目录");
    expect(writes).toBe(0);
    expect(await f.probes()).toBe(2);

    // Use a distinct credential scope so the previous probe's cooldown cannot affect this retry.
    await f.setAccount("gamma");
    await writeFile(path.join(f.codexHome, "probe-mode"), "");
    await menu(page).getByRole("button", {name:"重新读取", exact:true}).click();
    await expect(choice(page, "fixture-gamma-model")).toBeEnabled();
    await expect(choice(page, "fixture-alpha-model")).toHaveCount(0);
    await f.hub.store.db.run("UPDATE users SET role='member' WHERE id='owner'");
    const reconnect = page.waitForEvent("websocket", {predicate: ws => ws.url().endsWith("/ws")});
    for (const client of f.hub["clients"]) client.ws.close(1012);
    await reconnect;
    await waitForClientOnline(page);
    await expect(menu(page)).toHaveCount(0);
    await expect(page.locator(".composer-model-trigger:enabled")).toHaveCount(0);
    expect(writes).toBe(0);
  } finally { release.resolve(); await f.dispose(); }
});

test("a newly empty native list clears a saved list and rejects an already submitted revision", async ({page, context}) => {
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const f = await composerModelFixture(page);
  const peer = await context.newPage();
  let status: number | undefined;
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.route(routePattern, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      started.resolve();
      await release.promise;
      const response = await route.fetch();
      status = response.status();
      await route.fulfill({response});
    });
    await choice(page, "gpt-6-luna").click();
    await started.promise;
    const file = path.join(f.root, "alpha", "codex-picker-catalog.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    await writeFile(path.join(f.codexHome, "probe-mode"), "empty");
    await writeFile(file, JSON.stringify({ ...saved, readAt: Date.now() - 6 * 60_000 }));
    await peer.goto(f.hub.url);
    await waitForClientOnline(peer);
    await selectConversation(peer, f.direct.title);
    await expect.poll(f.probes).toBeGreaterThanOrEqual(2);
    await expect(choice(page, "fixture-alpha-model")).toHaveCount(0);
    release.resolve();
    await expect(menu(page).getByRole("alert")).toBeVisible();
    await expect.poll(() => status).toBe(409);
    expect((await f.hub.store.conversation("owner", f.direct.id)).modelOverrides?.alpha).toBeUndefined();
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol", effort:"high"});
  } finally { release.resolve(); await peer.close(); await f.dispose(); }
});

test("a confirmed catalog change removes the old option from another open menu", async ({page, context}) => {
  const f = await composerModelFixture(page);
  const peer = await context.newPage();
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await peer.goto(f.hub.url);
    await waitForClientOnline(peer);
    await expect(peer.getByRole("heading", {name:f.direct.title, exact:true, level:1})).toBeVisible();
    const file = path.join(f.root, "alpha", "codex-picker-catalog.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    await writeFile(path.join(f.codexHome, "probe-mode"), "limited");
    await writeFile(file, JSON.stringify({ ...saved, readAt: Date.now() - 6 * 60_000 }));
    await peer.reload();
    await waitForClientOnline(peer);
    await expect.poll(f.probes).toBe(2);
    await expect(choice(page, "fixture-alpha-model")).toHaveCount(0);
    await expect(choice(page, "gpt-6-luna")).toBeEnabled();
  } finally { await peer.close(); await f.dispose(); }
});

test("a Bot workspace change stops reuse and a legacy Gateway never supplies fallback choices", async ({page}) => {
  const f = await composerModelFixture(page);
  const release = Promise.withResolvers<void>();
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.route(routePattern, async route => {
      if (route.request().url().includes("?refresh=1")) await release.promise;
      await route.continue().catch(() => undefined);
    });
    const workspacePath = path.join(f.root, "another-workspace");
    await mkdir(workspacePath);
    const config = path.join(f.root, "alpha", "config.json");
    await writeFile(config, JSON.stringify({ ...await f.config("alpha"), workspacePath }));
    await expect(choice(page, "fixture-alpha-model")).toHaveCount(0);
    expect(await f.probes()).toBe(1);
    f.hub["bots"].get("alpha")!.codexPicker = false;
    release.resolve();
    await expect(menu(page).getByRole("alert")).toContainText("尚不支持读取 Codex CLI 模型目录");
    await expect(alternatives(page)).toHaveCount(0);
    expect(await f.probes()).toBe(1);
  } finally { release.resolve(); await f.dispose(); }
});

test("a held warm read cannot overwrite a confirmed save", async ({page}) => {
  const f = await composerModelFixture(page);
  const release = Promise.withResolvers<void>(), returned = Promise.withResolvers<void>();
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 10_000;
    });
    const started = Promise.withResolvers<void>();
    await page.route(routePattern, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      started.resolve();
      await release.promise;
      await route.fulfill({response}).catch(() => undefined);
      returned.resolve();
    });
    await trigger(page).click();
    await started.promise;
    await choice(page, "gpt-6-luna").click();
    await expect(menu(page)).toHaveCount(0);
    expect((await f.hub.store.conversation("owner", f.direct.id)).modelOverrides?.alpha).toBe("gpt-6-luna");
    expect(await f.config("alpha")).toMatchObject({model:"gpt-6.1-sol"});
    release.resolve();
    await returned.promise;
    await trigger(page).click();
    await expect(choice(page, "gpt-6-luna")).toHaveAttribute("aria-pressed", "true");
    expect(await f.probes()).toBe(1);
  } finally { release.resolve(); await f.dispose(); }
});

test("another paired Host with the same Bot ID starts without the previous Host's catalog", async ({page}) => {
  const f = await composerModelFixture(page);
  const remote = await HubServer.start({stateDir:path.join(f.root,"remote"), origins:[f.hub.url]});
  const release = Promise.withResolvers<void>();
  let gateway: Awaited<ReturnType<typeof attachGateway>> | undefined;
  try {
    await selectConversation(page, f.direct.title);
    await trigger(page).click();
    await expect(choice(page, "fixture-alpha-model")).toBeEnabled();
    await page.keyboard.press("Escape");
    const stateDir = path.join(f.root, "second-bot"), secret = randomBytes(32).toString("base64url");
    const defaults = {engine:"codex", model:"gpt-6-sol", effort:"high"} as const;
    await mkdir(path.join(stateDir, "workspace"), {recursive:true});
    await writeFile(path.join(stateDir, "config.json"), JSON.stringify(defaults));
    await remote.store.db.run("INSERT INTO bots(id,name,secret_hash) VALUES('alpha','Fixture remote',?)", [hashSecret(secret)]);
    await remote.store.createConversation("owner", ["alpha"], "远端模型", "direct");
    gateway = await attachGateway({ ...defaults, stateDir, url:remote.instanceUrl.replace("http","ws")+"/instance",
      secret, botId:"alpha", runtime:createCoreServiceRuntime(), bridge:{handleAuthorizedMessage:async()=>({text:"unused"})} });
    await page.route(`${remote.url}/api/bots/alpha/codex-model*`, async route => {
      if (route.request().url().includes("?refresh=1")) await release.promise;
      await route.continue();
    });
    const add = page.locator(".host-workspace:not([hidden])").getByRole("button", {name:"连接另一台主机", exact:true});
    await clickAppAction(page, "连接另一台主机", add);
    await page.getByLabel("主机名称", {exact:true}).fill("另一台测试主机");
    await page.getByLabel("Hub 地址", {exact:true}).fill(remote.url);
    await preparePairing(page, remote);
    await page.getByRole("button", {name:"配对此设备", exact:true}).click();
    await remote.auth.approve(await page.getByLabel("配对码", {exact:true}).innerText(), "local-owner");
    await page.getByLabel("配对码", {exact:true}).waitFor({state:"hidden"});
    await waitForClientOnline(page);
    await expect(page.getByRole("heading", {name:"远端模型", exact:true, level:1})).toBeVisible();
    await trigger(page).click();
    await expect(menu(page).getByRole("status")).toHaveText("正在读取…");
    await expect(alternatives(page)).toHaveCount(0);
    expect(await f.probes()).toBe(1);
    release.resolve();
    await expect(menu(page).getByRole("button", { name: /使用 Bot 默认.*gpt-6-sol/ })).toHaveAttribute("aria-pressed", "true");
    await expect(choice(page, "gpt-6-sol")).toBeEnabled();
    expect(await f.probes()).toBe(2);
  } finally {
    release.resolve();
    await gateway?.disconnect();
    await remote.close();
    await f.dispose();
  }
});
