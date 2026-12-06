import type { RemoteGroupRoster } from "../../src/client-protocol/group-recipients.js";
import type { Bot } from "./connection.js";
import type { Message } from "../../src/client-protocol/index.js";

export type GroupRecipientOption = {
  id: string;
  botId: string;
  name: string;
  label: string;
  /** Every label this member has gone by in this roster: its label, and its
   * host- and ID-qualified forms. A label the picker wrote earlier still names
   * this member after other members join or leave and labels re-qualify. */
  aliases: string[];
  source?: string;
  bot?: Bot;
};

/** The picker joins a label's words with no-break spaces. */
export const PICKED_LABEL_SPACE = "\u00a0";

export function groupRecipientOptions(botIds: readonly string[], bots: readonly Bot[], labels: ReadonlyMap<string, string>, hostName: string, remote: RemoteGroupRoster = []): GroupRecipientOption[] {
  const candidates = botIds.map((botId): Omit<GroupRecipientOption, "label" | "aliases"> & { hostName: string; hostId?: string } => {
    const bot = bots.find(value => value.id === botId);
    return { id: botId, botId, name: labels.get(botId) ?? bot?.name ?? botId, hostName, bot };
  }).concat(remote.map(({ memberKey, name, hostName }) => {
    const [, hostId, botId] = memberKey.split(":");
    return { id: memberKey, botId: botId!, name, hostName: hostName || hostId!, hostId };
  }));
  const qualified = (index: number, level: number) => {
    const candidate = candidates[index]!;
    const source = level ? [candidate.hostName, ...(level > 1 ? [candidate.hostId ? `${candidate.hostId}/${candidate.botId}` : candidate.botId] : [])].join(" · ") : undefined;
    return { source, label: source ? `${candidate.name} · ${source}` : candidate.name };
  };
  // 0: name, 1: name · host, 2: name · host · ID.
  const levels = candidates.map((candidate, index) => {
    const duplicates = candidates.filter(other => other.name.toLowerCase() === candidate.name.toLowerCase());
    const needsHost = candidate.hostId || duplicates.length > 1;
    const needsId = needsHost && duplicates.filter(other => other.hostName.toLowerCase() === candidate.hostName.toLowerCase()).length > 1;
    const level = needsId ? 2 : needsHost ? 1 : 0;
    // A one-word label carries no no-break space when written, so text typed
    // after it could read as a longer name ("GPT" + "5…" is "GPT 5"). With a
    // remote roster, where the picker writes labels, show its host as well.
    const word = qualified(index, level).label.toLowerCase();
    return remote.length && !/\s/.test(word) && candidates.some((other, at) => at !== index
      && [other.name, other.bot?.name ?? ""].some(alias => alias.toLowerCase().startsWith(`${word} `))) ? 1 : level;
  });
  return candidates.map((candidate, index) => {
    const { source, label } = qualified(index, levels[index]!);
    const { id, botId, name, bot } = candidate;
    const aliases = [...new Set([label, qualified(index, 1).label, qualified(index, 2).label])];
    return { id, botId, name, bot, source, label, aliases };
  });
}

/** The label as the picker writes it: its words joined by no-break spaces. */
export function pickedMentionLabel(member: GroupRecipientOption): string {
  return member.label.replace(/ /g, PICKED_LABEL_SPACE);
}

/** The picker writes the member's visible label, its words joined by no-break
 * spaces and followed by an ordinary space. The written label is therefore one
 * token: words typed after it never extend it. The draft also records the
 * member ID it was picked for, so groupMentions binds it to that member, and
 * asks for a new choice once that member is gone, even if another member now
 * has the same label. */
export function insertScopedGroupMention(draft: string, member: GroupRecipientOption): string {
  return draft.replace(/[@＠][^\s@＠]*$/, `@${pickedMentionLabel(member)} `);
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
