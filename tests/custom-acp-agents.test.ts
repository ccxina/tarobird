import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CustomAcpAdapter } from "../src/codex/custom-acp-adapter.js";
import { EngineTurnCancelledError } from "../src/codex/adapter.js";
import { HubCustomAgents } from "../src/hub/custom-agents.js";
import { HubServer } from "../src/hub/server.js";
import { customAgentsFile, probeCustomAcpAgent } from "../src/runtime/custom-acp-agents.js";
import { existsSync } from "node:fs";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { deviceProof } from "../src/hub/auth.js";
import { parseCustomAgentArgs, formatCustomAgentArgs } from "../src/client-protocol/custom-agents.js";

const MOCK_ACP_SCRIPT = `#!/usr/bin/env node
const readline = require("node:readline");
const fs = require("node:fs");

const args = process.argv.slice(2);
const profileIdx = args.indexOf("--profile");
const profile = profileIdx >= 0 ? args[profileIdx + 1] : "genericagent";
const storeIdx = args.indexOf("--store");
const storeFile = storeIdx >= 0 ? args[storeIdx + 1] : null;

if (profile === "non-acp") {
  process.stdout.write("hello world, not json-rpc\\n");
  process.exit(0);
}
if (profile === "crash") {
  process.stderr.write("fatal: missing --llm-no dependency\\n");
  process.exit(2);
}

const sessions = new Map();
function loadPersisted() {
  if (!storeFile) return;
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    for (const [k, v] of Object.entries(raw)) sessions.set(k, v);
  } catch {}
}
function savePersisted() {
  if (!storeFile) return;
  try {
    fs.writeFileSync(storeFile, JSON.stringify(Object.fromEntries(sessions.entries())), "utf8");
  } catch {}
}
loadPersisted();

let nextSessionNum = 1;
let nextServerReqId = 1000;
const pendingPermission = new Map();
const activePrompts = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (typeof msg.id === "number" && !("method" in msg)) {
    const cb = pendingPermission.get(msg.id);
    if (cb) {
      pendingPermission.delete(msg.id);
      cb(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    if (profile === "full") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "mock-full-acp", title: "Mock Full ACP", version: "1.2.3" },
          agentCapabilities: {
            loadSession: true,
            permissionCapabilities: { requestPermission: true },
            models: [
              { id: "model-alpha", name: "Model Alpha" },
              { id: "model-beta", name: "Model Beta" },
            ],
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
          },
        },
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "genericagent-mock", title: "GenericAgent ACP", version: "0.2.1" },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
          },
        },
      });
    }
    return;
  }

  if (method === "session/new") {
    const sid = "acp_sess_" + (nextSessionNum++);
    sessions.set(sid, { history: [], model: "default" });
    savePersisted();
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/load") {
    if (profile !== "full") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "session/load not supported" } });
      return;
    }
    loadPersisted();
    if (!sessions.has(params.sessionId)) {
      send({ jsonrpc: "2.0", id, error: { code: -32004, message: "session not found" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId } });
    return;
  }

  if (method === "session/set_model") {
    const s = sessions.get(params.sessionId);
    if (s) {
      s.model = params.modelId;
      savePersisted();
    }
    send({ jsonrpc: "2.0", id, result: { ok: true } });
    return;
  }

  if (method === "session/cancel") {
    const active = activePrompts.get(params.sessionId);
    if (active) {
      clearTimeout(active.timer);
      activePrompts.delete(params.sessionId);
      send({ jsonrpc: "2.0", id: active.id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const s = sessions.get(sid) || { history: [], model: "default" };
    sessions.set(sid, s);
    const text = Array.isArray(params.prompt)
      ? params.prompt.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\\n")
      : "";

    if (text.includes("SLOW_CANCEL")) {
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }, 10_000);
      activePrompts.set(sid, { id, timer });
      return;
    }

    const finishPrompt = (prefix = "") => {
      s.history.push(text);
      savePersisted();
      const first = s.history[0] || "";
      const codeMatch = first.match(/CODE:([A-Z0-9-]+)/);
      const remembered = codeMatch ? codeMatch[1] : "none";
      const reply = prefix + "turn=" + s.history.length + ";model=" + s.model + ";remembered=" + remembered;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    };

    if (profile === "full" && text.includes("REQUIRE_TOOL")) {
      const reqId = nextServerReqId++;
      pendingPermission.set(reqId, (res) => {
        const outcome = res && res.outcome ? res.outcome : { outcome: "cancelled" };
        if (outcome.outcome === "selected" && String(outcome.optionId).startsWith("allow")) {
          finishPrompt("approved:" + outcome.optionId + ";");
        } else {
          finishPrompt("denied;");
        }
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc-1", title: "shell_exec", kind: "execute", rawInput: { cmd: "echo ok" } },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return;
    }

    finishPrompt();
  }
});
`;

