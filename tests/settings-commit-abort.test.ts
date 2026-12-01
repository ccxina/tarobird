import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile as realWriteFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  onTmpWriteAfter: undefined as undefined | ((tmpPath: string) => Promise<void>),
  onSyncAfter: undefined as undefined | (() => Promise<void>),
  onRenameBefore: undefined as undefined | ((from: string, to: string) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const res = await actual.writeFile(...args);
      const target = String(args[0]);
      if (path.basename(target).startsWith("config.json.") && target.endsWith(".tmp") && fsHooks.onTmpWriteAfter) {
        const hook = fsHooks.onTmpWriteAfter;
        fsHooks.onTmpWriteAfter = undefined;
        await hook(target);
      }
      return res;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const target = String(args[0]);
      if (path.basename(target).startsWith("config.json.") && target.endsWith(".tmp") && fsHooks.onSyncAfter) {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          await origSync();
          if (fsHooks.onSyncAfter) {
            const hook = fsHooks.onSyncAfter;
            fsHooks.onSyncAfter = undefined;
            await hook();
          }
        };
      }
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const from = String(args[0]);
      const to = String(args[1]);
      if (path.basename(from).startsWith("config.json.") && from.endsWith(".tmp") && path.basename(to) === "config.json" && fsHooks.onRenameBefore) {
        const hook = fsHooks.onRenameBefore;
        fsHooks.onRenameBefore = undefined;
        await hook(from, to);
      }
      return actual.rename(...args);
    },
  };
});

import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { HubServer } from "../src/hub/server.js";
import { attachGateway } from "../src/gateway/service.js";
import { createCoreServiceRuntime } from "../src/core/runtime.js";
import { modelSettings } from "../src/runtime/model-settings.js";
import { effortSettings } from "../src/runtime/effort-settings.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  fsHooks.onTmpWriteAfter = undefined;
  fsHooks.onSyncAfter = undefined;
  fsHooks.onRenameBefore = undefined;
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

