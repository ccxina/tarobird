# Coordinating Bots in a group

Add the Bots that will share the work to a group. A Bot on another Host needs a paired Host and an active grant. Select its group session in the member settings. Use **Mentions** to choose the first speaker, or **Designated** to have one Bot receive ordinary posts by default.

Open **Group settings** from the conversation details. The mode picker shows the controls for the selected mode. **Designated** lets you select a member on either Host. **Sequential** and **Independent** show the member portraits in speaking order. Use the arrows beside a portrait to move that speaker, then save. Each remote member is labeled with its Host. The next ordinary message uses the saved default responder.

If a writer and a reviewer already belong to the same topic, the writer can post a draft from one computer and the reviewer can discuss it from another. When addressed, the reviewer receives the recent public messages it could read during its membership. A reviewer working in a different topic sees the history of that topic. Independent reviews reveal the first answers only after all first-round responses are in.

For example, ask Writer to draft a release note and have Reviewer check it. Writer can use these forms in its finished reply.

| Writer's reply | What happens |
| --- | --- |
| `@Reviewer check the compatibility section.` | Reviewer gets a turn. Its reply stays in the room. |
| `[ask] @Reviewer which clients need the update?` | Reviewer gets a turn. Its completed answer wakes Writer in the same room, even if Reviewer never types Writer's name. |
| `[FYI] @Reviewer the first draft is ready.` | The update is recorded. Reviewer stays idle. |
| `[progress] I have checked the desktop client.` | The progress report stays in the room without starting another turn. |

When a question receives only a progress report, the recipient can finish it on a later turn addressed by the original user in the same room. The question prompt gives the reference for `[answer REFERENCE] result`. The Hub checks who received the question and returns its final answer once.

The same forms accept `[提问]`, `[告知]` and `[进度]`. A member can name several people. Duplicate display names are ambiguous and will not route an automated handoff. Members can still be selected by Host in the human message composer. A quoted message, code block or file reference is not a recipient selection.

## Assigning and reviewing project work

Open **Items** in the room header and choose **Ask a lead to assign work**. Choose the lead and describe each task and worker, for example, “Have Writer update the release note and Tester check Windows.” The request is addressed only to the selected lead. The item list shows a task after the lead assigns it. The lead can send both assignments during its current turn. Each submission goes back to the lead in a separate task session. If the first review is slow, the lead can finish the second review and send corrections to that worker. The review receives the submission for that task. Other tasks' submissions stay in the shared room. A worker's revision reopens the same task and uses the same session. The room and its **Group items** view show whose turn it is.

A Bot can run the following command from a live group turn. If it is on another paired Host, its Host forwards the assignment to the Host that owns the room. Use the message ID supplied for this turn, the member's unambiguous display name or member key, and a different request ID for each new assignment. Repeating the same command with the same ID returns the existing task while that turn is active and the recipient remains eligible.

```sh
tarobot groups assign --to Writer --text "Draft the release note" --context-message MESSAGE_ID --request-id draft-note
```

A Bot without shell tools can send a separate line for each assignment in its reply, for example `[task] @Writer Draft the release note` or `[任务] @Writer 起草更新说明`. These lines dispatch when the reply finishes. The worker submits plain text. The reviewer replies with `[revise] Add the Windows result` (or `[返工]` plus instructions) to return the work to the same worker. An ordinary final review closes the task. Progress stays in the group without starting a review. A progress-only result can be submitted later when the original user next addresses that member in the room, using the reference shown in the task. That prompted follow-up uses the ordinary room session.

### Asking a peer during a task

While working, reviewing or revising, a Bot can ask for missing information. Start a new line with `[ask] @Name` or `[提问] @Name` and end the turn after the question. For example, `[ask] @Reviewer Which version did you check?` sends the question to Reviewer. Mentioning Reviewer in a submission has no such effect. A progress report starting with `[progress]` stays in the room without waking another Bot.

The room shows who is waiting for whom. **Items** shows each question separately, including whether it is queued, delivered, answered or failed. The task stays open until all the questions from that turn settle. The answers return together to the same task and stage. The worker can then submit its result, or the reviewer can give a verdict.

