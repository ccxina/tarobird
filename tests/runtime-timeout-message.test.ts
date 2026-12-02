import { describe, expect, it } from "vitest";

import { renderRuntimeTimeoutMessage } from "../src/runtime/runtime-timeout-message.js";

describe("renderRuntimeTimeoutMessage Antigravity policy", () => {
  it("distinguishes engine watchdogs from delegated request deadlines", () => {
    expect(renderRuntimeTimeoutMessage("deepseek", false, "off", "en")).toContain("Agent Bus requests retain their separate deadlines");
    expect(renderRuntimeTimeoutMessage("claude", false, "status", "zh")).toContain("默认 30 分钟");
  });
  it("reports the updated Antigravity default policy (inactivity watchdog only on active ordinary turns, separate swarm and agy ceilings)", () => {
    const en = renderRuntimeTimeoutMessage("antigravity", true, "status", "en");
    expect(en).toContain("30-minute inactivity watchdog");
    expect(en).toContain("no 6-hour cap on active ordinary turns");
    expect(en).toContain("6-hour lifetime ceiling");
    expect(en).toContain("7-day native safety ceiling");
    const zh = renderRuntimeTimeoutMessage("antigravity", true, "status", "zh");
    expect(zh).toContain("30 分钟静默看门狗");
    expect(zh).toContain("活跃普通回合无 6 小时硬上限");
    expect(zh).toContain("Swarm 保留独立 6 小时生命周期上限");
  });

  it("discloses agy's native seven-day ceiling when bridge watchdogs are disabled", () => {
    expect(renderRuntimeTimeoutMessage("antigravity", false, "off", "en")).toContain(
      "agy's 7-day native safety ceiling remains",
    );
    expect(renderRuntimeTimeoutMessage("antigravity", false, "off", "en")).toContain(
      "active ordinary turns already have no 6-hour cap",
    );
    expect(renderRuntimeTimeoutMessage("antigravity", false, "status", "zh")).toContain(
      "agy 仍保留 7 天原生安全上限",
    );
  });
});
