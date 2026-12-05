import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message } from "../../src/client-protocol/index.js";
import type { RemoteGroupAvatarMember } from "../../src/client-protocol/group-members.js";
import { AvatarProvider, ConversationAvatar } from "../src/Avatar.js";
import { defaultBotAvatar } from "../src/bot-avatar-catalog.js";
import { BotMessageHostsContext, botMessageHostId } from "../src/bot-message-hosts.js";
import type { ConnectedHost } from "../src/host-connections.js";
import type { HubConnection } from "../src/connection.js";
import { GroupMemberAvatar } from "../src/GroupMemberAvatar.js";
import { WorkspaceMessageRow } from "../src/WorkspaceMessageRow.js";

const sharedBotId = "example_bot";
const peerA: RemoteGroupAvatarMember = { memberKey: `remote:example_peer_a:${sharedBotId}`, preset: "orange-cat" };
const peerPublicKey = Buffer.alloc(32, 5).toString("base64");
const canonicalPeerB = botMessageHostId(peerPublicKey);
const peerB: RemoteGroupAvatarMember = {
  memberKey: `remote:example_peer_b:${sharedBotId}`, preset: "pink-bunny", profile: { hostId: canonicalPeerB, botId: sharedBotId },
};
const portraits: RemoteGroupAvatarMember[] = [
  { memberKey: "remote:example_peer_a:another_bot", preset: "sky-cloud" }, peerA, peerB,
];
const conversation: Conversation = {
  id: "example_group", type: "group", title: "Example group", ownerId: "example_owner", botIds: [sharedBotId],
  createdAt: 1, archived: false, remoteAvatarMembers: portraits,
};
const localPreset = "gold-star";
const directory = [{ id: sharedBotId, defaultAvatar: localPreset }];
const connection = { state: { status: "offline", bots: [], avatars: [], cacheRevision: 0, outbox: 0 }, subscribe: () => () => {} } as unknown as HubConnection;
const message: Message = {
  id: "example_reply", conversationId: conversation.id, authorId: sharedBotId, authorType: "bot",
  blocks: [{ type: "text", text: "Reply preserved in history" }], status: "complete", version: 1, createdAt: 1,
};
const source = (hostId: string): Message["botSource"] => ({
  hostId, hostName: "Example peer", botId: sharedBotId, botName: "Same name", requestId: "example_request", hops: 1,
});
const noop = () => {};
let container: HTMLElement;
let root: Root;

beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function renderWithAvatars(children: ReactNode, hosts: ConnectedHost[] = []): Promise<void> {
  await act(async () => root.render(
    <BotMessageHostsContext.Provider value={hosts}>
      <AvatarProvider connection={connection} conversations={[conversation]} directory={directory}>{children}</AvatarProvider>
    </BotMessageHostsContext.Provider>,
  ));
}

async function timelineAvatar(item: Message, phone: boolean, isGroup = true, hosts?: ConnectedHost[]) {
  await renderWithAvatars(<WorkspaceMessageRow remoteAvatarMembers={portraits}
    message={item} rowKey={item.id} index={0} start={0} measureRef={noop} connection={connection} locale="en"
    localDay={0} phone={phone} compactTime={false} live={false} isGroup={isGroup} archived={false} groupSending={false}
    retryBlocked={false} canRetryMessage={false} isTicketNoticeRow={false} copiedHere={false} focusedHere={false}
    deletionActive={false} deletionSelected={false} authorLabel="Same name" scheduledName="Example speaker"
    referenceAvailable={false} labels={new Map()} widgetOwner="example" widgetActive={false} widgetScope="example"
    onLocate={noop} onWidgetCompose={() => false} onPreparePlainText={noop} onCopy={noop} onQuote={noop}
    onForward={noop} onRetry={noop} onOpenSheet={noop} onDeletionToggle={noop} onDeletionClose={noop}
  />, hosts);
  expect(container.textContent).toContain("Reply preserved in history");
  return renderedPortraits(".message-avatar .profile-avatar")[0];
}

function renderedPortraits(selector = ".profile-avatar") {
  return [...container.querySelectorAll(selector)].map(face => ({
    key: face.getAttribute("data-avatar"), preset: face.getAttribute("data-preset"),
  }));
}

describe.each([{ phone: false, layout: "desktop" }, { phone: true, layout: "phone" }])("group timeline on $layout", ({ phone }) => {
  it("matches member and group portraits for same-name, same-ID remote authors", async () => {
    await renderWithAvatars(<ConversationAvatar conversation={conversation}/>);
    const collage = renderedPortraits(".group-avatar-members .profile-avatar");
    for (const [hostId, portrait] of [["example_peer_a", peerA], ["example_peer_b", peerB]] as const) {
      const pair = { key: portrait.memberKey, preset: portrait.preset };
      await renderWithAvatars(<GroupMemberAvatar memberKey={portrait.memberKey} name="Same name" portrait={portrait}/>);
      expect(renderedPortraits()).toEqual([pair]);
      expect(collage).toContainEqual(pair);
      expect(await timelineAvatar({ ...message, botSource: source(hostId) }, phone)).toEqual(pair);
    }
    expect(await timelineAvatar(message, phone)).toEqual({ key: `bot:${sharedBotId}`, preset: localPreset });
    expect(await timelineAvatar({ ...message, botSource: source(canonicalPeerB) }, phone))
      .toEqual({ key: peerB.memberKey, preset: peerB.preset });
  });

  it("keeps a host-scoped fallback for a historic remote reply without a matching member portrait", async () => {
    const memberKey = `remote:example_former_peer:${sharedBotId}`;
    expect(await timelineAvatar({ ...message, botSource: source("example_former_peer") }, phone))
      .toEqual({ key: memberKey, preset: defaultBotAvatar(memberKey).id });
    expect(await timelineAvatar({ ...message, botSource: source("example_former_peer") }, phone, false))
      .toEqual({ key: `bot:${sharedBotId}`, preset: localPreset });
  });
});

it("uses the already paired Host for a custom avatar when another peer has the same Bot ID", async () => {
  const profile = { kind: "bot", id: sharedBotId, revision: 1, hasImage: true };
  const unrelatedKey = Buffer.alloc(32, 9).toString("base64");
  const ownImage = vi.fn(async () => new Blob(["peer picture"]));
  const unrelatedImage = vi.fn(async () => new Blob(["different peer picture"]));
  const makeHost = (publicKey: string, avatarBlob: typeof ownImage) => ({
    host: { publicKey }, connection: {
      identity: { hubPublicKey: publicKey, deviceId: "example_device" },
      state: { status: "online", bots: [], avatars: [profile] }, avatarBlob,
    },
  }) as unknown as ConnectedHost;
  const hosts = [makeHost(unrelatedKey, unrelatedImage), makeHost(peerPublicKey, ownImage)];
  expect(await timelineAvatar({ ...message, botSource: source("example_peer_b") }, true, true, hosts))
    .toEqual({ key: peerB.memberKey, preset: null });
  expect(ownImage).toHaveBeenCalledExactlyOnceWith(profile);
  expect(unrelatedImage).not.toHaveBeenCalled();
  expect(container.querySelector(".message-avatar img")?.getAttribute("src")).toMatch(/^blob:/);
});
