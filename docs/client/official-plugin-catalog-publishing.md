# Official Plugin Catalog Publishing Runbook

TaroBird discovers newly published official plugins and official plugin updates from [`cloveric/tarobird-plugins`](https://github.com/cloveric/tarobird-plugins) without requiring a new TaroBird App release.

This document defines the signed catalog contract, signing key reuse, compatibility metadata, failure behavior, and maintainer publishing steps.

---

## 1. Release Locations & Assets

- **Plugin release assets**: Each official plugin publishes a stable GitHub Release in `cloveric/tarobird-plugins` (for example `weather-v1.0.0`) containing its built standalone HTML artifact (e.g., `weather-1.0.0.html`).
- **Signed catalog release**: Tag `official-catalog-v1` in `cloveric/tarobird-plugins` hosts two assets:
  - `official-catalog.v1.json`:
    `https://github.com/cloveric/tarobird-plugins/releases/download/official-catalog-v1/official-catalog.v1.json`
  - `official-catalog.v1.json.sig`:
    `https://github.com/cloveric/tarobird-plugins/releases/download/official-catalog-v1/official-catalog.v1.json.sig`

All catalog and plugin download URLs are restricted by the Host to `https://github.com/cloveric/tarobird-plugins/releases/download/...` and GitHub's official release asset redirect origins (`https://release-assets.githubusercontent.com`, `https://objects.githubusercontent.com`).

---

## 2. Catalog Schema (`official-catalog.v1.json`)

```json
{
  "schemaVersion": 1,
  "catalogVersion": 2,
  "publishedAt": "2026-12-02T12:00:00Z",
  "repository": "cloveric/tarobird-plugins",
  "entries": [
    {
      "manifest": {
        "schemaVersion": 1,
        "id": "tarobird.weather",
        "name": "Weather",
        "nameZh": "天气",
        "version": "1.1.0",
        "description": "Local weather side panel.",
        "descriptionZh": "轻量级天气侧边栏。",
        "icon": "sparkles",
        "source": {
          "repository": "cloveric/tarobird-plugins",
          "commit": "abcdef123456"
        },
        "artifact": {
          "sha256": "<64-char lowercase hex SHA-256 of the exact HTML bytes>",
          "sizeBytes": 12345
        },
        "entry": "weather-1.1.0.html",
        "platforms": ["desktop", "phone"],
        "contributions": [
          {
            "kind": "side-panel",
            "id": "weather",
            "title": "Weather",
            "titleZh": "天气",
            "icon": "sparkles"
          }
        ],
        "domains": ["api.open-meteo.com"],
        "capabilities": ["theme.read", "network.domains"],
        "requiresHost": false,
        "official": true
      },
      "download": {
        "url": "https://github.com/cloveric/tarobird-plugins/releases/download/weather-v1.1.0/weather-1.1.0.html"
      },
      "compatibility": {
        "minClientVersion": "1.7.0",
        "maxClientVersion": "2.99.99",
        "minHostVersion": "1.7.0",
        "requiredHostCapabilities": ["plugins.official-catalog.v1"],
        "platforms": ["desktop"],
        "runtimes": ["electron", "web-chromium"]
      }
    }
  ]
}
```

### Key Rules

1. **`catalogVersion`** is a strictly positive integer that **must increase monotonically** on every catalog update. Hosts reject any lower `catalogVersion` signed by the same key (`catalog_rollback_rejected`).
2. **`manifest.official`** must be `true`, and `manifest.version` must be stable semver (`MAJOR.MINOR.PATCH`).
3. **`manifest.artifact.sha256`** and **`manifest.artifact.sizeBytes`** must match the exact UTF-8 byte length and SHA-256 digest of the published HTML artifact. Both the Host (on download & cache read) and the Client (on install & IndexedDB hydration) enforce exact `sizeBytes` + `SHA-256`.
4. **`compatibility`** is optional and evaluated across four dimensions before offering an install or update:
   - **Client version**: `minClientVersion`, `maxClientVersion`
   - **Host version & capabilities**: `minHostVersion`, `maxHostVersion`, `requiredHostCapabilities`
   - **Platform**: `platforms` (intersected with `manifest.platforms`: `"desktop"`, `"phone"`)
   - **Runtime family**: `runtimes` (`"electron"`, `"web-chromium"`, `"native-desktop"`, `"native-mobile"`, `"web"`)
5. The shared `official-catalog-v1` channel accepts only the capabilities recognized by its original readers. Distribute plugins requesting `runtime.wasm` as local plugin packages for compatible Apps and Hosts. Older versions validate every manifest before checking `minClientVersion` or `minHostVersion`, so a single unknown capability prevents them from refreshing the entire catalog. A future marketplace channel can advertise additional capabilities while v1 continues to serve existing users.
6. **`manifest.icon`** and each contribution's **`icon`** name a built-in glyph: `canvas`, `notes`, `clock`, `puzzle`, `sparkles`, `code`, `calculator`, `currency`, `weather`, `dictionary`, `stocks`, `image` or `drawing`. Apps and Hosts preserve valid icon names (`^[a-z][a-z0-9-]{0,39}$`) in the manifest. An unrecognized contribution icon uses the plugin glyph, and an unrecognized plugin icon uses the puzzle glyph. An updated App can display a newly supported icon without reinstalling the plugin. Builds before this rule reject the whole catalog for an unknown name, so publish a new name only after the Apps and Hosts that read the catalog understand it.

---

## 3. Signing Key Reuse & Trusted Comment Binding

The catalog reuses the existing **TaroBird desktop update minisign key** (the same key resolved from `TAROBOT_UPDATE_PUBLIC_KEY` or packaged `resources/native/update-config.json` `plugins.updater.pubkey`). No second trust root is introduced.

To prevent cross-artifact signature replay between desktop installers and plugin catalogs, `official-catalog.v1.json.sig` **must** bind these exact tab-separated fields inside the minisign `trusted comment`:

```text
catalog:official-v1	catalog_version:<N>	file:official-catalog.v1.json
```

Both Tauri's base64-encoded minisign `.sig` format and standard 4-line raw `minisign` `.sig` files (both `ED` BLAKE2b-512 prehash and `Ed`) are verified cryptographically by `src/hub/minisign.ts`. Trusted comment fields are inspected only after both Ed25519 signatures pass.

---

## 4. Maintainer Publishing Steps

The companion publisher tooling and catalog spec live in `cloveric/tarobird-plugins` (`catalog/official-catalog.spec.json`, `catalog/official-catalog.v1.json`, `scripts/official-catalog.mjs`, and `catalog/README.md`). In this repository, `scripts/official-plugin-catalog.mjs` loads the compiled Host schema (`dist/src/client-protocol/plugin-catalog.js`), URL allowlist, and minisign verifier directly so preflight checks share the exact Host rules (run `npm run build` first).

1. **Publish the plugin release** in `cloveric/tarobird-plugins` (for example tag `weather-v1.1.0` with asset `weather-1.1.0.html`).
2. **Update `catalog/official-catalog.spec.json`** in `cloveric/tarobird-plugins` with the new or bumped plugin entry (increment `catalogVersion`, point `download.url` to the stable release asset URL, and set `compatibility` bounds if needed).
3. **Build and preflight-check the catalog JSON** (computes & checks exact `sizeBytes` and `SHA-256` from built HTML artifacts and validates with the exact Host schema):
   ```bash
   # In cloveric/tarobird-plugins:
   npm run build:catalog && npm run verify:catalog

   # Or using this repository's compiled Host schema:
   npm run build
   node scripts/official-plugin-catalog.mjs build \
     --spec path/to/catalog-spec.json \
     --out official-catalog.v1.json
   ```
4. **Read the required trusted comment**:
   ```bash
   TRUSTED_COMMENT=$(node scripts/official-plugin-catalog.mjs trusted-comment --catalog official-catalog.v1.json)
   ```
5. **Sign offline with the TaroBird release minisign key** (never commit private keys or sign in unreviewed automation):
   ```bash
   minisign -S -s /path/to/tarobird-update.key \
     -m official-catalog.v1.json \
     -x official-catalog.v1.json.sig \
     -t "$TRUSTED_COMMENT"
   ```
6. **Verify the catalog and signature locally** against the release public key before uploading:
   ```bash
   node scripts/official-plugin-catalog.mjs verify \
     --catalog official-catalog.v1.json \
     --sig official-catalog.v1.json.sig \
     --pubkey-file path/to/update-config.json
   ```
7. **Upload** `official-catalog.v1.json` and `official-catalog.v1.json.sig` to the `official-catalog-v1` GitHub Release in `cloveric/tarobird-plugins`.

---

## 5. Runtime Trust, Consent & Fallback Guarantees

- **Zero silent mutations**: Opening or refreshing Plugin Center fetches and verifies `official-catalog.v1.json` via `GET /api/plugins/official-catalog` (`plugins.official-catalog.v1`), surfacing newly published compatible plugins and available updates **without ever auto-installing, auto-enabling, or auto-updating** any plugin.
- **Explicit permission review**: Both installing a new official plugin and updating an installed official plugin open the permission & declared-domain confirmation dialog before downloading and applying the artifact. Updating a disabled plugin preserves its disabled state.
- **Digest-addressed storage & legacy compatibility**:
  - Installed bundles are keyed by SHA-256 digest in IndexedDB so a failed metadata write (`QuotaExceededError`) during an update never overwrites the previously committed version's bytes.
  - All official HTML loaded from IndexedDB or inline storage passes exact `sizeBytes` + `SHA-256` verification before admission or migration.
  - Online artifact fetches address exact digests via `GET /api/plugins/artifacts/:pluginId/:version/bundle.html?sha256=<hex>`, while legacy unparameterized requests for `tarobird.infinite-canvas/1.0.0/bundle.html` continue serving the pinned bundled artifact for older Apps.
- **Atomic snapshots & durable proofs**:
  - Verified catalog JSON and signatures are committed together as a single self-contained atomic snapshot file (`snapshots/v<N>-<hash>.snapshot.json`) before advancing `current.json`, recovering the highest verified snapshot automatically if a write is interrupted (`ENOSPC`).
  - When the Host verifies and serves a cataloged artifact, it persists an independent minisign-verifiable proof under `proofs/<pluginId>/<version>/<sha256>.proof.json` decoupled from the 20-snapshot rolling window, so un-updated installed official plugins remain cryptographically certified and runnable even after 20+ subsequent catalog releases.
  - Invalid signature, wrong signing key, trusted-comment mismatch, malformed schema, or version rollback (`catalog_rollback_rejected`) is rejected without overwriting the last verified cache; offline reopening falls back safely to the last verified cache or built-in catalog.
  - Any artifact `sizeBytes` or `SHA-256` mismatch aborts installation/update cleanly while leaving existing installed plugins untouched.

---

## 6. Coordination Boundary with Plugin Center UI (#101 / PR #373)

Online catalog discovery lives behind `src/client-protocol/plugin-catalog.ts`, `src/hub/minisign.ts`, `src/hub/official-plugin-catalog.ts`, `client/src/connection.ts`, and `client/src/plugin-registry.ts`, keeping `client/src/PluginsPanel.tsx` changes narrowly scoped to refresh triggers, non-blocking fallback notices, and explicit update confirmation dialogs.

## Install a plugin received as a file

On desktop Electron or supported desktop Chromium, open **Plugin Marketplace → Install from file**, select the file, review the plugin name, version, permissions and domains, then confirm. The plugin appears under **Installed**, where it can be opened, disabled or removed. Selecting or cancelling a file does not install it.

- For a plugin already in the built-in or verified catalog, send the exact released standalone HTML. The App checks its byte length and SHA-256 against the catalog. An HTML file that matches multiple entries needs a package with an explicit manifest.
- For a private preview, the publisher can send one signed `.tarobird-plugin` file. The tester does not need repository access or a published catalog entry. Their paired Host must support local file verification and have the desktop update public key. Only the manifest and signature go to that Host. The HTML stays on the receiving device. Version checks use the installed copy and any available verified catalog entries. A fresh device without catalog data can install a signed preview without checking the latest public version.
- The incoming file limit is 64 MiB. The existing HTML sandbox and supported runtime checks apply. Each installation, including a file update, shows the requested permissions before it changes the installed copy.

### Package a private preview

Build a standalone UTF-8 HTML entry and its TaroBird manifest. The size and SHA-256 describe the exact HTML bytes. From a built checkout, prepare the canonical manifest and sign it with the existing desktop updater minisign key:

```sh
npm run build
node scripts/pack-local-plugin.mjs signing-bytes --manifest manifest.json --bundle plugin.html --out manifest.to-sign.json
minisign -S -s "$SIGNING_KEY_FILE" -m manifest.to-sign.json -x manifest.sig -t 'purpose:tarobird-local-plugin-v1'
node scripts/pack-local-plugin.mjs pack --manifest manifest.to-sign.json --bundle plugin.html --signature manifest.sig --pubkey-file "$UPDATER_PUBLIC_KEY_FILE" --out preview.tarobird-plugin
```

The public key file in this example lets the publisher check the signature while packaging. Send only `preview.tarobird-plugin`. The registered publisher must review the HTML and declared capabilities before signing. The signed JSON envelope contains `schemaVersion: 1`, the original signed UTF-8 manifest text in `manifestJson`, the HTML string in `bundleHtml`, and the detached minisign signature. The signature binds every manifest field, including the artifact digest. New unlisted previews use the ordinary HTML sandbox and do not register native code or privileged Host integrations.
