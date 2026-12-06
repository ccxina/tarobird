import { describe, expect, it } from "vitest";
import { groupMentions } from "../client/src/group-mentions.js";
import { displayGroupMentionKeys } from "../client/src/group-mention-labels.js";
import { keptMentionTargets } from "../client/src/conversation-drafts.js";
import { groupRecipientOptions, insertScopedGroupMention, pickedMentionLabel, type GroupRecipientOption } from "../client/src/group-recipient-options.js";

const remoteKey = "remote:host_example1:client_shared";
const otherKey = "remote:host_example2:client_writer";
const roster = (remote = [
  { memberKey: remoteKey, name: "Reviewer", hostName: "Studio" },
  { memberKey: otherKey, name: "Writer", hostName: "Laptop" },
]) => groupRecipientOptions(["client_local", "client_helper"], [], new Map([["client_local", "Reviewer"], ["client_helper", "Helper"]]), "Desk", remote);
// The same aliases the App gives the composer: names, Bot IDs and picker labels.
const members = (options: GroupRecipientOption[]) => options.map(option => ({ id: option.id, names: [option.name, option.botId, ...option.aliases] }));
const pick = (draft: string, options: GroupRecipientOption[], id: string) => insertScopedGroupMention(draft, options.find(option => option.id === id)!);
// The picker joins a label's words with no-break spaces; they read as spaces.
const visible = (text: string) => text.replace(/\u00a0/g, " ");

