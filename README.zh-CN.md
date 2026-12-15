<p align="center">
  <img src="assets/tarobot-cover-zh.png" width="100%" alt="TaroBird — 和你的 AI 搭档，随时接着聊。">
</p>

<h3 align="center">开源 ADE + IM：像聊天一样指挥电脑上的 AI 智能体。<br>开发者顺手，普通人也会用；桌面与手机，延续同一段对话。</h3>

<p align="center">
  Codex · Claude Code · Kimi Code · DeepSeek Harness · Antigravity · Pi · oh-my-pi (omp) · OpenCode
</p>

<p align="center">
  <a href="https://github.com/cloveric/tarobird/releases/latest"><b>下载</b></a> &nbsp;·&nbsp;
  <a href="https://apps.apple.com/app/tarobird/id6828071641"><b>iOS App Store 正式版</b></a> &nbsp;·&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.tarobot.client"><b>Android · Google Play</b></a> &nbsp;·&nbsp;
  <a href="https://testflight.apple.com/join/ByFWEfFW"><b>iOS TestFlight 公测</b></a> &nbsp;·&nbsp;
  <a href="docs/client/web-client.zh-CN.md"><b>浏览器网页版</b></a> &nbsp;·&nbsp;
  <a href="#快速开始"><b>快速开始</b></a> &nbsp;·&nbsp;
  <a href="#whats-new">最近更新</a> &nbsp;·&nbsp;
  <a href="#联机方式">联机方式</a> &nbsp;·&nbsp;
  <a href="docs/details.zh-CN.md">详细说明</a> &nbsp;·&nbsp;
  <a href="#常见问题">常见问题</a> &nbsp;·&nbsp;
  <a href="docs/README.md">文档</a> &nbsp;·&nbsp;
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a>
</p>

https://github.com/user-attachments/assets/6cd6e2a9-92c9-47e5-96f1-8b0a02df69a7

<p align="center"><sub>57 秒产品演示 · <a href="https://www.youtube.com/watch?v=R0WvfGiIFiw">YouTube</a> · <a href="assets/product/demo-zh.gif">原版动图</a></sub></p>

TaroBird 是像聊天软件（IM）一样的开源、自托管 ADE（Agentic Development Environment，智能体开发环境），支持 Codex、Claude Code、DeepSeek 等终端智能体，零门槛上手。电脑上的任务，手机随时接得上：不在电脑前，也能派任务、看进度、收结果。Bot、对话与文件始终保存在你自己的主机上。

<table>
  <tr>
    <td width="33%" valign="top"><b>原生引擎</b><br>直接运行官方 CLI，沿用各引擎原生的智能体能力。</td>
    <td width="33%" valign="top"><b>桌面与手机</b><br>macOS、Windows、Linux 与手机共享同一批 Bot 和对话，随时接续处理。</td>
    <td width="33%" valign="top"><b>多主机网络</b><br>每台电脑携带自己的 Bot 加入私有网络，统一调度。</td>
  </tr>
  <tr>
    <td valign="top"><b>Agent 之间互相沟通</b><br>Bot 之间可以互发消息、托付任务、回传结果，同一台电脑或跨电脑都行。</td>
    <td valign="top"><b>群组与多 Bot 协作</b><br>多 Bot 同群、按话题讨论，群成员可来自不同主机，也可用 Team work 把各主机上的对话连成可视化工作流。</td>
    <td valign="top"><b>全览与 ADHD</b><br>按主机和状态看全部对话，或让最多 12 个对话同屏并行。</td>
  </tr>
</table>

<h3 align="center">桌面端</h3>
<p align="center">macOS · Windows · Linux（x64/arm64，第一阶段）<br>按 Bot 或按对话整理工作，展开执行过程、查看回复与文件。</p>

<p align="center">
  <a href="assets/product/desktop-zh.png"><img src="assets/product/workspace-zh.png" width="100%" alt="桌面端：黑白与浅暖灰配色的 TaroBird 桌面界面，包含七个 Bot、文件附件和表格回复"></a>
</p>

<h3 align="center">手机端</h3>
<p align="center">在电脑上开始，在手机上继续。<br>随时查看回复、回答提问、接收文件，延续同一段对话。</p>

<p align="center">
  <a href="assets/product/phone-pair-zh.png"><img src="assets/product/phone-pair-zh.png" width="100%" alt="手机端：并排展示消息列表与聊天界面，保留完整手机边框和原始比例"></a>
</p>
<p align="center"><sub><a href="assets/product/mobile-zh.png">消息列表原图</a> · <a href="assets/product/mobile-chat-zh.png">聊天界面原图</a></sub></p>

<a id="bot-network"></a><a id="agents-together"></a>
<h2 align="center">Agent 协作 · 同一台电脑，或跨多台电脑</h2>
<p align="center">Bot 不只是陪你聊天。它们可以互相求助、把工作交出去、再把结果带回来，<br>无论是在同一台电脑上，还是分布在你私有网络里的不同电脑上。</p>

<p align="center">
  <a href="assets/product/agent-network-zh.png"><img src="assets/product/agent-network-zh.png" width="100%" alt="Bot 如何协作：同一台电脑上，Bot 之间互发消息、同在一个群组、跑 Team work 工作流、接幕僚长的工单；跨电脑时，获授权的 Bot 之间传递任务、文件与结果，加入跨主机群组，接收幕僚长委派的工作，也能被串进跨主机的 Team work 工作流"></a>
</p>
<p align="center"><sub>消息路径示意图，不是实际运行 · 两个 Bot 之间的每个方向都需要你授权</sub></p>

<a id="teamwork-workspace"></a><a id="agent-bus-workspace"></a>
<h3 align="center">Team work · 跨主机可视化多会话工作流</h3>
<p align="center">从侧栏打开 Flow · TW，把任意已连接主机上的对话或 Bot 拖进画布，再把各步骤连起来。<br>给工作流写好总任务目标即可运行；保存后可以换一份新简报再次运行。</p>

<p align="center">
  <a href="assets/product/teamwork-zh.png"><img src="assets/product/teamwork-demo-zh.gif" width="100%" alt="Team work 演示：从侧栏的 Flow · TW 进入 Team work；已保存的「产品简报」工作流用交接连线和审阅回环连起两台主机上的四个对话；从「历史目标」里选出总目标后开始执行，卡片依次从运行中变为已完成"></a>
