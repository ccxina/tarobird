<p align="center">
  <img src="assets/tarobot-cover.png" width="100%" alt="TaroBird — Your agents. One conversation away.">
</p>

<h3 align="center">An open-source ADE that works like a messaging app.<br>Chat with the AI agents on your computer, from desktop or phone. Built for developers and everyday people.</h3>

<p align="center">
  Codex · Claude Code · Kimi Code · DeepSeek Harness · Antigravity · Pi · oh-my-pi (omp) · OpenCode
</p>

<p align="center">
  <a href="https://github.com/cloveric/tarobird/releases/latest"><b>Download</b></a> &nbsp;·&nbsp;
  <a href="https://apps.apple.com/app/tarobird/id6828071641"><b>iOS App Store</b></a> &nbsp;·&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.tarobot.client"><b>Android · Google Play</b></a> &nbsp;·&nbsp;
  <a href="https://testflight.apple.com/join/ByFWEfFW"><b>iOS TestFlight beta</b></a> &nbsp;·&nbsp;
  <a href="docs/client/web-client.md"><b>Web</b></a> &nbsp;·&nbsp;
  <a href="#quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="#whats-new">What’s new</a> &nbsp;·&nbsp;
  <a href="#connection-options">Connection options</a> &nbsp;·&nbsp;
  <a href="docs/details.md">Details</a> &nbsp;·&nbsp;
  <a href="#faq">FAQ</a> &nbsp;·&nbsp;
  <a href="docs/README.en.md">Docs</a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md">中文</a> &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a>
</p>

https://github.com/user-attachments/assets/6cd6e2a9-92c9-47e5-96f1-8b0a02df69a7

<p align="center"><sub>57-second product overview · <a href="https://www.youtube.com/watch?v=R0WvfGiIFiw">YouTube</a> · <a href="assets/product/demo-en.gif">Animated overview</a></sub></p>

TaroBird is an open-source, self-hosted ADE (agentic development environment) that works like a chat app (IM). It supports Codex, Claude Code, DeepSeek and other terminal agents, with no learning curve. Your phone can pick up any task from your computer at any time: away from your desk, you can still send tasks, follow progress and get results. Bots, conversations and files stay on your own hosts.

<table>
  <tr>
    <td width="33%" valign="top"><b>Native engines</b><br>Runs the official CLIs and keeps each engine's native agent capabilities.</td>
    <td width="33%" valign="top"><b>Desktop and phone</b><br>macOS, Windows, Linux and mobile share the same Bots and conversations, so work continues anywhere.</td>
    <td width="33%" valign="top"><b>Multi-host network</b><br>Each computer joins your private network with its own Bots.</td>
  </tr>
  <tr>
    <td valign="top"><b>Agents talk to each other</b><br>Bots message, delegate and reply to one another, on one computer or across your computers.</td>
    <td valign="top"><b>Groups and collaboration</b><br>Multi-Bot groups with topics, across hosts too, plus Team work: visual workflows that connect conversations across your hosts.</td>
    <td valign="top"><b>Overview and ADHD</b><br>See every conversation by host and state, or keep up to 12 side by side.</td>
  </tr>
</table>

<h3 align="center">Desktop</h3>
<p align="center">macOS · Windows · Linux (x64/arm64, Phase 1)<br>Organize work by Bot or by conversation, inspect each run, and review replies and files.</p>

<p align="center">
  <a href="assets/product/desktop-en.png"><img src="assets/product/workspace-en.png" width="100%" alt="Desktop: the monochrome and warm-gray TaroBird window, with seven Bots, a file attachment and a table reply"></a>
</p>

<h3 align="center">Mobile</h3>
<p align="center">Start on your computer. Continue on your phone.<br>Read replies, answer questions and receive files in the same conversations.</p>

<p align="center">
  <a href="assets/product/phone-pair-en.png"><img src="assets/product/phone-pair-en.png" width="100%" alt="Mobile: the inbox and chat side by side in matching phone frames, with their original proportions preserved"></a>
</p>
<p align="center"><sub><a href="assets/product/mobile-en.png">Full-size inbox</a> · <a href="assets/product/mobile-chat-en.png">Full-size chat</a></sub></p>

<a id="bot-network"></a><a id="agents-together"></a>
<h2 align="center">Agents working together · On one computer and across your computers</h2>
<p align="center">Bots are not only for you to talk to. They can ask one another for help, hand off work and send results back,<br>whether they run on the same computer or on different computers in your private network.</p>

<p align="center">
  <a href="assets/product/agent-network-en.png"><img src="assets/product/agent-network-en.png" width="100%" alt="How Bots work together: on one computer, Bots message each other, share groups, run Team work workflows and take Superagent tickets; across computers, authorized Bots exchange tasks, files and results, join cross-host groups, receive delegated Superagent work and take part in Team work workflows that link conversations on different hosts"></a>
</p>
<p align="center"><sub>Illustration of the message routes, not a live run · Every direction between two Bots needs your permission</sub></p>

<a id="teamwork-workspace"></a><a id="agent-bus-workspace"></a>
<h3 align="center">Team work · Visual cross-host multi-session workflow</h3>
<p align="center">Open Flow · TW in the sidebar, drag conversations or Bots from any connected host onto the canvas and connect the steps.<br>Give the workflow an overall goal and run it; save it and run it again with a new brief.</p>

<p align="center">
  <a href="assets/product/teamwork-en.png"><img src="assets/product/teamwork-demo-en.gif" width="100%" alt="Team work demo: open Team work from the Flow · TW pill in the sidebar; the saved Product brief workflow links four conversations on two hosts with handoff edges and a review loop; the overall goal is picked from Past goals, the run starts, and each card goes from running to completed"></a>
