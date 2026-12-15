# Host engine discovery and manual paths

Issue [#34](https://github.com/cloveric/tarobird/issues/34) reports engines that
work in a terminal but disappear from the desktop Host catalog after restart.
The missing search locations are confirmed in source and isolated fixtures;
the reporter's exact installation and restart sequence remain unverified.

## Behavior

- Settings → Engine programs shows the selected Host's executable detection,
  effective path, selection source and search directories. New Bot has the
  same recovery controls under “Engine missing? Check CLI paths”. Detection
  checks file presence and execution permissions, not sign-in or CLI health.
- A manual absolute path takes precedence over that Host's executable
  environment variable. Clearing it restores the environment variable or
  normal detection. Other engines, config directories and credentials stay
  unchanged. Paths are never shell expressions or command lines.
- Saved paths apply when managed Bot workers start. Existing workers keep
  their processes and environment until an idle restart; saving does not
  interrupt tasks. The settings survive Host restarts and state backups.
- Only the Host owner can read or change paths. Saves validate the target,
  check the read revision under a file mutex and recheck authorization before
  the atomic rename. Request receipts make retries idempotent. App and CLI
  verify the saved revision by reading it back; an unknown outcome needs a
  read, not an automatic new write. Audit records omit executable paths.
- Invalid settings do not silently select a different executable. Existing
  workers continue; new launches wait for the settings file to be repaired.
  Owner API responses use `503 engine_settings_unavailable`; App, CLI and doctor
  explain how to preserve and inspect the original file. Failed restart attempts
  retain the previous worker error log instead of replacing it with a repeated
  settings warning. Recovery does not delete or automatically rebuild the file.

## Discovery boundary

`host-cli/environment.ts` is shared by foreground Hosts, desktop-launched Hosts,
detached services and generated service environments. Native desktop helpers
bootstrap the bundled Node; the shared Host then adds the manager fallbacks.
No Rust path list or mobile-native code needs a separate copy of this logic.

On macOS/Linux, discovery retains the existing search order and appends
existing Volta/Bun bin directories, asdf/mise shims, fnm's default alias and
the one nvm version selected by its default alias. Explicit inherited PATH
selections precede these fallbacks. Standard manager-root environment variables
are honored when present. The nvm reader supports numeric versions, `node`,
`stable` (nvm's alias for `node`, the newest installed version) and bounded
named/LTS alias chains; missing, looping or unsupported aliases are not
guessed. It does not put all installed Node versions on PATH. Without
`FNM_DIR`, fnm's base directory is the first that exists of the XDG data
directory (`~/.local/share/fnm`, also on macOS), the legacy `~/.fnm`, and on
macOS `~/Library/Application Support/fnm`; a directory fnm itself would not
use is not searched.

Discovery and the settings API read manager files and directories without
running login shells, interactive profiles, installers or engine programs.
New Bot still refreshes its model catalog through the existing model-discovery
code, which can invoke a detected CLI; no Bot task or restart is submitted. Shell-only custom paths,
unsupported selectors and nonstandard installations can use the manual path.
Windows retains the same manual setting/API. The later DeepSeek Desktop
fallback is described below. Existing service manifests retain their captured environment.

The layouts follow the upstream [nvm usage](https://github.com/nvm-sh/nvm#usage),
[fnm alias implementation](https://github.com/Schniz/fnm/blob/master/src/alias.rs)
and [fnm base directory order](https://github.com/Schniz/fnm/blob/master/src/directories.rs).
This change upgrades no dependencies or engine CLIs.

## DeepSeek Harness model catalogs

If the model picker stops working after upgrading DSH to 0.3.0-rc.1, update
the TaroBird Host on the computer running the Bot. Existing 0.2.2-rc.5 users
can keep their CLI. When running DSH through Node, check the version required
by that DSH package. The 0.3.0-rc.1 package specifies `^24.22.3 || >=26.13.1`.

Authenticated DSH servers use `models/catalog` or the earlier
`session/modelCatalog`. Discovery, session model selection and Host defaults
share the same read. Only an HTTP 404 from that catalog route triggers a
single attempt at the alternate route. A successful fallback is remembered
for that connection. The legacy transport keeps its original request shape.
Neither provider errors nor authentication failures trigger a route change.

## Windows DeepSeek Desktop discovery

The shared `runtime/deepseek-executable.ts` policy is used by worker config,
Bot availability, the settings API, and CLI `init`/`status`/`doctor` discovery.
Saved Host settings still override Host environment values; Bot-specific
`bot.env` remains a worker-local fallback for explicit runtime settings.
An invalid explicit path never falls back to another installation.
Windows normalizes the case of an existing DSH_EXECUTABLE before loading a
Bot's environment, so a lowercase Host key cannot lose precedence. Quoted
DeepSeek paths, including surrounding spaces, are accepted consistently by
Windows worker and service/Doctor validation. Doctor retains that override
when an unrelated environment error requires its diagnostic fallback.

Without an explicit override, Windows selects the existing npm `dsh.cmd`, then
an existing controlled-PATH command, then the single default Desktop launcher:
`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`.
Missing APPDATA/LOCALAPPDATA may be derived from an absolute USERPROFILE.
Invalid roots are ignored when deriving DeepSeek installation candidates;
existing controlled-PATH rules are preserved, including relative PATH entries.
Non-file candidates are ignored. Custom and machine-wide
installations use the existing manual path setting. No directory/registry scan
or executable probe is added. Detection does not modify PATH, persist a
discovered DSH_EXECUTABLE, or restart a running Bot. This preserves existing
PATH choices, Bot overrides, automatic-source labels and service manifests.
Other engines' discovery priorities and macOS/Linux manager discovery are
unchanged. The shared executable resolver now rejects empty names and names
containing control characters for every engine and platform.

CLI presence is separate from authentication and web-profile readiness. The
[official Desktop launcher](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/cli/dsh.cmd)
uses its own Electron runtime; its command, flags and environment must be
preserved. The pinned launcher fixture guards against treating it as an npm
Node entrypoint. Discovery tests do not prove that a Desktop installation can
run a complete TaroBird Bot session.

`engine-process.ts` recognizes that exact vendor `dsh.cmd` and starts its
existing Electron executable and CLI entrypoint directly, retaining
`--expose-internals`, `ELECTRON_RUN_AS_NODE=1`, arguments, working directory and
stdio. Avoiding `cmd.exe` preserves the native App-tool pipe launch route.
npm shims still use the bundled Node; other batch files retain their previous
route. Modified vendor scripts or missing Desktop resources also fall back to
the old route. This narrowly fixes the recognized launcher; it does not claim
that arbitrary wrapper scripts can pass App-tool pipes successfully.

Coverage: `deepseek-windows-discovery` exercises actual consumers using a
synthetic Windows filesystem on any OS; `deepseek-windows-installation` is a
real Windows filesystem/settings fixture and is skipped elsewhere. Both are
included in the Windows installer workflow. Neither test executes Harness.
`deepseek-desktop-launcher` covers vendor matching on every OS and mocked spawn
routing on Windows. It is included in the manually triggered Windows installer
workflow; the ordinary Linux/macOS PR jobs skip its Windows-only cases. Passing
these mocks checks argument, environment and stdio forwarding, not actual
Electron pipe inheritance.
Before claiming Desktop-runtime acceptance, verify a real Windows Bot reply,
an App tool call, and stop/restart/worker-termination cleanup. That runtime and
installed-App acceptance remains separate from source and fixture validation.

## Installed CLI updates

In a desktop conversation workspace, the Host owner can open the update icon
to the left of CPU and memory. The icon stays in place when the count drops
to zero. The list shows installed and available versions on the selected Host.
Opening the list, refreshing it and running `tarobird engines updates --json`
with or without `--refresh` only check for updates.

Choose **Update** beside a CLI to update that installation on the selected
Host. The Host supports recognized global npm installs, selected native
installers and Claude Code casks on macOS. Other installations and older
Hosts with check-only support show manual guidance. The Host rechecks the
installation, the published version and owner access before starting one
update at a time. It runs the updater in a temporary directory and verifies
the installed version afterwards. Running Bots are not forcibly restarted.

On macOS the Host recognizes OpenAI's standalone Codex release through its
active package links and manifest. It checks OpenAI's standalone release feed
and runs the selected launcher's non-interactive updater. The npm installation
continues to use npm. Claude Code's versioned native app bundles are recognized
through the managed version link. A custom wrapper or a link pinned directly
to a release stays manual.

Native updaters can find the selected launcher on a restricted search path
after the operating system tools. A shell profile or Bot workspace cannot add
entries to that path. For npm 12 and newer, the installer grants postinstall
permission only to the exact Claude, Kimi or OpenCode package being installed.
Other supported npm update plans keep lifecycle scripts disabled.

DeepSeek checks the publisher's distribution tags together. An installed
release candidate newer than the default tag can follow a newer release
candidate on the preview tag. An installation matching the default tag stays
there. Stable versions never switch to a preview through this check.

The Host checks the effective executable for each supported built-in command
with `--version`, at most two at once. It consults fixed public HTTPS endpoints
for npm distribution tags, standalone Codex, Claude Code, Homebrew casks and the
Antigravity platform manifest. The requests identify the package or platform,
without sending credentials, workspace data, executable paths or local version
numbers. Claude Code honors its stable channel when applicable. Unknown
launcher names, legacy Kimi installations and failed probes are omitted from
the badge and reported as unavailable in CLI output.

Clients share the Host's cached result for four hours. A partial result can
be checked again after ten minutes. Manual checks are coalesced and throttled
for fifteen seconds. Older Hosts and non-owner sessions do not show this control.

## Entry points and verification

- Owner API: `GET/PUT /api/settings/engines`, capability `engines.settings.v1`.
- CLI: `tarobird engines status`, `engines set` and `engines reset`, using the
  same authenticated owner API. See [operator guide](../host-cli.md).
- Contracts: `client-protocol/engine-settings.ts`; private persisted state:
  `runtime/host-engine-settings.ts`; revision/receipt writes:
  `hub/engine-settings.ts`; launch propagation: `hub/bot-manager.ts`.
- Focused regressions: `host-engine-discovery`, `host-engine-settings`,
  `host-engine-path`, `hub-bot-manager`, `host-cli-*`, `gateway-environment`.
  Fixtures cover minimal-PATH foreground/detached processes, worker restore,
  unchanged running workers, explicit overrides, invalid paths, concurrency,
  authorization, receipts and damaged settings.
- Browser regressions: `engine-settings`, `new-bot-catalog`, `creation`,
  `settings-language`, `settings-lifecycle`. These cover desktop/phone widths,
  English/Chinese, themes, validation, lost replies and Enter-key routing.

Source, fixture process and Chromium evidence are separate from an installed
App release, physical Windows/macOS startup and the reporter's own machine.
This implementation publishes no release and does not change the owner's
installed App or saved Host settings.

## Review follow-up

Independent engine and UI reviews were checked against source and isolated
reproductions before applying changes. New Bot preserves a still-available
engine, model, effort and approval choice across path saves. Dirty or pending
path saves prevent creation; an uncertain Bot creation freezes path edits until
its idempotent retry settles. Configuring another engine does not silently
replace the user's selected engine. If a refreshed catalog no longer offers the
selected model or effort, the form asks for a new selection and retains the
approval preference.

The path editor ignores IME confirmation keys, maintains keyboard focus and
uses the existing secondary button style. Error recovery remains visible after
cancel or clear failure. Role/capability loss clears cached private settings and
the unsaved-draft guard. Leading/trailing whitespace is rejected by the owner
API instead of being accepted by detection and failing during process launch.

Regressions include the former failures: API error classification and unchanged
invalid/future-format files, preservation of worker stderr after restart,
selection and stricter permissions, pending writes, IME Enter, focus/cancel,
visible reread controls, and role changes during editing. Browser checks use
isolated Chromium Hosts; they do not establish installed-App or physical-device
acceptance. No dependency, release or live Host settings change is included.

## Audit follow-up (2026-11-13)

A post-1.3.1 audit reproduced seven defects in isolated fixtures before the
repairs below. Each has a regression that failed on the previous source.

- **fnm location.** Discovery looked only in macOS Application Support (or
  XDG on Linux). It now follows fnm's own order, so a current macOS install in
  `~/.local/share/fnm` and a legacy `~/.fnm` are found.
- **nvm `stable`.** It was resolved to the highest even major. It is nvm's
  alias for `node`, so the newest installed version is selected.
- **New Bot re-detection.** A completed read of the path panel (opening it,
  "re-detect" or "read again") now reloads the engine list when availability
  differs, or when the list itself had failed to load, keeping a
  still-available engine/model choice. A newly installed CLI no longer
  requires closing and reopening the dialog. While a creation result is
  unconfirmed ("retry create"), such a read does not reload the list: the
  frozen request and the form stay as submitted.
- **Unsaved path draft.** While a draft blocks creation, the form says so
  beside the create button, including when the path section is collapsed.
- **First engine read failure.** A path saved before the engine list was
  ever read no longer freezes the placeholder choice; the engine's default
  model, effort and approval are applied when the list arrives.
- **Manual restart with damaged settings.** A stopped Bot's manual restart
  returns `engine_settings_unavailable` instead of "Hub is stopping"; the App
  shows the existing repair guidance for it. The worker log notice and the
  automatic retry remain.
- **Doctor fallback.** With an invalid terminal environment, doctor still
  applies the saved manual paths, and reports damaged settings (no engines,
  repair hint) together with the invalid variable name.

### Manual paths to interpreter scripts

A manual path may point to a script whose first line is `#!/usr/bin/env node`
(the usual npm global layout under nvm/fnm). Detection checks only that the
file exists and is executable, so it reports the CLI as detected even when
the Host's worker PATH has no `node`; the Bot then fails at launch. The Host
does **not** add the script's directory to PATH: the owner selected one file,
and that directory also holds other globally installed programs which would
become implicitly runnable. The supported remedies are to select the version
as the manager's default (so discovery adds it), add the interpreter's
directory to the Host environment PATH, or point the manual path at a
standalone binary or a wrapper with an absolute interpreter. A read-only
warning for an unresolved interpreter is a possible later addition; it is not
part of this repair.

### Follow-up verification

- Negative regressions failed first on 86c5913: 9 Host cases (`host-engine-discovery`,
  `host-cli-doctor-environment`, `host-engine-settings`) and 4 Chromium cases
  (`engine-settings`). A fifth Chromium case covers the unconfirmed-creation
  guard; it fails on the repair without that guard, since 86c5913 never
  reloads on a read. After the repair, `engine-settings` passes 21 cases
  (the 16 existing ones unchanged), and `host-engine-path`, `new-bot-catalog`,
  `operations` and `creation` pass.
- The fnm order was read from upstream source; no fnm or nvm binary was run.
  Windows discovery is unchanged and was not exercised. No dependency,
  release, installed App or live Host setting is part of this follow-up.

### UI recovery and reused-panel follow-up

The path panel is reused in Settings and New Bot. Save/clear feedback now stays
inside the engine card that initiated the operation, including after cancelling
an unconfirmed save. Failed re-detection keeps its recovery control at the foot
of the list. Keyboard focus returns to that control or the affected engine;
read-back is still required before another write after an uncertain outcome.

The reused panel now carries its own theme-token warning styles, spacing and
phone touch sizes rather than depending on the Settings container. Its New Bot
entry and path actions have 44 px phone targets, with 16 px input text. Existing
desktop action sizes and palettes are retained. New Bot directs supported Hosts
to in-place path checking; older Hosts retain the reopen guidance.

The additional Chromium regressions first failed on the previous build. They
cover lower-card clear/save failures, cancel and read-back, failed re-detection,
keyboard focus and New Bot phone controls. Disabled engine-option assertions
now check the option's native `disabled` property: the label-wrapped option
locator otherwise resolves its enabled state through the parent select, which
both hid unavailable-option regressions and caused a false failure.

This is App presentation and interaction only. The headless CLI, Host settings
API, persisted paths, authorization, idempotency and worker restart policy are
unchanged; no CLI command changes are needed. Chromium viewport checks do not
establish installed-App, mobile keyboard or physical-device acceptance. This
follow-up does not publish a release or change an installed App.

Verification for this UI follow-up: client translation/type/build checks and
the Host build passed; the 36 Chromium cases in `engine-settings`,
`new-bot-catalog` and `creation`, plus 22 `host-engine-settings` / `host-engine-path`
guard tests, passed. Independent review covered six additional Settings/New Bot
viewport, locale and theme combinations with failure injection and keyboard
checks. This retains the physical-device boundary above.