</p>
<p align="center"><sub>桌面端 · macOS / Windows · 真实界面与演示数据；Bot 回复为预设脚本，未运行模型 · <a href="assets/product/teamwork-zh.png">查看原图</a> · <a href="docs/teamwork-design.md">Team work 设计文档</a></sub></p>

- **任意主机的对话或 Bot。** 已有对话保留原来的上下文；拖入的 Bot 会在工作流运行时，在它所在的主机上建一个专属对话。
- **让 Bot 帮你搭。** 可以让 Bot 帮你搭建或调整工作流：它只改画布上的节点和连线，不会开始执行。
- **长任务也能接力。** 对话还在工作或排队时，步骤会一直等；生成视频、文件这类任务会把附件交给下一步，中途可以打开原对话看进度。
- **先等你回答，再交接。** 步骤因提问或确认而暂停时，可以在卡片上直接选，也可以直接回一句话；下一步会等你回答后再开始，确认过的附件会和最终答案一起保留。
- **改流程更顺手。** 点卡片可以原地替换 Bot 或对话，过去的总体目标可以从目标菜单里复用，让 Bot 帮你改流程时用的是可调大小的对话面板。

<details>
<summary><b>Team work 更多细节：连线关系、排布、跨主机授权、提问策略</b></summary>

- **点击连线在线上安排任务。** 支持顶部总任务输入 + 点击任意连线编辑交接指令与关系（串联交接、并行分发、多路汇聚、有界审查回路），支持按次触发任务流（默认）与常驻监听流。
- **排布与动态连线。** 卡片可自由拖动、带磁吸对齐，也可一键切换横向流、竖向流、环形围坐或自由微整。步骤运行时连线会流动，并区分运行中、已完成、未授权、失败和断开连接等状态。
- **跨主机授权就地完成。** 缺少的 `源 Host/Bot → 目标 Host/Bot` 方向会标在对应连线上，在 Team work 里勾选即可放行；所有方向都已允许时，权限栏显示为绿色。
- **工作流内自主回答 `AskUserQuestion`。** 默认策略会自动回答受支持的提问卡，并保留假设供事后查阅。需要人工回答时，可选暂停策略。[Team work 设计文档](docs/teamwork-design.md)

</details>

<h3 align="center">同一台电脑</h3>

<p align="center">
  <a href="assets/product/agent-local-demo-zh.gif"><img src="assets/product/agent-local-demo-zh.gif" width="100%" alt="同机演示：统筹 Bot 请同一台电脑上的审阅 Bot 检查草稿；会话工作区的「Bot 通信」标签里能看到托付的内容、送达状态和对方的回复"></a>
</p>
<p align="center"><sub>真实界面、演示数据；回复内容为示例，未运行模型</sub></p>

