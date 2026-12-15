# Linux Desktop App & Packager Guide (x64 and arm64, Phase 1)

[中文](linux-desktop.zh-CN.md) · [日本語](linux-desktop.ja.md) · [Back to README](../README.md)

TaroBird supports Linux in two ways:

1. **Headless Host (`tarobot` CLI)** — runs on Linux servers and desktops without a GUI, serving the paired web client and mobile Apps. See [Host CLI](host-cli.md).
2. **Linux x64 and arm64 Desktop App (Phase 1)** — generic unsigned `tar.gz` directory and `AppImage` builds that run on mainstream glibc distributions and can be built from source in one command with no signing keys.

Per-distro packages (`.deb`, `.rpm`, AUR, Flatpak) are not produced directly; distribution packagers can wrap the generic `tar.gz` output or build directly from source using the steps and files below.

## Build from source (one command, no signing keys)

### Prerequisites

- **Linux x86_64** or **Linux arm64 (`aarch64`)** build machine. Native builds on the target architecture are supported; cross-building `linux-arm64` from an `x64` Linux machine requires an `aarch64` C compiler and linker (for example `aarch64-linux-gnu-gcc`) configured for Cargo/Rust.
- **Node.js 24** (`.nvmrc`) and **npm**
- **Rust 1.90+** (`cargo` / `rustc`) and a standard C linker (`cc`) for the two Rust helper crates (`tarobot-desktop-core` and `tarobot-desktop-native`). Linux builds do **not** compile `src-tauri`, so GTK3 / WebKit2GTK development headers are **not** required to build.
- **`appimagetool`** on `PATH` (or `APPIMAGETOOL=/path/to/appimagetool`) to emit the `.AppImage`. Pass `--no-appimage` if you only need the generic `tar.gz` directory.
- **No signing keys** are required.

### Commands

```sh
git clone https://github.com/cloveric/tarobird.git
cd tarobird
npm ci
npm ci --prefix client

# Generic tar.gz + AppImage (unsigned). Set TAROBOT_GITHUB_REPOSITORY to the
# GitHub repository that publishes releases to turn on notice-only update checks.
TAROBOT_GITHUB_REPOSITORY=<owner>/<repo> npm run desktop:build -- --platform linux --arch x64
```

Useful flags for distribution packagers:

| Flag / env var | Effect |
| :--- | :--- |
| `TAROBOT_GITHUB_REPOSITORY=<owner>/<repo>` | The GitHub repository whose releases the App checks. There is no built-in default; without it, the build keeps update checks off and Settings says no release repository was set. |
| `--disable-update-check` or `TAROBIRD_DISABLE_UPDATE_CHECK=1` | Disables in-App release checks so the distribution package manager owns updates. |
| `--no-appimage` | Builds only the generic `tar.gz` directory (does not require `appimagetool`). |
| `--package-only` | Stops after `@electron/packager` produces the unpacked Electron directory. |
| `--out /abs/path.noindex/out` `--cache /abs/path.noindex/cache` `--targetDir /abs/path.noindex/target` | Override the default `.desktop-build.noindex/linux-<arch>/{out,target}` for output and target, and the shared `.desktop-build.noindex/cache` (each path must include a `.noindex` ancestor). |
| `npm run desktop:linux` | Builds for the native Linux architecture (x64 or arm64). |
| `npm run desktop:linux:arm64` | Shorthand equivalent to `npm run desktop:build -- --platform linux --arch arm64` (native arm64 Linux recommended; cross-building arm64 on x64 requires an `aarch64` linker). |

### Outputs

Default build outputs land under `.desktop-build.noindex/linux-<arch>/out/artifacts.noindex/`. For x64:

