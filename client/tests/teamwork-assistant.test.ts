import { describe, expect, it } from "vitest";
import { applyAssistantReply, buildAssistantRequest, type AssistantTarget } from "../src/teamwork/assistant-plan.js";
import { teamworkWorkflowConfigSchema } from "../../src/client-protocol/teamwork.js";

const blank = teamworkWorkflowConfigSchema.parse({ name: "Studio", nodes: [], edges: [] });
const target = (key: string, botName: string, conversationTitle?: string): AssistantTarget => ({
  key, botId: key, botName, hostId: "mock_host", hostName: "Studio", hostPublicKey: "mock_key",
  ...(conversationTitle ? { conversationId: key + "_chat", conversationTitle } : {}),
});
const directory = [target("director", "Director", "Storyboards"), target("artist", "Artist"), target("extra", "Other", "Unrelated conversation")];
const request = buildAssistantRequest(blank, directory, "Use Storyboards to commission Artist, then return both images.");
const graph = {
  nodes: [{ id: "assign", participant: "p1" }, { id: "draw", participant: "p2", role: "Draw one" }, { id: "collect", participant: "p1" }],
  edges: [{ id: "commission", fromNodeId: "assign", toNodeId: "draw" }, { id: "return", fromNodeId: "draw", toNodeId: "collect" }],
};
describe("Teamwork assistant edits", () => {
  it("supplies matching names and avoids sending routing identities or unrelated chat titles", () => {
    expect(request.text).toContain("Storyboards");
    expect(request.text).not.toContain("mock_key");
    expect(request.text).not.toContain("Unrelated conversation");
  });
  it("does not send unrelated conversation titles that happen to contain a named Bot", () => {
    const selected = buildAssistantRequest(blank, [target("editor", "Artist"), target("chat", "Artist", "Artist private invoices")], "Ask Artist to draw");
    expect(selected.text).not.toContain("invoices");
    expect(selected.participants.size).toBe(1);
  });
  it("can start from a role-based brief without exposing the entire conversation list", () => {
    const { participants, text } = buildAssistantRequest(blank, directory, "先研究，再写作");
    expect([...participants.values()].map(p => p.botName)).toEqual(["Artist"]);
    expect(text).not.toContain("Unrelated conversation");
  });
  it("constructs a return to the original chat and edits only the requested node on the second turn", () => {
    const first = applyAssistantReply(blank, request.participants, JSON.stringify(graph));
    expect(first.nodes.map(n => n.conversationId)).toEqual(["director_chat", undefined, "director_chat"]);
    const second = applyAssistantReply(first, new Map(), JSON.stringify({ nodes: [{ id: "draw", role: "Draw two" }] }));
    expect(second).toEqual({ ...first, nodes: first.nodes.map(n => n.id === "draw" ? { ...n, role: "Draw two" } : n) });
  });
  it.each([
    { goal: "Replace the manual goal" }, { action: "run" }, { nodes: [{ id: "x", participant: "unknown" }] },
    { ...graph, edges: [...graph.edges, { id: "cycle", fromNodeId: "collect", toNodeId: "assign" }] },
    { edges: [{ id: "unknown", fromNodeId: "missing", toNodeId: "other" }] },
  ])("rejects invalid or out-of-scope changes without altering the baseline", patch => {
    expect(() => applyAssistantReply(blank, request.participants, JSON.stringify(patch))).toThrow();
    expect(blank.nodes).toEqual([]);
  });
  it("surfaces a clarification and leaves the canvas alone", () => {
    expect(() => applyAssistantReply(blank, request.participants, "Which studio should draw?")).toThrow("Which studio");
  });
});
