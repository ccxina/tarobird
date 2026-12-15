# Running a saved Teamwork workflow across hosts

For manual runs with automatic answers or a pause for the owner, update every participating host and the launching App. The owner needs a live connection to each participant at launch. Each host approves the same run plan. The host with the first entry node coordinates execution, even if the original canvas lives elsewhere.

Wait until the App shows that the run has started. You can then close the App. The original storage host can go offline if it has no nodes. You can also start from an unchanged saved copy in the owner's cache while that host is unreachable. Save edits before disconnecting.

- The hosts must be paired with each other, with the required Bot message permissions for each directed handoff. The coordinator must be able to reach each participant. A downstream host must also be able to retrieve the preceding result from its source.
- A connection interruption leaves the affected step waiting. Independent branches can continue. The coordinator resumes its saved graph after restart and looks up the same step receipts. Recovery cannot recreate work an engine itself abandoned.
- Reopen the canvas to view progress. If the storage host was offline, the App synchronizes the run history when it can reach both sides. The original workflow stays in its original location.
- To answer a question, connect to the host running that node. To stop the workflow, connect to the coordinator. Cancellation applies to inputs belonging to that run. A remote cancellation may still be pending if the peer is unreachable.
- Closing the App does not revoke approval. Revoking the initiating device or removing required access can prevent further work. Remote preparations expire after seven days without renewal from their coordinator. Active coordinators renew them hourly. When a run finishes, its coordinator saves the pending cleanup notifications alongside the result. If a notification is lost, the coordinator retries it after reconnecting or restarting without sending the work again.

Watch mode, upstream-assisted questions, retries of failed nodes and launches with older participants still use the App execution path. Keep the App running for these cases.

## Passing files between steps

The receiving host stages files in batches of 16 and sends one input after all required files arrive. A handoff can include up to 64 distinct attachments, the normal message limit. The older signed Bot messaging route still accepts up to 50 files. Update both participating hosts and the App before retrying a handoff rejected by an older host.

On a computer, retry the failed step with both hosts connected. Keep the upstream conversation and its file messages available. For an older rejection before delivery, the App checks the original input reservation with the receiving host and checks the visible reply count with the source host. A missing receipt lookup or a deleted or hidden reply blocks recovery. Completed steps stay completed.

## Monitoring and controlling work from a phone

Open **Workflow** in the bottom navigation. On wide mobile screens, use the workflow button in the sidebar. Each entry names the storage host separately from the number of participating hosts and Bots. The mobile list and launch checks require a live connection to the storage host.

Drag with one finger and pinch to zoom. Tap the zoom percentage for presets or fit to width. Open the overview to jump to a step, or return to the previous view. The phone arranges the graph vertically without changing its saved positions.

You can edit the overall goal while idle, run or stop a workflow, answer questions and continue eligible interrupted steps. If delivery is uncertain, check the original conversation before taking further action. Use a computer to edit nodes, links and permissions. Keep the App in the foreground whenever it coordinates the run.