</p>
<p align="center"><sub>Desktop · macOS / Windows · Actual UI with demonstration data; Bot replies are scripted and no model ran · <a href="assets/product/teamwork-en.png">Full-size view</a> · <a href="docs/teamwork-design.md">Team work specification</a></sub></p>

- **Conversations or Bots from any host.** An existing conversation keeps its context; a Bot gets its own conversation on its host when the workflow runs.
- **Design it with a Bot.** Have a Bot build or adjust the workflow: it edits only the cards and connections on the canvas and does not start a run.
- **Long jobs hand off their files.** A step keeps waiting while its conversation is still working or queued. Video and file tasks pass their attachments to the next step, and you can open the original conversation to check progress.
- **Your answer before the handoff.** When a step pauses on a question or confirmation, answer on the card or reply in plain text. The next handoff waits for you, and confirmed attachments stay with the final answer.
- **Faster editing.** Click a card to replace its agent in place, reuse a past goal from the goal menu, and work with the edit assistant in a resizable chat panel.

<details>
<summary><b>More on Team work: edges, layouts, cross-host permissions, question policy</b></summary>

- **Arrange tasks right on the connecting lines.** Click any edge to set its handoff prompt, relationship (`handoff`, parallel `broadcast`, `merge` with all/any join, or bounded `review_loop`), and run either on-demand (`manual`) or as a persistent listener (`watch`).
- **Layouts and live connections.** Drag cards freely with snap guides, or switch to the Horizontal, Vertical, Ring or Tidy layout. Lines animate while a step runs and show running, completed, missing permission, failed and disconnected states.
- **Cross-host permissions in place.** A missing Bot/Host direction is flagged on its connection and can be allowed with a checkbox inside Team work; the permission bar turns green once every direction is allowed.
- **Autonomous `AskUserQuestion` resolution.** The default workflow policy answers supported question cards and records assumptions for review. Choose the pause policy when a human should answer. [Team work design](docs/teamwork-design.md)

</details>

<h3 align="center">On one computer</h3>

<p align="center">
  <a href="assets/product/agent-local-demo-en.gif"><img src="assets/product/agent-local-demo-en.gif" width="100%" alt="Same-host demo: a coordinating Bot asks a review Bot on the same computer to check a draft; the Bot Comms tab of the conversation workspace shows what was asked, the delivery and what came back"></a>
</p>
<p align="center"><sub>Actual UI with demonstration data; replies are illustrative, not model execution</sub></p>