- `TaroBird_<version>_linux_x64.tar.gz` — generic relocatable directory (`TaroBird-<version>-linux-x64/`) containing:
  - `tarocub-client` (main Electron executable) and `tarobird` (symlink to `tarocub-client`)
  - `resources/app.asar`, `resources/native/tarobot-desktop-core`, `resources/native/tarobot-desktop-native.node`, `resources/native/update-config.json`
  - `resources/host/` — bundled standalone Host with pinned Node.js `v24.24.0` (`linux-x64`), pinned `node-sqlite3` `6.0.1` (`napi-v6-linux-x64`), and `node-pty` (`linux-x64`)
  - `share/applications/tarobird.desktop`
  - `share/icons/hicolor/{32x32,64x64,128x128,256x256,512x512}/apps/tarobird.png`
- `TaroBird_<version>_x64.AppImage` — portable Type 2 AppImage (when `appimagetool` is present and `--no-appimage` is not set)
- `SHA256SUMS` and `linux-artifacts.json`

The arm64 build uses the directory `TaroBird-<version>-linux-arm64/` and outputs `TaroBird_<version>_linux_arm64.tar.gz` and, when enabled, `TaroBird_<version>_arm64.AppImage`. It bundles arm64 builds of the Host runtime and native modules.

### Packager desktop entry & icon templates in the repository

- Desktop entry template: [`client/linux/tarobird.desktop`](../client/linux/tarobird.desktop)
  - Declares `MimeType=x-scheme-handler/tarobird;x-scheme-handler/tarocub;` for pairing and notification deep links.
- Application icons (PNG):
  - `32x32`: `client/src-tauri/icons/32x32.png`
  - `64x64`: `client/src-tauri/icons/64x64.png`
  - `128x128`: `client/src-tauri/icons/128x128.png`
  - `256x256`: `client/src-tauri/icons/128x128@2x.png`
  - `512x512`: `client/src-tauri/icons/icon.png`

## Runtime dependencies & minimum glibc

- **Minimum glibc:**
  - Bundled official Node.js 24 (`v24.24.0`, Linux x64/arm64) requires **glibc >= 2.28** (Debian 10+ / Ubuntu 20.04+ / RHEL 8+).
  - Bundled Electron 45 (Chromium) requires **glibc >= 2.31** (Ubuntu 22.04+ / Debian 12+ / Fedora 38+ recommended).
  - When compiling from source on Linux, the Rust binaries (`tarobot-desktop-core` and `tarobot-desktop-native.node`) link against the build machine's glibc unless built in an older baseline sysroot/container.
- **Display & Electron shared libraries:** standard desktop Electron/Chromium runtime libraries (X11 or Wayland compositor, GTK3, NSS, Mesa/GBM/libdrm, PulseAudio/PipeWire/ALSA, D-Bus).
- **Secret Service keyring (required for secrets):**
  - Cloud account sessions (`safeStorage`) and device identity keys (`com.tarobot.client.device` via `keyring`/D-Bus Secret Service) require a running and unlocked **GNOME Keyring** or **KWallet** Secret Service backend.
  - If Electron's `safeStorage.getSelectedStorageBackend()` falls back to `basic_text` (no Secret Service available), TaroBird **refuses to silently save cloud credentials in plain text** and displays a clear warning explaining the Secret Service requirement.
- **System tray (optional):**
  - Uses StatusNotifier / AppIndicator when available (KDE Plasma, XFCE, GNOME with AppIndicator extension).
  - When no tray is available (or `TAROBIRD_NO_TRAY=1` is set), closing the main window quits cleanly through the normal unsaved-work check instead of hiding an unreachable window.

## Chromium sandbox

TaroBird keeps Chromium's sandbox on and never adds `--no-sandbox` by itself.

- Chromium first uses unprivileged user namespaces. Some systems block them: Ubuntu 23.10+ restricts them with AppArmor, and some distributions turn them off (`kernel.unprivileged_userns_clone=0`).
- **tar.gz:** when user namespaces are blocked, Chromium falls back to the setuid helper `chrome-sandbox` in the unpacked directory. Unpacking as a normal user cannot keep the owner and mode it needs, so set them once after unpacking (and again after replacing the directory with a new version):

  ```sh
  cd TaroBird-<version>-linux-x64
  sudo chown root:root chrome-sandbox
  sudo chmod 4755 chrome-sandbox
  ```

  Without this, Electron stops at startup with "The SUID sandbox helper binary was found, but is not configured correctly". Distribution packages should install `chrome-sandbox` as `root:root` with mode `4755`, or ship an AppArmor profile that allows `userns`.
