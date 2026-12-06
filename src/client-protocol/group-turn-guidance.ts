export function groupProjectAssignInstructions(messageId?: string): string {
  const args = `groups assign --to NAME --text "assignment" --context-message ${messageId ?? "CURRENT_MESSAGE"} --request-id UNIQUE_ID`;
  return [
    "When a project task is requested and shell tools are available, use the matching bundled Host CLI (quote both environment values).",
    `POSIX: \`"$TAROBOT_NODE_EXECUTABLE" "$TAROBOT_CLI_ENTRYPOINT" ${args}\`.`,
    `PowerShell: \`& "$env:TAROBOT_NODE_EXECUTABLE" "$env:TAROBOT_CLI_ENTRYPOINT" ${args}\`.`,
    ...(messageId ? [] : ["Replace CURRENT_MESSAGE with the local message ID from this turn's Cross-Bot CLI context."]),
    "Use one request ID per assignment. If delivery is uncertain, retry the same recipient and text with the same ID. Use the [task] text fallback only if the matching CLI is unavailable or explicitly unsupported, never after acceptance or an uncertain receipt.",
  ].join("\n");
}

export function groupRoomMemberIdentity(member: { name: string; hostName: string; memberKey?: string; botId?: string }): string {
  return `Assigned group member for this turn: ${JSON.stringify(member)}. Use this member's name and host when identifying yourself. `
    + "Use the assigned identity even when the sender or quoted history names another member. Keep routing identifiers out of your reply.";
}
