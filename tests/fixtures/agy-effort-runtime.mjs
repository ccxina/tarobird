#!/usr/bin/env node
// Protocol fixture for the composer-to-adapter journey. No provider calls.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "models") {
  await import("./agy-models.mjs");
} else if (args[0] === "--version") {
  console.log("1.5.24");
} else {
  const send = value => process.stdout.write(JSON.stringify(value) + "\n");
  const observe = (session, model) => appendFileSync("fixture-turns.jsonl", JSON.stringify({ session, model }) + "\n");
  const lines = createInterface({ input: process.stdin });
  let sessionId = randomUUID();
  if (args[0] === "acp") {
    const families = {
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
      "gemini-4-carbon": ["low", "medium", "high"],
      "gemini-pro-orchestrator": [],
    };
    let model = "gemini-4-neon", effort = "high";
    const select = (id, currentValue, values) => ({ id, name: id, category: id, type: "select", currentValue,
      options: values.map(value => ({ value, name: value })) });
    const options = () => [
      select("model", model, Object.keys(families)),
      ...(families[model].length ? [select("thought_level", effort, families[model])] : []),
    ];
    for await (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ jsonrpc: "2.0", id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } }, authMethods: [] });
      else if (method === "session/new") reply({ sessionId, configOptions: options() });
      else if (method === "session/resume") {
        sessionId = params.sessionId;
        reply({ configOptions: options() });
      } else if (method === "session/set_config_option") {
        if (params.configId === "model" && Object.hasOwn(families, params.value)) {
          model = params.value;
          effort = families[model][0];
        } else if (params.configId === "thought_level" && families[model].includes(params.value)) {
          effort = params.value;
        } else {
          send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unavailable setting" } });
          continue;
        }
        reply({ configOptions: options() });
      } else if (method === "session/prompt") {
        const selected = effort ? `${model}-${effort}` : model;
        observe(sessionId, selected);
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Selected ${selected}` } } } });
        reply({ stopReason: "end_turn" });
      } else if (method === "session/close") reply({});
    }
  } else {
    const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const model = flag("--model");
    // Preset turns must carry only the exact model ID.
    if (!model || flag("--effort")) process.exit(2);
    sessionId = flag("--conversation") ?? sessionId;
    send({ event: "init", conversation_id: sessionId, init: { model } });
    for await (const line of lines) {
      if (JSON.parse(line).event !== "user") continue;
      observe(sessionId, model);
      send({ event: "result", result: { status: "SUCCESS", response: `Selected ${model}`, conversation_id: sessionId } });
    }
  }
}
