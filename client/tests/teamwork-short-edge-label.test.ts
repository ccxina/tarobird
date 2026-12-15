import { afterEach, describe, expect, it } from "vitest";
import type { TeamworkCurveStyle, TeamworkEdge } from "../../src/client-protocol/teamwork.js";
import { setLocale } from "../src/i18n.js";
import {
  buildEdgeTooltipData,
  EDGE_DURATION_MIN_WIDTH,
  edgePillText,
  estimatePillWidth,
  estimateRawPillWidth,
  shouldShowEdgeDuration,
  type EdgeDisplayStatus,
} from "../src/teamwork/edge-label.js";
import {
  computeAdaptiveEdgePath,
  computeEdgeDragPreview,
  computeEdgeLayout,
  EDGE_CHIP_SIZE,
  EDGE_LABEL_COLLAPSE_WIDTH,
  EDGE_LABEL_MAX_WIDTH,
  EDGE_PORT_LINE_CLEARANCE,
  NODE_CARD_HEIGHT,
  NODE_WIDTH,
  type AdaptiveEdgeGeometry,
  type NodeBox,
} from "../src/teamwork/geometry.js";

function makeBox(id: string, x: number, y: number, w = NODE_WIDTH, h = NODE_CARD_HEIGHT): NodeBox {
  return { id, x, y, w, h };
}

function makeEdge(
  id: string,
  fromNodeId: string,
  toNodeId: string,
  patch: Partial<TeamworkEdge> = {},
): TeamworkEdge {
  return {
    id,
    fromNodeId,
    toNodeId,
    relation: "handoff",
    taskPrompt: "",
    mergePolicy: "all",
    maxRounds: 2,
    payloadMode: "full_reply",
    curveStyle: "auto",
    ...patch,
  };
}

function labelRectOf(geom: AdaptiveEdgeGeometry, desiredWidth: number) {
  const w = geom.labelMode === "chip" ? EDGE_CHIP_SIZE : Math.min(desiredWidth, geom.labelMaxWidth);
  const h = geom.labelMode === "chip" ? EDGE_CHIP_SIZE : 24;
  return { x: geom.labelX - w / 2, y: geom.labelY - h / 2, w, h };
}

function rectsOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 && a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;
}

afterEach(() => {
  setLocale("zh");
});

