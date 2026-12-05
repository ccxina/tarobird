# Model families and reasoning effort

Antigravity advertises concrete IDs such as `gemini-3.8-flash-high` with labels
such as `Gemini 3.8 Flash (High)`. The old creation/settings form listed every
variant while also offering an effort override, presenting one setting twice.

The desktop and phone forms now share `client/src/model-selection.ts`. Verified
variants appear once as a model family; reasoning effort has its own selector.
Choosing an effort maps to an exact ID returned by that host's catalog. Only
levels actually advertised for that family are offered. A family with Low/High
does not inherit Medium from another family, and a single Medium variant does
not gain other choices. No fabricated base ID or unsupported level is sent.

Grouping requires matching ID suffixes, matching display-label suffixes and
host-reported capability. Unknown/custom IDs, conflicting labels and incomplete
families retain their original presentation. Other engines retain their own
host-provided capabilities; their menus are not assigned Antigravity levels.

On model changes, a supported effort is retained. Otherwise the new family's
first advertised variant is selected and an adjustment notice is shown; ordinary
models retain their existing follow-default fallback. New Antigravity Bots still
start with the host's preferred Argon Medium variant when it is available.

Opening an existing Bot does not rewrite its model or effort. When an explicit
override is absent, a recognized variant's preset is displayed. Existing invalid
effort remains visible for correction, with saving disabled. Changing a grouped
model or effort explicitly saves the concrete variant and effort together.
The separate effort-only control retains its override API and labels its default
as “Use model preset (high)” when the preset is known; its model description no
longer repeats that suffix. Unknown presets are not inferred as compatible.

Existing server-side capability validation, permissions, revision conflicts,
session preservation and no automatic save retry remain in force. CLI impact:
presentation only; `tarobot bots model` and effort operations continue using the
same catalog, APIs and concrete IDs. No host schema or native adapter changes.

Validation uses isolated Hub/Gateway/browser fixtures, including differing
capability sets, fixed effort, unsupported legacy settings, stale saves, default
model, custom IDs and no session/chat side effects. The native model providers
are not invoked by these tests. This change does not publish or install an App.

## Antigravity conversation controls

Desktop and phone use the effective preset when selecting a family. They
keep the current level if the new family advertises it and otherwise select
the first advertised preset. The model and effort labels reflect the selected
preset as soon as the Host accepts the setting.

A local effort change selects a sibling in the conversation's current family.
Clearing local effort returns to its selected model preset, or to the Bot's
preset if the conversation follows the Bot's model. A global effort change
updates the Bot and all of its conversations, including archived ones. The Host
validates the proposed preset in every pinned family before committing the
change. The Host applies the new preset in each family and clears local effort
overrides in the same conversation transaction.

Changing the Bot's default family outside the conversation picker keeps local
effort levels that the new family offers. If the catalog cannot confirm a saved
local preset, the Host reports that before starting the next turn.

The next normal conversation turn uses that preset. ACP sets the concrete model
option when present, or the advertised model family and `thought_level` options
when ACP exposes them separately. Legacy print starts or resumes with the exact
`--model` ID for a concrete preset. The conversation's session binding and
history are retained. Existing Host CLI model operations use the same catalog
and exact IDs.

Verification on 2026-10-19:

- Focused unit/integration regression: 53 passed across `client-model-selection`,
  `antigravity-models`, `effort-settings`, `model-settings`, `hub-bot-manager`
  and `host-cli-model`. Unsupported AGY combinations are rejected by the server
  without modifying the stored configuration.
- Chromium: 15 passed; WebKit: 15 passed across `creation`, `model-settings`,
  `effort`, `settings-lifecycle` and `mobile-settings`. Phone and desktop journeys
  verify exact saved IDs, per-family levels, stale-save conflicts and unchanged
  sessions. Rendered phone creation/settings screenshots were inspected locally.
- Client translation validation, TypeScript checking and production build passed.
- These are isolated browser/Hub checks, not physical Android/iOS or native model
  execution acceptance. The full project suite and a release build were not run
  for this client presentation change.
