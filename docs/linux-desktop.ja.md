# Linux デスクトップ App とパッケージングガイド（x64 と arm64、フェーズ 1）

[English](linux-desktop.md) · [中文](linux-desktop.zh-CN.md) · [README に戻る](../README.ja.md)

TaroBird は Linux を次の 2 通りの方法でサポートしています：

1. **ヘッドレスホスト（`tarobot` CLI）** — GUI なしで Linux サーバーやデスクトップ上でホストを実行し、ペアリング済みの Web クライアントやモバイル App にサービスを提供します。詳細は [Host CLI ガイド](host-cli.md) を参照してください。
2. **Linux x64 と arm64 のデスクトップ App（フェーズ 1）** — 主要な glibc ディストリビューションで動作し、署名キー不要の 1 コマンドでソースからビルドできる汎用 `tar.gz` ディレクトリおよび `AppImage` を提供します。

ディストリビューション個別パッケージ（`.deb`、`.rpm`、AUR、Flatpak）は直接配布していません。パッケージメンテナは汎用 `tar.gz` をラップするか、以下の手順・ファイルを使ってソースからビルドできます。

## ソースからの 1 コマンドビルド（署名キー不要）

### 前提条件

- **Linux x86_64** または **Linux arm64（`aarch64`）** のビルド環境。対象アーキテクチャ上でのネイティブビルドに対応します。x64 Linux 上で `linux-arm64` をクロスビルドするには、`aarch64-linux-gnu-gcc` などの `aarch64` 用 C コンパイラとリンカを Cargo/Rust に設定する必要があります。
- **Node.js 24**（`.nvmrc`）および **npm**
- **Rust 1.90+**（`cargo` / `rustc`）と標準 C リンカ（`cc`）。`tarobot-desktop-core` と `tarobot-desktop-native` の 2 クレートのみビルドし、`src-tauri` はビルドしないため GTK3 / WebKit2GTK の開発ヘッダは不要です。
- `.AppImage` を出力する場合は `PATH` 上の **`appimagetool`**（または `APPIMAGETOOL=/path/to/appimagetool`）。汎用 `tar.gz` のみ必要な場合は `--no-appimage` を指定します。
- **署名キーは不要です。**

### コマンド

```sh
git clone https://github.com/cloveric/tarobird.git
cd tarobird
npm ci
npm ci --prefix client

# 汎用 tar.gz + AppImage（署名なし）。TAROBOT_GITHUB_REPOSITORY を設定すると通知のみの更新確認が有効になります。
TAROBOT_GITHUB_REPOSITORY=<owner>/<repo> npm run desktop:build -- --platform linux --arch x64
```

パッケージャ向け主要オプション：

| オプション / 環境変数 | 効果 |
| :--- | :--- |
| `TAROBOT_GITHUB_REPOSITORY=<owner>/<repo>` | 更新確認に使う GitHub リポジトリを指定します。既定値はなく、未指定時は更新確認が無効になります。 |
| `--disable-update-check` または `TAROBIRD_DISABLE_UPDATE_CHECK=1` | アプリ内の更新確認を完全に無効化し、ディストリビューションのパッケージマネージャに更新を任せます。 |
| `--no-appimage` | 汎用 `tar.gz` ディレクトリのみを生成します（`appimagetool` 不要）。 |
| `--package-only` | `@electron/packager` の出力時点で停止します。 |
| `--out` / `--cache` / `--targetDir` | 既定の `.desktop-build.noindex/linux-<arch>/{out,target}` と共用の `.desktop-build.noindex/cache` を変更します（各パスに `.noindex` が必要）。 |
| `npm run desktop:linux` | ビルドする Linux のアーキテクチャ（x64 または arm64）を自動選択します。 |
| `npm run desktop:linux:arm64` | `npm run desktop:build -- --platform linux --arch arm64` の短縮コマンド。arm64 Linux 上でのネイティブビルドを推奨します。x64 でのクロスビルドには `aarch64` 用リンカが必要です。 |

### 出力物

既定の出力先は `.desktop-build.noindex/linux-<arch>/out/artifacts.noindex/` です。x64 の出力例：

- `TaroBird_<version>_linux_x64.tar.gz` — 汎用ディレクトリ（`TaroBird-<version>-linux-x64/`）：
  - `tarocub-client`（Electron 実行ファイル）および `tarobird` シンボリックリンク
  - `resources/app.asar`、`resources/native/tarobot-desktop-core`、`resources/native/tarobot-desktop-native.node`、`resources/native/update-config.json`
  - `resources/host/` — 検証済み Node.js `v24.24.0`（`linux-x64`）、`node-sqlite3` `6.0.1`（`napi-v6-linux-x64`）、`node-pty`（`linux-x64`）を同梱するスタンドアロンホスト
  - `share/applications/tarobird.desktop`（`tarobird://` および `tarocub://` URI ハンドラ宣言付き）
  - `share/icons/hicolor/{32x32,64x64,128x128,256x256,512x512}/apps/tarobird.png`