The Host tracks new explicit questions across restarts. After 15 minutes without an answer or an explicit progress report, the asker receives a timeout. This deadline applies only to the wait. It does not stop the peer's work. The Host retries the wake signal once for an unclaimed local question, using the same delivery. Remote deliveries use the existing recovery mechanism. A late reply remains in the room and cannot restart the task. Stopping the asker or the entire room prevents the automatic return.

Each updated Bot can run two project task turns at once, in addition to its ordinary conversation. Extra tasks wait for a slot. Work and review for the same task still run in order. Task sessions inherit the selected member workspace, so two tasks editing the same file still need to coordinate. The command `tarobot groups handoffs CONVERSATION` identifies the task and each work, review or revision step.

Paired Hosts use their existing group membership and grants. An older peer can receive the work through its ordinary group-mail session and may queue it behind another turn. Update the Bot worker as well as its Host to enable separate task sessions. On an uncertain command result, retry with the same request ID to retrieve the original assignment.

## Working in parallel

To start another task while a Bot is busy, create a **topic** and choose a **new conversation for each Bot**. Each member gets a separate session for that topic. A second input to the same topic queues behind the active turn. Choosing **reuse group conversations** keeps the existing session bindings instead. Group context contains recent visible text in the active room. Other topics, private direct messages, hidden posts and private tool traces stay out of it. The bound conversation continues to determine the workspace.

A slow or offline peer does not hold up the other addressed members. The room distinguishes delivery to a remote Host from an answered request. A late answer can still arrive for work that a peer already accepted. Stop prevents further automatic handoffs under earlier posts. A single post can start up to twelve ordinary handoffs, with up to three per ordered pair. Formal assignments have a separate allowance of twelve tasks per post and three revision rounds per task. Every submitted result goes back to its lead for review. The room shows a notice at the limit. A new user request starts a new chain.

## Finding work

Open **Items** in the header to see project tasks, room handoffs and authorized dispatch tickets across the group and its topics. Open a tracked task for the original request, latest handoff, any visible response to that stage, and the revision count. Filter by lead or worker. A project that has entered review keeps its original task identity and assignee.

Open the member activity button to see the current room’s participants. Select a member or a status, then open the source message. A separate session link appears when that exact conversation is accessible on the paired Host. If a still-open room request leads to a pending card in that session, member activity flags it and opens the paired session for the response. Away from a connected Host, the view distinguishes unknown activity from confirmed work.

The pending requests button reads unresolved approval and question cards from the Host for this group and its visible topics, including requests older than the chat history page. Open a request to respond through the original card or jump to its source in the owning conversation. Older Hosts show a labeled view of the requests already loaded in the current room. A remote discussion approval links to its exact member session only when it still matches the turn’s recorded binding and the device can open that session.

In **Items**, turn on **Needs me only** to show group tickets waiting for an answer, approval or review. The filter works with the member selector and includes only visible rooms. The **Pending requests** button still opens ordinary approval and question cards at their source.

The host CLI exposes the handoff record with `tarobot groups handoffs CONVERSATION` and the item list with `tarobot groups items GROUP --needs-you`. Use `tarobot groups stop-waiting CONVERSATION --member MEMBER_KEY` to stop waiting for one remote member in that room. The source stops waiting for the requests already posted and retains answers from work the remote Host accepted. Existing parallel-reply, sequential-discussion and independent-review modes retain their own speaker rules. For an explicitly configured multi-stage workflow, see [Team work](../teamwork-design.md).

