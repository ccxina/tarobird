# Host-Local Custom ACP Agents & GenericAgent Compatibility Research (#339)

Date: 2026-12-01
Base commit: `516fea92dcda2930f8271ab8b03a65c98b900728`

## 1. Host-Local Custom Agent Design (ACP over stdio)

TaroBird now allows a **Host owner** to register host-local custom agents that speak the **Agent Client Protocol (ACP) v1** JSON-RPC 2.0 protocol over standard input/output (`stdio`), without modifying source code or expanding built-in engine lists.

### Security & Scoping Boundaries
- **Host-local storage**: Registered custom agents are persisted exclusively in `<hostStateDir>/custom-agents.json` (`0600`) on the Host where the executable is installed. They are never replicated onto other Hosts.
- **Owner-only administration**: Listing (`/api/settings/custom-agents`), probing (`/api/settings/custom-agents/test`), registering (`POST /api/settings/custom-agents`), saving (`PUT /api/settings/custom-agents`), and removing (`DELETE /api/settings/custom-agents/:id`) require `owner` authorization. Non-owners are rejected with `403`.
- **Direct process execution (`shell: false`)**: Executables and argument vectors are passed directly to `spawn()` without invoking a system shell.
- **Setup-time verification with zero dirty state**: Probing and saving resolve the executable, check permissions, and perform a real ACP `initialize` handshake before any registry write. Missing executables, non-executable files, non-ACP stdout output, early exits, and handshake timeouts return structured error codes and leave `custom-agents.json` and Bot tables untouched.
- **Registering from New Bot** uses `POST`, which rejects an existing ID with `409 custom_agent_id_exists` before starting the executable. The revision check, probe and insertion share the registry lock. The Settings form retains `PUT` for intentional updates. Older Hosts still offer existing registrations in the engine picker. The create-only route is for the App's New Bot flow and adds no CLI command.
- **Capability-gated features**: Optional capabilities reported by `initialize` (`loadSession`, `listSessions`, `toolApprovals`, `modelSelection`, prompt modalities) are recorded per registered agent and surfaced honestly in Settings and Bot creation.

---

## 2. Motivating Example: GenericAgent Compatibility Assessment

### Exact Project & Version Checked
- **Repository**: `lsdefine/GenericAgent` (`https://github.com/lsdefine/GenericAgent`)
- **Latest release tag checked**: `v0.2.1` (published `2026-10-19`; default branch `main` pushed `2026-12-01T03:03:56Z`)
- **Relevant entrypoint inspected**: `frontends/genericagent_acp_bridge.py`

### Compatibility Verdict: **Supported via Built-in ACP Stdio Bridge**

GenericAgent's core agent loop (`agentmain.py` / `agent_loop.py`) and interactive TUIs (`frontends/tui_v3.py`, `frontends/tuiapp.py`) do **not** speak ACP directly. However, the repository ships an official **ACP stdio bridge** at `frontends/genericagent_acp_bridge.py` (`agentInfo: { name: "genericagent-acp", title: "GenericAgent", version: "0.1.0" }`).

#### Recommended Registration on a Host with GenericAgent Installed
- **Executable**: `/path/to/python3` (the Python interpreter with GenericAgent dependencies installed)
- **Arguments**: `/path/to/GenericAgent/frontends/genericagent_acp_bridge.py --llm-no 0`
- **Working directory (optional)**: `/path/to/GenericAgent` (or left empty to use each Bot's workspace)
- **Prerequisite**: GenericAgent's local LLM configuration (`mykey.py`) must already be configured on that Host.

#### Verified ACP Capability Matrix (`frontends/genericagent_acp_bridge.py`)

| Capability | Status in GenericAgent ACP Bridge | Behavior in TaroBird |
| --- | --- | --- |
| ACP JSON-RPC 2.0 over stdio (`protocolVersion: 1`) | **Supported** (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel`, `session/close`) | Connection test passes; multi-turn chat works within the running worker process (reuses the same `sessionId` per conversation) |
| Session resume across restarts (`loadSession` / `session/load`) | **Not supported** (`loadSession: false`, returns JSON-RPC `-32601 session/load not supported`) | TaroBird surfaces `loadSession: false` and starts a new ACP session cleanly after worker restarts instead of failing on `session/load` |
| Session listing (`session/list`) | **Not supported** (`-32601 session/list not supported`) | Surfaced as `listSessions: false` |
| Dynamic model selection (`session/set_model` / `configOptions`) | **Not supported** (`modes: null`, `configOptions: null`; model chosen statically via `--llm-no <index>`) | TaroBird omits dynamic model picker (`modelSelection: false`) and uses the bridge's configured default |
| Interactive tool approval (`session/request_permission`) | **Not emitted by `genericagent_acp_bridge.py`** (GenericAgent executes its 9 atomic tools inside its own loop) | TaroBird handles `session/request_permission` whenever a custom ACP agent sends it, while noting GenericAgent executes tools locally under its own config |
| Multimodal prompt blocks (`image`, `audio`, `embeddedContext`) | **Not supported** (`promptCapabilities` all `false`) | Text prompts and attachment paths are delivered as ACP text blocks |

### Verification Boundary
- GenericAgent's protocol support and exact `agentCapabilities` payload were verified directly from `lsdefine/GenericAgent`'s source file `frontends/genericagent_acp_bridge.py` via GitHub API on 2026-12-01.
- End-to-end registration, Bot creation, multi-turn context retention, capability gating, failure diagnostics, non-owner rejection, and desktop + `390×844` phone chat were verified locally against deterministic local ACP stdio agent fixtures (covering both GenericAgent's exact `loadSession: false` profile and a full-featured ACP agent with `loadSession: true` + `session/request_permission` + models).
- A live installation of `lsdefine/GenericAgent` with live external LLM API keys in `mykey.py` was not executed on this machine.
