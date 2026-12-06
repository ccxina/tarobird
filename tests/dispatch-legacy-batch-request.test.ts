import { expect, it } from "vitest";
import { stripLegacyBatchHost } from "../src/hub/dispatch-planner.js";

const request = "Prepare an audit log.";
const items = "\n\n[Batch 1/1 — Host: example-original — Items 1..1]:\n1. Audit log";
const neutralItems = "\n\n[Batch 1/1 — Items 1..1]:\n1. Audit log";
const itemsTitle = "Audit (1-1/1)";

it("preserves a count-template quote inside an explicit item", () => {
  const quote = "\n\n[Batch 1/1 assigned to node example-reference: complete items #1 to #1 (1 of 1 total). If the task requires output files, save them in the ticket workspace.]";
  expect(stripLegacyBatchHost(request + items + quote, 0, 1, true, itemsTitle)).toBe(request + neutralItems + quote);
});

it("keeps a legacy explicit-items prompt when its Host heading is ambiguous", () => {
  const ambiguous = request + items.replace("example-original", "example-reference") + items;
  expect(stripLegacyBatchHost(ambiguous, 0, 1, true, itemsTitle)).toBe(ambiguous);
});

it("preserves both fragments when a single per-node title can also describe explicit items", () => {
  const suffix = "\n\n[Batch 1/1 assigned to node example-original: complete items #1 to #1 (1 items on this node). Write output files into the ticket workspace and summarize what you produced.]";
  const ambiguous = request + items + suffix;
  expect(stripLegacyBatchHost(ambiguous, 0, 1, true, itemsTitle)).toBe(ambiguous);
  expect(stripLegacyBatchHost(request + suffix, 0, 1, true, itemsTitle))
    .toBe(request + suffix.replace(" assigned to node example-original", ""));
});

it("keeps a legacy prompt whose generated assignment may have been truncated", () => {
  const prefix = request + items + "\n";
  const capped = prefix.padEnd(20_000, "x");
  const delivered = stripLegacyBatchHost(capped, 0, 1, true, itemsTitle);
  expect(delivered).toHaveLength(capped.length);
  expect(delivered).toBe(capped);
});

it("keeps a legacy items heading with a reversed range", () => {
  const reversed = `${request}\n\n[Batch 1/1 — Host: example-reference — Items 2..1]:\n2. Audit log`;
  expect(stripLegacyBatchHost(reversed, 0, 1, true, itemsTitle)).toBe(reversed);
});

it("removes a multi-node subtask suffix and preserves an identical user-authored single-node line", () => {
  expect(stripLegacyBatchHost(`${request}\n\n[Subtask 1/2 assigned to node example-original]`, 0, 2, false, "Audit (1/2)"))
    .toBe(`${request}\n\n[Subtask 1/2]`);
  const single = `${request}\n\n[Subtask 1/1 assigned to node example-reference]`;
  expect(stripLegacyBatchHost(single, 0, 1, false, "Audit")).toBe(single);
});