async function signedToken(hub: HubServer, deviceId: string, role: "owner" | "member") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const userId = role === "owner" ? "owner" : `user-${deviceId}`;
  if (role === "member") {
    await hub.store.db.run(
      "INSERT OR IGNORE INTO users(id,name,role) VALUES(?,?,?)",
      [userId, "Member User", "member"],
    );
  }
  await hub.store.db.run(
    "INSERT INTO devices(id,user_id,name,platform,public_key,revoked,created_at,last_seen) VALUES(?,?,?,'web',?,0,?,?)",
    [deviceId, userId, `${role}-dev`, pubB64, Date.now(), Date.now()],
  );
  const clientNonce = randomBytes(32).toString("base64url");
  const challenge = await hub.auth.challenge(deviceId, deviceId, clientNonce, "test");
  const sig = sign(null, deviceProof(deviceId, challenge.nonce, clientNonce), privateKey).toString("base64");
  const session = await hub.auth.authenticate(deviceId, sig);
  return session.token;
}

describe("custom ACP agents (#339)", () => {
  const roots: string[] = [];
  const hubs: HubServer[] = [];

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.close().catch(() => undefined);
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  async function makeMockFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), "custom-acp-test-"));
    roots.push(root);
    const script = path.join(root, "mock-acp.cjs");
    await writeFile(script, MOCK_ACP_SCRIPT, "utf8");
    await chmod(script, 0o755);
    return { root, script };
  }

  it("parses and formats quoted launch arguments deterministically", () => {
    const parsed = parseCustomAgentArgs('/path/to/genericagent_acp_bridge.py --llm-no 0 --note "hello world"');
    expect(parsed).toEqual(["/path/to/genericagent_acp_bridge.py", "--llm-no", "0", "--note", "hello world"]);
    expect(formatCustomAgentArgs(parsed)).toBe('/path/to/genericagent_acp_bridge.py --llm-no 0 --note "hello world"');
  });

  it("probes GenericAgent-profile and full-profile ACP agents and rejects invalid setups without dirty state", async () => {
    const { root, script } = await makeMockFixture();
    const stateDir = path.join(root, "host-state");
    await mkdir(stateDir, { recursive: true });
    const manager = new HubCustomAgents(stateDir, () => process.env);

    // 1. GenericAgent profile (loadSession: false, static model)
    const gaProbe = await probeCustomAcpAgent({ executable: process.execPath, args: [script, "--profile", "genericagent"] });
    expect(gaProbe.ok).toBe(true);
    if (gaProbe.ok) {
      expect(gaProbe.capabilities.protocolVersion).toBe(1);
      expect(gaProbe.capabilities.agentName).toBe("genericagent-mock");
      expect(gaProbe.capabilities.agentVersion).toBe("0.2.1");
      expect(gaProbe.capabilities.loadSession).toBe(false);
      expect(gaProbe.capabilities.toolApprovals).toBe(false);
      expect(gaProbe.capabilities.modelSelection).toBe(false);
    }

    // 2. Full ACP profile (loadSession: true, toolApprovals: true, models)
    const fullProbe = await probeCustomAcpAgent({ executable: process.execPath, args: [script, "--profile", "full"] });
    expect(fullProbe.ok).toBe(true);
    if (fullProbe.ok) {
      expect(fullProbe.capabilities.loadSession).toBe(true);
      expect(fullProbe.capabilities.toolApprovals).toBe(true);
      expect(fullProbe.capabilities.modelSelection).toBe(true);
      expect(fullProbe.capabilities.models).toEqual([
        { id: "model-alpha", label: "Model Alpha" },
        { id: "model-beta", label: "Model Beta" },
      ]);
    }

    // 3. Invalid probes: missing executable, non-executable file, missing cwd, non-ACP stdout, early crash
    const missingProbe = await probeCustomAcpAgent({ executable: path.join(root, "does-not-exist"), args: [] });
    expect(missingProbe.ok).toBe(false);
    if (!missingProbe.ok) expect(missingProbe.code).toBe("executable_not_found");

    const nonExec = path.join(root, "plain.txt");
    await writeFile(nonExec, "not executable", "utf8");
    await chmod(nonExec, 0o600);
    if (process.platform !== "win32") {
      const nonExecProbe = await probeCustomAcpAgent({ executable: nonExec, args: [] });
      expect(nonExecProbe.ok).toBe(false);
      if (!nonExecProbe.ok) expect(nonExecProbe.code).toBe("executable_not_executable");
    }

    const badCwdProbe = await probeCustomAcpAgent({
      executable: process.execPath,
      args: [script],
      cwd: path.join(root, "missing-cwd"),
    });
    expect(badCwdProbe.ok).toBe(false);
    if (!badCwdProbe.ok) expect(badCwdProbe.code).toBe("cwd_not_found");

    const nonAcpProbe = await probeCustomAcpAgent({ executable: process.execPath, args: [script, "--profile", "non-acp"] });
    expect(nonAcpProbe.ok).toBe(false);
    if (!nonAcpProbe.ok) expect(["protocol_incompatible", "process_exited"]).toContain(nonAcpProbe.code);

    const crashProbe = await probeCustomAcpAgent({ executable: process.execPath, args: [script, "--profile", "crash"] });
    expect(crashProbe.ok).toBe(false);
    if (!crashProbe.ok) {
      expect(crashProbe.code).toBe("process_exited");
      expect(crashProbe.stderrTail).toContain("missing --llm-no dependency");
    }

    // Attempting to save a failing agent leaves zero dirty state on disk
    await expect(manager.save({
      requestId: "req-fail-1",
      revision: "default",
      agent: { id: "bad-agent", name: "Bad Agent", executable: path.join(root, "does-not-exist"), args: [] },
    })).rejects.toThrow("custom_agent_probe_failed:executable_not_found");
    expect(existsSync(customAgentsFile(stateDir))).toBe(false);
    expect(manager.list().agents).toEqual([]);
  });

  it("enforces owner-only access, host isolation, revision conflicts, and idempotent saves over Hub HTTP", async () => {
    const { root, script } = await makeMockFixture();
    const stateA = path.join(root, "hub-a");
    const stateB = path.join(root, "hub-b");
    await mkdir(stateA, { recursive: true });
    await mkdir(stateB, { recursive: true });

    const hubA = await HubServer.start({ stateDir: stateA });
    const hubB = await HubServer.start({ stateDir: stateB });
    hubs.push(hubA, hubB);

    const ownerA = await signedToken(hubA, "dev-owner-a", "owner");
    const memberA = await signedToken(hubA, "dev-member-a", "member");
    const ownerB = await signedToken(hubB, "dev-owner-b", "owner");

    // Non-owner member is rejected with 403 on all custom-agent routes
    for (const [method, urlPath, body] of [
      ["GET", "/api/settings/custom-agents", undefined],
      ["POST", "/api/settings/custom-agents/test", { executable: process.execPath, args: [script] }],
      ["PUT", "/api/settings/custom-agents", { requestId: "m1", revision: "default", agent: { id: "ga", name: "GA", executable: process.execPath, args: [script] } }],
      ["DELETE", "/api/settings/custom-agents/ga", { requestId: "m2", revision: "default" }],
    ] as const) {
      const res = await fetch(`${hubA.url}${urlPath}`, {
        method,
        headers: { authorization: `Bearer ${memberA}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(403);
    }

    // Owner tests and saves on Host A
    const testRes = await fetch(`${hubA.url}/api/settings/custom-agents/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerA}`, "content-type": "application/json" },
      body: JSON.stringify({ executable: process.execPath, args: [script, "--profile", "genericagent"] }),
    });
    expect(testRes.status).toBe(200);
    const testBody = await testRes.json() as { ok: boolean; capabilities: { loadSession: boolean } };
    expect(testBody.ok).toBe(true);
    expect(testBody.capabilities.loadSession).toBe(false);

    const initialListRes = await fetch(`${hubA.url}/api/settings/custom-agents`, {
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(initialListRes.status).toBe(200);
    const initialList = await initialListRes.json() as { revision: string; agents: unknown[] };
    expect(initialList.agents).toEqual([]);

    const savePayload = {
      requestId: "save-ga-1",
      revision: initialList.revision,
      agent: { id: "genericagent", name: "GenericAgent", executable: process.execPath, args: [script, "--profile", "genericagent"] },
    };
    const saveRes = await fetch(`${hubA.url}/api/settings/custom-agents`, {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerA}`, "content-type": "application/json" },
      body: JSON.stringify(savePayload),
    });
    expect(saveRes.status).toBe(200);
    const saved = await saveRes.json() as { revision: string; agents: Array<{ id: string }> };
    expect(saved.agents.map((a) => a.id)).toEqual(["genericagent"]);

    // Idempotent retry returns 200 with same revision
    const retryRes = await fetch(`${hubA.url}/api/settings/custom-agents`, {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerA}`, "content-type": "application/json" },
      body: JSON.stringify(savePayload),
    });
    expect(retryRes.status).toBe(200);
    expect((await retryRes.json() as { revision: string }).revision).toBe(saved.revision);

    // Stale revision fails with 409
    const staleRes = await fetch(`${hubA.url}/api/settings/custom-agents`, {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerA}`, "content-type": "application/json" },
      body: JSON.stringify({ ...savePayload, requestId: "save-ga-2", revision: "default" }),
    });
    expect(staleRes.status).toBe(409);

    // Host B remains completely isolated (0 custom agents)
    const listB = await fetch(`${hubB.url}/api/settings/custom-agents`, {
      headers: { authorization: `Bearer ${ownerB}` },
    });
    expect(listB.status).toBe(200);
    expect((await listB.json() as { agents: unknown[] }).agents).toEqual([]);

    // Owner deletes on Host A
    const delRes = await fetch(`${hubA.url}/api/settings/custom-agents/genericagent`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ownerA}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "del-ga-1", revision: saved.revision }),
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json() as { agents: unknown[] }).agents).toEqual([]);
  });

  it("supports multi-turn sessions, session/load across restarts, model selection, permission modes, and cancel in CustomAcpAdapter", async () => {
    const { root, script } = await makeMockFixture();
    const storeFile = path.join(root, "sessions.json");
    const configPath = path.join(root, "bot-config.json");
    await writeFile(configPath, JSON.stringify({ approvalMode: "normal" }), "utf8");

    // A. GenericAgent profile (loadSession: false): retains multi-turn state in live process
    const gaAdapter = new CustomAcpAdapter(
      {
        id: "genericagent",
        name: "GenericAgent",
        protocol: "acp-stdio",
        executable: process.execPath,
        args: [script, "--profile", "genericagent"],
        verifiedAt: Date.now(),
        capabilities: null,
      },
      { workspacePath: root, configPath },
    );
    try {
      const s = await gaAdapter.createSession(101);
      const t1 = await gaAdapter.sendUserMessage(s.sessionId, { text: "Remember CODE:ORBIT-42", files: [] });
      expect(t1.sessionId).toBeTruthy();
      expect(t1.text).toContain("turn=1;model=default;remembered=ORBIT-42");

      const t2 = await gaAdapter.sendUserMessage(t1.sessionId!, { text: "Repeat code", files: [] });
      expect(t2.text).toContain("turn=2;model=default;remembered=ORBIT-42");

      // Cancellation via AbortSignal triggers session/cancel and EngineTurnCancelledError
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 80);
      await expect(gaAdapter.sendUserMessage(t1.sessionId!, {
        text: "SLOW_CANCEL",
        files: [],
        abortSignal: controller.signal,
      })).rejects.toBeInstanceOf(EngineTurnCancelledError);
    } finally {
      await gaAdapter.destroy();
    }

    // B. Full profile (loadSession: true, models, tool approvals)
    const fullAgent = {
      id: "full-acp",
      name: "Full ACP",
      protocol: "acp-stdio" as const,
      executable: process.execPath,
      args: [script, "--profile", "full", "--store", storeFile],
      verifiedAt: Date.now(),
      capabilities: null,
    };

    const adapter1 = new CustomAcpAdapter(fullAgent, { workspacePath: root, configPath, model: "model-alpha" });
    let persistedSessionId = "";
    try {
      const s = await adapter1.createSession(202);
      const t1 = await adapter1.sendUserMessage(s.sessionId, { text: "Save CODE:NOVA-99", files: [] });
      persistedSessionId = t1.sessionId!;
      expect(t1.text).toContain("turn=1;model=model-alpha;remembered=NOVA-99");

      // Normal mode with approval callback allowing
      const t2 = await adapter1.sendUserMessage(persistedSessionId, {
        text: "REQUIRE_TOOL",
        files: [],
        onApprovalRequest: async () => ({ behavior: "allow", scope: "once" }),
      });
      expect(t2.text).toContain("approved:allow_once;turn=2;model=model-alpha;remembered=NOVA-99");

      // Normal mode without approval handler fails closed (denied)
      const t3 = await adapter1.sendUserMessage(persistedSessionId, { text: "REQUIRE_TOOL", files: [] });
      expect(t3.text).toContain("denied;turn=3;model=model-alpha;remembered=NOVA-99");
    } finally {
      await adapter1.destroy();
    }

    // Restart process and resume via session/load + bypass approval mode + model-beta
    await writeFile(configPath, JSON.stringify({ approvalMode: "bypass" }), "utf8");
    const adapter2 = new CustomAcpAdapter(fullAgent, { workspacePath: root, configPath, model: "model-beta" });
    try {
      const t4 = await adapter2.sendUserMessage(persistedSessionId, { text: "REQUIRE_TOOL", files: [] });
      expect(t4.text).toContain("approved:allow_once;turn=4;model=model-beta;remembered=NOVA-99");
    } finally {
      await adapter2.destroy();
    }
  });

  it("exposes customAgents in catalog only when opted-in and enforces availability on Bot creation", async () => {
    const { root, script } = await makeMockFixture();
    const stateDir = path.join(root, "hub-bot");
    await mkdir(stateDir, { recursive: true });
    const hub = await HubServer.start({
      stateDir,
      managedBots: {
        entrypoint: path.resolve("dist/src/index.js"),
        env: { HOME: root, PATH: path.dirname(process.execPath), TAROBOT_MODEL_DISCOVERY: "0" },
      },
    });
    hubs.push(hub);
    const token = await signedToken(hub, "dev-owner-bot", "owner");

    await hub.customAgents.save({
      requestId: "reg-1",
      revision: hub.customAgents.list().revision,
      agent: { id: "genericagent", name: "GenericAgent", executable: process.execPath, args: [script, "--profile", "genericagent"] },
    });

    // Old client without includeCustomAgents=1 does not receive customAgents field
    const legacyCatalogRes = await fetch(`${hub.url}/api/bots/catalog`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(legacyCatalogRes.status).toBe(200);
    const legacyCatalog = await legacyCatalogRes.json() as Record<string, unknown>;
    expect("customAgents" in legacyCatalog).toBe(false);

    // New client with includeCustomAgents=1 receives verified customAgents
    const newCatalogRes = await fetch(`${hub.url}/api/bots/catalog?includeCustomAgents=1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(newCatalogRes.status).toBe(200);
    const newCatalog = await newCatalogRes.json() as { customAgents?: Array<{ id: string; available: boolean }> };
    expect(newCatalog.customAgents).toHaveLength(1);
    expect(newCatalog.customAgents?.[0]).toMatchObject({ id: "genericagent", available: true });

    // Reject unregistered customAgentId
    const badBotRes = await fetch(`${hub.url}/api/bots`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "bot-bad-1",
        name: "Bad Custom",
        engine: "custom-acp",
        customAgentId: "unregistered-id",
        model: "",
        effort: "",
      }),
    });
    expect(badBotRes.status).toBe(409);
    expect((await badBotRes.json() as { error: string }).error).toBe("bot_engine_unavailable");
  });
});
