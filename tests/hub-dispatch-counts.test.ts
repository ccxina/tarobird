import { describe, expect, it } from "vitest";
import { parseSplitTaskSpec } from "../src/hub/dispatch-planner.js";

describe("dispatch count inference", () => {
  it.each([
    "分析2025年的测试报告",
    "分析 2025 年度报告",
    "处理 2025-12-02 的测试报告",
    "Analyze 2025 year-end reports",
    "Analyze 2025 financial reports",
    "Analyze 2025-12-02 reports",
  ])("does not infer a count from a date in %s", request => {
    expect(parseSplitTaskSpec(request)).toEqual({});
  });

  it.each([
    ["生成10000个脚本", 10_000],
    ["分析2025年的测试报告，再生成20份摘要", 20],
    ["写 2025 个脚本", 2025],
    ["Write 10000 scripts", 10_000],
    ["Analyze 2025 year-end reports and write 20 summaries", 20],
    ["Write 2025 scripts", 2025],
  ])("keeps the whole count in %s", (request, totalItems) => {
    expect(parseSplitTaskSpec(request).totalItems).toBe(totalItems);
  });

  it.each([
    "每台机器最多10000个脚本",
    "Write 10000 scripts per machine",
  ])("recognizes a full per-machine count in %s", request => {
    expect(parseSplitTaskSpec(request)).toEqual({ perNode: 10_000 });
  });

  it.each([
    "生成10001个脚本",
    "每台机器写100000个脚本",
    "Write 10001 scripts",
    "Write 100000 scripts per machine",
  ])("rejects a recognized quantity above the dispatch limit in %s", request => {
    expect(() => parseSplitTaskSpec(request)).toThrow("dispatch_split_count_out_of_range");
  });

  it("honors explicit counts and does not infer a total from the overridden per-node clause", () => {
    const request = "Write 40 scripts per machine";
    expect(parseSplitTaskSpec(request, { perNode: 2 })).toEqual({ perNode: 2 });
    expect(parseSplitTaskSpec(request, { totalItems: 5, perNode: 2 })).toEqual({ totalItems: 5, perNode: 2 });
    expect(parseSplitTaskSpec(request, { items: ["first", "second"], totalItems: 5, perNode: 2 })).toEqual({ totalItems: 2, perNode: 2 });
  });
});
