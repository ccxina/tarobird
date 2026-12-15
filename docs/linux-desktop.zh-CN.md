# Linux 桌面端与打包指南（x64 与 arm64，第一阶段）

[English](linux-desktop.md) · [日本語](linux-desktop.ja.md) · [返回首页](../README.zh-CN.md)

TaroBird 以两种方式支持 Linux：

1. **无界面主机（`tarobot` CLI）** — 无需图形界面即可在 Linux 服务器或桌面上运行，为已配对的网页版与手机 App 提供服务。详见 [主机 CLI 文档](host-cli.md)。
2. **Linux x64 与 arm64 桌面端（第一阶段）** — 提供免签名的通用 `tar.gz` 目录与 `AppImage`，可运行于主流 glibc 发行版，并支持一条命令免签名从源码构建。

我们不直接产出各发行版专属包（`.deb`、`.rpm`、AUR、Flatpak）；发行版维护者可直接封装通用 `tar.gz` 产物或使用下方命令与文件从源码构建。

## 一键从源码构建（无需签名密钥）

### 前提条件

- **Linux x86_64** 或 **Linux arm64（`aarch64`）** 构建环境。支持在目标架构上原生构建。在 x64 Linux 上交叉构建 `linux-arm64` 时，需要为 Cargo/Rust 配置 `aarch64` C 编译器与链接器，例如 `aarch64-linux-gnu-gcc`。
- **Node.js 24**（见 `.nvmrc`）与 **npm**
- **Rust 1.90+**（`cargo` / `rustc`）及标准 C 链接器（`cc`），用于构建两个 Rust 辅助 crate（`tarobot-desktop-core` 与 `tarobot-desktop-native`）。Linux 构建**不**编译 `src-tauri`，因此无需安装 GTK3 / WebKit2GTK 开发头文件。
- `PATH` 中可用的 **`appimagetool`**（或设置 `APPIMAGETOOL=/path/to/appimagetool`）用于产出 `.AppImage`。如仅需通用 `tar.gz` 目录，可传入 `--no-appimage`。
- **无需任何签名密钥。**

### 构建命令

```sh
git clone https://github.com/cloveric/tarobird.git
cd tarobird
npm ci
npm ci --prefix client

# 通用 tar.gz + AppImage（免签名）。设置 TAROBOT_GITHUB_REPOSITORY 可开启仅提示的新版本检查。
TAROBOT_GITHUB_REPOSITORY=<owner>/<repo> npm run desktop:build -- --platform linux --arch x64
```

常用打包开关：

| 选项 / 环境变量 | 作用 |
| :--- | :--- |
| `TAROBOT_GITHUB_REPOSITORY=<owner>/<repo>` | 指定应用检查更新所用的 GitHub 仓库。无内置默认值；未设置时默认关闭更新检查，设置页会说明未配置发布仓库。 |
| `--disable-update-check` 或 `TAROBIRD_DISABLE_UPDATE_CHECK=1` | 关闭应用内更新检查，交由发行版包管理器统一更新。 |
| `--no-appimage` | 仅产出通用 `tar.gz` 目录（无需 `appimagetool`）。 |
| `--package-only` | 在 `@electron/packager` 生成解包后的 Electron 目录后停止。 |
| `--out` / `--cache` / `--targetDir` | 覆盖默认的 `.desktop-build.noindex/linux-<arch>/{out,target}` 目录与共享的 `.desktop-build.noindex/cache`（路径中必须含 `.noindex`）。 |
| `npm run desktop:linux` | 按本机 Linux 架构构建（x64 或 arm64）。 |
| `npm run desktop:linux:arm64` | 等价于 `npm run desktop:build -- --platform linux --arch arm64`。推荐在 arm64 Linux 上原生构建，在 x64 上交叉构建需要 `aarch64` 链接器。 |

### 构建产物

默认输出位于 `.desktop-build.noindex/linux-<arch>/out/artifacts.noindex/`。以 x64 为例：

- `TaroBird_<version>_linux_x64.tar.gz` — 通用可移动目录（`TaroBird-<version>-linux-x64/`），包含：
  - `tarocub-client`（Electron 主程序）及 `tarobird` 软链接
  - `resources/app.asar`、`resources/native/tarobot-desktop-core`、`resources/native/tarobot-desktop-native.node`、`resources/native/update-config.json`
  - `resources/host/` — 内置独立主机，含固定校验的 Node.js `v24.24.0`（`linux-x64`）、`node-sqlite3` `6.0.1`（`napi-v6-linux-x64`）与 `node-pty`（`linux-x64`）
  - `share/applications/tarobird.desktop`（声明 `tarobird://` 与 `tarocub://` URL scheme）
  - `share/icons/hicolor/{32x32,64x64,128x128,256x256,512x512}/apps/tarobird.png`
