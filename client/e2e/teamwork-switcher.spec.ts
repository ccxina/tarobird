import { expect, test } from "@playwright/test";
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

test.use({ serviceWorkers: "block" });

test("refreshes the open Teamwork selector after a CLI create without disturbing the editor", async ({ page }) => {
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

    const earlier = await create("Earlier workflow");
    const active = await create("Active workflow", [{
      id: "editor_node", kind: "bot", hostId: messageHostId(hub.auth.publicKey), hostPublicKey: hub.auth.publicKey,
      hostName: "Switcher Fixture", botId: "fixture_editor", botName: "Fixture Editor", x: 120, y: 80,
    }]);

    const { invite } = await fixtureInvitation(hub);
    await page.goto(browserPairingLink(hub.url, {
      v: 1, kind: "connect", hubPublicKey: hub.auth.publicKey, routes: [{ name: "Direct", url: hub.url }], invite,
    }));
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const pairingCode = page.getByLabel("配对码", { exact: true });
    await hub.auth.approve(await pairingCode.innerText(), "local-owner");
    await expect(pairingCode).toBeHidden({ timeout: 15_000 });
    await waitForClientOnline(page);
    await page.getByRole("button", { name: "打开 Team work", exact: true }).click();

    const switcher = page.getByRole("combobox", { name: "切换工作流", exact: true });
    const title = page.getByRole("textbox", { name: "工作流名称", exact: true });
    const goal = page.getByRole("textbox", { name: "Team work 总任务目标", exact: true });
    await expect(switcher).toHaveValue(active.id);
    await expect(switcher.locator("option")).toHaveCount(2);
    await title.fill("Unsaved canvas title");
    await goal.fill("Unsaved workflow goal");

    const assistant = page.getByRole("region", { name: "工作流编辑助手", exact: true });
    await assistant.getByRole("button", { name: /编辑助手/ }).click();
    await assistant.getByRole("button", { name: "交给", exact: true }).click();
    await page.getByRole("listbox", { name: "交给", exact: true }).getByRole("option", { name: /Fixture Editor/ }).click();
    const request = assistant.getByRole("textbox");
    await request.fill("Add a review step.");
    await assistant.getByRole("button", { name: "交给 Bot 修改" }).click();
    await expect.poll(() => editorInputs.length).toBe(1);
    await expect(assistant).toHaveAttribute("data-tone", "busy");
    await page.getByRole("button", { name: "放大画布", exact: true }).click();
    const world = page.locator(".teamwork-canvas-world");
    const transform = await world.evaluate(element => element.style.transform);

    const catalogReads: string[] = [];
    page.on("request", request => {
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/teamworks") catalogReads.push(request.url());
    });
    const created = await create("Created by the CLI");
    expect((await teamwork<{ items: TeamworkWorkflow[] }>("list")).items).toContainEqual(
      expect.objectContaining({ id: created.id, name: created.name }),
    );
    const newOption = switcher.locator("option").filter({ hasText: created.name });
    await page.clock.install();
    await page.clock.fastForward(9_000);
    await expect(newOption).toHaveCount(0);
    expect(catalogReads).toHaveLength(0);

    await switcher.focus();
    await expect(newOption).toHaveAttribute("value", created.id);
    await expect(switcher).toHaveValue(active.id);
    await expect(title).toHaveValue("Unsaved canvas title");
    await expect(goal).toHaveValue("Unsaved workflow goal");
    await expect(page.locator('.teamwork-node[data-node-id="editor_node"]')).toBeVisible();
    expect(await world.evaluate(element => element.style.transform)).toBe(transform);
    await expect(assistant).toHaveAttribute("data-tone", "busy");
    await expect(request).toHaveValue("Add a review step.");
    expect(editorInputs).toHaveLength(1);
    expect((await teamwork<TeamworkDetail>("show", active.id)).workflow).toEqual(active);

    await switcher.selectOption(created.id);
    const leave = page.getByRole("dialog", { name: "有未保存的工作流修改", exact: true });
    await expect(leave).toBeVisible();
    await leave.getByRole("button", { name: "继续编辑", exact: true }).click();
    await expect(switcher).toHaveValue(active.id);
    await expect(assistant).toHaveAttribute("data-tone", "busy");
    await switcher.selectOption(created.id);
    await leave.getByRole("button", { name: "放弃修改", exact: true }).click();
    await expect(switcher).toHaveValue(created.id);
    await expect(title).toHaveValue(created.name);

    // A Host with one saved workflow still needs a way to discover the next one.
    for (const workflow of [earlier, active]) {
      await teamwork("delete", workflow.id, "--revision", workflow.revision, "--yes");
    }
    await title.focus();
    await switcher.focus();
    await expect(switcher.locator("option")).toHaveCount(1);
    const next = await create("Created while the selector had focus");
    await expect(switcher).toBeFocused();
    await switcher.click();
    await expect(switcher.locator("option").filter({ hasText: next.name })).toHaveAttribute("value", next.id);
    await page.keyboard.press("Escape");
    await expect(switcher).toHaveValue(created.id);
  } finally {
    bot?.terminate();
    await page.close();
    await stopControl?.();
    await hub?.close();
    await rm(root, { recursive: true, force: true });
  }
});