- `TaroBird_<version>_x64.AppImage` — Type 2 AppImage（`appimagetool` があり `--no-appimage` 未指定時）
- `SHA256SUMS` および `linux-artifacts.json`

arm64 ビルドは `TaroBird-<version>-linux-arm64/` ディレクトリを使用し、`TaroBird_<version>_linux_arm64.tar.gz` と、AppImage が有効な場合は `TaroBird_<version>_arm64.AppImage` を出力します。ホストのランタイムとネイティブモジュールはいずれも arm64 です。

## 実行時依存と最小 glibc

- **最小 glibc：**
  - 同梱の公式 Node.js 24（`v24.24.0`、Linux x64/arm64）は **glibc >= 2.28** が必要です。
  - 同梱の Electron 45（Chromium）は **glibc >= 2.31** が必要です（Ubuntu 22.04+ / Debian 12+ / Fedora 38+ 推奨）。
  - ソースからビルドした Rust バイナリはビルド環境の glibc にリンクされます。
- **ディスプレイおよび Electron 共有ライブラリ：** 標準的なデスクトップ Electron / Chromium 実行時ライブラリ（X11 または Wayland コンポジタ、GTK3、NSS、Mesa / GBM / libdrm、PulseAudio / PipeWire / ALSA、D-Bus）。
- **Secret Service（認証情報の保存に必須）：**
  - クラウドアカウントのセッション（`safeStorage`）およびデバイス鍵は、ロック解除された **GNOME Keyring** または **KWallet** の Secret Service が必要です。
  - Electron の `safeStorage` が `basic_text`（平文フォールバック）になった場合、TaroBird は**平文保存を拒否して警告を表示します**。
- **システムトレイ（任意）：** StatusNotifier / AppIndicator を使用します。トレイが無い環境（または `TAROBIRD_NO_TRAY=1`）では、ウィンドウを閉じると通常の終了確認を経てクリーンに終了します。
- **Chromium サンドボックス：** TaroBird は `--no-sandbox` を自動付与しません。非特権 user namespace が制限された環境では `chrome-sandbox` の setuid 設定（`chown root:root && chmod 4755`）または AppArmor の `userns` 許可を行ってください。

## `tarobot` CLI とのホスト共有・systemd サービス

Linux デスクトップ App と `tarobot` CLI は**同一のホストデータディレクトリ**とサービス所有権ルールを共有します：

- **ホストディレクトリ：** `$XDG_DATA_HOME/com.tarobot.client/host`（既定 `~/.local/share/com.tarobot.client/host`）
- **デスクトップ App のプロファイルと状態：** `$XDG_DATA_HOME/com.tarobot.client/`
- **バックグラウンドサービス：** `~/.config/systemd/user/<label>.service`（`tarobot service install` で管理。設定済みの場合、デスクトップ App はそのサービスに委譲し競合しません）
- **自動起動：** `$XDG_CONFIG_HOME/autostart/tarobird.desktop` を使用します（AppImage 実行時は `$APPIMAGE` を保持）。

## Linux でのエンジン CLI 検出

TaroBird は、`PATH`、`~/.local/bin`、npm/pnpm/yarn/bun/nvm/fnm/volta/asdf/mise のグローバルディレクトリ、各エンジン既定パス（`~/.claude/{bin,local}`、`~/.kimi-code/bin`、`~/.kimi/bin`、`~/.dsh/bin`、`~/.omp/bin`、`~/.pi/agent/bin`、`~/.opencode/bin`）、`/usr/local/bin`、Linuxbrew（`$HOMEBREW_PREFIX/bin`）、`/snap/bin`、`/var/lib/snapd/snap/bin` から各 AI エンジン CLI（`codex`、`claude`、`agy`、`kimi`、`dsh`、`pi`、`omp`、`opencode`）を自動検出します。`tarobot doctor` または **設定 → エンジン実行ファイルパス** で確認・手動指定できます。

## アップデートとディストリビューション向け無効化

- フェーズ 1 の Linux ビルドは新しい安定版リリースを**通知してリリースページへのリンクを表示するだけ**で、アプリ内での自己置換は行いません。
- `--disable-update-check`、`TAROBIRD_DISABLE_UPDATE_CHECK=1`、または `resources/native/update-config.json` の `{"linux-updates":{"mode":"disabled","disabled":true}}` で更新確認を完全に無効化できます。

## フェーズ 1 の既知の制限事項

- **リモート画面のホスト機能：** Linux X11 セッションでは画面を共有し、許可されたリモート操作を受け付けます。実行時に `libX11`、`libXtst`、`libXi` が必要です。Wayland セッション（XWayland を含む）からも、許可されたコンピュータを表示・操作できます。Wayland でのホスト機能は表示のみ対応予定です。
- **アップデート：** リリース通知とリンク表示のみ（アプリ内自己更新なし）。
- **対話的な領域スクリーンショットボタン：** フェーズ 1 では macOS / Windows のみ対応。
