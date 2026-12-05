import type { RemoteGroupRoster } from "../../src/client-protocol/group-recipients.js";
import type { Bot } from "./connection.js";
import type { Message } from "../../src/client-protocol/index.js";

export type GroupRecipientOption = {
  id: string;
  botId: string;
  name: string;
  label: string;
  source?: string;
  bot?: Bot;
};

export function groupRecipientOptions(botIds: readonly string[], bots: readonly Bot[], labels: ReadonlyMap<string, string>, hostName: string, remote: RemoteGroupRoster = []): GroupRecipientOption[] {
  const candidates = botIds.map((botId): Omit<GroupRecipientOption, "label"> & { hostName: string; hostId?: string } => {
    const bot = bots.find(value => value.id === botId);
    return { id: botId, botId, name: labels.get(botId) ?? bot?.name ?? botId, hostName, bot };
  }).concat(remote.map(({ memberKey, name, hostName }) => {
    const [, hostId, botId] = memberKey.split(":");
    return { id: memberKey, botId: botId!, name, hostName: hostName || hostId!, hostId };
  }));
  return candidates.map(candidate => {
    const duplicates = candidates.filter(other => other.name.toLowerCase() === candidate.name.toLowerCase());
    const needsHost = candidate.hostId || duplicates.length > 1;
    const needsId = needsHost && duplicates.filter(other => other.hostName.toLowerCase() === candidate.hostName.toLowerCase()).length > 1;
    const source = needsHost ? [candidate.hostName, ...(needsId ? [candidate.hostId ? `${candidate.hostId}/${candidate.botId}` : candidate.botId] : [])].join(" · ") : undefined;
    const { id, botId, name, bot } = candidate;
    return { id, botId, name, bot, source, label: source ? `${name} · ${source}` : name };
  });
}

/** The picker writes the member's visible label. Same-named members carry
 * their host (and, if needed, their ID) in the label, so groupMentions binds
 * the label to exactly this member without a protocol key in the text. */
export function insertScopedGroupMention(draft: string, member: GroupRecipientOption): string {
  return draft.replace(/[@＠][^\s@＠]*$/, `@${member.label} `);
}

export function groupMessageMemberId(message: Pick<Message, "authorType" | "authorId" | "botSource">): string | undefined {
  if (message.authorType !== "bot") return undefined;
  const source = message.botSource;
  return source ? `remote:${source.hostId}:${source.botId}` : message.authorId;
}

export function scheduledSpeakerName(
  botId: string | undefined, recipientKeys: readonly string[] | undefined,
  recipients: readonly Pick<GroupRecipientOption, "id" | "label">[],
  participants?: readonly { botId: string; name: string }[],
): string | undefined {
  if (!botId) return undefined;
  const remote = recipientKeys?.find(key => key.startsWith("remote:"));
  const speaker = remote ?? botId;
  return recipients.find(option => option.id === speaker)?.label
    ?? participants?.find(member => member.botId === speaker)?.name
    ?? botId;
}
