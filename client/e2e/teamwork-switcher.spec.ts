import { expect, test as base, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import type { TeamworkDetail, TeamworkWorkflow } from "../../src/client-protocol/teamwork.js";
import { initializeHost } from "../../src/host-cli/setup.js";
import { messageHostId } from "../../src/hub/bot-messages.js";
import { HubServer } from "../../src/hub/server.js";
import { startHubControl } from "../../src/hub/service.js";
import { browserPairingLink } from "../src/web-browser.js";
import { waitForClientOnline } from "./fixtures/mobile.js";
import { fixtureInvitation } from "./fixtures/pairing-invite.js";

const titleField = (page: Page) => page.getByRole("textbox", { name: "工作流名称", exact: true });
const goalField = (page: Page) => page.getByRole("textbox", { name: "Team work 总任务目标", exact: true });
const leaveDialog = (page: Page) => page.getByRole("dialog", { name: "有未保存的工作流修改", exact: true });

function picker(page: Page) {
  const label = { name: "工作流菜单", exact: true };
  return page.getByRole("button", label).or(page.getByRole("combobox", label));
}

function workflowChoice(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true }).or(page.getByRole("option", { name, exact: true }));
}

const test = base.extend<{ host: {
  publicKey: string;
  openCanvas(): Promise<void>;
  create(name: string, nodes?: TeamworkWorkflow["nodes"]): Promise<TeamworkWorkflow>;
  list(): Promise<{ items: TeamworkWorkflow[] }>;
  show(id: string): Promise<TeamworkDetail>;
  editorInputs: unknown[];
} }>({
  host: async ({ page }, use) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tw-switcher-"));
    const stateDir = path.join(root, "host");
    const keyFile = path.join(root, "editor.key");
    const configFile = path.join(root, "workflow.json");
    const exec = promisify(execFile);
    const cli = (...args: string[]) => exec(process.execPath, [
      path.resolve("../bin/tarobot.mjs"), ...args, "--state-dir", stateDir,
    ], { timeout: 15_000 });
    const teamwork = async <T>(...args: string[]): Promise<T> => JSON.parse((await cli("teamwork", ...args, "--json")).stdout);
    const create = async (name: string, nodes: TeamworkWorkflow["nodes"] = []) => {
      await writeFile(configFile, JSON.stringify({ name, nodes, edges: [] }));
      return teamwork<TeamworkWorkflow>("create", "--from", configFile);
    };

    let hub: HubServer | undefined;
    let stopControl: (() => Promise<void>) | undefined;
    let bot: WebSocket | undefined;
    try {
      await initializeHost(stateDir, "Switcher Fixture");
      await cli("hub", "bots", "register", "fixture_editor", "--name", "Fixture Editor", "--key-file", keyFile);
      hub = await HubServer.start({ stateDir, clientDir: path.resolve("dist") });
      await hub.store.db.run("INSERT INTO managed_bots VALUES(?,?,?,?)", ["fixture_editor", "owner", "fixture_editor", "{}"]);
      const liveHub = hub;
      stopControl = await startHubControl(stateDir, {
        running: true, pid: process.pid, url: hub.url, instanceUrl: hub.instanceUrl, publicKey: hub.auth.publicKey,
      }, () => {}, { enrollController: input => liveHub.enrollLocalController(input) });
      await cli("enroll");

      // Hold a real assistant input open with a fixture Bot on the Host instance socket.
      const secret = (await readFile(keyFile, "utf8")).trim();
      bot = new WebSocket(hub.instanceUrl.replace(/^http/, "ws") + "/instance");
      await once(bot, "open");
      const ready = once(bot, "message");
      bot.send(JSON.stringify({ v: 1, type: "instance.hello", botId: "fixture_editor", secret, engine: "codex", model: "fixture", effort: "" }));
      expect(JSON.parse(String((await ready)[0]))).toMatchObject({ type: "instance.ready" });
      const editorInputs: unknown[] = [];
      bot.on("message", raw => {
        const frame = JSON.parse(String(raw));
        if (frame.type === "instance.message") editorInputs.push(frame.message);
      });

      const openCanvas = async () => {
        const { invite } = await fixtureInvitation(liveHub);
        await page.goto(browserPairingLink(liveHub.url, {
          v: 1, kind: "connect", hubPublicKey: liveHub.auth.publicKey, routes: [{ name: "Direct", url: liveHub.url }], invite,
        }));
        await page.getByRole("button", { name: "配对此设备", exact: true }).click();
        const pairingCode = page.getByLabel("配对码", { exact: true });
        await liveHub.auth.approve(await pairingCode.innerText(), "local-owner");
        await expect(pairingCode).toBeHidden({ timeout: 15_000 });
        await waitForClientOnline(page);
        await page.getByRole("button", { name: "打开 Team work", exact: true }).click();
      };
      await use({
        publicKey: hub.auth.publicKey, openCanvas, create, editorInputs,
        list: () => teamwork("list"), show: id => teamwork("show", id),
      });
    } finally {
      bot?.terminate();
      await page.close();
      await stopControl?.();
      await hub?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

test.use({ serviceWorkers: "block" });

test("offers the first workflow created by the CLI while an unsaved canvas is open", async ({ page, host }) => {
  expect((await host.list()).items).toEqual([]);
  await host.openCanvas();
  const title = titleField(page);
  const goal = goalField(page);
  const switcher = picker(page);
  await title.fill("First unsaved draft");
  await goal.fill("Goal for the first draft");

  const first = await host.create("First saved workflow");
  await expect(switcher).toBeVisible();
  await switcher.click();
  const choice = workflowChoice(page, first.name);
  await expect(choice).toBeVisible();
  await choice.click();
  const leave = leaveDialog(page);
  await expect(leave).toBeVisible();
  await leave.getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(title).toHaveValue("First unsaved draft");
  await expect(goal).toHaveValue("Goal for the first draft");
  expect((await host.list()).items.map(workflow => workflow.id)).toEqual([first.id]);
});

test("shows a slow CLI catalog update in the same open selector without disturbing the editor", async ({ page, host }) => {
  const active = await host.create("Active workflow", [{
    id: "editor_node", kind: "bot", hostId: messageHostId(host.publicKey), hostPublicKey: host.publicKey,
    hostName: "Switcher Fixture", botId: "fixture_editor", botName: "Fixture Editor", x: 120, y: 80,
  }]);
  await host.openCanvas();
  const switcher = picker(page);
  const title = titleField(page);
  const goal = goalField(page);
  await expect(title).toHaveValue(active.name);
  await title.fill("Unsaved canvas title");
  await goal.fill("Unsaved workflow goal");

  const assistant = page.getByRole("region", { name: "工作流编辑助手", exact: true });
  await assistant.getByRole("button", { name: /编辑助手/ }).click();
  await assistant.getByRole("button", { name: "交给", exact: true }).click();
  await page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option", { name: /Fixture Editor/ }).click();
  const request = assistant.getByRole("textbox");
  await request.fill("Add a review step.");
  await assistant.getByRole("button", { name: "交给 Bot 修改" }).click();
  await expect.poll(() => host.editorInputs.length).toBe(1);
  await expect(assistant).toHaveAttribute("data-tone", "busy");
  await page.getByRole("button", { name: "放大画布", exact: true }).click();
  const world = page.locator(".teamwork-canvas-world");
  const transform = await world.evaluate(element => element.style.transform);

  const created = await host.create("Created by the CLI");
  expect((await host.list()).items).toContainEqual(expect.objectContaining({ id: created.id, name: created.name }));
  const choice = workflowChoice(page, created.name);
  let catalogReads = 0;
  let responseReady = false;
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  await page.route(url => url.pathname === "/api/teamworks", async route => {
    if (route.request().method() !== "GET" || ++catalogReads !== 1) return route.continue();
    const response = await route.fetch();
    responseReady = true;
    await responseGate;
    await route.fulfill({ response });
  });

  try {
    await page.clock.install();
    await page.clock.fastForward(9_000);
    expect(catalogReads).toBe(0);
    await switcher.click();
    await expect.poll(() => responseReady).toBe(true);
    await expect(choice).not.toBeVisible();
    const delivered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/teamworks"
      && response.request().method() === "GET");
    releaseResponse();
    expect((await delivered).ok()).toBe(true);
    await expect(choice).toBeVisible();
    await expect(switcher).toHaveAttribute("aria-expanded", "true");
    expect(catalogReads).toBe(1);

    await choice.click();
    const leave = leaveDialog(page);
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "继续编辑", exact: true }).click();
    await expect(title).toHaveValue("Unsaved canvas title");
    await expect(goal).toHaveValue("Unsaved workflow goal");
    await expect(page.locator('.teamwork-node[data-node-id="editor_node"]')).toBeVisible();
    expect(await world.evaluate(element => element.style.transform)).toBe(transform);
    await expect(assistant).toHaveAttribute("data-tone", "busy");
    await expect(request).toHaveValue("Add a review step.");
    expect(host.editorInputs).toHaveLength(1);
    expect((await host.show(active.id)).workflow).toEqual(active);

    await switcher.click();
    await expect(choice).toBeVisible();
    await choice.click();
    await leave.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(title).toHaveValue(created.name);
  } finally {
    releaseResponse();
  }
});