describe("Team work short-edge label sizing, shrink & chip collapse (A + C)", () => {
  it("keeps long edges unchanged in full mode", () => {
    const boxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + 240, 100)];
    const edge = makeEdge("ab", "a", "b", { taskPrompt: "根据上游发送的视频制作要求生成分镜脚本与配音文案" });
    const desired = estimatePillWidth(edge.taskPrompt, "idle", false);
    expect(desired).toBe(EDGE_LABEL_MAX_WIDTH);

    const geom = computeEdgeLayout(boxes, [edge], { labelWidth: () => desired }).get("ab")!;
    expect(geom.labelMode).toBe("full");
    expect(geom.labelMaxWidth).toBe(EDGE_LABEL_MAX_WIDTH);
    expect(geom.labelX - desired / 2 - geom.startX).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);
    expect(geom.endX - (geom.labelX + desired / 2)).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);
  });

  it("shrinks the pill to fit on short edges while preserving >= 16px visible line next to each port", () => {
    const prompt = "根据上游发送的视频制作要求生成分镜脚本与配音文案";
    const desired = estimatePillWidth(prompt, "idle", false);
    expect(desired).toBe(EDGE_LABEL_MAX_WIDTH);

    for (const gap of [180, 168, 140, 119]) {
      const boxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + gap, 100)];
      const edge = makeEdge("ab", "a", "b", { taskPrompt: prompt });
      const geom = computeEdgeLayout(boxes, [edge], { labelWidth: () => desired }).get("ab")!;

      const expectedAvail = gap - 15 - EDGE_PORT_LINE_CLEARANCE * 2;
      expect(geom.labelMode, `gap=${gap}`).toBe("shrunk");
      expect(geom.labelMaxWidth, `gap=${gap}`).toBe(expectedAvail);
      expect(geom.labelMaxWidth, `gap=${gap}`).toBeGreaterThanOrEqual(EDGE_LABEL_COLLAPSE_WIDTH);
      expect(geom.labelMaxWidth, `gap=${gap}`).toBeLessThan(EDGE_LABEL_MAX_WIDTH);

      const leftLine = geom.labelX - geom.labelMaxWidth / 2 - geom.startX;
      const rightLine = geom.endX - (geom.labelX + geom.labelMaxWidth / 2);
      expect(leftLine, `gap=${gap} left port line`).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);
      expect(rightLine, `gap=${gap} right port line`).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);

      const rect = labelRectOf(geom, desired);
      for (const box of boxes) expect(rectsOverlap(rect, box), `gap=${gap} overlaps ${box.id}`).toBe(false);
    }
  });

  it("collapses to a 22px status chip right below the 72px readable threshold", () => {
    const desired = EDGE_LABEL_MAX_WIDTH;

    // gap = 119 -> drawn line = 104 -> clear span = 104 - 32 = 72px -> stays shrunk
    const shrunkBoxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + 119, 100)];
    const shrunk = computeEdgeLayout(shrunkBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => desired }).get("ab")!;
    expect(shrunk.labelMode).toBe("shrunk");
    expect(shrunk.labelMaxWidth).toBe(EDGE_LABEL_COLLAPSE_WIDTH);

    // gap = 118 -> drawn line = 103 -> clear span = 103 - 32 = 71px < 72px -> collapses to chip
    const chipBoxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + 118, 100)];
    const chip = computeEdgeLayout(chipBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => desired }).get("ab")!;
    expect(chip.labelMode).toBe("chip");
    expect(chip.labelMaxWidth).toBe(EDGE_CHIP_SIZE);
    expect(chip.labelAvailableWidth).toBeLessThan(EDGE_LABEL_COLLAPSE_WIDTH);

    const leftLine = chip.labelX - EDGE_CHIP_SIZE / 2 - chip.startX;
    const rightLine = chip.endX - (chip.labelX + EDGE_CHIP_SIZE / 2);
    expect(leftLine).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);
    expect(rightLine).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);
  });

  it("does not needlessly collapse a naturally short label that fits with >= 16px port clearance", () => {
    const shortWidth = estimatePillWidth("串联交接", "idle", false);
    expect(shortWidth).toBe(64);

    // gap = 112 -> drawn line = 97 -> clear span = 65px >= 64px -> fits full
    const fitsBoxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + 112, 100)];
    const fits = computeEdgeLayout(fitsBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => shortWidth }).get("ab")!;
    expect(fits.labelMode).toBe("full");
    expect(fits.labelX - shortWidth / 2 - fits.startX).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);
    expect(fits.endX - (fits.labelX + shortWidth / 2)).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);

    // gap = 106 -> drawn line = 91 -> clear span = 59px < 64px (and < 72px) -> chip
    const tightBoxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + 106, 100)];
    const tight = computeEdgeLayout(tightBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => shortWidth }).get("ab")!;
    expect(tight.labelMode).toBe("chip");
    expect(tight.labelMaxWidth).toBe(EDGE_CHIP_SIZE);
  });

  it("never covers any card at any horizontal or vertical post-release spacing down to 24px", () => {
    for (const gap of [220, 168, 130, 118, 90, 70, 56, 40, 24]) {
      const hBoxes = [makeBox("a", 0, 100), makeBox("b", NODE_WIDTH + gap, 100)];
      const hGeom = computeEdgeLayout(hBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => EDGE_LABEL_MAX_WIDTH }).get("ab")!;
      const hRect = labelRectOf(hGeom, EDGE_LABEL_MAX_WIDTH);
      for (const box of hBoxes) expect(rectsOverlap(hRect, box), `horizontal gap=${gap} vs ${box.id}`).toBe(false);
      if (gap >= 70) {
        expect(hRect.x - hGeom.startX, `horizontal gap=${gap} start`).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);
        expect(hGeom.endX - (hRect.x + hRect.w), `horizontal gap=${gap} end`).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE - 1e-6);
      }

      const vBoxes = [makeBox("a", 100, 0), makeBox("b", 100, NODE_CARD_HEIGHT + gap)];
      const vGeom = computeEdgeLayout(vBoxes, [makeEdge("ab", "a", "b")], { labelWidth: () => EDGE_LABEL_MAX_WIDTH }).get("ab")!;
      const vRect = labelRectOf(vGeom, EDGE_LABEL_MAX_WIDTH);
      for (const box of vBoxes) expect(rectsOverlap(vRect, box), `vertical gap=${gap} vs ${box.id}`).toBe(false);
    }
  });

  it("keeps vertical edges full-width when vertical port clearance is ample and collapses only when vertically cramped", () => {
    // Vertical gap = 100 -> line = 85px -> pill height 24px leaves 30.5px on top & bottom -> stays full!
    const spacious = computeAdaptiveEdgePath(
      { id: "a", x: 100, y: 0 },
      { id: "b", x: 100, y: NODE_CARD_HEIGHT + 100 },
      { labelWidth: EDGE_LABEL_MAX_WIDTH },
    );
    expect(spacious.labelMode).toBe("full");
    expect(spacious.labelY - 12 - spacious.startY).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);
    expect(spacious.endY - (spacious.labelY + 12)).toBeGreaterThanOrEqual(EDGE_PORT_LINE_CLEARANCE);

    // Vertical gap = 56 -> line = 41px < 16 + 24 + 16 = 56px -> collapses to 22px chip
    const cramped = computeAdaptiveEdgePath(
      { id: "a", x: 100, y: 0 },
      { id: "b", x: 100, y: NODE_CARD_HEIGHT + 56 },
      { labelWidth: EDGE_LABEL_MAX_WIDTH },
    );
    expect(cramped.labelMode).toBe("chip");
    expect(cramped.labelMaxWidth).toBe(EDGE_CHIP_SIZE);
  });

  it("avoids a third obstacle card when shrinking or collapsing across all curve styles", () => {
    for (const curveStyle of ["auto", "straight", "bezier", "step"] as TeamworkCurveStyle[]) {
      const boxes = [
        makeBox("a", 0, 100),
        makeBox("b", NODE_WIDTH + 140, 100),
        // Sits near the gap below and slightly intruding into the horizontal corridor
        makeBox("c", NODE_WIDTH + 10, 100 + NODE_CARD_HEIGHT + 24),
      ];
      const edge = makeEdge("ab", "a", "b", { curveStyle });
      const geom = computeEdgeLayout(boxes, [edge], { labelWidth: () => EDGE_LABEL_MAX_WIDTH }).get("ab")!;
      const rect = labelRectOf(geom, EDGE_LABEL_MAX_WIDTH);
      for (const box of boxes) expect(rectsOverlap(rect, box), `${curveStyle} overlaps ${box.id}`).toBe(false);
    }
  });

  it("matches settled computeEdgeLayout during card drag preview across full, shrunk, and chip ranges", () => {
    const desired = EDGE_LABEL_MAX_WIDTH;
    for (const gap of [240, 180, 150, 119, 118, 90, 70, 48, 28]) {
      const from = makeBox("a", 0, 100);
      const to = makeBox("b", NODE_WIDTH + gap, 100);
      const edge = makeEdge("ab", "a", "b");

      const settled = computeEdgeLayout([from, to], [edge], { labelWidth: () => desired }).get("ab")!;
      const preview = computeEdgeDragPreview(from, to, settled, edge.curveStyle, {
        labelWidth: desired,
        obstacles: [from, to],
      });

      expect(preview.labelMode, `gap=${gap} mode`).toBe(settled.labelMode);
      expect(preview.labelMaxWidth, `gap=${gap} maxWidth`).toBe(settled.labelMaxWidth);
      expect(preview.labelX, `gap=${gap} labelX`).toBeCloseTo(settled.labelX, 4);
      expect(preview.labelY, `gap=${gap} labelY`).toBeCloseTo(settled.labelY, 4);

      const rect = labelRectOf(preview, desired);
      expect(rectsOverlap(rect, from), `gap=${gap} drag overlaps from`).toBe(false);
      expect(rectsOverlap(rect, to), `gap=${gap} drag overlaps to`).toBe(false);
    }
  });

  it("keeps drag preview labels clear of sibling placed labels and third-party cards", () => {
    const from = makeBox("a", 0, 100);
    const to = makeBox("b", NODE_WIDTH + 130, 100);
    const blocker = makeBox("c", NODE_WIDTH + 40, 20);
    const siblingLabel = { x: NODE_WIDTH + 60, y: 144, w: 60, h: 24 };

    const preview = computeEdgeDragPreview(
      from,
      to,
      { fromSide: "right", toSide: "left", arcEnd: "end" },
      "auto",
      { labelWidth: EDGE_LABEL_MAX_WIDTH, obstacles: [from, to, blocker], placedLabels: [siblingLabel] },
    );
    const rect = labelRectOf(preview, EDGE_LABEL_MAX_WIDTH);
    for (const box of [from, to, blocker]) expect(rectsOverlap(rect, box)).toBe(false);
    expect(rectsOverlap(rect, siblingLabel)).toBe(false);
  });

  it("keeps full mode and completed duration when an intermediate searchTries spot fits full width", () => {
    const boxes = [
      makeBox("a", 0, 100),
      makeBox("b", 476, 100),
      makeBox("c", 270, 170, 80, 80),
    ];
    const edge = makeEdge("ab", "a", "b", { taskPrompt: "审阅" });
    const desiredWidth = estimatePillWidth("审阅", "completed", true, 1800);
    expect(desiredWidth).toBeLessThan(EDGE_DURATION_MIN_WIDTH);
    const geom = computeEdgeLayout(boxes, [edge], { labelWidth: () => desiredWidth }).get("ab")!;

    expect(geom.labelMode).toBe("full");
    expect(geom.labelMaxWidth).toBeGreaterThanOrEqual(desiredWidth);
    expect(geom.labelAvailableWidth).toBeGreaterThanOrEqual(desiredWidth);
    expect(shouldShowEdgeDuration(geom.labelMode, geom.labelMaxWidth, "completed", 1800)).toBe(true);

    const rect = labelRectOf(geom, desiredWidth);
    for (const box of boxes) expect(rectsOverlap(rect, box), `overlaps ${box.id}`).toBe(false);

    const tip = buildEdgeTooltipData(edge, [edge], "completed", "审阅", geom, 1800);
    expect(tip.showTooltip).toBe(false);
  });
});