The room controls were compared with Orca v1.4.290’s [desktop chat](https://github.com/stablyai/orca/blob/v1.4.290/src/renderer/src/components/bots/BotGroupChat.tsx), [items panel](https://github.com/stablyai/orca/blob/v1.4.290/src/renderer/src/components/bots/BotGroupItemsPanel.tsx), [reply picker](https://github.com/stablyai/orca/blob/v1.4.290/src/renderer/src/components/bots/BotGroupReplyPicker.tsx) and [mobile approval dock](https://github.com/stablyai/orca/blob/v1.4.290/mobile/src/bots/MobileBotGroupApprovalDock.tsx). Orca combines each group member’s wider item inbox. TaroBird’s **Items** uses the group and topic records readable by this account. Orca also has separate orchestration settings for creating worker processes, worktree isolation and delegating worker approvals. Those settings are independent of a room's member sessions. Creating a topic in TaroBird does not allocate a Git worktree or change approval policy.

## Scheduled tasks in a group

When a Bot's scheduled AI task in a group or topic fires, it posts the task's prompt in that room. The post comes from the person who created or last edited the task in the App's schedule settings and is labelled **⏰ Scheduled task** with the task's title. Only that Bot receives it, whatever the room's reply mode. The Bot answers it like any other request in the room: it reads the room's recent public messages, its reply can hand work to other members, the post queues behind earlier work, and Stop cancels the turn. A task set to start a new conversation for each run also answers in the room's current session, as Orca v1.4.290's [group automation runs](https://github.com/stablyai/orca/blob/v1.4.290/src/main/bots/bot-group-automation-run.ts) do. Replaying the same firing posts nothing new and does not run the Bot again. A scheduled run cannot create, change or remove schedules. If the room or its group is archived, or the Bot or that person is no longer in the room, the task is turned off and nothing is posted. While a group discussion is running, the firing is skipped and counts as a failed run.

The Host posts in someone's name only for a task it recorded from their own schedule change in the App: the same Bot, task, room, prompt and title, still turned on. The Bot's request names the task, never the person. Turning the task off or removing it in the App withdraws that record. A task created in chat, created before this version, or changed outside the App's schedule settings keeps the earlier private run until it is saved again in the App. So do reminders, muted tasks, direct chats, older Hosts (without `groups.schedules.v1`) and older Bot workers. `gateway-group-schedules.test.ts` creates and changes the tasks through the App's schedule endpoint and runs them through real Gateways.

## Orca v1.4.290 group-room comparison

| Room workflow | Orca surface | TaroBird surface |
| --- | --- | --- |
| Address one Bot or set the default audience | Desktop `BotGroupReplyPicker` and mobile `MobileBotGroupRepliesSheet` choose one, all or mentions. | The group toolbar sets the default. The composer and a member’s reply button choose recipients for the current message. Sequential and independent discussion have explicit participants. |
| Stop one Bot or the room | `BotGroupTurn` / `MobileBotGroupTurns` stop one member. The composer stops the room. | The run card and activity roster stop one local Bot’s work in the current room. The composer stops the current room’s local work or its active discussion. Group settings can stop all topics and mark outstanding remote questions. One member’s Stop can interrupt several of that member’s project tasks. |
| Remote delivery, answer and recovery | `BotGroupRemoteAsk` / `MobileBotGroupRemoteAsk` render the transport status and returned text under the originating post. | The source post shows the known delivery state and links to any visible returned answer. Open the member activity or a project item to check or retry a failed or uncertain delivery using the original request ID. |
| Approvals and structured questions | `BotGroupApprovalDock` / `MobileBotGroupApprovalDock` handle requests from the group’s local sessions. Remote native prompts remain on their computer. | The room’s pending requests dock uses the persisted approval and question cards. An exact room-originated prompt on a separately paired and authorized member session adds a navigation link. The card and its actions stay on the owning Host. |
| Thread and membership management | `BotGroupMembersDialog`, `BotGroupNewThreadMenuItems` and `MobileBotGroupRoomBar` manage rooms and their members. | The topic switcher and group settings manage topics, selected member sessions and membership. Per-member session navigation is available only for the visible, authorized binding. |
| Scheduled work in a room | [Group automation runner](https://github.com/stablyai/orca/blob/v1.4.290/src/main/bots/bot-group-automation-run.ts) posts the scheduled input in its room. | A group schedule created or edited in the App can post its approved prompt in that topic and address its own Bot. Older unregistered jobs keep their previous behavior. |
| Work overview and project review | `BotGroupItemsPanel` / `MobileBotGroupItems` combine the member Bots’ wider work items and pending questions. | Group Items covers this group and its visible topics. Project details track the lead, assignee, latest stage, revision rounds and source records. Bot reviews and corrections remain on separate task identities, and the existing CLI exposes the handoff steps. |

`cross-host-group-assign.test.ts` holds one live review on a paired Host while another is corrected and accepted, then checks the separate task records and idempotent receipt reconciliation. `group-work-items.spec.ts` drives the desktop and phone-sized request form, task detail and approval card. `group-member-activity.spec.ts` covers the live roster, remote receipt recovery and navigation to an authorized member session.
