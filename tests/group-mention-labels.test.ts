import { describe, expect, it } from "vitest";
import { groupMentions } from "../client/src/group-mentions.js";
import { displayGroupMentionKeys } from "../client/src/group-mention-labels.js";
import { groupRecipientOptions, insertScopedGroupMention, type GroupRecipientOption } from "../client/src/group-recipient-options.js";

const remoteKey = "remote:host_example1:client_shared";
const otherKey = "remote:host_example2:client_writer";
const roster = (remote = [
  { memberKey: remoteKey, name: "Reviewer", hostName: "Studio" },
  { memberKey: otherKey, name: "Writer", hostName: "Laptop" },
]) => groupRecipientOptions(["client_local", "client_helper"], [], new Map([["client_local", "Reviewer"], ["client_helper", "Helper"]]), "Desk", remote);
// The same aliases the App gives the composer: names, Bot IDs and picker labels.
const members = (options: GroupRecipientOption[]) => options.map(option => ({ id: option.id, names: [option.name, option.botId, option.label] }));
const pick = (draft: string, options: GroupRecipientOption[], id: string) => insertScopedGroupMention(draft, options.find(option => option.id === id)!);

describe("group @ picker text", () => {
  it("writes readable labels that bind the exact same-named member", () => {
    const options = roster();
    expect(options.map(option => option.label)).toEqual(["Reviewer · Desk", "Helper", "Reviewer · Studio", "Writer · Laptop"]);
    const remote = pick("请 @Rev", options, remoteKey) + "看结尾";
    expect(remote).toBe("请 @Reviewer · Studio 看结尾");
    expect(remote).not.toMatch(/remote:|host_|client_/);
    expect(groupMentions(remote, members(options))).toEqual({ ids: [remoteKey], unresolved: [] });
    const local = pick("@Rev", options, "client_local") + "也看";
    expect(groupMentions(local, members(options))).toEqual({ ids: ["client_local"], unresolved: [] });
    const both = pick(pick("@Hel", options, "client_helper") + "@Wri", options, otherKey) + "分头处理";
    expect(both).toBe("@Helper @Writer · Laptop 分头处理");
    expect(groupMentions(both, members(options)).ids).toEqual(["client_helper", otherKey]);
    // Typing only the shared name still asks which member was meant.
    expect(groupMentions("@Reviewer 看看", members(options))).toMatchObject({ ids: [], ambiguous: ["Reviewer"] });
  });

  it("does not fall back to a same-named member when a picked label goes stale", () => {
    const draft = pick("@Rev", roster(), remoteKey) + "看结尾";
    // The remote member left: the local Reviewer remains, but is not who was picked.
    const left = groupMentions(draft, members(roster([{ memberKey: otherKey, name: "Writer", hostName: "Laptop" }])));
    expect(left).toMatchObject({ ids: [], stale: ["Reviewer · Studio"] });
    // The remote host was renamed.
    const renamed = groupMentions(draft, members(roster([{ memberKey: remoteKey, name: "Reviewer", hostName: "Studio 2" }])));
    expect(renamed).toMatchObject({ ids: [], stale: ["Reviewer · Studio"] });
    // A member with no remaining same-named member is also stale, not a broadcast.
    const writer = pick("@Wri", roster(), otherKey) + "继续";
    expect(groupMentions(writer, members(roster([{ memberKey: remoteKey, name: "Reviewer", hostName: "Studio" }])))).toMatchObject({ ids: [], stale: ["Writer · Laptop"] });
  });

  it("keeps the exact binding of keys written by older pickers", () => {
    const options = roster();
    expect(groupMentions(`@${remoteKey} 看结尾`, members(options))).toEqual({ ids: [remoteKey], unresolved: [] });
    expect(groupMentions("@local:client_local 看结尾", members(options))).toEqual({ ids: ["client_local"], unresolved: [], scopedLocalIds: ["client_local"] });
    expect(groupMentions("@remote:host_gone:client_x 看结尾", members(options))).toEqual({ ids: [], unresolved: ["remote:host_gone:client_x"] });
  });
});

describe("older group messages with member keys", () => {
  const labels = new Map([[remoteKey, "Reviewer · Studio"], ["local:client_local", "Reviewer · Desk"]]);
  it("shows the member label in place of the key and leaves everything else as written", () => {
    expect(displayGroupMentionKeys(`@${remoteKey}  请检查结尾`, labels)).toBe("@Reviewer · Studio  请检查结尾");
    expect(displayGroupMentionKeys(`请@local:client_local，然后 @${remoteKey}.`, labels)).toBe("请@Reviewer · Desk，然后 @Reviewer · Studio.");
    expect(displayGroupMentionKeys("@remote:host_gone:client_x 看看", labels)).toBe("@remote:host_gone:client_x 看看");
    expect(displayGroupMentionKeys(`@${remoteKey}看看`, labels)).toBe(`@${remoteKey}看看`);
    expect(displayGroupMentionKeys(`mail a@${remoteKey}`, labels)).toBe(`mail a@${remoteKey}`);
    expect(displayGroupMentionKeys(`运行 \`echo @${remoteKey}\` 再说`, labels)).toBe(`运行 \`echo @${remoteKey}\` 再说`);
    const fenced = `\`\`\`\n@${remoteKey}\n\`\`\`\n@${remoteKey} 好`;
    expect(displayGroupMentionKeys(fenced, labels)).toBe(`\`\`\`\n@${remoteKey}\n\`\`\`\n@Reviewer · Studio 好`);
    expect(displayGroupMentionKeys(`@${remoteKey} 好`, new Map())).toBe(`@${remoteKey} 好`);
  });
});
