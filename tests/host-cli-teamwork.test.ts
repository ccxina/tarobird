import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import type { TeamworkDetail, TeamworkRun, TeamworkWorkflow } from "../src/client-protocol/teamwork.js";
import { messageHostId } from "../src/hub/bot-messages.js";

const exec = promisify(execFile);
const entry = path.resolve("bin/tarobot.mjs");

it("runs the advertised Teamwork commands through the public CLI and a local Host", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "teamwork-cli-"));
  const directory = path.join(root, "host");
  const home = path.join(root, "home");
  const cli = (...args: string[]) => exec(process.execPath, [entry, ...args, "--state-dir", directory], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      XDG_DATA_HOME: home,
      TMPDIR: root,
      TAROBOT_MODEL_DISCOVERY: "0",
    },
    timeout: 20_000,
  });
  const json = async <T>(...args: string[]): Promise<T> => JSON.parse((await cli(...args, "--json")).stdout);
  const run = <T>(...args: string[]) => json<T>("teamwork", ...args);
  const reject = (args: string[], message: string) => expect(run(...args)).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining(message),
  });
  const configFile = path.join(root, "workflow.json");
  const goalFile = path.join(root, "goal.txt");
  const keyFile = path.join(root, "fixture-bot.key");
  let started = false;
  let worker: WebSocket | undefined;
  try {
    await mkdir(home);
    expect((await cli("--help")).stdout).toContain("teamwork list | show ID");
    const initialized = await json<{ publicKey: string }>("init", "--name", "Teamwork CLI Fixture");
    await cli("hub", "bots", "register", "fixture_bot", "--key-file", keyFile);
    started = true;
    const host = await json<{ running: boolean; instanceUrl: string }>("start");
    expect(host.running).toBe(true);
    expect(await run("list")).toEqual({ items: [] });
    expect(await json("host", "teamwork", "list")).toEqual({ items: [] });

    const config = {
      name: "Fixture workflow",
      nodes: [{
        id: "worker", kind: "bot", hostId: messageHostId(initialized.publicKey), hostPublicKey: initialized.publicKey,
        hostName: "Fixture Host", botId: "fixture_bot", botName: "Fixture Bot", x: 0, y: 0,
      }],
      edges: [],
    };
    await writeFile(configFile, JSON.stringify(config));
    await writeFile(goalFile, "Complete the fixture task.");
    const created = await run<TeamworkWorkflow>("create", "--from", configFile, "--request-id", "fixture_create");
    const id = created.id;
    expect(await run("list")).toMatchObject({ items: [{ id, name: config.name }] });
    expect(await run("show", id)).toEqual({ workflow: created, runs: [] });

    await writeFile(configFile, JSON.stringify({ ...config, name: "Updated fixture workflow" }));
    const updated = await run<TeamworkWorkflow>("update", id, "--from", configFile, "--revision", created.revision);
    expect(updated).toMatchObject({ id, name: "Updated fixture workflow" });
    expect(updated.revision).not.toBe(created.revision);

    await reject(["invalid"], "用法：tarobot teamwork");
    await reject(["list", id], "位置参数");
    await reject(["list", "--text", "extra"], "--text");
    await reject(["show"], "缺少 Team work 工作流 ID");
    await reject(["show", id, "--from", configFile], "teamwork show 不支持 --from");
    await reject(["create"], "缺少 --from");
    await reject(["update", id, "--from", configFile], "缺少 --revision");
    await reject(["run", id, "--revision", created.revision], "teamwork_conflict");
    await reject(["run", id, "--revision="], "invalid_format");
    await reject(["run", id, "--text-file="], "输入文件路径无效");
    await reject(["stop", id], "缺少 --run");
    await reject(["delete", id, "--revision", updated.revision], "--yes");
    expect((await run<TeamworkDetail>("show", id)).runs).toEqual([]);

    // A scripted Bot speaks the normal instance protocol, so the real Hub
    // runner can settle a node without accessing a model or account.
    const secret = (await readFile(keyFile, "utf8")).trim();
    worker = new WebSocket(host.instanceUrl.replace(/^http/, "ws") + "/instance");
    const send = (frame: object) => worker!.send(JSON.stringify({ v: 1, ...frame }));
    await once(worker, "open");
    const ready = once(worker, "message");
    send({ type: "instance.hello", botId: "fixture_bot", secret, engine: "codex", model: "fixture", effort: "" });
    expect(JSON.parse(String((await ready)[0]))).toMatchObject({ type: "instance.ready" });
    worker.on("message", raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type !== "instance.message") return;
      const { id: messageId, conversationId } = frame.message;
      send({ type: "instance.request", id: "reply", method: "publish", params: {
        conversationId, replyTo: messageId, status: "complete", blocks: [{ type: "text", text: "Fixture task complete." }],
      } });
      send({ type: "instance.request", id: "ack", method: "ack", params: { messageId } });
    });

    const startedRun = await run<TeamworkRun>("run", id, "--revision", updated.revision, "--text-file", goalFile, "--request-id", "fixture_run");
    expect(startedRun).toMatchObject({ workflowId: id, status: "running", goal: "Complete the fixture task." });
    const show = () => run<TeamworkDetail>("show", id);
    await expect.poll(async () => (await show()).runs.find(item => item.id === startedRun.id), { timeout: 10_000 }).toMatchObject({
      status: "completed", nodeStates: { worker: { status: "completed", outputExcerpt: "Fixture task complete." } },
    });
    worker.terminate();

    const active = await run<TeamworkRun>("run", id);
    expect(await run("stop", id, "--run", active.id, "--request-id", "fixture_stop")).toMatchObject({ id: active.id, status: "stopped" });
    const detail = await show();
    expect(detail.runs).toHaveLength(2);
    expect(detail.runs).toContainEqual(expect.objectContaining({ id: active.id, status: "stopped" }));
    expect(await run("delete", id, "--revision", detail.workflow.revision, "--yes")).toEqual({ ok: true });
    expect(await run("list")).toEqual({ items: [] });
  } finally {
    worker?.terminate();
    if (started) expect(await json("stop", "--force")).toMatchObject({ running: false });
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