describe("Team work edge pill width, duration visibility, and tooltip data", () => {
  it("estimates widths for zh, en, ja, icons, and completed duration cleanly", () => {
    const zh = estimateRawPillWidth("串联交接", "idle", false);
    const en = estimateRawPillWidth("Handoff", "idle", false);
    const ja = estimateRawPillWidth("直列引き継ぎ", "idle", false);
    expect(zh).toBe(64);
    expect(en).toBeGreaterThan(50);
    expect(ja).toBe(86);

    const running = estimateRawPillWidth("审阅", "running", false);
    const idle = estimateRawPillWidth("审阅", "idle", false);
    expect(running - idle).toBe(17);

    const completedWithDuration = estimateRawPillWidth("审阅", "completed", true);
    const completedNoDuration = estimateRawPillWidth("审阅", "completed", false);
    expect(completedWithDuration - completedNoDuration).toBe(30);

    const shortDur = estimateRawPillWidth("审阅", "completed", true, 1800);
    const longDur = estimateRawPillWidth("审阅", "completed", true, 125_400);
    expect(shortDur - completedNoDuration).toBe(30);
    expect(longDur).toBeGreaterThan(shortDur);

    const longPrompt = "根据上游发送的视频制作要求生成分镜脚本和配音文案并核对节奏";
    expect(estimateRawPillWidth(longPrompt, "idle", false)).toBeGreaterThan(EDGE_LABEL_MAX_WIDTH);
    expect(estimatePillWidth(longPrompt, "idle", false)).toBe(EDGE_LABEL_MAX_WIDTH);
  });

  it("accounts for uppercase Latin, emoji, Hangul, and multi-digit durations so tooltips appear on ellipsized full pills", () => {
    for (const prompt of [
      "UPDATE PRODUCTION CONFIG",
      "DRAFT SUMMARY OF CHANGES",
      "SYNC WORKSPACE METADATA",
      "API GATEWAY HEALTH CHECK",
      "🚀🔥✅🧪📦🛠️🚀🔥✅🧪📦🛠️",
    ]) {
      expect(estimateRawPillWidth(prompt, "idle", false), prompt).toBeGreaterThan(EDGE_LABEL_MAX_WIDTH);
      const edge = makeEdge("e_wide", "a", "b", { taskPrompt: prompt });
      const tip = buildEdgeTooltipData(edge, [edge], "idle", prompt, {
        labelMode: "full",
        labelMaxWidth: EDGE_LABEL_MAX_WIDTH,
      });
      expect(tip.showTooltip, prompt).toBe(true);
      expect(tip.body, prompt).toBe(prompt);
    }

    // Hangul syllables weight like fullwidth CJK characters.
    expect(estimateRawPillWidth("워크스페이스", "idle", false)).toBe(6 * 11 + 20);

    // A multi-digit completed duration ("125.4s") pushes a borderline full pill past 172px.
    const prompt = "Sync build files";
    const edge = makeEdge("e_dur", "a", "b", { taskPrompt: prompt });
    const shortTip = buildEdgeTooltipData(
      edge,
      [edge],
      "completed",
      prompt,
      { labelMode: "full", labelMaxWidth: EDGE_LABEL_MAX_WIDTH },
      1200,
    );
    const longTip = buildEdgeTooltipData(
      edge,
      [edge],
      "completed",
      prompt,
      { labelMode: "full", labelMaxWidth: EDGE_LABEL_MAX_WIDTH },
      125_400,
    );
    expect(estimateRawPillWidth(prompt, "completed", true, 125_400)).toBeGreaterThan(EDGE_LABEL_MAX_WIDTH);
    expect(shortTip.showTooltip).toBe(false);
    expect(longTip.showTooltip).toBe(true);
    expect(longTip.statusLine).toContain("125.4s");
  });

  it("shows completed duration on full pills and spacious shrunk pills, hides it when tight or collapsed", () => {
    expect(shouldShowEdgeDuration("full", 172, "completed", 1800)).toBe(true);
    expect(shouldShowEdgeDuration("shrunk", EDGE_DURATION_MIN_WIDTH, "completed", 1800)).toBe(true);
    expect(shouldShowEdgeDuration("shrunk", EDGE_DURATION_MIN_WIDTH - 1, "completed", 1800)).toBe(false);
    expect(shouldShowEdgeDuration("chip", EDGE_CHIP_SIZE, "completed", 1800)).toBe(false);
    expect(shouldShowEdgeDuration("full", 172, "running", 1800)).toBe(false);
    expect(shouldShowEdgeDuration("full", 172, "completed", undefined)).toBe(false);
  });

  it("builds tooltip data when pills are shortened, collapsed, ellipsized, or hide prompts behind status", () => {
    const prompt = "根据上游发送的视频制作要求生成分镜脚本与配音文案";
    const edge = makeEdge("e1", "a", "b", { taskPrompt: prompt });
    const shortEdge = makeEdge("e2", "a", "b", { taskPrompt: "" });

    // Non-truncated full pill: no redundant floating tooltip
    const plainFull = buildEdgeTooltipData(
      shortEdge,
      [shortEdge],
      "idle",
      edgePillText(shortEdge, [shortEdge], "idle"),
      { labelMode: "full", labelMaxWidth: EDGE_LABEL_MAX_WIDTH },
    );
    expect(plainFull.showTooltip).toBe(false);
    expect(plainFull.accessibleLabel).toBe("串联交接");

    // Long prompt ellipsized at 172px: tooltip exposes full prompt
    const ellipsizedFull = buildEdgeTooltipData(
      edge,
      [edge],
      "idle",
      edgePillText(edge, [edge], "idle"),
      { labelMode: "full", labelMaxWidth: EDGE_LABEL_MAX_WIDTH },
    );
    expect(ellipsizedFull.showTooltip).toBe(true);
    expect(ellipsizedFull.body).toBe(prompt);

    // Tight shrunk completed pill: moves duration into tooltip statusLine while preserving full prompt
    const shrunkCompleted = buildEdgeTooltipData(
      edge,
      [edge],
      "completed",
      edgePillText(edge, [edge], "completed"),
      { labelMode: "shrunk", labelMaxWidth: 90 },
      2450,
    );
    expect(shrunkCompleted.showTooltip).toBe(true);
    expect(shrunkCompleted.statusLine).toBe("已完成 · 2.5s");
    expect(shrunkCompleted.body).toBe(prompt);

    // Every status in chip mode yields distinguishable tooltip and accessible label
    const statuses: EdgeDisplayStatus[] = [
      "idle",
      "running",
      "completed",
      "blocked_permission",
      "failed",
      "disconnected",
      "stopped",
    ];
    const labels = new Set<string>();
    for (const status of statuses) {
      const pillText = edgePillText(edge, [edge], status);
      const data = buildEdgeTooltipData(
        edge,
        [edge],
        status,
        pillText,
        { labelMode: "chip", labelMaxWidth: EDGE_CHIP_SIZE },
        status === "completed" ? 1200 : undefined,
      );
      expect(data.showTooltip, status).toBe(true);
      expect(data.body, status).toBe(prompt);
      labels.add(data.accessibleLabel);
    }
    expect(labels.size).toBe(statuses.length);
  });

  it("localizes status pills and tooltip status lines in zh, en, and ja", () => {
    const edge = makeEdge("e1", "a", "b", { taskPrompt: "Review final build" });
    const expected: Record<"zh" | "en" | "ja", { blocked: string; disconnected: string; stopped: string }> = {
      zh: {
        blocked: "未开跨主机权限 · 点此开启",
        disconnected: "连接已断开",
        stopped: "已停止",
      },
      en: {
        blocked: "Cross-host permission needed · Click to allow",
        disconnected: "Disconnected",
        stopped: "Stopped",
      },
      ja: {
        blocked: "クロスホスト権限が必要・クリックして許可",
        disconnected: "切断済み",
        stopped: "停止済み",
      },
    };
    for (const locale of ["zh", "en", "ja"] as const) {
      setLocale(locale);
      const blockedText = edgePillText(edge, [edge], "blocked_permission");
      const disconnectedText = edgePillText(edge, [edge], "disconnected");
      const stoppedText = edgePillText(edge, [edge], "stopped");
      expect(blockedText).toBe(expected[locale].blocked);
      expect(disconnectedText).toBe(expected[locale].disconnected);
      expect(stoppedText).toBe(expected[locale].stopped);

      const blockedTip = buildEdgeTooltipData(
        edge,
        [edge],
        "blocked_permission",
        blockedText,
        { labelMode: "chip", labelMaxWidth: EDGE_CHIP_SIZE },
      );
      expect(blockedTip.showTooltip).toBe(true);
      expect(blockedTip.statusLine).toBe(expected[locale].blocked);
      expect(blockedTip.body).toBe("Review final build");
    }
  });
});
