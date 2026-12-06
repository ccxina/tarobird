import { describe, expect, it } from "vitest";
import type { Conversation } from "../../src/client-protocol/index.js";
import type { Bot } from "../src/connection.js";
import { conversationsMatching } from "../src/conversation-query.js";

const chat = (id: string, title: string, botIds: string[], extra: Partial<Conversation> = {}): Conversation =>
  ({ id, type: "direct", title, ownerId: "owner", botIds, archived: false, createdAt: 0, ...extra });
const bot = (id: string, name: string): Bot => ({ id, name, engine: "claude", model: "", effort: "", online: 1 });

describe("conversationsMatching", () => {
  const bots = [bot("alpha", "写作助手"), bot("beta", "Ops Helper")];
  const weekly = chat("weekly", "周报整理", ["alpha"]);
  const ops = chat("ops", "服务器巡检", ["beta"]);
  const group = chat("group", "项目讨论", ["alpha"], { type: "group" });
  const topic = chat("topic", "发布周报", [], { type: "group", parentId: "group" });
  const other = chat("other", "设计评审", [], { type: "group", parentId: "group" });
  const all = [weekly, ops, group, topic, other];
  const ids = (query: string, hostName?: string) => conversationsMatching(all, bots, query, hostName).map(c => c.id);

  it("keeps everything for a blank query", () => {
    expect(ids("  ")).toEqual(["weekly", "ops", "group", "topic", "other"]);
  });

  it("matches titles and brings a matching topic's group along", () => {
    expect(ids("周报")).toEqual(["weekly", "group", "topic"]);
  });

  it("keeps every topic of a matching group", () => {
    expect(ids("项目")).toEqual(["group", "topic", "other"]);
  });

  it("matches Bot names case-insensitively, ignoring surrounding spaces", () => {
    expect(ids(" ops HELPER ")).toEqual(["ops"]);
  });

  it("matches the host name when one is given", () => {
    expect(ids("macmini")).toEqual([]);
    expect(ids("macmini", "macmini")).toEqual(["weekly", "ops", "group", "topic", "other"]);
  });
});
