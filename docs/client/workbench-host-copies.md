# Resume Workbench notes and whiteboards from the Host

In a conversation's Workbench, select **Save to Host** on an open Markdown
note or whiteboard. The editor first flushes its local save. A successful
Host receipt shows the version saved to the Host. Keep editing locally and
select **Save to Host** again to make the next version available. Open
**New content → Open from Host** on another device paired to the same Host
with the same account. Select the item in that conversation.

The Host copy contains the note text or the current whiteboard scene and its
referenced image files. Open tabs, undo history, pending drafts and previously
deleted board elements remain device-local. The App never uploads an existing
document automatically. Opening a newer Host revision creates a local editor
copy and leaves any earlier local draft available. Host copies are independent
of the local Workbench file library.

Each save compares the revision the local copy came from. A mismatched version
refuses a different write and retains the local content. Open the Host version
to review the other device's changes. A retry with the same content can recover
a lost receipt for the immediately preceding version. The App does not queue
a Host save when offline.

Access requires a current paired session and conversation membership. A copy is
scoped to the authenticated account on this Host and that conversation, including
in group conversations. The Host stores the scene and assets in one transaction.
The copy limit is 32 MiB per item, 64 copies and 64 MiB per account and
conversation, and 256 MiB for the Host. Copies remain on the Host when their
local tabs or files are removed. There is no dedicated Host-copy removal control
in this version. Existing Host backups may include the copies.

Older Hosts do not advertise this feature. Older Apps can still use their local
Workbench and will not sync those files. Headless Host deployments use the same
authenticated API. The CLI's existing Workbench commands still address an open
App editor and do not publish the user's local files.