describe("group @ picker text", () => {
  it("writes readable labels that bind the exact same-named member", () => {
    const options = roster();
    expect(options.map(option => option.label)).toEqual(["Reviewer · Desk", "Helper", "Reviewer · Studio", "Writer · Laptop"]);
    const remote = pick("请 @Rev", options, remoteKey) + "看结尾";
    expect(visible(remote)).toBe("请 @Reviewer · Studio 看结尾");
    expect(remote).toBe("请 @Reviewer\u00a0·\u00a0Studio 看结尾");
    expect(remote).not.toMatch(/remote:|host_|client_/);
    expect(groupMentions(remote, members(options))).toEqual({ ids: [remoteKey], unresolved: [] });
    const local = pick("@Rev", options, "client_local") + "也看";
    expect(groupMentions(local, members(options))).toEqual({ ids: ["client_local"], unresolved: [] });
    const both = pick(pick("@Hel", options, "client_helper") + "@Wri", options, otherKey) + "分头处理";
    expect(visible(both)).toBe("@Helper @Writer · Laptop 分头处理");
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

  it("keeps the picked member whatever is typed after its label and whoever joins or leaves", () => {
    // Same Bot name locally and on two hosts whose names extend each other,
    // and two local Bots whose names do.
    const writer = "remote:host_example2:client_writer";
    const studio = { memberKey: remoteKey, name: "Reviewer", hostName: "Studio" };
    const studio2 = { memberKey: writer, name: "Reviewer", hostName: "Studio 2" };
    const room = (remote = [studio, studio2]) => groupRecipientOptions(["client_local", "client_gpt", "client_gpt5"], [],
      new Map([["client_local", "Reviewer"], ["client_gpt", "GPT"], ["client_gpt5", "GPT 5"]]), "Desk", remote);
    const options = room();
    expect(options.map(option => option.label)).toEqual(["Reviewer · Desk", "GPT · Desk", "GPT 5", "Reviewer · Studio", "Reviewer · Studio 2"]);
    for (const [id, typed] of [
      [remoteKey, "2个版本对比一下"], [remoteKey, "2 个版本"], [writer, "看结尾"], ["client_local", "Studio 2 那边也看"],
      ["client_gpt", "5 个问题"], ["client_gpt5", "看看"],
    ] as const) {
      const draft = pick("@", options, id) + typed;
      expect(groupMentions(draft, members(options)), `${id} ${typed}`).toEqual({ ids: [id], unresolved: [] });
      // Nothing the user typed is dropped from the text that is sent.
      expect(visible(draft).endsWith(typed)).toBe(true);
    }
    // Typed right after the label with no space: an ASCII-final label still ends there.
    expect(groupMentions(`${pick("@", options, remoteKey).trimEnd()}看结尾`, members(options)).ids).toEqual([remoteKey]);
    // The member picked as "Reviewer · Studio 2" left, or its host was renamed:
    // the draft is stale, never read as "Reviewer · Studio".
    const forWriter = pick("@", options, writer) + "看结尾";
    expect(groupMentions(forWriter, members(room([studio])))).toEqual({ ids: [], unresolved: ["Reviewer · Studio 2"], stale: ["Reviewer · Studio 2"] });
    expect(groupMentions(forWriter, members(room([studio, { ...studio2, hostName: "Lab" }])))).toMatchObject({ ids: [], stale: ["Reviewer · Studio 2"] });
    // A label with spaces in its name is one token too: "Code Bot" never becomes "Code".
    const coders = (both = true) => groupRecipientOptions(both ? ["client_code", "client_codebot"] : ["client_code"], [],
      new Map([["client_code", "Code"], ["client_codebot", "Code Bot"]]), "Desk", [studio]);
    expect(groupMentions(pick("@", coders(), "client_codebot") + "看看", members(coders(false)))).toMatchObject({ ids: [], stale: ["Code Bot"] });
    // Typing a name by hand keeps its meaning.
    expect(groupMentions("@GPT 5 看看", members(options)).ids).toEqual(["client_gpt5"]);
    expect(groupMentions("@Reviewer · Studio 2 看结尾", members(options)).ids).toEqual([writer]);
    // Groups without a remote roster keep their plain labels.
    expect(groupRecipientOptions(["client_gpt", "client_gpt5"], [], new Map([["client_gpt", "GPT"], ["client_gpt5", "GPT 5"]]), "Desk").map(option => option.label)).toEqual(["GPT", "GPT 5"]);
  });

  it("keeps a picked label valid while its member remains, even after labels re-qualify", () => {
    // Hosts share a name: labels carry IDs. When the twin leaves, the picked
    // ID label still names the member that remains, and only that member.
    const twin = "remote:host_example2:client_twin";
    const twins = (remote: { memberKey: string; name: string; hostName: string }[]) => groupRecipientOptions(["client_local"], [], new Map([["client_local", "Reviewer"]]), "Desk", remote);
    const both = twins([{ memberKey: remoteKey, name: "Reviewer", hostName: "Studio" }, { memberKey: twin, name: "Reviewer", hostName: "Studio" }]);
    expect(both.map(option => option.label)).toEqual(["Reviewer · Desk", "Reviewer · Studio · host_example1/client_shared", "Reviewer · Studio · host_example2/client_twin"]);
    const forShared = pick("@", both, remoteKey) + "看结尾", forTwin = pick("@", both, twin) + "看结尾";
    const alone = twins([{ memberKey: remoteKey, name: "Reviewer", hostName: "Studio" }]);
    expect(groupMentions(forShared, members(alone))).toEqual({ ids: [remoteKey], unresolved: [] });
    expect(groupMentions(forTwin, members(alone))).toMatchObject({ ids: [], stale: ["Reviewer · Studio · host_example2/client_twin"] });
    // A label picked before the twin joined is now ambiguous: ask, never guess.
    const early = pick("@", alone, remoteKey) + "看结尾";
    expect(groupMentions(early, members(both))).toMatchObject({ ids: [], ambiguous: ["Reviewer · Studio"] });
  });

  it("sends a picked label to the member it was picked for, never to one that later has its label", () => {
    // The only remote Reviewer on Studio is picked; it leaves and a same-named
    // Bot on the same host joins, so the label now reads as the newcomer.
    const original = "remote:host_studio:client_original", replacement = "remote:host_studio:client_replacement";
    const room = (memberKey: string, hostName = "Studio") => groupRecipientOptions([], [], new Map(), "Desk", [{ memberKey, name: "Reviewer", hostName }]);
    const chosen = room(original)[0]!;
    const draft = insertScopedGroupMention("@Rev", chosen) + "看结尾";
    // What the draft saves with its text when the label is picked.
    const saved = [{ label: pickedMentionLabel(chosen), id: original }];
    expect(groupMentions(draft, members(room(replacement))).ids).toEqual([replacement]);
    expect(groupMentions(draft, members(room(replacement)), saved)).toEqual({ ids: [], unresolved: ["Reviewer · Studio"], stale: ["Reviewer · Studio"] });
    // While the picked member is in the group the draft goes to it, also once its label changed.
    expect(groupMentions(draft, members(room(original)), saved)).toEqual({ ids: [original], unresolved: [] });
    expect(groupMentions(draft, members(room(original, "Lab")), saved)).toEqual({ ids: [original], unresolved: [] });
    // A label typed by hand keeps its meaning.
    expect(groupMentions("@Reviewer · Studio 看结尾", members(room(replacement)), saved).ids).toEqual([replacement]);
  });

  it("binds a picked label of any shape: a one-word local name, or a name with punctuation", () => {
    // A mixed group: the local Reviewer is picked, an unrelated remote Observer
    // is there too. Another local Bot named Reviewer then takes its place.
    const observer = { memberKey: "remote:host_lab:client_observer", name: "Observer", hostName: "Lab" };
    const local = (id: string) => groupRecipientOptions([id], [], new Map([[id, "Reviewer"]]), "Desk", [observer]);
    const reviewer = local("original")[0]!;
    expect(reviewer.label).toBe("Reviewer");
    const draft = insertScopedGroupMention("@Rev", reviewer) + "hello";
    const saved = [{ label: pickedMentionLabel(reviewer), id: "original" }];
    expect(groupMentions(draft, members(local("original")), saved)).toEqual({ ids: ["original"], unresolved: [] });
    expect(groupMentions(draft, members(local("replacement")), saved)).toEqual({ ids: [], unresolved: ["Reviewer"], stale: ["Reviewer"] });
    // Remote names with punctuation inside, replaced the same way on the same host.
    for (const name of ["Reviewer:QA", "Reviewer!", "Reviewer（QA）", "助手：验收", "Reviewer.dev"]) {
      const remote = (memberKey: string) => groupRecipientOptions([], [], new Map(), "Desk", [{ memberKey, name, hostName: "Studio" }]);
      const chosen = remote("remote:studio:original")[0]!;
      const text = insertScopedGroupMention("@", chosen) + "hello";
      const record = [{ label: pickedMentionLabel(chosen), id: chosen.id }];
      expect(groupMentions(text, members(remote("remote:studio:original")), record), name).toEqual({ ids: ["remote:studio:original"], unresolved: [] });
      expect(groupMentions(text, members(remote("remote:studio:replacement")), record), name).toEqual({ ids: [], unresolved: [`${name} · Studio`], stale: [`${name} · Studio`] });
    }
    // Typed by hand, with no record, a name is read as before.
    expect(groupMentions("@Reviewer hello", members(local("replacement"))).ids).toEqual(["replacement"]);
    // Deleting the picked mention drops its record, so the same name typed by
    // hand afterwards is read as typed; picking again records the new member.
    expect(keptMentionTargets(saved, draft)).toBe(saved);
    const afterDelete = keptMentionTargets(saved, "hello");
    expect(afterDelete).toBeUndefined();
    expect(groupMentions("@Reviewer hello", members(local("replacement")), afterDelete).ids).toEqual(["replacement"]);
  });

  it("keeps a picked member when a member with a longer name joins later; typed and re-picked names still work", () => {
    // The local Reviewer is picked and "2 个版本请看看" typed after it. Then a
    // remote Bot named "Reviewer 2" joins; the draft is not edited.
    const second = { memberKey: "remote:studio:second", name: "Reviewer 2", hostName: "Studio" };
    const room = (remote: { memberKey: string; name: string; hostName: string }[] = []) => groupRecipientOptions(["original"], [], new Map([["original", "Reviewer"]]), "Desk", remote);
    const reviewer = room()[0]!;
    expect(reviewer.label).toBe("Reviewer");
    const draft = insertScopedGroupMention("@Rev", reviewer) + "2 个版本请看看";
    expect(visible(draft)).toBe("@Reviewer 2 个版本请看看");
    const saved = [{ label: pickedMentionLabel(reviewer), id: "original" }];
    expect(groupMentions(draft, members(room()), saved)).toEqual({ ids: ["original"], unresolved: [] });
    expect(groupMentions(draft, members(room([second])), saved)).toEqual({ ids: ["original"], unresolved: [] });
    // With no pick recorded, the longer name typed by hand is that member.
    expect(groupMentions("@Reviewer 2 个版本请看看", members(room([second]))).ids).toEqual(["remote:studio:second"]);
    // Deleting the picked mention drops its record; typing the longer name then reaches it.
    const typed = "@Reviewer 2 个版本请看看";
    expect(groupMentions(typed, members(room([second])), keptMentionTargets(saved, "@Revie"))).toMatchObject({ ids: ["remote:studio:second"] });
    // Picking the other member: its record is the longer label at that place.
    const other = room([second]).find(option => option.id === second.memberKey)!;
    const repicked = insertScopedGroupMention("@Rev", other) + "个版本请看看";
    const both = keptMentionTargets([...saved, { label: pickedMentionLabel(other), id: other.id }], repicked);
    expect(visible(repicked)).toBe("@Reviewer 2 · Studio 个版本请看看");
    expect(groupMentions(repicked, members(room([second])), both)).toEqual({ ids: ["remote:studio:second"], unresolved: [] });
    // Picking Reviewer again records it again: still the original.
    const again = insertScopedGroupMention("@Rev", room([second]).find(option => option.id === "original")!) + "2 个版本请看看";
    const label = pickedMentionLabel(room([second]).find(option => option.id === "original")!);
    expect(groupMentions(again, members(room([second])), [{ label, id: "original" }]).ids).toEqual(["original"]);
  });

  it("sends a picked label that reads like an older @local: key to the member it was picked for", () => {
    // A remote member is named exactly "local:writer"; the group also has a local Bot "writer".
    const source = { memberKey: "remote:studio:source", name: "local:writer", hostName: "Studio" };
    const options = groupRecipientOptions(["writer"], [], new Map([["writer", "Writer"]]), "Desk", [source]);
    const chosen = options.find(option => option.id === source.memberKey)!;
    const draft = insertScopedGroupMention("@local", chosen) + "hello";
    expect(visible(draft)).toBe("@local:writer · Studio hello");
    const saved = [{ label: pickedMentionLabel(chosen), id: source.memberKey }];
    expect(groupMentions(draft, members(options), saved)).toEqual({ ids: [source.memberKey], unresolved: [] });
    // Once that member has left, the draft is held, not read as the local key.
    const without = groupRecipientOptions(["writer"], [], new Map([["writer", "Writer"]]), "Desk");
    expect(groupMentions(draft, members(without), saved)).toMatchObject({ ids: [], stale: ["local:writer · Studio"] });
    // With no pick recorded, older keys keep their exact meaning.
    expect(groupMentions("@local:writer hello", members(options))).toEqual({ ids: ["writer"], unresolved: [], scopedLocalIds: ["writer"] });
    expect(groupMentions("@remote:studio:source hello", members(options))).toEqual({ ids: [source.memberKey], unresolved: [] });
    // A picked label is not read into a longer key written after it.
    const named = groupRecipientOptions(["client_local", "writer"], [], new Map([["client_local", "local"], ["writer", "Writer"]]), "Desk", [source]);
    expect(groupMentions("@local:writer hello", members(named), [{ label: "local", id: "client_local" }])).toMatchObject({ ids: ["writer"], scopedLocalIds: ["writer"] });
  });

  it("reads labels written by earlier builds and no-break spaces that are not labels", () => {
    const options = roster();
    // Readable labels with ordinary spaces, from an earlier picker.
    expect(groupMentions("@Reviewer · Studio 看结尾", members(options)).ids).toEqual([remoteKey]);
    expect(groupMentions("@Reviewer · Studio · host_example1/client_shared 看结尾", members(options)).ids).toEqual([remoteKey]);
    // French typography puts a no-break space before punctuation.
    expect(groupMentions("@Helper\u00a0: bonjour", members(options))).toEqual({ ids: ["client_helper"], unresolved: [] });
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
