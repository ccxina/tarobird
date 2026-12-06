import { describe, expect, it } from "vitest";
import { settleSentDraft } from "../client/src/conversation-drafts.js";
import type { ConversationDraft } from "../client/src/storage.js";

const draft = (extra: Partial<ConversationDraft> = {}): ConversationDraft => ({ files: [], previewStyle: "card", ...extra });

describe("「回复 {名}」 addresses one message", () => {
  it("is used by the send and leaves the explicit recipient choice in place", () => {
    const sent = draft({ recipients: ["client_writer"], replyRecipient: { id: "remote:host_a:client_reviewer", nonce: "n1" } });
    expect(settleSentDraft(sent, sent, true)).toEqual(draft({ recipients: ["client_writer"], replyRecipient: undefined }));
    const onlyReply = draft({ replyRecipient: { id: "client_reviewer", nonce: "n1" } });
    expect(settleSentDraft(onlyReply, onlyReply, true).replyRecipient).toBeUndefined();
  });

  it("keeps a reply target picked while the send was in flight", () => {
    const sent = draft({ replyRecipient: { id: "client_reviewer", nonce: "n1" } });
    const other = { ...sent, replyRecipient: { id: "client_writer", nonce: "n2" } };
    expect(settleSentDraft(other, sent, true).replyRecipient).toEqual({ id: "client_writer", nonce: "n2" });
    // Picking the same member again is a new choice for the next message.
    const again = { ...sent, replyRecipient: { id: "client_reviewer", nonce: "n3" } };
    expect(settleSentDraft(again, sent, true).replyRecipient).toEqual({ id: "client_reviewer", nonce: "n3" });
    // An explicit menu choice made meanwhile is not undone either.
    const explicit = { ...sent, recipients: ["client_writer"], replyRecipient: undefined };
    expect(settleSentDraft(explicit, sent, true)).toBe(explicit);
  });

  it("changes nothing when the sent draft had no reply target and nothing else to clear", () => {
    const sticky = draft({ recipients: ["client_writer"] });
    expect(settleSentDraft(sticky, sticky, true)).toBe(sticky);
  });
});