- **AppImage:** an AppImage is mounted without setuid support, so it can only use user namespaces. When they are blocked, the AppImage explains this at startup (terminal, and a dialog via `zenity`/`kdialog`/`notify-send` when available) and exits instead of crashing. Allow user namespaces for TaroBird (for example an AppArmor profile for the AppImage path with `userns,`), or use the tar.gz build with the helper set up as above.

## Shared Host data directory & systemd user service

The Linux desktop App and the `tarobot` CLI share the **exact same Host directory** and service ownership rules:

- **Host directory:** `$XDG_DATA_HOME/com.tarobot.client/host` (default `~/.local/share/com.tarobot.client/host`)
- **Desktop App profile & state:** `$XDG_DATA_HOME/com.tarobot.client/`
- **Background service:** `~/.config/systemd/user/<label>.service` (managed by `tarobot service install`)
- When the systemd user unit is configured, the desktop App delegates lifecycle checks and start/stop commands to it instead of spawning a competing detached Host process.
- **Autostart (login item):** writes `$XDG_CONFIG_HOME/autostart/tarobird.desktop` (default `~/.config/autostart/tarobird.desktop`), preserving `$APPIMAGE` when launched from an AppImage.

## Updates & disabling update checks for distro packages

- In Phase 1, Linux builds **only notify** when a newer stable GitHub release exists and provide a button to open the release page in your browser. They **never** download binaries or self-replace in-App.
- Release checks are on only when the build sets `TAROBOT_GITHUB_REPOSITORY=<owner>/<repo>`. A build without it sends no update request, and Settings → App updates says the build has no release repository.
- Distro packages can disable in-App update checks completely (zero network requests) in any of three ways:
  1. **Build time:** pass `--disable-update-check` or set `TAROBIRD_DISABLE_UPDATE_CHECK=1` when building.
  2. **Packaged config:** set `resources/native/update-config.json` to `{"linux-updates":{"mode":"disabled","disabled":true}}`.
  3. **Runtime environment:** launch with `TAROBIRD_DISABLE_UPDATE_CHECK=1` (also accepts `TAROBOT_DISABLE_UPDATE_CHECK=1`).

## Engine CLI discovery on Linux

TaroBird automatically discovers installed AI engine CLIs (`codex`, `claude`, `agy`, `kimi`, `dsh`, `pi`, `omp`, `opencode`) across `PATH`, `~/.local/bin`, npm/pnpm/yarn/bun/nvm/fnm/volta/asdf/mise global directories, engine-specific install folders (`~/.claude/{bin,local}`, `~/.kimi-code/bin`, `~/.kimi/bin`, `~/.dsh/bin`, `~/.omp/bin`, `~/.pi/agent/bin`, `~/.opencode/bin`), `/usr/local/bin`, Linuxbrew (`$HOMEBREW_PREFIX/bin`), `/snap/bin`, and `/var/lib/snapd/snap/bin`. Run `tarobot doctor` or open **Settings → Engine executable paths** to inspect detected paths or set a custom path.

## Known Phase 1 limits

- **Remote screen hosting:** Linux X11 sessions can share their screen and accept authorized remote control. The X11 backend needs `libX11`, `libXtst` and `libXi` at runtime. Wayland sessions (including XWayland) can still view and control authorized computers. Hosting on Wayland is planned as view-only.
- **Updates:** Notice-only with release link; no in-App self-replace or AppImage delta self-update in Phase 1.
- **Interactive region screenshot button:** macOS and Windows only in Phase 1.
