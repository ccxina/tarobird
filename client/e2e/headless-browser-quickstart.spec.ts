import { test, expect } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { selectConversation, waitForClientOnline } from "./fixtures/mobile.js";

test.use({ serviceWorkers: "block" });

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const builtEntry = path.join(repoRoot, "dist/src/index.js");

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("no_port")); return; }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync(process.execPath, [builtEntry, ...args], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: "1" },
    timeout: 30_000,
  });
}

test("fresh headless CLI host opens in browser, approves via CLI, exchanges one Bot message, and revokes browser (#340)", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(path.join(os.tmpdir(), "headless-web-e2e-"));
  const port = await freePort();
  const botKeyFile = path.join(dir, "echo.key");
  let hubProc: ReturnType<typeof spawn> | undefined;
  let botSocket: WebSocket | undefined;

  try {
    // 1. Initialize fresh headless host (NO native App paired!) and register one test Bot offline before startup.
    await runCli(["init", "--name", "示例无界面服务器", "--state-dir", dir]);
    await runCli(["hub", "bots", "register", "echo", "--name", "测试助手", "--key-file", botKeyFile, "--state-dir", dir]);
    const botSecret = (await readFile(botKeyFile, "utf8")).trim();

    // 2. Start headless Hub serving built client/dist on a free loopback port.
    hubProc = spawn(process.execPath, [builtEntry, "hub", "run", "--state-dir", dir, "--port", String(port)], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let instanceUrl = "";
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const res = await runCli(["status", "--json", "--state-dir", dir]).catch(() => undefined);
      if (res) {
        const status = JSON.parse(res.stdout) as { service?: { running?: boolean; instanceUrl?: string } };
        if (status.service?.running && status.service.instanceUrl) { instanceUrl = status.service.instanceUrl; break; }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    expect(instanceUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);

    // 3. Connect an authenticated Bot worker to the live Hub instance socket that replies to any user prompt.
    botSocket = new WebSocket(`${instanceUrl.replace(/^http/, "ws")}/instance`);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      botSocket!.once("open", () => {
        botSocket!.send(JSON.stringify({ v: 1, type: "instance.hello", botId: "echo", secret: botSecret, engine: "codex", model: "", effort: "" }));
      });
      botSocket!.on("message", raw => {
        const frame = JSON.parse(String(raw)) as Record<string, unknown>;
        if (frame.type === "instance.ready") { settled = true; resolve(); }
        if (frame.type === "instance.message") {
          const message = frame.message as { id: string; conversationId: string; blocks: Array<{ text?: string }> };
          const text = message.blocks?.[0]?.text ?? "";
          botSocket!.send(JSON.stringify({
            v: 1,
            type: "instance.request",
            id: `pub_${Date.now()}`,
            method: "publish",
            params: {
              id: `bot_reply_${Date.now()}`,
              conversationId: message.conversationId,
              replyTo: message.id,
              version: 1,
              status: "complete",
              blocks: [{ type: "text", text: `已收到浏览器消息：${text}` }],
            },
          }));
          botSocket!.send(JSON.stringify({
            v: 1,
            type: "instance.request",
            id: `ack_${Date.now()}`,
            method: "ack",
            params: { messageId: message.id },
          }));
        }
      });
      botSocket!.once("close", (code, reason) => { if (!settled) reject(new Error(`bot_socket_closed:${code}:${String(reason)}`)); });
      botSocket!.once("error", error => { if (!settled) reject(error); });
    });

    // 4. Enroll local CLI controller and issue a one-time browser pairing URL purely from the terminal.
    await runCli(["enroll", "--state-dir", dir]);
    const pairJson = JSON.parse((await runCli(["pair", "--browser", "--json", "--state-dir", dir])).stdout) as {
      link: string;
      origin: string;
      loopback: boolean;
    };
    expect(pairJson.loopback).toBe(true);
    expect(pairJson.link.startsWith(`http://127.0.0.1:${port}/#pair=`)).toBe(true);

    // 5. Open the printed link in a real browser, verify fragment is stripped, and request pairing.
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto(pairJson.link);
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
    await expect(page.getByText("已读取浏览器配对链接", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "配对此设备", exact: true }).click();
    const code = (await page.getByLabel("配对码", { exact: true }).innerText()).trim();
    expect(code).toMatch(/^\d{8}$/);

    // 6. Approve the 8-digit code from the headless host CLI.
    await runCli(["devices", "approve", code, "--state-dir", dir]);
    await expect(page.getByLabel("配对码", { exact: true })).toHaveCount(0, { timeout: 15_000 });
    await waitForClientOnline(page);

    // 7. Create a direct conversation with the online Bot and verify one full send/receive roundtrip!
    await page.getByRole("button", { name: "为 测试助手 新建对话", exact: true }).click();
    const createDialog = page.getByRole("dialog");
    await createDialog.getByRole("button", { name: /创建|开始|确定/ }).click();
    const composer = page.getByRole("textbox", { name: "消息", exact: true });
    await expect(composer).toBeVisible();
    await composer.fill("来自无界面服务器浏览器的首条测试消息");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByRole("main").getByText("已收到浏览器消息：来自无界面服务器浏览器的首条测试消息")).toBeVisible({ timeout: 15_000 });

    // 8. List paired devices via CLI, locate the paired web browser, revoke it, and confirm immediate disconnect/revocation.
    const devices = JSON.parse((await runCli(["devices", "list", "--json", "--state-dir", dir])).stdout) as Array<{ id: string; platform?: string; revoked?: boolean }>;
    const webDevice = devices.find(device => device.platform === "web" && !device.revoked);
    expect(webDevice).toBeDefined();
    await runCli(["devices", "revoke", webDevice!.id, "--yes", "--state-dir", dir]);
    await expect(page.locator(".connection-pill.online")).toHaveCount(0, { timeout: 15_000 });
  } finally {
    botSocket?.close();
    await page.close({ runBeforeUnload: false }).catch(() => undefined);
    if (hubProc && hubProc.exitCode === null) {
      hubProc.kill("SIGTERM");
      await new Promise(resolve => hubProc!.once("exit", resolve));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