- **Ask another Bot.** Tell a Bot to bring in a colleague: “ask the review Bot to check this draft”. The request and the answer travel as messages, and the asking Bot continues with the result.
- **One click for the whole computer.** Permissions are per direction. The **Bot Comms** tab of the conversation workspace can allow every Bot on this host to message every other one in one step; revoke any direction in **Settings → Bot message permissions**.
- **See every exchange.** The same tab lists what each Bot asked, what came back, requests from other Bots and each delivery state, so nothing happens out of sight.
- **More ways to team up.** Put several Bots in a [group](#group-chats), connect conversations from any of your hosts into a visual workflow with [Team work](#teamwork-workspace), or give a goal to a [Superagent](#chancellor) that splits it into tickets for other Bots.

<h3 align="center">Across your computers</h3>

<p align="center">
  <a href="assets/product/agent-cross-host-demo-en.gif"><img src="assets/product/agent-cross-host-demo-en.gif" width="100%" alt="Cross-host demo: a group conversation with Bots from two computers; a question goes to both hosts and replies arrive from each, marked with their host"></a>
</p>
<p align="center"><sub>Actual UI with two disposable hosts and demonstration data; replies are illustrative, not model execution</sub></p>

> “Ask the Windows Bot to build and test this change, and the server Bot to analyze the data. Bring their reports and files back here.”

- **One Bot can coordinate several machines.** In one task, tell a Bot which parts go to which hosts. It collects the replies and combines the results; each receiving Bot works with its own engine and permissions on its own host.
- **Cross-host groups.** From 1.7.0, a group can include Bots from other hosts. Questions and replies are signed between hosts, an offline host is shown instead of silently dropping messages, and late replies still land in the group.
- **Delegate Superagent work.** From 1.7.0, a Superagent can hand tickets to an authorized host, with the receiving host owner's approval.
- **Join the network, then grant directions.** Connect another computer under **Settings → Network & connections → My network**. Joining does not authorize messages: the receiving host's owner allows or revokes each direction in the **Cross-host** tab of **Bot message permissions**. Files you hand off are copied to the receiving host; workspaces are never merged.

<details>
<summary><b>Cross-host permission settings</b></summary>

<p align="center">
  <a href="assets/product/bot-permissions-en.png"><img src="assets/product/bot-permissions-en.png" width="85%" alt="Actual cross-host message permission settings: Studio Mac's Coordinator is allowed to contact Build PC's Build and test Bot; the receiving owner can revoke the permission."></a>
</p>
<p align="center"><sub>Real settings and signed authorization with disposable hosts and fictional data; no model ran · Also available through <a href="docs/details.md#bot-to-bot-tasks-across-hosts">CLI authorization</a></sub></p>

Team work workflows can use conversations on every connected host in your private network, and a missing direction can be allowed with a checkbox right on the canvas. [Team work design](docs/teamwork-design.md) · [Permissions and recovery](docs/client/cross-host-message-permissions.md) · [Network setup](docs/details.md#private-network) · [Commands and delivery guarantees](docs/details.md#bot-to-bot-tasks-across-hosts)

</details>

## Quick start

<table>
  <tr>
    <td width="33%" valign="top"><b>01 · Install the host</b><br>Install TaroBird on your computer, make it a host and create a Bot.</td>
    <td width="33%" valign="top"><b>02 · Pair your phone</b><br>Scan the QR code on your phone, then approve its 8-digit code.</td>
    <td width="33%" valign="top"><b>03 · Connect from anywhere</b><br>Reach your Bots over Tailscale or a VPS relay.</td>
  </tr>
</table>

### 01 · Install the host

1. Install the desktop App. On macOS, drag **TaroBird.app** into Applications; the App is notarized by Apple. On Windows, run the installer. The installer is not yet code-signed, so if SmartScreen appears, choose **More info → Run anyway**. On Linux (x64/arm64, Phase 1), unpack the generic `tar.gz`, run the `AppImage`, or build from source in one command ([Linux desktop & packager guide](docs/linux-desktop.md)). Existing Mac users should use **Settings → General → App updates** to keep their current installation location; do not keep both TaroBot.app and TaroBird.app. For a manual upgrade, follow the [rename transition](docs/client/artifact-branding-2026-11-05.md#upgrading-an-existing-mac).
2. On first launch, choose **Use this computer as a host** and name the computer.
3. Create a Bot with an engine installed on this computer.

### 02 · Pair your phone

1. Install TaroBird on your phone. **iOS:** download the stable app from the [App Store](https://apps.apple.com/app/tarobird/id6828071641), or install Apple’s TestFlight app and [join the public beta](https://testflight.apple.com/join/ByFWEfFW). App Store availability varies by country or region; TaroBird is not currently listed in mainland China. **Android:** install from [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) or download the APK from [Releases](https://github.com/cloveric/tarobird/releases/latest).
2. On the computer, open **Settings → Network & connections → Add device**, choose a [connection option](#connection-options) and generate the QR code. The host restarts briefly the first time, so let current tasks finish first.
3. On the phone, open TaroBird and tap **Scan connection QR code**, or use **Import a QR image** or **Paste connection details**.
4. The phone displays an **8-digit pairing code**, valid for 5 minutes. Enter it on the computer and click **Approve pairing**; the phone then opens your chats automatically.

### 03 · Connect from anywhere

<a id="connection-options"></a>

| Option | Best for | What you need |
| :--- | :--- | :--- |
| **Local network (LAN)** | Phone and computer on the same Wi-Fi or reachable local network | No extra network service; devices must be able to reach each other |
| **Remote access with Tailscale** | Away from home, with Tailscale on both devices | Both devices in the same Tailscale network; no VPS of your own required |
| **VPS relay** | Away from home, with no VPN on the phone | A cloud server (several computers can share one); we recommend letting an AI deploy it |
| **Your own Cloudflare Tunnel** | You already use Cloudflare and want no server of your own | `cloudflared` on the computer and a Cloudflare account; TLS ends at Cloudflare's edge. [Setup and trust model](docs/client/cloudflare-tunnel-diy.md) |

With every option above, Bots run on your computer, and chats, files and sign-ins stay there, so keep the computer on and online. **The VPS relay only forwards connections; it does not run your Bots.** To keep Bots working while the computer is off, see [running a full host on a VPS](docs/client/host-deployment.md).

> [!TIP]
> **Let your own agent set up the VPS relay.** Give Codex, Claude Code or another agent the [ready-to-use setup instructions](docs/client/remote-access.en.md#ask-an-agent-to-configure-it), and ask it to follow the project documentation to deploy and verify the relay. The agent needs terminal access on your host computer and authorized SSH access to your VPS.

<details>
<summary><b>Connection details: diagram, Tailscale, VPS relay, multiple routes, more computers</b></summary>

**Connection options**

Each row is a different route to the **same computer running your Bots**.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 20, "rankSpacing": 24, "padding": 12, "subGraphTitleMargin": {"top": 8, "bottom": 14}}}}%%
flowchart TB
  subgraph lan["01 · Local network / LAN"]
    direction LR
    phone1("Phone") <-->|"Same LAN"| host1("Computer<br/>Runs Bots")
  end
  subgraph tailscale["02 · Tailscale · Remote"]
    direction LR
    phone2("Phone<br/>Tailscale") <-->|"Private<br/>network"| host2("Computer<br/>Tailscale")
  end
  subgraph relay["03 · VPS relay · Remote"]
    direction LR
    phone3("Phone") <--> vps("VPS<br/>Relay only") <--> host3("Computer<br/>Runs Bots")
  end
  lan ~~~ tailscale
  tailscale ~~~ relay
  classDef device fill:#f6f6f5,stroke:#b6bab7,color:#27312e
  classDef host fill:#fff1e4,stroke:#caa17c,color:#503b2a
  classDef relayNode fill:#edf3ee,stroke:#92a795,color:#304e39
  class phone1,phone2,phone3 device
  class host1,host2,host3 host
  class vps relayNode
  style lan fill:transparent,stroke:#b6bab7,rx:8,ry:8
  style tailscale fill:transparent,stroke:#b6bab7,rx:8,ry:8
  style relay fill:transparent,stroke:#b6bab7,rx:8,ry:8
```

When you save multiple relays for a host, TaroBird can probe two of them in its first batch alongside local routes. If the current route fails, the app reconnects through an available route and verifies the same host. It waits for sustained improvement and idle activity before switching a healthy connection. [Route selection and recovery](docs/client/multipath-selection-2026-10-21.md)

**TaroBird Cloud preview** adds a shared membership for phones and computers. Sign in with Apple or Google. Desktop builds show membership status. Subscription and restoration are available through the App Store on iOS and Google Play on supported Android builds. Use the same TaroBird account on iPhone and Android to share one subscription. Manage renewal in the original store. Cloud protects a purchase before the mobile payment sheet opens and blocks new checkout while an earlier payment awaits review. The preview requires a configured Cloud service and store sandbox verification. [Account and store architecture](docs/client/cloud-membership.md)

On Linux, the [self-hosted relay installer](docs/client/relay-deployment.md) and the [managed relay systemd unit](docs/client/managed-relay.md#linux-vps-installation) use separate service accounts and keep node credentials out of program releases.

**Option 1 · Tailscale**

1. Install [Tailscale](https://tailscale.com/download) on the computer and the phone, sign in, and join the same Tailscale network.
2. On the computer, open **Settings → Network & connections → Add device**, choose **Remote access with Tailscale** and click **Generate Tailscale QR code**. TaroBird detects the computer's Tailscale address automatically.
3. Scan and approve as in [Pair your phone](#02--pair-your-phone). A phone that is already paired can open **Me → Connection status & routes** and tap **Scan a code to update connection** to add the Tailscale route without pairing again.

Keep Tailscale connected on both devices, and make sure your Tailscale access rules allow the phone to reach the computer.

**Option 2 · VPS relay (recommended: let an AI deploy it)**

1. On the computer, open an AI agent that can use a terminal and SSH, such as Codex or Claude Code. Give it the complete [setup prompt](docs/client/remote-access.en.md#ask-an-agent-to-configure-it) together with the VPS SSH alias and the **path** to your private key (never the key itself). It deploys the relay, issues certificates with automatic renewal, verifies the connection end to end and returns an HTTPS address. To deploy it yourself, follow the [manual guide](docs/client/vps-relay-manual.md).
2. On the computer, open **Settings → Network & connections → Connection status & routes**. Under **VPS relays for this host**, click **Add VPS relay**, enter the address and click **Verify and save relays**.
3. If an already paired phone does not receive the new route automatically, open **Me → Connection status & routes → Edit routes → Add VPS relay address**, enter the same address and tap **Save routes**. A new phone can scan the computer's QR code with **VPS relay** selected.
4. Turn off the phone's Wi-Fi and confirm that it connects over cellular data.

**Several computers on one VPS:** all computers share one relay process and one tunnel port, and each computer takes only one more port for its phones. When you set up the next computer, tell the agent that the VPS already runs a relay and ask it to add the new computer; the existing computers keep their addresses and configuration. [Steps](docs/client/vps-relay-manual.md#8-add-another-computer-to-an-existing-relay)

**Add more computers**

Install TaroBird on the new computer, choose **Connect to an existing host**, then scan or paste the connection details from **Add device** on a paired device. On any paired phone or computer, open **Devices & network → Enter code to confirm** and enter the 8-digit code shown on the new computer; there is no need to be at the host. If the new computer will run its own Bots, confirm joining the network when prompted. [Private network](docs/client/private-network.md)

For a host without a desktop window, use the [TaroBird CLI](#headless-host-tarobird-cli). On first launch, macOS may ask for keychain access; choose **Always Allow** ([why](docs/client/macos-keychain-prompts.md)).

</details>

## Supported engines

<p align="center"><img src="assets/product/engines.png" width="100%" alt="Supported engines: Codex (codex), Claude Code (claude), Kimi Code (kimi), DeepSeek Harness (dsh), Antigravity (agy), Pi (pi), oh-my-pi (omp), OpenCode (opencode)"></p>

**Built on official native CLIs.** TaroBird does not reimplement agents. It runs the official command-line tools of Codex, Claude Code, Kimi Code, DeepSeek Harness, Antigravity, Pi, oh-my-pi (omp) and OpenCode. A harness is the execution system around a model — its agent loop, tool use, context and session management — and the harness a provider builds and tunes for its own model brings out the best in it. TaroBird adds desktop and phone access, multi-Bot collaboration and a unified workspace on top.

**Improves as the CLIs evolve.** When a host's CLI is updated, its gains in execution, context handling and reliability carry straight into TaroBird's Bots. Available capabilities depend on the installed CLI, account and adapter, and new interfaces may require further TaroBird adaptation. [Engine capabilities](docs/client/capability-map.md)

Install and sign in to any one engine on the computer that runs your Bots to get started; TaroBird does not include AI engines, model accounts or credits. See the [engine comparison](docs/details.md#engine-comparison) for adapter differences.

<details>
<summary><b>Notes on Pi, OpenCode and oh-my-pi</b></summary>

**Pi, from 1.6.0:** [Pi native integration](docs/client/pi-engine.md) adds provider-aware model selection and native conversation controls for ordinary Bots. Pi is excluded from Superagent dispatch.

**OpenCode, from 1.10.0:** TaroBird runs `opencode acp` as its own engine. Models are chosen as `provider/model`. OpenCode has no unified account quota, so TaroBird tracks each session's tokens and cost. A Superagent can dispatch tickets to OpenCode.

**oh-my-pi (`omp`):** [oh-my-pi native integration](docs/client/omp-engine.md) connects directly to `omp --mode rpc-ui` via its dedicated v2 RPC protocol (per-prompt `prompt_result` + `session_settled`, `steer` / `follow_up` / `aside` queues, and native subagent task tracking) as a separate engine alongside Pi.

</details>

<a id="engines"></a>

> [!IMPORTANT]
> Most engines default to full access. Adjust this in the Bot's **Permissions & approvals**. See [Engines and permissions](docs/details.md#engines-and-permissions) for models, effort and permission details.

<a id="more-features"></a>
## More features

<table>
  <tr>
    <td width="50%" valign="top"><a href="#overview"><b>Overview</b></a><br>Every conversation as an avatar, grouped by host and state.<br><a href="assets/product/overview-en.png"><img src="assets/product/overview-demo-en.gif" width="100%" alt="Overview demo"></a></td>
    <td width="50%" valign="top"><a href="#adhd-workspace"><b>ADHD</b></a><br>Up to 12 conversations side by side, each moving on its own.<br><a href="assets/product/adhd-en.png"><img src="assets/product/adhd-demo-en.gif" width="100%" alt="ADHD demo"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#group-chats"><b>Groups and topics</b></a><br>Several Bots in one group, talking by topic; members can come from other hosts.<br><a href="assets/product/feature-groups-en.png"><img src="assets/product/feature-groups-en.png" width="100%" alt="Groups and topics"></a></td>
    <td width="50%" valign="top"><a href="#chancellor"><b>Superagent</b></a><br>Give it a goal; it splits the work into tickets for the engines and reports back.<br><a href="assets/product/chancellor-en.png"><img src="assets/product/chancellor-demo-en.gif" width="100%" alt="Superagent demo"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#workbench-browser"><b>Workbench</b></a><br>Open web pages, whiteboards, notes and presentations beside the chat.<br><a href="assets/product/workbench-browser-en.png"><img src="assets/product/browser-demo-en.gif" width="100%" alt="Workbench browser demo"></a></td>
    <td width="50%" valign="top"><a href="#plugins"><b>Plugins</b></a><br>Install from the Plugin Marketplace; each plugin runs in its own sandbox.<br><a href="assets/product/plugins-en.png"><img src="assets/product/plugins-demo-en.gif" width="100%" alt="Plugins demo"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#remote-screen"><b>Screen control</b></a><br>View an authorized Mac from desktop or phone, and take control from the desktop.<br><a href="assets/product/remote-screen-en.png"><img src="assets/product/screen-demo-en.gif" width="100%" alt="Screen control demo"></a></td>
    <td width="50%" valign="top"><a href="#workspace-rail"><b>Conversation workspace</b></a><br>See a Bot's environment, tasks, quota and changed files.<br><a href="assets/product/workspace-rail-en.png"><img src="assets/product/workspace-rail-en.png" width="100%" alt="Conversation workspace"></a></td>
  </tr>
</table>

<a id="overview"></a>
<details>
<summary><b>Overview</b></summary>

<p align="center">Switch the list to Overview to see every conversation as an avatar, grouped by host into Working, Done · unread and Idle.<br>Tiles change group as Bots start and finish. Fold any group, or expand the overview into the main area.</p>

<p align="center"><sub>Desktop · Actual UI with demonstration data · Opening a tile opens that conversation on its host</sub></p>

</details>

<a id="adhd-workspace"></a>
<details>
<summary><b>ADHD · Parallel conversation workspace</b></summary>

<p align="center">Keep several Bot conversations in view, each moving independently.<br>Switch to ADHD beside Bots / Chats, then select the chats for your board.</p>

<p align="center"><sub>Desktop only · macOS / Windows · Recorded from the real interface with demonstration data · <a href="assets/product/adhd-en.png">Full-size view</a></sub></p>

- **Work in parallel.** Select up to 12 chats across hosts. Each pane keeps its own messages, draft and input; removing a pane neither closes the conversation nor stops its running task.
- **Flexible layout.** Use automatic layout or 2–6 columns, resize the sidebar, reorder panes or expand one to focus. ADHD text size is adjustable from 11 to 16 px.
- **Actions in place.** Questions, replies and files stay in their own conversations, and the board layout is saved on this device.

</details>

<a id="group-chats"></a>
<details>
<summary><b>Groups and topics</b></summary>

<p align="center">Put research, writing and review Bots in one group to work through the same question.<br>Join the group from desktop or phone, and organize each project or question into its own topic.</p>

<p align="center"><sub>Actual UI with demonstration data; replies are illustrative, not model execution · From 1.7.0, members can come from other hosts · <a href="assets/product/feature-group-modes-en.png">Discussion settings</a> · <a href="docs/client/group-discussion-2026-10-20.md">Group guide</a></sub></p>

- **Choose who replies.** In ordinary group chat, select or @ the Bots you want to answer. Switch to parallel replies for everyone to answer independently.
- **Keep topics separate.** Create topics within the group for different projects or questions. Topics use the same group members and keep their own conversation history.
- **Choose a discussion mode.** Use group chat, a designated Bot that replies by default, parallel replies, roundtable or independent review. Automatic discussions support speaking order and round limits, with controls to pause, resume or end a discussion.

</details>

<a id="chancellor"></a>
<details>
<summary><b>Superagent</b></summary>

<p align="center">Choose Make it a Superagent when creating a Bot, then describe the goal in its conversation.<br>It splits the work into tickets, runs each with an engine CLI and reports back; from 1.7.0 it can also delegate tickets to an authorized host.</p>

<p align="center"><sub>Actual UI with demonstration data; ticket states are illustrative and no model ran · <a href="docs/client/dispatcher-bot-2026-11-01.md">Superagent guide</a></sub></p>

- **Visible tickets.** See queued, active, waiting and ready-for-review tickets, and open any ticket's worker conversation.
- **You set the pace.** Approve each plan or let it dispatch on its own; choose the allowed engines and how many tickets run at once. Pause, cancel or add context at any time.
- **Pick the right tool.** A Superagent plans and delegates; Team work runs a workflow you define; ADHD keeps several conversations in view.

</details>

<a id="workbench"></a><a id="workspace-rail"></a>
<details>
<summary><b>Conversation workspace</b></summary>

<p align="center">Open the workspace beside any conversation to see what its Bot is working with and on.<br>Three tabs: Overview (what waits for you, environment and context, tasks, outputs and changes), Bot Comms and Files.</p>

<p align="center"><sub>Desktop · Actual UI with demonstration data</sub></p>

- **Environment and context.** Host, Bot, model and connection, with how much context is left and the engine's own quota reading for this account.
- **Tasks.** What is replying, what is queued and which background helpers are running, plus anything waiting for your approval.
- **Files and changes.** The Files tab shows the files each reply changed, with added and removed lines, next to the conversation's files and Workbench items.
- **Model quotas by engine.** Settings shows one row per engine with the least quota left among its Bots, and opens the account behind that reading.

</details>

<a id="workbench-browser"></a><a id="workbench-whiteboard-notes"></a><a id="workbench-side"></a>
<details>
<summary><b>Workbench: browser, whiteboard and notes, side panel</b></summary>

<p align="center">Web browsing, whiteboard, Markdown notes and presentations in one workspace, with more from the <a href="#plugins">Plugin Marketplace</a>.<br>Each conversation keeps its own Workbench, in the side panel or expanded into the main area.</p>

<p align="center">Open a web page in the conversation's Workbench; the Bot in that conversation can observe and operate the page within its limits.<br>Page tools include find, zoom, size preview, print to PDF, screenshots and downloads.</p>

<p align="center"><sub>Desktop App only · Actual UI with demonstration data · <a href="docs/client/browser-page-tools-2026-10-31.md">Page tools</a></sub></p>

<p align="center">Draw shapes, text, connectors and images on a whiteboard, and write Markdown notes with preview and autosave.<br>Edits from you and the Bot share the same versions and undo.</p>

<p align="center">
  <a href="assets/product/workbench-whiteboard-en.png"><img src="assets/product/workbench-whiteboard-framed-en.png" width="100%" alt="A whiteboard expanded in the conversation's main area: a title and three connected boxes for research, create and review, with drawing tools, Undo, Export and Send to Bot"></a>
</p>
<p align="center">
  <a href="assets/product/workbench-notes-en.png"><img src="assets/product/workbench-notes-framed-en.png" width="100%" alt="A Markdown note expanded in the conversation's main area, in editing mode with a heading, checklist and decision, saved on this device"></a>
</p>
<p align="center"><sub>Actual UI with demonstration data · Whiteboard by Excalidraw · Notes by Vditor · <a href="docs/client/conversation-workbench-2026-10-30.md">Workbench guide</a></sub></p>

<p align="center">Workbench opens to the right of the conversation, so you can keep chatting while you work.<br>Resize the panel, show two to four tabs together with Split, or expand one tab to focus.</p>

<p align="center">
  <a href="assets/product/workbench-side-en.png"><img src="assets/product/workbench-side-framed-en.png" width="100%" alt="A conversation on the left with Workbench open in the side panel on the right"></a>
</p>
<p align="center"><sub>Actual UI with demonstration data · Each conversation keeps its own Workbench · Content stays on this device; export a project to move or back it up</sub></p>

</details>

<a id="plugins"></a>
<details>
<summary><b>Plugins</b></summary>

<p align="center">Open the Plugin Marketplace from the sidebar, the conversation header, the Workbench + menu or Settings, and on the phone from Me.<br>Install official plugins in one step; each one runs in its own sandbox. Refresh the catalog to get new plugins and updates without updating the App.</p>

<p align="center">
  <a href="assets/product/plugins-en.png"><img src="assets/product/plugins-en.png" width="85%" alt="The Plugin Marketplace after a catalog refresh: Discover, Installed (3) and Developer tabs, Refresh catalog and Install from file buttons, and the official plugins section with each plugin's own icon; the installed Calculator card shows Open and Uninstall, and Infinite Canvas, Quick Scratchpad and Currency Converter show their version, size and capabilities"></a>
</p>
<p align="center"><sub>Actual UI with demonstration data · Signed official catalog refreshed; Weather, Calculator and Drawing Board installed for this capture</sub></p>

<p align="center"><sub>Desktop · Actual UI · Installed from the official catalog · Live weather data from Open-Meteo</sub></p>

- **Official plugins.** Built in: Infinite Canvas, a full canvas workbench by basketikun that works with the conversation's Bot (desktop), and Quick Scratchpad, a side-panel notepad (desktop and phone). From the official catalog (desktop): Calculator, Currency Converter, Weather, Dictionary, Stock Quotes, Drawing Board and Image Compressor.
- **New plugins and updates without an App update.** From 1.8, Refresh catalog fetches the signed official catalog, so new plugins and new versions appear without upgrading the App. Nothing installs or updates by itself; each install or update shows its permissions first.
- **Clearer cards.** Official and third-party plugins have separate sections, each card shows the version, size and capabilities, and an installed plugin can be uninstalled right on its card. Each official plugin has its own icon in the marketplace, the conversation header, its side panel, Workbench entries and the phone plugin sheet.
- **Install from file.** On desktop, install a plugin you received as a file: an official release that matches the catalog's SHA-256, or a preview package signed by its publisher. [How it works](docs/client/official-plugin-catalog-publishing.md#install-a-plugin-received-as-a-file)
- **Checked and sandboxed.** Every install is checked against its SHA-256, official plugins are signed, and each plugin runs isolated with only the capabilities and network domains it declares; you confirm them before installing. In the desktop App a plugin can submit its own forms and reach the domains you approved; cookies and credentials are never sent.
- **Third-party off by default.** Third-party plugins stay off, and this version does not run unreviewed third-party plugins. Developers can turn on Developer mode and load a plugin from a local folder on desktop.

</details>

<a id="remote-screen"></a>
<details>
<summary><b>Screen control</b></summary>

<p align="center">Open an authorized Mac's screen from the desktop App, or view it from your phone. It starts in view mode;<br>on desktop, choose Start control to operate it, then Stop control or return to your local chat to release it.</p>

<p align="center">
  <a href="assets/product/screen-upgrade-en.png"><img src="assets/product/screen-upgrade-en.png" width="100%" alt="Remote screen upgrades: the phone viewer showing a Mac screen, and the quality options with UDP boost, 2K and 3K"></a>
</p>
<p align="center"><sub>Requires access and macOS permissions on the target Mac · real viewer with a simulated frame and connection in these images · <a href="docs/client/remote-screen-2026-10-31.md">Controls and permissions</a></sub></p>

- **On your phone and on Windows.** From 1.6.0, the phone App and the Windows App can view the same screens, for example to check on a running task.
- **Sharper and smoother.** From 1.7.0, an optional UDP boost (experimental) carries the screen, including 2K and 3K quality. Compatible relay routes are chosen automatically, and the connection falls back to TCP when UDP is unavailable.

</details>

<a id="conversation-features"></a>
<details>
<summary><b>Discuss, visualize and review</b></summary>

<p align="center">Group discussions, interactive replies, change review and voice transcription.</p>

<p align="center">
  <a href="assets/product/features-en.png"><img src="assets/product/features-en.png" width="100%" alt="Four TaroBird features: Codex, Claude and Kimi in a group discussion; a delivery chart with date filters; recorded code changes with a review comment; local, cloud and automatic voice transcription settings"></a>
</p>
<p align="center"><sub>Full-size views: <a href="assets/product/feature-groups-en.png">Group chat</a> · <a href="assets/product/feature-group-modes-en.png">Discussion modes</a> · <a href="assets/product/feature-visual-en.png">Interactive report</a> · <a href="assets/product/feature-changes-en.png">Run changes</a> · <a href="assets/product/feature-voice-en.png">Voice settings</a></sub></p>

- **Interactive replies.** Bots can present charts, timelines and filters directly in a reply, with an expanded view and history. [Interactive replies](docs/client/inline-widgets-2026-10-22.md)
- **Change review.** Step through the files each reply edited; on desktop, comment on lines and send them back to the Bot. [Recorded changes](docs/client/run-diff-2026-10-20.md)
- **Voice transcription.** Choose all-local, all-cloud or automatic routing by duration for each host. [Voice settings](docs/client/voice-transcription-settings-2026-10-21.md)

</details>

<details>
<summary><b>More views: themes, folders and list options</b></summary>

<img src="assets/product/themes-en.png" width="100%" alt="Monochrome with a light warm-gray accent, in light and dark appearances">
<img src="assets/product/folders-en.png" width="100%" alt="Desktop conversation layout with project folders and a multi-Bot group">

Right-click a folder name or an empty area of the desktop list to group by host, show disconnected Bots or manage folders.

<a href="assets/product/list-options-en.png"><img src="assets/product/list-options-en.png" width="100%" alt="The desktop list options menu with Group by host, Show disconnected Bots and Manage folders"></a>

</details>

<p align="center"><sub>Actual UI with demonstration data · <a href="assets/product/README.md">Screenshot provenance</a> · <a href="docs/client/adhd-board-2026-10-17.md">ADHD design and verification</a></sub></p>

<a id="whats-new"></a>
## What's new

- **Relay certificate reminders in 1.10.1.** Close a reminder on this device without dismissing it elsewhere. If the risk increases, you’ll see a new reminder that you can also close. Even an expanded reminder leaves the first message visible.
- **Team work.** Steps wait for long video and file tasks and pass their attachments to the next step. A workflow can pause for your answer before the next handoff, and confirmed attachments stay with the final result. Click a card to replace its agent in place, or reuse a past goal. [More](#teamwork-workspace)
- **OpenCode.** OpenCode joins the native engines. Choose any `provider/model` it is set up for, and a Superagent can hand it tickets.
- **Bots talk across hosts.** Turn on two-way messaging for ordinary Bots on two selected hosts, including Bots added later. Forward a message and its attachments to a conversation on another host and choose whether its Bot replies.
- **Remote screen.** Controls recover more reliably after short interruptions and route changes. Desktop viewers get a compact fullscreen toolbar and optional remote audio on supported hosts, and phones can open the screen from a conversation.
- **Desktop.** On Mac and Windows, updates download in the background and install when you restart. The side panel reopens recent documents and previews HTML, the Windows tray lists active conversations, and the workspace lets you check installed CLIs for updates and update supported installations.
- **Phone and new Bots.** Tap the host name in Messages to see one host's conversations. When creating a Bot, browse the host's folders and see which Bots already use a directory.

Earlier updates are in [Releases](https://github.com/cloveric/tarobird/releases); the [feature list](docs/details.md#features) covers everything.

## Headless host (TaroBird CLI)

Install the TaroBird CLI on a computer or server (including Linux, with a `systemd --user` service sharing `$XDG_DATA_HOME/com.tarobot.client/host` with the Linux desktop App) to run a host without the desktop App. You do not need to install a native App first: the host serves the full web client directly, and you can pair a browser straight from the server terminal (as well as pair phones later).

- **Open in a browser on the host itself:** run `tarobot pair --browser`, open the printed `http://127.0.0.1:<port>/#pair=...` link in a browser on that same machine, click **Pair this device**, and run `tarobot devices approve <8-digit-code>` (note: `127.0.0.1` opened on a laptop points to the laptop, not a remote server).
- **Open in a browser from another device:** configure a trusted HTTPS origin in `config.json` (`"origins"`), run `tarobot pair --browser --url https://<your-host>[:port]` (or `--cloudflare`), open the link on your laptop or phone, and approve the 8-digit code with `tarobot devices approve <8-digit-code>`.

Assistants that can run commands, such as Dot or Grok, can also use the CLI to put TaroBird's Bots to work. [Web client guide](docs/client/web-client.md) · [Installation and commands (中文)](docs/host-cli.md) · [Details](docs/details.md#run-a-host-without-a-desktop-window)

## Bot isolation and sharing

One Bot can hold many independent conversations that share its persona, model and workspace. Bots pointed at the same folder read and write the same files, and Bot processes are not operating-system sandboxes. [Details](docs/details.md#bot-isolation-and-sharing)

## More resources

| Resource | Contents |
| :--- | :--- |
| [Details](docs/details.md) | Features, engines and permissions, private network, cross-host tasks, CLI, prompt queue, isolation and sharing, architecture, where data goes, updating, building from source, project status, naming and compatibility |
| [Documentation index](docs/README.en.md) | Every design, setup and verification document |
| [Website](https://cloveric.github.io/tarobird-site/) | Product tour and platform downloads |
| [Releases](https://github.com/cloveric/tarobird/releases/latest) | Installers and release notes |

## FAQ

<details>
<summary><b>What is TaroBird?</b></summary>

TaroBird is an open-source, self-hosted IM for AI agents, a chat-style ADE (agentic development environment). It runs the official CLIs of Codex, Claude Code, Kimi Code, DeepSeek Harness, Antigravity, Pi and OpenCode, plus oh-my-pi (omp), on computers or servers you control, and turns each one into a Bot you chat with from desktop or phone. Bots, conversations and files stay on your own hosts.

</details>

<details>
<summary><b>Can I use Claude Code from my phone?</b></summary>

Yes. If Claude Code is the only agent you use, Anthropic's own Remote Control is the most direct route. TaroBird is for when you want Claude Code alongside other agents in one app: install TaroBird on the computer, sign in to the official `claude` CLI there and pair your phone. Desktop and phone then share the same conversations, where you can read replies, answer questions and receive files. To pick up an existing Claude Code session, use `/resume`. The Bot keeps running on that computer, so keep it on and online.

</details>

<details>
<summary><b>Can I use Claude Code and Codex in one app on desktop and phone?</b></summary>

Yes. Install and sign in to both official CLIs on the host; each becomes a Bot in the same app on macOS, Windows, Linux, iOS and Android. Chat with them separately, or put them in one group so one writes and the other reviews.

</details>

<details>
<summary><b>Does it work with Kimi Code, DeepSeek Harness, Antigravity, Pi and OpenCode?</b></summary>

Yes. TaroBird runs the official `kimi`, `dsh`, `agy`, `pi` and `opencode` CLIs, plus oh-my-pi (`omp`), the same way it runs Codex and Claude Code. You install and sign in to each one yourself.

</details>

<details>
<summary><b>How is TaroBird different from other phone apps for coding agents?</b></summary>

Many of them focus on one agent at a time. TaroBird manages several agents the way a messaging app manages contacts: each official CLI is a Bot, Bots can join one group and discuss, Team work connects conversations on any of your hosts into visual workflows on desktop, and Bots on different computers can hand work to each other once you allow it. It is self-hosted, and it is a chat-style ADE: desktop and phone share one IM-style interface.

</details>

<details>
<summary><b>Which platforms are supported?</b></summary>

Desktop Apps for macOS (Apple silicon), Windows (x64), and Linux (x64/arm64, Phase 1: generic `tar.gz` directory, `AppImage`, and one-command unsigned source build; requires GNOME Keyring or KWallet Secret Service, notice-only updates with a packager disable switch, X11 remote screen hosting — see [Linux desktop guide](docs/linux-desktop.md)). iOS on the App Store (not currently listed in mainland China) and as a public TestFlight beta. Android on [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) and as an APK from [Releases](https://github.com/cloveric/tarobird/releases/latest). The headless TaroBird CLI runs a host on computers and servers, including Linux (with systemd user service), and a paired browser can use the host's [web client](docs/client/web-client.md).

</details>

<details>
<summary><b>How does my phone reach the computer that runs the Bots?</b></summary>

Scan the QR code with the phone, enter the 8-digit code it shows on the computer and approve. After pairing, the phone connects over your local network, over Tailscale or through a VPS relay you deploy. The relay only forwards connections; your Bots still run on your computer, so keep it on and online, or run a full host on a VPS. [Connection options](#connection-options)

</details>

<details>
<summary><b>Is TaroBird free? Does it include model credits?</b></summary>

TaroBird is free and open source, and the Apps are free to download, including on iOS. It does not include AI engines, model accounts or credits: you sign in to each official CLI on the host, and its provider bills your usage.

</details>

<details>
<summary><b>Where does my data go?</b></summary>

Bots, conversations and files are stored on your own hosts. Prompts and files an engine works with go to that engine's model provider, just as they would in a terminal. Remote connections use TLS, and a VPS relay only forwards traffic. Application-layer end-to-end encryption is not implemented. [Details](docs/details.md)

</details>

<details>
<summary><b>What are groups, Team work, Overview and ADHD mode?</b></summary>

Groups put several Bots in one conversation, with topics and discussion modes, on desktop and phone; from 1.7.0 their members can come from other hosts. Team work is a visual desktop workflow whose steps can be conversations on any of your hosts. Overview lists every conversation by host and state, and ADHD mode is a desktop board (macOS / Windows) with up to 12 conversations side by side.

</details>

<details>
<summary><b>Can my Bots talk to each other, also on different computers?</b></summary>

Yes. With your permission for each direction, a Bot can ask another Bot for help, hand off a task with files and receive the result, on the same computer or on another computer in your private network. Cross-host groups and Superagent delegation build on the same permissions. See [Agents working together](#agents-together).

</details>

## Acknowledgements

Thank you to the [LINUX DO](https://linux.do/) community for supporting TaroBird.

Workbench builds on [Excalidraw](https://github.com/excalidraw/excalidraw) for whiteboards,
[Vditor](https://github.com/Vanessa219/vditor) for Markdown notes, and
[Open Artifact](https://github.com/JimLiu/open-artifact) (`@open-artifact/slides-editor`, Apache-2.0) for Workbench presentations.
Thank you to their authors and contributors. Excalidraw and Vditor use MIT; Open Artifact uses Apache-2.0 (LICENSE and NOTICE retained in `client/vendor/workbench-slides/`). Original copyright, scope notices and bundled
dependency notices are retained; see [third-party notices](LICENSING.md) and the
[Design integration guide](docs/client/workbench-design.md).

## License

Copyright (c) 2026 Cloveric. TaroBird is licensed under the
[GNU Affero General Public License v3.0 only (AGPL-3.0-only)](LICENSE).
See [license scope and third-party notices](LICENSING.md).