describe("settings pre-rename abort checks and irrevocable commit reconciliation (#343 R11)", () => {
  it("aborts before rename when signal aborts during temp writeFile or handle.sync() and cleans up temp file", async () => {
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const root = await mkdtemp(path.join(os.tmpdir(), "settings-abort-r11-"));
    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      await rm(root, { recursive: true, force: true });
    });

    const configPath = path.join(root, "config.json");
    await realWriteFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    // 1. modelSettings aborted after temp writeFile completes, before sync/rename -> MUST reject and keep Sol!
    const beforeModel = await modelSettings(root, "codex", 0);
    if (!beforeModel.ok) throw new Error(beforeModel.error);
    const modelAbort = new AbortController();
    let enteredModelTmp!: () => void;
    const modelTmpEntered = new Promise<void>((r) => { enteredModelTmp = r; });
    let releaseModelTmp!: () => void;
    const modelTmpGate = new Promise<void>((r) => { releaseModelTmp = r; });
    fsHooks.onTmpWriteAfter = async () => {
      enteredModelTmp();
      await modelTmpGate;
    };

    const modelPromise = modelSettings(
      root,
      "codex",
      0,
      { revision: beforeModel.settings.revision, model: "gpt-6-astra" },
      { signal: modelAbort.signal },
    );
    await modelTmpEntered;
    modelAbort.abort(new Error("gateway_call_timeout"));
    releaseModelTmp();
    await expect(modelPromise).rejects.toThrow("gateway_call_timeout");
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
    expect((await readdir(root)).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // 2. effortSettings aborted after handle.sync() completes, immediately before rename -> MUST reject and keep medium!
    const beforeEffort = await effortSettings(root, "codex", 0);
    if (!beforeEffort.ok) throw new Error(beforeEffort.error);
    const effortAbort = new AbortController();
    let enteredEffortSync!: () => void;
    const effortSyncEntered = new Promise<void>((r) => { enteredEffortSync = r; });
    let releaseEffortSync!: () => void;
    const effortSyncGate = new Promise<void>((r) => { releaseEffortSync = r; });
    fsHooks.onSyncAfter = async () => {
      enteredEffortSync();
      await effortSyncGate;
    };

    const effortPromise = effortSettings(
      root,
      "codex",
      0,
      { revision: beforeEffort.settings.revision, effort: "high" },
      { signal: effortAbort.signal },
    );
    await effortSyncEntered;
    effortAbort.abort(new Error("gateway_disconnected"));
    releaseEffortSync();
    await expect(effortPromise).rejects.toThrow("gateway_disconnected");
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");
    expect((await readdir(root)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("prevents post-504/post-503 rename over real Hub+Gateway WS and reconciles irrevocable rename on reconnect (#343 R11)", async () => {
    const prevDiscovery = process.env.TAROBOT_MODEL_DISCOVERY;
    process.env.TAROBOT_MODEL_DISCOVERY = "0";
    const root = await mkdtemp(path.join(os.tmpdir(), "hub-settings-r11-"));
    const botDir = path.join(root, "bot-r11");
    await mkdtemp(path.join(os.tmpdir(), "hub-settings-r11-noop-")).then((d) => rm(d, { recursive: true, force: true }));
    await (await import("node:fs/promises")).mkdir(botDir, { recursive: true });
    const configPath = path.join(botDir, "config.json");
    await realWriteFile(configPath, JSON.stringify({ engine: "codex", model: "gpt-6.1-sol", effort: "medium" }), "utf8");

    const hub = await HubServer.start({ stateDir: root });
    const secret = randomBytes(16).toString("hex");
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r11", "Bot R11", hashSecret(secret)],
    );
    const receivedTurns: Array<{ text: string; committedModel?: string; overrideModel?: string; overrideEffort?: string }> = [];
    const gw = await attachGateway({
      stateDir: botDir,
      url: hub.instanceUrl.replace("http", "ws") + "/instance",
      secret,
      botId: "bot_r11",
      engine: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      runtime: createCoreServiceRuntime(),
      bridge: {
        handleAuthorizedMessage: async (msg, opts) => {
          const cfg = opts?.committedConfig ?? JSON.parse(await readFile(configPath, "utf8"));
          receivedTurns.push({
            text: msg.text,
            committedModel: cfg.model,
            overrideModel: msg.engineOverride?.model,
            overrideEffort: msg.engineOverride?.effort,
          });
          return { text: "ok" };
        },
      },
    });

    // Pair an owner device token via local controller path
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const keys = generateKeyPairSync("ed25519");
    const pub = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    await hub.enrollLocalController({ deviceId: "owner_r11", name: "Owner R11", platform: "macos", publicKey: pub });
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(hub.url.replace("http", "ws") + "/ws");
    const token = await new Promise<string>((resolve, reject) => {
      const nonce = randomBytes(32).toString("base64url");
      ws.once("open", () => ws.send(JSON.stringify({ v: 1, type: "hello", deviceId: "owner_r11", nonce, protocolVersions: [1], capabilities: [], cursors: {} })));
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw)) as { type: string; nonce?: string; sessionToken?: string };
        if (frame.type === "challenge" && frame.nonce) {
          ws.send(JSON.stringify({ v: 1, type: "auth", signature: sign(null, deviceProof("owner_r11", frame.nonce, nonce), keys.privateKey).toString("base64") }));
        } else if (frame.type === "ready" && frame.sessionToken) {
          resolve(frame.sessionToken);
        }
      });
      ws.once("close", (code, reason) => reject(new Error(`ws_closed:${code}:${reason.toString()}`)));
      ws.once("error", reject);
    });

    cleanups.push(async () => {
      if (prevDiscovery === undefined) delete process.env.TAROBOT_MODEL_DISCOVERY;
      else process.env.TAROBOT_MODEL_DISCOVERY = prevDiscovery;
      ws.terminate();
      await gw.disconnect().catch(() => undefined);
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const convA = await hub.store.createConversation("owner", ["bot_r11"], "Conv A", "r11-a");
    const convB = await hub.store.createConversation("owner", ["bot_r11"], "Conv B", "r11-b");
    const api = async (route: string, method: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json().catch(() => undefined) as any };
    };

    await vi.waitFor(() => {
      expect((hub as any).bots.get("bot_r11")?.ready).toBe(true);
    }, { timeout: 5_000 });

    // Set convB override to gpt-6-luna + low
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "bot_r11", effort: "low", scope: "conversation" })).status).toBe(200);

    // --- Case 1: Model global save pauses after temp writeFile past RPC deadline -> HTTP 504 -> release -> MUST NOT rename to Astra! ---
    const origCallBot = (hub as any).callBot.bind(hub);
    let shortenProbe = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        shortenProbe = true;
        return origCallBot(id, method, params, 400);
      }
      if (id === "bot_r11" && method === "model.get" && shortenProbe) {
        shortenProbe = false;
        return origCallBot(id, method, params, 400);
      }
      return origCallBot(id, method, params, timeoutMs);
    };

    let enteredModelWrite!: () => void;
    const modelWriteEntered = new Promise<void>((r) => { enteredModelWrite = r; });
    let releaseModelWrite!: () => void;
    const modelWriteGate = new Promise<void>((r) => { releaseModelWrite = r; });
    fsHooks.onTmpWriteAfter = async () => {
      enteredModelWrite();
      await modelWriteGate;
    };

    const timedOutModelReq = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-astra", scope: "global" });
    await modelWriteEntered;
    // Wait for Hub 504 before releasing temp writeFile!
    const model504 = await timedOutModelReq;
    expect(model504.status).toBe(504);
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");

    releaseModelWrite();
    await new Promise((r) => setTimeout(r, 150));
    expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
    expect((await hub.store.conversation("owner", convB.id)).modelOverrides).toEqual({ bot_r11: "gpt-6-luna" });
    // Marker from unreachable probe during aborted write MUST be retired by refreshStatus ping reporting Sol!
    await vi.waitFor(async () => {
      const m = await hub.store.db.get("SELECT value FROM meta WHERE key=?", ["pending-global-clear:bot_r11:model"]);
      expect(m).toBeUndefined();
    }, { timeout: 3_000 });
    (hub as any).callBot = origCallBot;

    // --- Case 2: Effort global save pauses after temp writeFile, Gateway WS drops -> HTTP 503 -> release -> MUST NOT rename to high! ---
    let enteredEffortWrite!: () => void;
    const effortWriteEntered = new Promise<void>((r) => { enteredEffortWrite = r; });
    let releaseEffortWrite!: () => void;
    const effortWriteGate = new Promise<void>((r) => { releaseEffortWrite = r; });
    fsHooks.onTmpWriteAfter = async () => {
      enteredEffortWrite();
      await effortWriteGate;
    };

    const disconnectedEffortReq = api(`/api/conversations/${convA.id}/effort`, "PUT", { botId: "bot_r11", effort: "high", scope: "global" });
    await effortWriteEntered;
    // Drop Gateway WS while temp file write is paused before sync/rename!
    (hub as any).bots.get("bot_r11").ws.close(4009, "simulated_disconnect_r11");
    const effort503 = await disconnectedEffortReq;
    expect(effort503.status).toBe(503);
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");

    releaseEffortWrite();
    await vi.waitFor(() => {
      expect((hub as any).bots.get("bot_r11")?.ready).toBe(true);
    }, { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 120));
    expect(JSON.parse(await readFile(configPath, "utf8")).effort).toBe("medium");
    expect((await hub.store.conversation("owner", convB.id)).effortOverrides).toEqual({ bot_r11: "low" });

    // --- Case 3: Irrevocable rename phase hit by WS disconnect -> Hub returns 503 + writes durable marker,
    //             rename finishes on disk -> reconnect reports Astra -> Hub reconciles & clears convB Luna override! ---
    let enteredRename!: () => void;
    const renameEntered = new Promise<void>((r) => { enteredRename = r; });
    let releaseRename!: () => void;
    const renameGate = new Promise<void>((r) => { releaseRename = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename();
      await renameGate;
    };

    const irrevocableReq = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-astra", scope: "global" });
    await renameEntered;
    // Drop WS AFTER Gateway already crossed into the irrevocable rename phase!
    (hub as any).bots.get("bot_r11").ws.close(4009, "simulated_disconnect_during_rename");
    const irrevocable503 = await irrevocableReq;
    expect(irrevocable503.status).toBe(503);

    // Release rename so Astra commits atomically on disk; reconnect MUST read post-rename Astra and clear Luna!
    releaseRename();
    await vi.waitFor(async () => {
      expect((hub as any).bots.get("bot_r11")?.ready).toBe(true);
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6-astra");
      const bConv = await hub.store.conversation("owner", convB.id);
      expect(bConv.modelOverrides).toBeUndefined();
    }, { timeout: 8_000 });

    // --- Case 4: Irrevocable rename hit by 504 timeout (NOT disconnect) -> Hub writes durable marker,
    //             rename finishes on disk -> Gateway refreshStatus ping reconciles & clears convB override! ---
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    let shortenProbe4 = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        shortenProbe4 = true;
        return origCallBot(id, method, params, 400);
      }
      if (id === "bot_r11" && method === "model.get" && shortenProbe4) {
        shortenProbe4 = false;
        return origCallBot(id, method, params, 400);
      }
      return origCallBot(id, method, params, timeoutMs);
    };
    let enteredRename4!: () => void;
    const rename4Entered = new Promise<void>((r) => { enteredRename4 = r; });
    let releaseRename4!: () => void;
    const rename4Gate = new Promise<void>((r) => { releaseRename4 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename4();
      await rename4Gate;
    };

    const irrevocable504Req = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6.1-sol", scope: "global" });
    await rename4Entered;
    const irrevocable504 = await irrevocable504Req;
    expect(irrevocable504.status).toBe(504);

    releaseRename4();
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
      const bConv = await hub.store.conversation("owner", convB.id);
      expect(bConv.modelOverrides).toBeUndefined();
    }, { timeout: 8_000 });
    (hub as any).callBot = origCallBot;

    // --- Case 5 (#343 R12): Irrevocable rename held PAST the 2s readStatus() budget across BOTH
    //     (a) WS disconnect + stale hello reconnect, and (b) online 504 + heartbeat refreshStatus()!
    //     Hub MUST NOT prematurely retire the pending-global-clear marker on stale Sol status;
    //     once rename finishes, convB Luna model override MUST be cleared while preserving low effort! ---
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "bot_r11", effort: "low", scope: "conversation" })).status).toBe(200);

    let enteredRename5!: () => void;
    const rename5Entered = new Promise<void>((r) => { enteredRename5 = r; });
    let releaseRename5!: () => void;
    const rename5Gate = new Promise<void>((r) => { releaseRename5 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename5();
      await rename5Gate;
    };

    const slowReconnectReq = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-astra", scope: "global" });
    await rename5Entered;
    (hub as any).bots.get("bot_r11").ws.close(4009, "simulated_disconnect_slow_rename");
    const slowReconnect503 = await slowReconnectReq;
    expect(slowReconnect503.status).toBe(503);

    // Keep rename paused PAST Gateway's 2s readStatus() timeout so reconnect sends instance.hello with old Sol!
    await vi.waitFor(() => {
      expect((hub as any).bots.get("bot_r11")?.ready).toBe(true);
    }, { timeout: 6_000 });
    // Even AFTER stale hello arrived, pending-global-clear marker MUST STILL be present!
    const markerAfterStaleHello = await hub.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      ["pending-global-clear:bot_r11:model"],
    );
    expect(markerAfterStaleHello).toBeTruthy();

    // Release slow rename -> Astra commits -> Hub clears Luna model override while preserving low effort!
    releaseRename5();
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6-astra");
      const bConv = await hub.store.conversation("owner", convB.id);
      expect(bConv.modelOverrides).toBeUndefined();
      expect(bConv.effortOverrides).toEqual({ bot_r11: "low" });
      const m = await hub.store.db.get("SELECT value FROM meta WHERE key=?", ["pending-global-clear:bot_r11:model"]);
      expect(m).toBeUndefined();
    }, { timeout: 8_000 });

    // (b) Online WS + 504 + refreshStatus() while rename is held >2s -> stale ping suppressed & marker kept!
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    let shortenProbe6 = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        shortenProbe6 = true;
        return origCallBot(id, method, params, 400);
      }
      if (id === "bot_r11" && method === "model.get" && shortenProbe6) {
        shortenProbe6 = false;
        return origCallBot(id, method, params, 400);
      }
      return origCallBot(id, method, params, timeoutMs);
    };
    let enteredRename6!: () => void;
    const rename6Entered = new Promise<void>((r) => { enteredRename6 = r; });
    let releaseRename6!: () => void;
    const rename6Gate = new Promise<void>((r) => { releaseRename6 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename6();
      await rename6Gate;
    };

    const slowOnline504Req = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6.1-sol", scope: "global" });
    await rename6Entered;
    const slowOnline504 = await slowOnline504Req;
    expect(slowOnline504.status).toBe(504);

    // Trigger real heartbeat status refresh while rename is still blocked (>2s timeout inside readStatus)!
    await gw.transport.refreshStatus();
    const markerAfterSlowRefresh = await hub.store.db.get<{ value: string }>(
      "SELECT value FROM meta WHERE key=?",
      ["pending-global-clear:bot_r11:model"],
    );
    expect(markerAfterSlowRefresh).toBeTruthy();

    releaseRename6();
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(configPath, "utf8")).model).toBe("gpt-6.1-sol");
      const bConv = await hub.store.conversation("owner", convB.id);
      expect(bConv.modelOverrides).toBeUndefined();
      expect(bConv.effortOverrides).toEqual({ bot_r11: "low" });
      const m = await hub.store.db.get("SELECT value FROM meta WHERE key=?", ["pending-global-clear:bot_r11:model"]);
      expect(m).toBeUndefined();
    }, { timeout: 8_000 });
    (hub as any).callBot = origCallBot;

    // --- Case 6 (#343 R13): While pending-global-clear authoritative probe times out during slow rename:
    //     (a) direct-chat pull (queue.take) AND group-chat push (dispatchBot) MUST hold messages in queue
    //         (NEVER constructing stale Luna frames!),
    //     (b) subsequent settings PUT MUST fail closed with 504 (NEVER mutating over unresolved marker),
    //     (c) once rename finishes (Astra), Hub clears Luna (preserving low) and auto-dispatches both held
    //         turns with committedModel=gpt-6-astra, overrideModel=undefined, overrideEffort=low! ---
    await hub.store.db.run(
      "INSERT INTO bots(id,name,secret_hash,engine,model,effort) VALUES(?,?,?,'codex','gpt-6.1-sol','medium')",
      ["bot_r11_peer", "Bot R11 Peer", hashSecret(randomBytes(16).toString("hex"))],
    );
    const groupConv = await hub.store.createConversation("owner", ["bot_r11", "bot_r11_peer"], "Group R13", "r13-group", { type: "group" });
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "bot_r11", effort: "low", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${groupConv.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    expect((await api(`/api/conversations/${groupConv.id}/effort`, "PUT", { botId: "bot_r11", effort: "low", scope: "conversation" })).status).toBe(200);

    let r13ShortTimeout = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        r13ShortTimeout = true;
        return origCallBot(id, method, params, 350);
      }
      if (id === "bot_r11" && method === "model.get" && r13ShortTimeout) {
        return origCallBot(id, method, params, 350);
      }
      return origCallBot(id, method, params, timeoutMs);
    };
    let enteredRename7!: () => void;
    const rename7Entered = new Promise<void>((r) => { enteredRename7 = r; });
    let releaseRename7!: () => void;
    const rename7Gate = new Promise<void>((r) => { releaseRename7 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename7();
      await rename7Gate;
    };

    const r13Global = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-astra", scope: "global" });
    await rename7Entered;
    expect((await r13Global).status).toBe(504);

    // Enqueue BOTH a direct-chat turn (pull path) AND a group-chat turn (push path) while rename is paused!
    receivedTurns.length = 0;
    await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "r13_direct_held", text: "direct held while reconciling", attachments: [] });
    await hub.store.sendMessage("owner", { conversationId: groupConv.id, clientMsgId: "r13_group_held", text: "@Bot R11 group held while reconciling", mentions: ["bot_r11"], attachments: [] });
    await (hub as any).dispatchPending("bot_r11");
    await new Promise((r) => setTimeout(r, 150));

    // Neither direct-chat pull nor group-chat push may dispatch a stale Luna frame while marker is unresolved!
    expect(receivedTurns).toEqual([]);

    // Subsequent settings PUT while authoritative probe times out MUST fail closed with 504!
    const blockedConvEdit = await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6.1-sol", scope: "conversation" });
    expect(blockedConvEdit.status).toBe(504);
    expect((await hub.store.conversation("owner", convB.id)).modelOverrides).toEqual({ bot_r11: "gpt-6-luna" });

    // Restore normal timeout and release rename -> Astra commits, Hub clears Luna (keeps low), and dispatches both held turns cleanly!
    r13ShortTimeout = false;
    (hub as any).callBot = origCallBot;
    releaseRename7();

    await vi.waitFor(async () => {
      expect(receivedTurns).toHaveLength(2);
    }, { timeout: 10_000 });
    const directTurn = receivedTurns.find((t) => t.text.includes("direct held"));
    const groupTurn = receivedTurns.find((t) => t.text.includes("group held"));
    expect(directTurn).toMatchObject({ committedModel: "gpt-6-astra", overrideModel: undefined, overrideEffort: "low" });
    expect(groupTurn).toMatchObject({ committedModel: "gpt-6-astra", overrideModel: undefined, overrideEffort: "low" });

    // --- Case 7 (#343 R14): Production 18s reconcile RPC + production 10s Gateway takeQueued():
    //     a live pull while rename is slow MUST return null within ~2s (NEVER triggering
    //     gateway_queue_timeout / WS 1006 disconnect!), leave the message queued, and once
    //     rename finishes auto-clear Luna & dispatch once over the SAME healthy WebSocket! ---
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    let r14ShortenInitial = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        r14ShortenInitial = true;
        return origCallBot(id, method, params, 350);
      }
      if (id === "bot_r11" && method === "model.get" && r14ShortenInitial) {
        r14ShortenInitial = false;
        return origCallBot(id, method, params, 350);
      }
      return origCallBot(id, method, params, timeoutMs);
    };
    let enteredRename8!: () => void;
    const rename8Entered = new Promise<void>((r) => { enteredRename8 = r; });
    let releaseRename8!: () => void;
    const rename8Gate = new Promise<void>((r) => { releaseRename8 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename8();
      await rename8Gate;
    };

    const r14Global = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6.1-sol", scope: "global" });
    await rename8Entered;
    expect((await r14Global).status).toBe(504);

    // Restore PRODUCTION 18s callBot timeout before issuing real takeQueued()!
    (hub as any).callBot = origCallBot;
    const wsBeforePull = (hub as any).bots.get("bot_r11").ws;
    receivedTurns.length = 0;
    await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "r14_pull_no_disconnect", text: "r14 live pull stays connected", attachments: [] });

    const pullStartedAt = Date.now();
    const pullResult = await gw.transport.takeQueued(convB.id);
    const pullElapsedMs = Date.now() - pullStartedAt;
    expect(pullResult).toBeNull();
    expect(pullElapsedMs).toBeLessThan(5_000);
    // Healthy Bot WebSocket MUST remain open (same socket instance, zero 1006 disconnect)!
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsBeforePull);
    expect(wsBeforePull.readyState).toBe(WebSocket.OPEN);
    expect(receivedTurns).toEqual([]);

    // Release slow rename -> background reconcile finishes on 18s RPC, clears Luna (keeps low),
    // and wakes queue over the SAME WebSocket to deliver the held turn once!
    releaseRename8();
    await vi.waitFor(async () => {
      expect(receivedTurns).toHaveLength(1);
    }, { timeout: 10_000 });
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsBeforePull);
    expect(receivedTurns[0]).toMatchObject({
      text: "r14 live pull stays connected",
      committedModel: "gpt-6.1-sol",
      overrideModel: undefined,
      overrideEffort: "low",
    });

    // --- Case 8 (#343 R15): Ongoing settings PUT holding `effortOperations` during production 18s
    //     reconcile probe: live `queue.take` MUST bound its total wait (including settings-lock wait)
    //     from frame receipt, return null in ~2s without entering `instanceRequest("queue.take")` or
    //     closing the healthy WS, keep the settings PUT alive (200, not 503), and once rename settles
    //     dispatch the held message ONCE over the SAME WebSocket with cleared Luna & preserved low! ---
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    let r15ShortenInitial = false;
    (hub as any).callBot = (id: string, method: string, params: unknown, timeoutMs?: number) => {
      if (id === "bot_r11" && method === "model.set") {
        r15ShortenInitial = true;
        return origCallBot(id, method, params, 350);
      }
      if (id === "bot_r11" && method === "model.get" && r15ShortenInitial) {
        r15ShortenInitial = false;
        return origCallBot(id, method, params, 350);
      }
      return origCallBot(id, method, params, timeoutMs);
    };
    let enteredRename9!: () => void;
    const rename9Entered = new Promise<void>((r) => { enteredRename9 = r; });
    let releaseRename9!: () => void;
    const rename9Gate = new Promise<void>((r) => { releaseRename9 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename9();
      await rename9Gate;
    };

    const r15Global = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-astra", scope: "global" });
    await rename9Entered;
    expect((await r15Global).status).toBe(504);

    // Restore PRODUCTION 18s callBot timeout and start a subsequent conversation effort PUT
    // which enters `effortOperations` and waits on the 18s `model.get` reconcile probe!
    (hub as any).callBot = origCallBot;
    const wsBeforeSettingsLockPull = (hub as any).bots.get("bot_r11").ws;
    const r15EffortPut = api(`/api/conversations/${convB.id}/effort`, "PUT", { botId: "bot_r11", effort: "low", scope: "conversation" });
    await vi.waitFor(() => {
      expect((hub as any).effortOperations.has("bot_r11")).toBe(true);
      expect((hub as any).pendingGlobalReconciles.has("bot_r11")).toBe(true);
    }, { timeout: 5_000 });

    // Spy on instanceRequest("queue.take") entries during the blocked pull
    const origInstanceRequest = (hub as any).instanceRequest.bind(hub);
    let queueTakeEntriesDuringLock = 0;
    (hub as any).instanceRequest = (botId: string, method: string, params: unknown, socket?: unknown, deadlineAt?: number) => {
      if (method === "queue.take" && (hub as any).effortOperations.has("bot_r11")) queueTakeEntriesDuringLock += 1;
      return origInstanceRequest(botId, method, params, socket, deadlineAt);
    };

    receivedTurns.length = 0;
    const r15Sent = await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "r15_pull_while_settings_locked", text: "r15 live pull while settings lock held", attachments: [] });

    const r15PullStartedAt = Date.now();
    const r15PullResult = await gw.transport.takeQueued(convB.id);
    const r15PullElapsedMs = Date.now() - r15PullStartedAt;
    expect(r15PullResult).toBeNull();
    expect(r15PullElapsedMs).toBeLessThan(5_000);
    expect(queueTakeEntriesDuringLock).toBe(0);
    // Healthy Bot WebSocket MUST remain open (same socket instance, zero 1006 disconnect)!
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsBeforeSettingsLockPull);
    expect(wsBeforeSettingsLockPull.readyState).toBe(WebSocket.OPEN);
    // Queued message MUST remain unclaimed (pending/dispatched=0) and zero turns delivered!
    const r15Delivery = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?",
      [r15Sent.message.id, "bot_r11"],
    );
    expect(r15Delivery).toEqual({ status: "pending", dispatched: 0 });
    expect(receivedTurns).toEqual([]);

    // Release slow rename -> ongoing effort PUT succeeds (200, NOT 503!), Luna override clears,
    // and the deferred pull wakes to dispatch the held message ONCE over the SAME WebSocket!
    releaseRename9();
    expect((await r15EffortPut).status).toBe(200);
    await vi.waitFor(async () => {
      expect(receivedTurns).toHaveLength(1);
    }, { timeout: 10_000 });
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsBeforeSettingsLockPull);
    expect(receivedTurns[0]).toMatchObject({
      text: "r15 live pull while settings lock held",
      committedModel: "gpt-6-astra",
      overrideModel: undefined,
      overrideEffort: "low",
    });
    (hub as any).instanceRequest = origInstanceRequest;

    // --- Case 9 (#343 R16): Disconnect during irrevocable global model rename, complete rename
    //     on disk, then suspend the reconnect-handshake override clear (`updateBotAndClearConversationOverrides`)
    //     after `instance.ready`: incoming `queue.take` MUST NOT block behind `instance.hello`'s WS tail!
    //     It MUST enter `tryAcquireBotDispatch` immediately, return `null` within ~2s without 1006 disconnect,
    //     keep the message pending, and dispatch ONCE over the SAME WS once override clear unblocks! ---
    expect((await api(`/api/conversations/${convB.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6-luna", scope: "conversation" })).status).toBe(200);
    let enteredRename10!: () => void;
    const rename10Entered = new Promise<void>((r) => { enteredRename10 = r; });
    let releaseRename10!: () => void;
    const rename10Gate = new Promise<void>((r) => { releaseRename10 = r; });
    fsHooks.onRenameBefore = async () => {
      enteredRename10();
      await rename10Gate;
    };

    const r16Global = api(`/api/conversations/${convA.id}/model`, "PUT", { botId: "bot_r11", model: "gpt-6.1-sol", scope: "global" });
    await rename10Entered;
    // Disconnect the Bot socket mid-rename -> Hub returns 503 and persists pending-global-clear marker
    const wsBeforeDisconnect = (hub as any).bots.get("bot_r11").ws;
    wsBeforeDisconnect.terminate();
    expect((await r16Global).status).toBe(503);

    // Pause the reconnect-handshake override clear before releasing rename and letting Gateway reconnect
    const origUpdateClear = hub.store.updateBotAndClearConversationOverrides.bind(hub.store);
    let r16ClearEntered!: () => void;
    const r16ClearEnteredPromise = new Promise<void>((r) => { r16ClearEntered = r; });
    let r16ReleaseClear!: () => void;
    const r16ClearGate = new Promise<void>((r) => { r16ReleaseClear = r; });
    let r16PauseClearOnce = true;
    hub.store.updateBotAndClearConversationOverrides = async (...args) => {
      if (r16PauseClearOnce) {
        r16PauseClearOnce = false;
        r16ClearEntered();
        await r16ClearGate;
      }
      return origUpdateClear(...args);
    };

    // Complete rename on disk so reconnecting Gateway reports committed `gpt-6.1-sol` in instance.hello
    releaseRename10();
    await r16ClearEnteredPromise;
    await vi.waitFor(() => {
      const conn = (hub as any).bots.get("bot_r11");
      expect(conn?.ready).toBe(true);
      expect(conn.ws).not.toBe(wsBeforeDisconnect);
      expect(conn.ws.readyState).toBe(WebSocket.OPEN);
    }, { timeout: 10_000 });
    const wsAfterReconnect = (hub as any).bots.get("bot_r11").ws;

    const origTryAcquire = (hub as any).tryAcquireBotDispatch.bind(hub);
    let tryAcquireCount = 0;
    (hub as any).tryAcquireBotDispatch = (botId: string, deadlineAt: number) => {
      tryAcquireCount += 1;
      return origTryAcquire(botId, deadlineAt);
    };

    receivedTurns.length = 0;
    const r16Sent = await hub.store.sendMessage("owner", { conversationId: convB.id, clientMsgId: "r16_pull_during_hello_clear", text: "r16 pull during hello slow clear", attachments: [] });

    const r16PullStartedAt = Date.now();
    const r16PullResult = await gw.transport.takeQueued(convB.id);
    const r16PullElapsedMs = Date.now() - r16PullStartedAt;
    expect(r16PullResult).toBeNull();
    expect(r16PullElapsedMs).toBeLessThan(5_000);
    // Pull MUST reach tryAcquireBotDispatch immediately instead of stalling behind instance.hello!
    expect(tryAcquireCount).toBeGreaterThanOrEqual(1);
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsAfterReconnect);
    expect(wsAfterReconnect.readyState).toBe(WebSocket.OPEN);
    const r16Delivery = await hub.store.db.get<{ status: string; dispatched: number }>(
      "SELECT status,dispatched FROM deliveries WHERE message_id=? AND bot_id=?",
      [r16Sent.message.id, "bot_r11"],
    );
    expect(r16Delivery).toEqual({ status: "pending", dispatched: 0 });
    expect(receivedTurns).toEqual([]);

    // Release handshake override clear -> clears Luna (keeps low), wakes queue over SAME WebSocket once!
    r16ReleaseClear();
    await vi.waitFor(async () => {
      expect(receivedTurns).toHaveLength(1);
    }, { timeout: 10_000 });
    expect((hub as any).bots.get("bot_r11")?.ws).toBe(wsAfterReconnect);
    expect(receivedTurns[0]).toMatchObject({
      text: "r16 pull during hello slow clear",
      committedModel: "gpt-6.1-sol",
      overrideModel: undefined,
      overrideEffort: "low",
    });
    hub.store.updateBotAndClearConversationOverrides = origUpdateClear;
    (hub as any).tryAcquireBotDispatch = origTryAcquire;
  }, 90_000);
});
