#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";

const home = process.env.CODEX_HOME;
const account = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")).OPENAI_API_KEY;
const models = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.3-astra", "gpt-6-sol", "gpt-6-luna", `fixture-${account}-model`].map(model => ({
  model, supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", ...model === "gpt-6-luna" ? [] : ["ultra"], ...model === "gpt-6.3-astra" ? ["persistent"] : []],
  serviceTiers: [{ id: "priority", name: "Fast" }],
  defaultServiceTier: null,
}));
const simulated = (() => { try { return readFileSync(path.join(home, "probe-mode"), "utf8"); } catch { return ""; } })();
const respond = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
for await (const line of createInterface({input:process.stdin})) {
  const request = JSON.parse(line);
  if (request.method === "initialize") respond(request.id, {userAgent: "tarocub/0.173.0 fixture"});
  if (request.method !== "model/list") continue;
  appendFileSync(path.join(home, "probe-count"), "list\n");
  appendFileSync(path.join(home, "probe-cwds"), JSON.stringify(process.cwd()) + "\n");
  if (simulated === "error" || (simulated === "partial" && request.params?.cursor)) {
    process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: request.id, error: {code: -32001, message: "Fixture listing failed"}}) + "\n");
    continue;
  }
  if (simulated === "partial") {
    respond(request.id, {data: [models[0]], nextCursor: "unavailable-page"});
    continue;
  }
  if (simulated === "explicit") {
    const local = JSON.parse(readFileSync(path.join(home, "owner-models.json"), "utf8"));
    respond(request.id, {data:local.models.map(row => ({model:row.slug, hidden:row.visibility === "hide", supportedReasoningEfforts:row.efforts})), nextCursor:null});
    continue;
  }
  const remote = simulated === "empty" ? [] : simulated === "limited" ? models.filter(model => model.model !== "fixture-" + account + "-model") : models;
  if (simulated !== "cached") {
    writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({
      client_version: "fixture", fetched_at: new Date().toISOString(),
      identity: createHash("sha256").update(account).digest("hex"),
      models: remote.map(model => ({
        slug: model.model, visibility: "list",
        supported_reasoning_levels: model.supportedReasoningEfforts.map(effort => ({ effort })),
      })),
    }), {mode:0o600});
  }
  respond(request.id, {data:remote, nextCursor:null});
}