- **请另一个 Bot 帮忙。** 直接对 Bot 说“请审阅 Bot 检查一下这份草稿”。请求和回复都以消息往来，发起的 Bot 拿到结果后继续工作。
- **一键让本机 Bot 互通。** 授权按方向生效。会话工作区的 **Bot 通信** 标签可以一键开通本机所有 Bot 相互通信；需要收回某个方向时，在 **设置 → Bot 消息授权** 里撤销。
- **每次往来都看得到。** 同一个标签列出每个 Bot 托付了什么、对方回了什么、谁来找这边帮忙，以及每条消息的送达状态，没有暗箱操作。
- **还有更多协作方式。** 把几个 Bot 拉进[群组](#group-chats)，用 [Team work](#teamwork-workspace) 把任意主机上的对话连成可视化流程，或把目标交给[幕僚长](#chancellor)，由它拆成工单分给其他 Bot。

<h3 align="center">跨多台电脑</h3>

<p align="center">
  <a href="assets/product/agent-cross-host-demo-zh.gif"><img src="assets/product/agent-cross-host-demo-zh.gif" width="100%" alt="跨主机演示：一个群组里有来自两台电脑的 Bot；问题同时发到两台主机，回复分别从两台主机回来，并标出来自哪台主机"></a>
</p>
<p align="center"><sub>真实界面，两台临时主机、演示数据；回复内容为示例，未运行模型</sub></p>

> “让 Windows 上的 Bot 编译并测试这处改动，让服务器上的 Bot 分析数据，把它们的报告和文件带回这里。”

- **一个 Bot 统筹多台机器。** 在同一个任务里告诉 Bot 哪部分交给哪台主机。它汇总各方回复、整合结果；每个接收方 Bot 在自己的主机上，用自己的引擎和权限执行。
- **跨主机群组。** 从 1.7.0 起，群组可以加入其他主机上的 Bot。主机之间的问题和回复都经过签名；某台主机离线时会明确提示，不会悄悄丢消息，迟到的回复也会照常落进群里。
- **幕僚长跨机委派。** 从 1.7.0 起，幕僚长可以把工单交给已授权的主机执行，需要接收方主机的拥有者同意。
- **先组网，再按方向授权。** 在 **设置 → 网络与连接 → 我的网络** 中把另一台电脑接进来。组网不等于允许通信：由接收方主机的拥有者在 **Bot 消息授权** 的 **跨主机** 标签中按方向允许或撤销。交出去的文件会复制到接收方主机，工作区不会合并。

<details>
<summary><b>跨主机授权设置</b></summary>

<p align="center">
  <a href="assets/product/bot-permissions-zh.png"><img src="assets/product/bot-permissions-zh.png" width="85%" alt="真实跨主机授权设置：工作室 Mac 的统筹助手获准联系构建 PC 的构建与测试 Bot；接收方拥有者可以撤销这项授权"></a>
</p>
<p align="center"><sub>隔离主机上的真实设置与签名授权，使用虚构演示数据，未运行模型 · 也可通过 <a href="docs/details.zh-CN.md#bot-给-bot-派任务支持跨主机">CLI 授权</a></sub></p>

Team work 工作流可以用到私有网络内每台已连接主机上的对话；缺少的通信方向可以直接在画布上勾选放行。[Team work 设计文档](docs/teamwork-design.md) · [授权与恢复](docs/client/cross-host-message-permissions.md) · [组网设置](docs/details.zh-CN.md#私有网络) · [命令与投递规则](docs/details.zh-CN.md#bot-给-bot-派任务支持跨主机)

</details>

## 快速开始

<table>
  <tr>
    <td width="33%" valign="top"><b>01 · 安装主机</b><br>在电脑上安装 TaroBird，设为主机并创建 Bot。</td>
    <td width="33%" valign="top"><b>02 · 配对手机</b><br>手机扫描二维码，在电脑上确认 8 位配对码。</td>
    <td width="33%" valign="top"><b>03 · 外出访问</b><br>通过 Tailscale 或 VPS 中转，随时随地连接。</td>
  </tr>
</table>

### 01 · 安装主机

1. 安装桌面版。macOS 将 **TaroBird.app**拖入「应用程序」（已通过 Apple 公证）。Windows 运行安装程序；安装包暂未进行代码签名，若出现 SmartScreen 提示，请点击「更多信息 → 仍要运行」。Linux（x64/arm64，第一阶段）可解压通用 `tar.gz` 目录、运行 `AppImage`，或一条命令从源码构建（见 [Linux 桌面端与打包指南](docs/linux-desktop.zh-CN.md)）。已安装的 Mac 用户优先在 **设置 → 通用 → 应用更新** 中原地升级，保留现有安装位置；不要同时保留 TaroBot.app 与 TaroBird.app。手动升级请按[更名过渡说明](docs/client/artifact-branding-2026-11-05.md#upgrading-an-existing-mac)操作。
2. 首次启动时选择 **将这台电脑设为主机**，并为电脑命名。
3. 新建 Bot，选择本机已安装的引擎。

### 02 · 配对手机

1. 在手机上安装 TaroBird。**iOS**：从 [App Store 下载正式版](https://apps.apple.com/app/tarobird/id6828071641)，或先安装 Apple 的 TestFlight App，再[加入公开测试](https://testflight.apple.com/join/ByFWEfFW)。App Store 可用性因国家或地区而异，目前中国大陆商店暂未上架。**Android**：从 [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) 安装，或从 [Releases](https://github.com/cloveric/tarobird/releases/latest) 下载 APK。
2. 在电脑上打开 **设置 → 网络与连接 → 添加设备**，选择[联机方式](#联机方式)并生成二维码。首次生成时主机会短暂重启，建议待当前任务完成后操作。
3. 在手机上打开 TaroBird，点击 **扫描连接二维码**；也可以选择 **导入二维码图片** 或 **粘贴连接信息**。
4. 手机将显示 **8 位配对码**（5 分钟内有效）。在电脑上输入该配对码并点击 **确认配对**，手机即自动进入聊天。

### 03 · 外出访问

<a id="联机方式"></a>

| 方式 | 适用场景 | 准备工作 |
| :--- | :--- | :--- |
| **局域网直连（LAN）** | 手机与电脑连接同一 Wi-Fi，或位于可互通的局域网 | 无需额外网络服务；两台设备需能互相访问 |
| **Tailscale 异地连接** | 外出使用，且两端均可安装 Tailscale | 电脑与手机加入同一 Tailscale 网络，无需自建 VPS |
| **VPS 中转** | 外出使用，手机无需安装 VPN | 一台云服务器（多台电脑可共用），推荐交由 AI 部署 |
| **自建 Cloudflare Tunnel** | 已在用 Cloudflare，不想自备服务器 | 电脑上运行 `cloudflared`，并有 Cloudflare 账号；TLS 在 Cloudflare 边缘终止。[设置与信任模型](docs/client/cloudflare-tunnel-diy.md) |

采用上述任一种方式，Bot 都运行在你的电脑上，聊天记录、文件与登录信息也保存在电脑上，因此电脑需保持开机联网。**这里的 VPS 只做中转，不运行 Bot。** 如需在电脑关机后继续运行 Bot，请参阅[在 VPS 上运行完整主机](docs/client/host-deployment.md)。

> [!TIP]
> **可以让你自己的 Agent 帮忙配置 VPS 中转。** 将[可直接复制的部署说明](docs/client/remote-access.md#方式一让有终端和-ssh-能力的-agent-配置)交给 Codex、Claude Code 等 Agent，让它按项目文档完成部署与连通验证。Agent 需要运行主机上的终端权限，以及你授权的 VPS SSH 访问权限。

<details>
<summary><b>联机方式详解：示意图、Tailscale、VPS 中转、多线路、多台电脑</b></summary>

**联机方式对比**

每一行是一种连接方案，右侧都是**同一台运行 Bot 的电脑**。

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 20, "rankSpacing": 24, "padding": 12, "subGraphTitleMargin": {"top": 8, "bottom": 14}}}}%%
flowchart TB
  subgraph lan["01 · 局域网"]
    direction LR
    phone1("手机") <-->|"同一局域网"| host1("电脑<br/>运行 Bot")
  end
  subgraph tailscale["02 · Tailscale · 异地连接"]
    direction LR
    phone2("手机<br/>Tailscale") <-->|"同一私有网络"| host2("电脑<br/>Tailscale")
  end
  subgraph relay["03 · VPS 中转 · 异地连接"]
    direction LR
    phone3("手机") <--> vps("VPS<br/>只做中转") <--> host3("电脑<br/>运行 Bot")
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

同一主机保存多条中转线路时，TaroBird 首批可并行探测两条中转及本地线路。当前线路掉线后，App 会换到可用线路，重新验证原主机并恢复连接。当前连接正常时，App 会等到备选线路持续更快且连接空闲再切换。[多线路选择与恢复](docs/client/multipath-selection-2026-10-21.md)

**TaroBird Cloud 预览**支持用 Apple 或 Google 登录，在手机和电脑上共享会员。桌面端查看会员状态。订阅与恢复购买分别在 iOS 的 App Store 和支持 Google Play 的 Android 版本中办理。iPhone 和 Android 登录同一个 TaroBird 账号即可共用一份订阅，续费在原购买商店管理。Cloud 在手机付款页面打开前记录购买保护期，上一笔付款待核对时会拦截新购买。预览需要配置云服务并通过商店沙盒验证。[账号与商店架构](docs/client/cloud-membership.md)

在 Linux 上，[自建中转安装器](docs/client/relay-deployment.md)与[托管中转 systemd 单元](docs/client/managed-relay.md#linux-vps-installation)使用独立服务账号，节点密钥与程序版本分开存放。

**方式一 · Tailscale**

1. 在电脑和手机上安装 [Tailscale](https://tailscale.com/download)，登录并加入同一个 Tailscale 网络。
2. 在电脑上打开 **设置 → 网络与连接 → 添加设备**，选择 **Tailscale 异地连接**，点击 **生成 Tailscale 二维码**。TaroBird 会自动检测本机的 Tailscale 地址。
3. 按[配对手机](#02--配对手机)的步骤扫码并确认配对码。已配对的手机可在 **我的 → 连接状态与线路** 中点击 **扫描二维码更新连接**，直接添加 Tailscale 线路，无需重新配对。

两端需保持 Tailscale 在线，且 Tailscale 的访问规则需允许手机访问电脑。

**方式二 · VPS 中转（推荐交由 AI 部署）**

1. 在电脑上打开具备终端与 SSH 能力的 AI 智能体（如 Codex、Claude Code），将[部署说明](docs/client/remote-access.md#方式一让有终端和-ssh-能力的-agent-配置)完整复制给它，并提供 VPS 的 SSH 别名与私钥**路径**（请勿粘贴私钥内容）。它将完成中转部署、证书签发与自动续期，并实际验证连通性，最终返回一个 HTTPS 地址。如需手动部署，请参阅[手动部署教程](docs/client/vps-relay-manual.zh-CN.md)。
2. 在电脑上打开 **设置 → 网络与连接 → 连接状态与线路**，在「本机 VPS 中转」下点击 **添加 VPS 中转**，填入该地址后点击 **验证并保存中转**。
3. 已配对的手机若未自动获得新线路，可在 **我的 → 连接状态与线路 → 编辑线路 → 添加 VPS 中转地址** 中填入同一地址并 **保存线路**。新手机可直接扫描电脑上的二维码，连接方式选择 **VPS 中转**。
4. 关闭手机 Wi-Fi，使用蜂窝网络确认可以连接。

**多台电脑共用一台 VPS**：所有电脑共用一个中转程序和一个隧道端口，每台电脑只需再占一个手机入口端口。给下一台电脑部署时，告诉 Agent 这台 VPS 上已有中转，让它把新电脑加进去；原有电脑的地址和配置不变。[步骤](docs/client/vps-relay-manual.zh-CN.md#8-给已有中转再加一台电脑)

**添加更多电脑**

在新电脑上安装 TaroBird，选择 **连接已有主机**，扫描或粘贴已配对设备「添加设备」中的连接信息。随后在任意一台已配对的手机或电脑上打开 **设备与网络 → 输入配对码确认**，输入新电脑显示的 8 位配对码即可，无需回到主机旁操作。若新电脑也将运行自己的 Bot，连接后按提示确认加入网络。[私有网络说明](docs/client/private-network.md)

不需要桌面窗口的主机，可改用 [TaroBird CLI](#无界面主机tarobird-cli) 运行。macOS 首次启动时可能请求访问钥匙串，请选择 **始终允许**（[原因说明](docs/client/macos-keychain-prompts.md)）。

</details>

## 支持的引擎

<p align="center"><img src="assets/product/engines.png" width="100%" alt="支持的引擎：Codex（codex）、Claude Code（claude）、Kimi Code（kimi）、DeepSeek Harness（dsh）、Antigravity（agy）、Pi（pi）、oh-my-pi（omp）、OpenCode（opencode）"></p>

**基于官方原生 CLI 构建。** TaroBird 不重新实现智能体，而是直接调用 Codex、Claude Code、Kimi Code、DeepSeek Harness、Antigravity、Pi、oh-my-pi（omp）与 OpenCode 的官方命令行工具。Harness 是模型背后的执行系统，涵盖智能体循环、工具调用、上下文与会话管理；由模型厂商亲自打磨的 harness，最能发挥模型的能力。TaroBird 在此之上提供桌面与手机入口、多 Bot 协作与统一的对话界面。

**随上游演进持续增强。** 主机上的 CLI 升级后，其在执行、上下文处理与稳定性方面的改进会直接惠及 TaroBird 中的 Bot。具体能力取决于所安装的 CLI、账号与适配器，新增接口可能需要 TaroBird 进一步适配。[引擎能力对照](docs/client/capability-map.md)

在运行 Bot 的电脑上安装并登录任意一种引擎即可开始使用；TaroBird 不附带 AI 引擎、模型账号或额度。各引擎的适配差异见[引擎对照](docs/details.zh-CN.md#引擎对照)。

<details>
<summary><b>Pi、OpenCode、oh-my-pi 的接入说明</b></summary>

**1.6.0 起支持 Pi：** [Pi 原生接入](docs/client/pi-engine.md)，按提供商选择模型，并支持原生对话控制。Pi 仅作为普通 Bot，不加入幕僚长及其派工引擎。

**1.10.0 起支持 OpenCode：** TaroBird 以独立引擎运行 `opencode acp`。模型按 `provider/model` 选择；OpenCode 没有统一的账号额度接口，TaroBird 统计每个会话的 token 用量和费用。幕僚长可以把工单派给 OpenCode。

**oh-my-pi（`omp`）原生接入：** [oh-my-pi 引擎接入说明](docs/client/omp-engine.md)，作为独立引擎接入 `omp --mode rpc-ui` 协议（支持 v2 协议协商、`prompt_result` + `session_settled` 轮次边界、三队列 `steer` / `follow_up` / `aside` 及原生子代理任务面板），与 Pi 并存且互不混淆。

</details>

<a id="引擎"></a>

> [!IMPORTANT]
> 多数引擎默认使用完全访问权限，可在 Bot 的「权限与批准」中调整。模型、effort 与权限的完整说明见[引擎与权限](docs/details.zh-CN.md#引擎与权限)。

<a id="more-features"></a>
## 更多功能

<table>
  <tr>
    <td width="50%" valign="top"><a href="#overview"><b>全览</b></a><br>每个对话一个头像，按主机和工作状态分组。<br><a href="assets/product/overview-zh.png"><img src="assets/product/overview-demo-zh.gif" width="100%" alt="全览演示"></a></td>
    <td width="50%" valign="top"><a href="#adhd-workspace"><b>ADHD</b></a><br>最多 12 个对话同屏并行，各自独立推进。<br><a href="assets/product/adhd-zh.png"><img src="assets/product/adhd-demo-zh.gif" width="100%" alt="ADHD 演示"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#group-chats"><b>群组与话题</b></a><br>多个 Bot 一个群，按话题讨论，成员可来自不同主机。<br><a href="assets/product/feature-groups-zh.png"><img src="assets/product/feature-groups-zh.png" width="100%" alt="群组与话题"></a></td>
    <td width="50%" valign="top"><a href="#chancellor"><b>幕僚长</b></a><br>交代一个目标，它拆成工单派给各引擎，再向你汇报。<br><a href="assets/product/chancellor-zh.png"><img src="assets/product/chancellor-demo-zh.gif" width="100%" alt="幕僚长演示"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#workbench-browser"><b>工作台</b></a><br>在对话旁打开网页、白板、笔记和演示文稿。<br><a href="assets/product/workbench-browser-zh.png"><img src="assets/product/browser-demo-zh.gif" width="100%" alt="工作台浏览器演示"></a></td>
    <td width="50%" valign="top"><a href="#plugins"><b>插件</b></a><br>从插件市场一键安装，每个插件在自己的沙箱里运行。<br><a href="assets/product/plugins-zh.png"><img src="assets/product/plugins-demo-zh.gif" width="100%" alt="插件演示"></a></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><a href="#remote-screen"><b>远程看屏</b></a><br>桌面或手机查看已授权的 Mac，桌面端可接管操作。<br><a href="assets/product/remote-screen-zh.png"><img src="assets/product/screen-demo-zh.gif" width="100%" alt="远程看屏演示"></a></td>
    <td width="50%" valign="top"><a href="#workspace-rail"><b>会话工作区</b></a><br>看清 Bot 的环境、任务、额度和改动的文件。<br><a href="assets/product/workspace-rail-zh.png"><img src="assets/product/workspace-rail-zh.png" width="100%" alt="会话工作区"></a></td>
  </tr>
</table>

<a id="overview"></a>
<details>
<summary><b>全览</b></summary>

<p align="center">把列表切到「全览」，每个对话都是一个头像，按主机分组，再分成工作中、已完成 · 未读和待机中。<br>Bot 开始或结束工作时，头像会换到对应的组。每组都能收起，也能把全览展开到主区。</p>

<p align="center"><sub>桌面端 · 真实界面、演示数据 · 点头像即在对应主机上打开那段对话</sub></p>

</details>

<a id="adhd-workspace"></a>
<details>
<summary><b>ADHD · 多对话并行面板</b></summary>

<p align="center">多条 Bot 对话同屏展开，各自独立推进。<br>在「按 Bot / 按对话」旁切换到 ADHD，勾选对话即可加入面板。</p>

<p align="center"><sub>桌面端专属 · macOS / Windows · 真实界面录制，使用演示数据 · <a href="assets/product/adhd-zh.png">查看原图</a></sub></p>

- **并行推进。** 跨主机选取最多 12 个对话，每个面板独立保留消息、草稿与输入框；移除面板不会关闭对话，也不会中断正在执行的任务。
- **灵活布局。** 支持自动排布或每行 2–6 列，可调整侧栏、重排面板或放大单个面板；ADHD 字号可在 11–16 px 间单独设置。
- **操作就近。** 提问、回复与文件都在各自对话中处理，面板组合保存在当前设备。

</details>

<a id="group-chats"></a>
<details>
<summary><b>群组与话题</b></summary>

<p align="center">把研究、写作和审阅的 Bot 放进一个群，一起讨论同一个问题。<br>桌面和手机都可进入群组，按项目或问题划分话题，继续交流。</p>

<p align="center"><sub>真实界面、演示数据；回复内容为示例，未运行模型 · 从 1.7.0 起，群成员可以来自其他主机 · <a href="assets/product/feature-group-modes-zh.png">讨论方式设置</a> · <a href="docs/client/group-discussion-2026-10-20.md">群组说明</a></sub></p>

- **指定谁回复。** 普通群聊中选择或 @ 想让它回答的 Bot；切换为并行回复，让全员分别给出自己的答案。
- **按话题整理。** 在群内为不同项目或问题新建话题，沿用群组成员，讨论记录按话题分别保留。
- **讨论方式可选。** 支持普通群聊、指定 Bot 回复（默认由一位成员回复）、并行回复、轮流讨论与独立评议。自动讨论可设置发言顺序和轮数，并可暂停、恢复或结束。

</details>

<a id="chancellor"></a>
<details>
<summary><b>幕僚长</b></summary>

<p align="center">新建 Bot 时选择「作为幕僚长」，在它的对话里交代目标。<br>它把工作拆成工单，交给引擎 CLI 执行，再向你汇报；从 1.7.0 起也能把工单委派给已授权的主机。</p>

<p align="center"><sub>截图为真实界面，使用演示数据；工单状态为示例，未运行模型 · <a href="docs/client/dispatcher-bot-2026-11-01.md">幕僚长说明</a></sub></p>

- **工单可见。** 排队、进行中、待回答与待验收的工单一目了然，可打开任一工单的执行对话。
- **节奏由你定。** 先确认分工再派出，或让它自行派出；可设置允许使用的引擎和同时进行的工单上限，随时暂停、取消或补充要求。
- **各有分工。** 幕僚长负责拆解与派发；Team work 执行你预先定义的流程；ADHD 用于同时查看多个对话。

</details>

<a id="workbench"></a><a id="workspace-rail"></a>
<details>
<summary><b>会话工作区</b></summary>

<p align="center">在任意对话旁打开会话工作区，看清这个 Bot 在用什么、在做什么。<br>三个标签：总览（等你确认、环境与上下文、任务、产物与改动）、Bot 通信和文件。</p>

<p align="center"><sub>桌面端 · 真实界面、演示数据</sub></p>

- **环境与上下文。** 主机、Bot、模型和连接状态，上下文还剩多少，以及这个账号在引擎原生接口里的额度读数。
- **任务。** 正在回复什么、什么在排队、有哪些后台小任务在跑，还有等你同意的事项。
- **文件与改动。** 文件标签里能看到每次回复改了哪些文件、增删了多少行，旁边是这段对话的文件和工作台内容。
- **按模型看额度。** 设置里每个引擎一行，显示其下 Bot 中剩得最少的额度，点一下打开对应的账号。

</details>

<a id="workbench-browser"></a><a id="workbench-whiteboard-notes"></a><a id="workbench-side"></a>
<details>
<summary><b>工作台：浏览器、白板与笔记、侧边分屏</b></summary>

<p align="center">网页浏览、白板、Markdown 笔记与演示文稿，在同一个工作台切换；更多功能可从<a href="#plugins">插件市场</a>安装。<br>每段对话保留自己的工作台，可放在侧边，也可展开到主区。</p>

<p align="center">在对话的工作台中打开网页；该对话的 Bot 可在限定范围内查看和操作页面。<br>页面工具包括查找、缩放、尺寸预览、打印为 PDF、截图与下载。</p>

<p align="center"><sub>仅限桌面 App · 截图为真实界面，使用演示数据 · <a href="docs/client/browser-page-tools-2026-10-31.md">页面工具</a></sub></p>

<p align="center">在白板上画图形、写文字、连线、放图片；用 Markdown 笔记编辑，支持预览与自动保存。<br>你和 Bot 的修改共用同一套版本与撤销。</p>

<p align="center">
  <a href="assets/product/workbench-whiteboard-zh.png"><img src="assets/product/workbench-whiteboard-framed-zh.png" width="100%" alt="白板在对话主区展开：标题与研究、创作、审阅三个相连的方框，上方有绘图工具、撤销、导出和发给 Bot"></a>
</p>
<p align="center">
  <a href="assets/product/workbench-notes-zh.png"><img src="assets/product/workbench-notes-framed-zh.png" width="100%" alt="Markdown 笔记在对话主区展开，处于编辑模式，包含标题、待办清单与决定，已保存在本机"></a>
</p>
<p align="center"><sub>截图为真实界面，使用演示数据 · 白板基于 Excalidraw · 笔记基于 Vditor · <a href="docs/client/conversation-workbench-2026-10-30.md">工作台说明</a></sub></p>

<p align="center">工作台在对话右侧打开，边聊边改。<br>可调整侧栏宽度，用「分屏」同时显示 2–4 个标签，或放大单个标签专注处理。</p>

<p align="center">
  <a href="assets/product/workbench-side-zh.png"><img src="assets/product/workbench-side-framed-zh.png" width="100%" alt="左侧为对话，右侧侧栏打开工作台"></a>
</p>
<p align="center"><sub>截图为真实界面，使用演示数据 · 每个对话保留自己的工作台 · 内容保存在本设备，可导出项目迁移或备份</sub></p>

</details>

<a id="plugins"></a>
<details>
<summary><b>插件</b></summary>

<p align="center">从侧栏、对话顶栏、工作台的 + 菜单或设置里打开插件市场，手机上在「我的」里。<br>官方插件一键安装，每个插件都在自己的沙箱里运行；刷新目录就能拿到新插件和更新，不用升级 App。</p>

<p align="center">
  <a href="assets/product/plugins-zh.png"><img src="assets/product/plugins-zh.png" width="85%" alt="刷新目录后的插件市场：探索、已安装（3）、开发者三个标签，「刷新目录」和「从文件安装」按钮，官方插件分区里每个插件都有自己的图标；已安装的计算器卡片上有「打开」和「卸载」，无限画布、速记面板和汇率换算显示版本、大小和所需能力"></a>
</p>
<p align="center"><sub>真实界面、演示数据 · 已刷新带签名的官方插件目录，截图前安装了天气、计算器和绘画板</sub></p>

<p align="center"><sub>桌面端 · 真实界面 · 从官方插件目录安装 · 天气为 Open-Meteo 实时数据</sub></p>

- **官方插件。** 内置：无限画布，basketikun 的完整画布工作台，可与对话里的 Bot 联动（桌面端）；速记面板，侧边栏记事本（桌面和手机）。官方目录（桌面端）：计算器、汇率换算、天气、词典、股票行情、绘画板、图片压缩与转换。
- **新插件和更新不用等 App。** 从 1.8 起，「刷新目录」会拉取带签名的官方目录，新插件和新版本直接出现，不用升级 App。不会自动安装或自动更新，每次安装和更新都先让你确认权限。
- **卡片更清楚。** 官方插件和第三方插件分区显示；卡片上写明版本、大小和所需能力，已安装的插件可以直接在卡片上卸载。每个官方插件都有自己的图标，插件市场、对话顶栏、侧边面板、工作台入口和手机插件面板里都能看到。
- **从文件安装。** 桌面端可以安装收到的插件文件：与官方目录 SHA-256 一致的官方发布文件，或发布方签名的预览包。[说明](docs/client/official-plugin-catalog-publishing.md#install-a-plugin-received-as-a-file)
- **校验加沙箱。** 每次安装都核对 SHA-256，官方插件带签名；每个插件隔离运行，只能用它声明的能力和网络域名，安装前由你确认。在桌面 App 里，插件可以提交自己的表单、访问你批准的域名，不会带上 Cookie 或登录凭据。
- **第三方默认关闭。** 第三方插件默认关闭，这一版也不运行未经审核的第三方插件；开发者可以在桌面端开启开发者模式，从本地文件夹加载插件。

</details>

<a id="remote-screen"></a>
<details>
<summary><b>远程看屏</b></summary>

<p align="center">在桌面 App 中打开已授权 Mac 的屏幕，或在手机上查看，默认只查看；<br>在桌面端需要操作时点击「开始控制」，点击「停止控制」或回到本地聊天即释放控制。</p>

<p align="center">
  <a href="assets/product/screen-upgrade-zh.png"><img src="assets/product/screen-upgrade-zh.png" width="100%" alt="屏幕控制升级：手机上查看 Mac 屏幕，以及包含 UDP 加速、2K 和 3K 的画质选项"></a>
</p>
<p align="center"><sub>需在目标 Mac 上授权并开启系统权限 · 图中使用真实查看器与模拟画面、模拟连接 · <a href="docs/client/remote-screen-2026-10-31.md">使用与权限说明</a></sub></p>

- **手机和 Windows 也能看。** 从 1.6.0 起，手机 App 和 Windows App 都能查看同一块屏幕，比如随时看一眼正在跑的任务。
- **更清晰、更流畅。** 从 1.7.0 起，可选的 UDP 加速（实验性）负责传输画面，支持 2K 和 3K 画质；会自动选择兼容的中继线路，UDP 不可用时回落到 TCP。

</details>

<a id="conversation-features"></a>
<details>
<summary><b>讨论、可视化与审阅</b></summary>

<p align="center">群组讨论、交互式回复、改动审阅与语音转写。</p>

<p align="center">
  <a href="assets/product/features-zh.png"><img src="assets/product/features-zh.png" width="100%" alt="TaroBird 四格功能展示：Codex、Claude、Kimi 在群内讨论；可切换日期的交付图表；带行内批注的本轮代码改动；本地、云端与按时长自动选择的语音转写设置"></a>
</p>
<p align="center"><sub>查看原图：<a href="assets/product/feature-groups-zh.png">群聊</a> · <a href="assets/product/feature-group-modes-zh.png">讨论方式</a> · <a href="assets/product/feature-visual-zh.png">交互报告</a> · <a href="assets/product/feature-changes-zh.png">本轮改动</a> · <a href="assets/product/feature-voice-zh.png">语音设置</a></sub></p>

- **交互式回复。** Bot 可在回复中直接呈现图表、时间线与筛选器，支持放大查看与历史回溯。[可视化回复](docs/client/inline-widgets-2026-10-22.md)
- **改动审阅。** 逐步查看每次回复修改的文件；在桌面端可对代码行添加批注并发回 Bot。[本轮改动](docs/client/run-diff-2026-10-20.md)
- **语音转写。** 每台主机可选择全部本地、全部云端或按时长自动切换。[语音设置](docs/client/voice-transcription-settings-2026-10-21.md)

</details>

<details>
<summary><b>更多界面：主题、分组与列表选项</b></summary>

<img src="assets/product/themes-zh.png" width="100%" alt="共享客户端的黑白主题与浅暖灰点缀色，展示浅色与深色外观">
<img src="assets/product/folders-zh.png" width="100%" alt="桌面按对话排列：项目分组与多 Bot 群组">

右键点击分组名称或桌面列表的空白处，可以按主机分组、显示未连接 Bot，或管理对话分组。

<a href="assets/product/list-options-zh.png"><img src="assets/product/list-options-zh.png" width="100%" alt="桌面列表选项菜单：按主机分组、显示未连接 Bot 与管理分组"></a>

</details>

<p align="center"><sub>截图为真实界面，使用演示数据 · <a href="assets/product/README.md">截图来源</a> · <a href="docs/client/adhd-board-2026-10-17.md">ADHD 设计与验证</a></sub></p>

<a id="whats-new"></a>
## 最近更新

- **1.10.1 中转证书提醒。** 点 × 可以关闭当前设备上的提醒。风险升高时会再次提醒，你仍然可以关闭它。展开提醒也不会挡住第一条消息。
- **Team work。** 生成视频、文件这类长任务会等它完成，再把附件交给下一步。流程可以停下来等你回答再交接，确认过的附件会和最终结果一起保留。点卡片可以原地替换 Bot，以前用过的总体目标也能直接再选。[详细](#teamwork-workspace)
- **OpenCode。** 新增 OpenCode 原生引擎：按 `provider/model` 选择已配置的模型，幕僚长也可以把工单派给它。
- **跨主机 Bot 互通。** 可以为两台选定主机上的普通 Bot 开启双向消息，之后新加的 Bot 也包括在内。消息连同附件可以转发到另一台主机的对话，并选择是否让那边的 Bot 回复。
- **远程看屏。** 短暂中断或线路切换后，操作恢复更可靠。桌面端全屏时工具栏更紧凑，支持的主机可选传输远程声音；手机也可以直接从对话里打开屏幕。
- **桌面端。** Mac 和 Windows 可在后台下载更新，重启时再安装。侧边面板可以重新打开最近的文档、预览 HTML；Windows 托盘会列出进行中的对话；在工作区可以检查已安装的 CLI，部分 CLI 支持直接更新。
- **手机与新建 Bot。** 在「消息」页点顶部主机名，即可只看这台主机的对话。新建 Bot 时可以浏览主机上的目录，并看到哪些 Bot 已在使用该目录。

更早版本的更新见 [Releases](https://github.com/cloveric/tarobird/releases)；完整功能请见[功能清单](docs/details.zh-CN.md#功能清单)。

## 无界面主机（TaroBird CLI）

在电脑或服务器上安装 TaroBird CLI（包括 Linux，支持 `systemd --user` 用户服务并与 Linux 桌面端共用 `$XDG_DATA_HOME/com.tarobot.client/host`），无需打开桌面 App 即可作为主机运行，也无需先安装原生客户端：主机直接提供完整网页版，可在终端生成一次性浏览器配对链接并批准首个浏览器，手机之后也可照常连接。

- **在主机本机的浏览器打开**：运行 `tarobot pair --browser`，在**主机本机**浏览器打开输出的 `http://127.0.0.1:<端口>/#pair=...` 链接，点击 **配对此设备** 后运行 `tarobot devices approve <8位配对码>`（注意：在笔记本上打开 `127.0.0.1` 访问的是笔记本自身，不是远程服务器）。
- **在其他设备的浏览器打开**：在主机 `config.json` 的 `"origins"` 中配置受信任 HTTPS 来源，运行 `tarobot pair --browser --url https://<your-host>[:port]`（或 `--cloudflare`），在笔记本或手机浏览器打开链接并用 `tarobot devices approve <8位配对码>` 批准。

Dot、Grok 等能够执行命令的助手，也可以通过 CLI 调用 TaroBird 中的 Bot 完成工作。[浏览器网页版指南](docs/client/web-client.zh-CN.md) · [安装与命令](docs/host-cli.md) · [详细说明](docs/details.zh-CN.md#不开桌面窗口也可以运行主机)

## Bot 隔离与共享

同一个 Bot 可以开启多个独立对话，共享人设、模型与工作区。多个 Bot 指向同一文件夹时会读写同一批文件；Bot 进程并非操作系统级沙箱。[详细说明](docs/details.zh-CN.md#bot-隔离与共享)

## 更多资源

| 文档 | 内容 |
| :--- | :--- |
| [详细说明](docs/details.zh-CN.md) | 功能清单、引擎与权限、私有网络、跨主机任务、CLI、消息队列、隔离与共享、系统架构、数据去向、升级、源码构建、开发状态、命名与兼容 |
| [文档导航](docs/README.md) | 全部设计、配置与验证文档 |
| [官网](https://cloveric.github.io/tarobird-site/zh/) | 产品演示与各平台下载 |
| [Releases](https://github.com/cloveric/tarobird/releases/latest) | 安装包下载与发布说明 |

## 常见问题

<details>
<summary><b>TaroBird 是什么？</b></summary>

TaroBird 是开源、自托管的 AI 智能体 IM，也是一个聊天式的 ADE（智能体开发环境）。它在你自己的电脑或服务器上运行 Codex、Claude Code、Kimi Code、DeepSeek Harness、Antigravity、Pi、OpenCode 的官方 CLI，以及 oh-my-pi（omp），把每个 CLI 变成一个 Bot，在桌面或手机上像聊天一样使用。Bot、对话和文件都留在你自己的主机上。

</details>

<details>
<summary><b>能在手机上用 Claude Code 吗？</b></summary>

可以。如果你只用 Claude Code，Anthropic 官方的 Remote Control 是最直接的方式。想把 Claude Code 和其他智能体放进一个 App 时，可以用 TaroBird：在电脑上安装 TaroBird，登录官方 `claude` CLI，再配对手机。之后桌面和手机共享同一批对话，可以看回复、回答提问、接收文件。要接着用已有的 Claude Code 会话，使用 `/resume`。Bot 一直运行在那台电脑上，所以电脑要保持开机联网。

</details>

<details>
<summary><b>能在一个 App 里同时用 Claude Code 和 Codex 吗？桌面和手机都能用吗？</b></summary>

可以。在主机上安装并登录这两个官方 CLI，它们会作为两个 Bot 出现在同一个 App 里，macOS、Windows、Linux、iOS、Android 都能用。可以分别聊，也可以拉进一个群，一个写、一个审。

</details>

<details>
<summary><b>支持 Kimi Code、DeepSeek Harness、Antigravity（反重力）、Pi 和 OpenCode 吗？</b></summary>

支持。TaroBird 运行官方的 `kimi`、`dsh`、`agy`、`pi`、`opencode` CLI，以及 oh-my-pi（`omp`），用法和 Codex、Claude Code 一样。各家 CLI 需要你自己安装并登录。

</details>

<details>
<summary><b>和其他在手机上用编程智能体的 App 有什么不同？</b></summary>

很多同类 App 一次只管一个智能体。TaroBird 像聊天软件管理联系人一样管理多个智能体：每个官方 CLI 是一个 Bot，多个 Bot 可以进同一个群讨论，桌面端的 Team work 可以把各主机上的对话连成可视化流程，不同电脑上的 Bot 在你授权后还能互相派活。它是自托管的聊天式 ADE，桌面和手机共用同一个 IM 式界面。

</details>

<details>
<summary><b>支持哪些平台？</b></summary>

桌面 App 有 macOS（Apple 芯片）、Windows（x64）与 Linux（x64/arm64，第一阶段：提供通用 `tar.gz` 目录、`AppImage` 及免签名一键源码构建；需要 GNOME Keyring 或 KWallet Secret Service，更新为仅提示并附带发行版关闭开关，支持 X11 远程屏幕主机，详见 [Linux 桌面端指南](docs/linux-desktop.zh-CN.md)）。iOS 可在 App Store 下载（目前中国大陆商店未上架），也有 TestFlight 公测。Android 可从 [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) 安装，也可在 [Releases](https://github.com/cloveric/tarobird/releases/latest) 提供 APK。无界面的 TaroBird CLI 可以把电脑或服务器（包括 Linux，支持 systemd 用户服务）作为主机运行，配对过的浏览器也可以使用主机自带的[网页版](docs/client/web-client.zh-CN.md)。

</details>

<details>
<summary><b>手机怎么连到运行 Bot 的电脑？</b></summary>

用手机扫描电脑上的二维码，把手机显示的 8 位配对码输入电脑并确认。配对后，手机可以通过局域网、Tailscale，或你自己部署的 VPS 中转连接。中转只转发连接，Bot 仍在你的电脑上运行，所以电脑要保持开机联网；也可以把完整主机跑在 VPS 上。[联机方式](#联机方式)

</details>

<details>
<summary><b>TaroBird 免费吗？包含模型额度吗？</b></summary>

TaroBird 免费且开源，各端 App 都可以免费下载，包括 iOS。它不包含 AI 引擎、模型账号或额度：你在主机上自行登录各家官方 CLI，用量由对应服务商计费。

</details>

<details>
<summary><b>数据会去哪里？</b></summary>

Bot、对话和文件保存在你自己的主机上。引擎处理的提示词和文件会发给该引擎的模型服务商，和在终端里使用时一样。远程连接使用 TLS，VPS 中转只转发流量。目前没有实现应用层端到端加密。[详细说明](docs/details.zh-CN.md)

</details>

<details>
<summary><b>群组、Team work、全览和 ADHD 模式是什么？</b></summary>

群组把多个 Bot 放进同一段对话，支持话题和讨论模式，桌面和手机都能进入；从 1.7.0 起，群成员可以来自其他主机。Team work 是桌面端的可视化工作流，每一步可以是任意主机上的对话。全览按主机和状态列出全部对话；ADHD 模式是桌面端（macOS / Windows）的看板，最多同时并排 12 个对话。

</details>

<details>
<summary><b>Bot 之间能互相沟通吗？在不同电脑上也行吗？</b></summary>

可以。每个方向经你授权后，Bot 可以请另一个 Bot 帮忙、把任务连同文件交出去并拿回结果，同一台电脑或私有网络里的另一台电脑都可以。跨主机群组和幕僚长委派也建立在同一套授权之上。详见 [Agent 协作](#agents-together)。

</details>

## 致谢

感谢 [LINUX DO](https://linux.do/) 社区对 TaroBird 的支持。

工作台使用 [Excalidraw](https://github.com/excalidraw/excalidraw) 提供白板、
[Vditor](https://github.com/Vanessa219/vditor) 提供 Markdown 笔记，并使用
[Open Artifact](https://github.com/JimLiu/open-artifact)（`@open-artifact/slides-editor`，Apache-2.0）作为演示文稿编辑器核心。
感谢这些项目的作者与贡献者。Excalidraw 和 Vditor 使用 MIT；Open Artifact 使用 Apache-2.0（`client/vendor/workbench-slides/` 保留完整 LICENSE 与 NOTICE）。我们保留原始版权、授权范围及依赖许可说明，
详见[第三方许可](LICENSING.md)和[设计功能说明](docs/client/workbench-design.md)。

## 许可证

Copyright (c) 2026 Cloveric。TaroBird 采用
[GNU Affero General Public License v3.0 only（AGPL-3.0-only）](LICENSE)。
详见[适用范围及第三方许可说明](LICENSING.md)。
