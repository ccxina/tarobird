# Coordinating Bots in a group

Add the Bots that will share the work to a group. A Bot on another Host needs a paired Host and an active grant. Select its group session in the member settings. Use **Mentions** to choose the first speaker, or **Designated** to have one Bot receive ordinary posts by default.

For example, ask Writer to draft a release note and have Reviewer check it. Writer can use these forms in its finished reply.

| Writer's reply | What happens |
| --- | --- |
| `@Reviewer check the compatibility section.` | Reviewer gets a turn. Its reply stays in the room. |
| `[ask] @Reviewer which clients need the update?` | Reviewer gets a turn. Its completed answer wakes Writer in the same room, even if Reviewer never types Writer's name. |
| `[FYI] @Reviewer the first draft is ready.` | The update is recorded. Reviewer stays idle. |
| `[progress] I have checked the desktop client.` | The progress report stays in the room without starting another turn. |

When a question receives only a progress report, the recipient can finish it on a later turn addressed by the original user in the same room. The question prompt gives the reference for `[answer REFERENCE] result`. The Hub checks who received the question and returns its final answer once.

The same forms accept `[提问]`, `[告知]` and `[进度]`. A member can name several people. Duplicate display names are ambiguous and will not route an automated handoff. Members can still be selected by Host in the human message composer. A quoted message, code block or file reference is not a recipient selection.

## Working in parallel

To start another task while a Bot is busy, create a **topic** and choose a **new conversation for each Bot**. Each member gets a separate session for that topic. A second input to the same topic queues behind the active turn. Choosing **reuse group conversations** keeps the existing session bindings instead. Group context contains recent visible text in the active room. Other topics, private direct messages, hidden posts and private tool traces stay out of it. The bound conversation continues to determine the workspace.

A slow or offline peer does not hold up the other addressed members. The room distinguishes delivery to a remote Host from an answered request. A late answer can still arrive for work that a peer already accepted. Stop prevents further automatic handoffs under earlier posts. A single post can start up to twelve automatic turns, with up to three per ordered pair. The room shows a notice at the limit. A new user request starts a new chain.

## Finding work

Open the member activity button in the group header. The **Members** tab shows activity for the open room. Select a member or a status, then open the source message. A separate session link appears when that exact conversation is accessible on the paired Host. **Group items** covers tasks from the group and its topics. Filter by responsible member and open the source of an item. Away from a connected Host, the view distinguishes unknown activity from confirmed work.

The host CLI exposes the handoff record with `tarobot groups handoffs CONVERSATION`. Existing parallel-reply, sequential-discussion and independent-review modes retain their own speaker rules. For an explicitly configured multi-stage workflow, see [Team work](../teamwork-design.md).

This room behavior was compared with [Orca v1.4.287](https://github.com/stablyai/orca/blob/v1.4.287/src/main/bots/bot-group-turn-body.ts). Orca also has separate orchestration settings for creating worker processes, worktree isolation and delegating worker approvals. Those settings are independent of a room's member sessions. Creating a topic in TaroBird does not allocate a Git worktree or change approval policy.
