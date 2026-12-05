import { describe, expect, it } from "vitest";
import {
  blankUnaddressedProse, groupHandoffExcerpt, groupHandoffResult, groupReplyMentions, groupRevisionRequest, isGroupProgressReply,
} from "../src/client-protocol/group-handoff.js";

const members = [
  { key: "local:writer", name: "Writer" },
  { key: "local:writer_b", name: "Writer B" },
  { key: "local:reviewer", name: "审稿助手" },
  { key: "remote:host_x:qa", name: "QA" },
  { key: "local:gg1", name: "GG1" },
];
const keys = (reply: string, speaker = "local:speaker") => groupReplyMentions(reply, members, speaker).map(mention => mention.key);

describe("group reply mentions (Orca inline hand-off rules)", () => {
  it("wakes named members in first-mention order, case-insensitively, longest name first", () => {
    expect(keys("Done. @writer b please polish, then @QA verify; @Writer B again")).toEqual(["local:writer_b", "remote:host_x:qa"]);
    expect(keys("@Writer, take the intro")).toEqual(["local:writer"]);
    const [first] = groupReplyMentions("intro text @QA check", members, "local:speaker");
    expect(first).toEqual({ key: "remote:host_x:qa", start: "intro text ".length, mode: "handoff" });
  });

  it("selects tracked questions and FYI records with line markers", () => {
    const modes = (reply: string) => groupReplyMentions(reply, members, "local:speaker").map(mention => [mention.key, mention.mode]);
    expect(modes("[ask] @QA does it pass? @Writer B polish\n@GG1 merge")).toEqual([
      ["remote:host_x:qa", "question"], ["local:writer_b", "question"], ["local:gg1", "handoff"]]);
    expect(modes("【提问】@审稿助手 第二段对吗\n[提问]@QA 跑过吗")).toEqual([["local:reviewer", "question"], ["remote:host_x:qa", "question"]]);
    expect(modes("[FYI] @QA build is green\n[告知] @GG1 已合并 [ask] @Writer 还缺什么")).toEqual([
      ["remote:host_x:qa", "told"], ["local:gg1", "told"], ["local:writer", "question"]]);
    // The strongest way a member is named wins, at that mention.
    const [strongest] = groupReplyMentions("[FYI] @QA done.\nThen @QA please verify.", members, "local:speaker");
    expect(strongest).toEqual({ key: "remote:host_x:qa", start: "[FYI] @QA done.\nThen ".length, mode: "handoff" });
    // Markers inside code or quotes select nothing.
    expect(modes("`[ask]` @QA go")).toEqual([["remote:host_x:qa", "handoff"]]);
    expect(modes("```\n[ask]\n```\n@QA go")).toEqual([["remote:host_x:qa", "handoff"]]);
  });

  it("treats a revision directive on its own line as actionable and ignores quoted examples", () => {
    expect(groupRevisionRequest("Review complete.\n【返工】补上测试")).toBe("补上测试");
    expect(groupRevisionRequest("[revise]")).toBe("");
    expect(groupRevisionRequest("<refusal>[revise] 缺少编号，请补上。</refusal>")).toBe("缺少编号，请补上。");
    expect(groupRevisionRequest("<refusal>I could not review the work.</refusal>")).toBe("");
    expect(groupRevisionRequest("Approved.\n> [revise] old request\n```\n[返工]示例\n```")).toBeUndefined();
  });

  it("unwraps balanced leading Opus reasoning before a standalone revision directive", () => {
    expect(groupRevisionRequest("<creative_writing_mode>\nMissing the ID.\n</creative_writing_mode>[revise] Add the required ID.")).toBe("Add the required ID.");
    expect(groupRevisionRequest("  <creative_writing_mode>[revise] Example</creative_writing_mode>\n<creative_writing_mode>Think through the test.</creative_writing_mode>\n【返工】 补用例。\n附上输出。")).toBe("补用例。\n附上输出。");
    expect(groupRevisionRequest("<refusal><creative_writing_mode>Review failed.</creative_writing_mode>[返工] 补充编号。</refusal>")).toBe("补充编号。");
  });

  it("ignores wrapped review examples, arbitrary markup and unbalanced reasoning", () => {
    expect(groupRevisionRequest("<creative_writing_mode>\n[revise] Example\n</creative_writing_mode>Approved.")).toBeUndefined();
    expect(groupRevisionRequest("<creative_writing_mode>\n[revise] Private deliberation only.\n</creative_writing_mode>")).toBe("");
    expect(groupRevisionRequest("<creative_writing_mode>\n[revise] Incomplete wrapper.")).toBe("");
    expect(groupRevisionRequest("<creative_writing_mode>Private text</creative_writing_mode>[revise]")).toBe("");
    expect(groupRevisionRequest("<note>custom annotation</note>[revise] Ignore this.")).toBeUndefined();
    expect(groupRevisionRequest("<creative_writing_mode label=\"other\">Ordinary markup</creative_writing_mode>[revise] Ignore this.")).toBeUndefined();
    expect(groupRevisionRequest("Approved, with an example <creative_writing_mode>review</creative_writing_mode>[revise] Ignore this.")).toBeUndefined();
    expect(groupRevisionRequest("> <creative_writing_mode>Example</creative_writing_mode>[revise] Example.")).toBeUndefined();
    expect(groupRevisionRequest("```xml\n<creative_writing_mode>Example</creative_writing_mode>[revise] Example.\n```")).toBeUndefined();
    expect(groupRevisionRequest("<creative_writing_mode>Plan</creative_writing_mode>\n    [revise] An indented code sample.")).toBeUndefined();
  });

  it("reads CJK prose like the App composer", () => {
    expect(keys("请@GG1看一下")).toEqual(["local:gg1"]);
    expect(keys("请＠审稿助手，帮忙审一下")).toEqual(["local:reviewer"]);
    // A CJK-final name running into more CJK may be another member's name.
    expect(keys("@审稿助手乙 看看")).toEqual([]);
    expect(keys("@QAteam")).toEqual([]);
  });

  it("never addresses from code, quotes, quoted history, paths or e-mail", () => {
    const reply = [
      "```", "@Writer in a fence", "```",
      "~~~ts", "@QA tilde fence", "~~~",
      "Inline `@Writer` code", "> @GG1 quoted line",
      "He said \"@QA do it\" and \u201c@Writer\u201d",
      "<quoted_room_history>\n{\"author\":\"x\",\"text\":\"@GG1\"}\n</quoted_room_history>",
      "See @/tmp/QA and @~/Writer and @\"C:/QA file\" or mail ops@QA.example",
      "x.@QA and @@QA",
    ].join("\n");
    expect(keys(reply)).toEqual([]);
    expect(blankUnaddressedProse(reply)).toHaveLength(reply.length);
    // An unclosed fence stays code through the end.
    expect(keys("ok\n```\n@QA run")).toEqual([]);
  });

  it("ignores the speaker, @everyone, unknown words and ambiguous names", () => {
    expect(keys("@QA and @GG1", "remote:host_x:qa")).toEqual(["local:gg1"]);
    expect(keys("@everyone @nobody")).toEqual([]);
    const clash = [...members, { key: "remote:host_y:qa", name: "qa" }];
    expect(groupReplyMentions("@QA please", clash, "local:speaker")).toEqual([]);
  });

  it("marks progress notes and bounds excerpts and results", () => {
    expect(isGroupProgressReply("  [进度] 正在跑测试 @QA")).toBe(true);
    expect(isGroupProgressReply("【进度】一半")).toBe(true);
    expect(isGroupProgressReply("[Progress] half way")).toBe(true);
    expect(isGroupProgressReply("结果：[进度] 不在开头")).toBe(false);
    const long = `${"a".repeat(5000)}@QA${"b".repeat(5000)}`;
    const excerpt = groupHandoffExcerpt(long, 5000);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).toContain("@QA");
    expect(excerpt.length).toBe(1 + 1000 + 3000 + 1);
    expect(groupHandoffResult("short")).toBe("short");
    expect(groupHandoffResult(`${"h".repeat(3000)}${"t".repeat(3000)}`)).toMatch(/^h{1000}\n…\nh*t{3000}$/u);
  });
});