- `TaroBird_<version>_x64.AppImage` — 便携 Type 2 AppImage（未传入 `--no-appimage` 且存在 `appimagetool` 时）
- `SHA256SUMS` 与 `linux-artifacts.json`

arm64 构建使用 `TaroBird-<version>-linux-arm64/` 目录，产出 `TaroBird_<version>_linux_arm64.tar.gz`，启用 AppImage 时还会生成 `TaroBird_<version>_arm64.AppImage`。主机运行时与原生模块均为 arm64。

## 运行依赖与最低 glibc

- **最低 glibc：**
  - 内置官方 Node.js 24（`v24.24.0`，Linux x64/arm64）要求 **glibc >= 2.28**（Debian 10+ / Ubuntu 20.04+ / RHEL 8+）。
  - 内置 Electron 45（Chromium）要求 **glibc >= 2.31**（推荐 Ubuntu 22.04+ / Debian 12+ / Fedora 38+）。
  - 在本地从源码编译时，两个 Rust 二进制会链接构建机上的 glibc（除非在更旧基线容器/sysroot 中构建）。
- **显示与共享库：** 标准 Electron/Chromium 运行库（X11 或 Wayland 合成器、GTK3、NSS、Mesa/GBM/libdrm、PulseAudio/PipeWire/ALSA、D-Bus）。
- **Secret Service 密钥环（凭据必需）：**
  - 云账号登录状态（`safeStorage`）与设备身份密钥（经 D-Bus Secret Service）需要运行并已解锁的 **GNOME Keyring** 或 **KWallet**。
  - 若 Electron 的 `safeStorage.getSelectedStorageBackend()` 退回 `basic_text`（无可用 Secret Service），TaroBird **会拒绝静默以明文保存云凭据**，并在界面明确提示。
- **系统托盘（可选）：** 支持 StatusNotifier / AppIndicator；在无托盘环境（或设置 `TAROBIRD_NO_TRAY=1`）下，关闭主窗口会走正常的未保存检查并干净退出，不会隐藏为不可达窗口。
- **Chromium 沙箱：** TaroBird 始终保持 Chromium 沙箱开启，从不自动添加 `--no-sandbox`。若系统限制非特权 user namespaces，可按英文指南配置 `chrome-sandbox`（`chown root:root && chmod 4755`）或 AppArmor `userns` 规则。

## 与 `tarobot` CLI 共用主机目录与 systemd 服务

Linux 桌面端与 `tarobot` CLI 共享**同一主机数据目录**与服务归属规则：

- **主机目录：** `$XDG_DATA_HOME/com.tarobot.client/host`（默认 `~/.local/share/com.tarobot.client/host`）
- **桌面配置与状态：** `$XDG_DATA_HOME/com.tarobot.client/`
- **后台服务：** `~/.config/systemd/user/<label>.service`（由 `tarobot service install` 管理；存在时桌面端委托给该服务，不与之冲突）
- **开机自启：** 写入 `$XDG_CONFIG_HOME/autostart/tarobird.desktop`（AppImage 运行时保留 `$APPIMAGE`）。

## Linux 引擎 CLI 发现

TaroBird 自动在以下位置发现已安装的 AI 引擎 CLI（`codex`、`claude`、`agy`、`kimi`、`dsh`、`pi`、`omp`、`opencode`）：`PATH`、`~/.local/bin`、npm/pnpm/yarn/bun/nvm/fnm/volta/asdf/mise 全局目录、各引擎常见目录（`~/.claude/{bin,local}`、`~/.kimi-code/bin`、`~/.kimi/bin`、`~/.dsh/bin`、`~/.omp/bin`、`~/.pi/agent/bin`、`~/.opencode/bin`）、`/usr/local/bin`、Linuxbrew（`$HOMEBREW_PREFIX/bin`）、`/snap/bin` 与 `/var/lib/snapd/snap/bin`。可运行 `tarobot doctor` 或打开 **设置 → 引擎程序路径** 查看结果或手动指定路径。

## 更新与发行版关闭开关

- 第一阶段 Linux 版本检测到稳定新版本时**仅提示并提供发布页链接**，不在应用内下载或替换程序。
- 发行版打包可通过 `--disable-update-check`、`TAROBIRD_DISABLE_UPDATE_CHECK=1` 或 `resources/native/update-config.json` 中 `{"linux-updates":{"mode":"disabled","disabled":true}}` 彻底关闭应用内检查。

## 第一阶段已知限制

- **远程屏幕主机：** Linux X11 会话可共享屏幕并接受经授权的远程控制，运行时需要 `libX11`、`libXtst` 和 `libXi`。Wayland 会话（含 XWayland）仍可查看和控制已授权的电脑，后续作为主机时计划仅支持查看。
- **更新方式：** 仅提示并跳转发布页，不支持应用内自替换。
- **交互式区域截图按钮：** 第一阶段仅限 macOS 与 Windows。
