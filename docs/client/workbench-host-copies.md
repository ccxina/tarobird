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
document automatically. Open from Host reuses a local tab when its title and
content match the saved Host version and it has no pending edits. Otherwise it
opens the saved Host snapshot in a new local tab and keeps the existing draft.
Host copies are independent of the local Workbench file library.

Each save compares the revision the local copy came from. A mismatched version
refuses a different write and retains the local content. Open the Host version
to review the other device's changes. A retry with the same content can recover
a lost receipt for the immediately preceding version. The App does not queue
a Host save when offline.

Access requires a current paired session and conversation membership. A copy is
scoped to the authenticated account on this Host and that conversation, including
in group conversations. The Host stores the scene and assets in one transaction.
The copy limit is 32 MiB per item, 64 copies and 64 MiB per account and
conversation, and 256 MiB for the Host. In **Open from Host**, choose
**Delete from Host** and confirm the displayed version. If the copy changed
in the meantime, reload the list and confirm the new version. Deleting
from the Host frees its copy slot and stored content bytes. It leaves local
files on every device available for editing and for explicitly saving a new
copy. The Host retains the deleted identifier and revision to reject delayed
writes. Existing Host backups may still include previously saved copies.

Removing a local Workbench item removes its local copy link and save receipt
in the same transaction. Removing a Host from the App clears that Host’s
local cache, including copy links and titles. Copies on the Host are managed
separately through the Host list.

Older Hosts do not advertise this feature. Older Apps can still use their local
Workbench and will not sync those files. Headless Host deployments use the same
authenticated API. The CLI's existing Workbench commands still address an open
App editor and do not publish the user's local files.
