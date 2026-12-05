import { describe, expect, it } from "vitest";
import { clientFrameSchema } from "../src/client-protocol/index.js";
import { getTeamworkAutonomousTurn, registerTeamworkAutonomousTurn } from "../src/core/teamwork-question.js";

describe("Team work question authority", () => {
  it("keeps a normal client message on the interactive question path", () => {
    const turn = { runId: "sample_run", nodeId: "sample_node", goal: "Organize notes", policy: "auto_resolve" as const };
    const frame = clientFrameSchema.parse({ v: 1, type: "message.send", conversationId: "chat", clientMsgId: "note",
      text: "Example run instructions", attachments: [], teamworkTurn: turn, teamworkBackground: true });
    expect(frame).not.toHaveProperty("teamworkTurn");
    expect(frame).not.toHaveProperty("teamworkBackground");
    const done = registerTeamworkAutonomousTurn("chat", "workflow_input", { ...turn, startedAt: 1 });
    try {
      expect(getTeamworkAutonomousTurn("chat", "workflow_input")?.runId).toBe("sample_run");
      expect(getTeamworkAutonomousTurn("chat", "note")).toBeUndefined();
      expect(getTeamworkAutonomousTurn("other_chat", "workflow_input")).toBeUndefined();
    } finally { done(); }
    expect(getTeamworkAutonomousTurn("chat", "workflow_input")).toBeUndefined();
  });
});
