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

1. **Publish the plugin release** in `cloveric/tarobird-plugins` (for example tag `weather-v1.1.0` with asset `weather-1.1.0.html`).
2. **Update your local catalog spec** with the new or bumped plugin entry (increment `catalogVersion`, point `download.url` to the stable release asset URL, and set `compatibility` bounds if needed).
3. **Build the catalog JSON** (computes & checks exact `sizeBytes` and `SHA-256` from local built HTML artifacts):
   ```bash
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
- **Fail-closed fallback**:
  - Invalid signature, wrong signing key, trusted-comment mismatch, malformed schema, or version rollback (`catalog_rollback_rejected`) is rejected without overwriting the last verified cache.
  - When offline or unreachable, the Host re-verifies the last signed catalog on disk (`stateDir/official-plugin-catalog/`) and serves `source: "cached"`, or falls back to `source: "bundled"` if no verified cache exists.
  - Previously minisign-verified catalog snapshots are retained on the Host (bounded history, re-verified on read) so installed official plugins stay intact and runnable even after a newer catalog advertises an update that the user has not approved yet.
  - Any artifact `sizeBytes` or `SHA-256` mismatch aborts installation/update cleanly while leaving existing installed plugins untouched.

---

## 6. Coordination Boundary with Plugin Center UI (#101 / PR #373)

Online catalog discovery lives behind `src/client-protocol/plugin-catalog.ts`, `src/hub/minisign.ts`, `src/hub/official-plugin-catalog.ts`, `client/src/connection.ts`, and `client/src/plugin-registry.ts`, keeping `client/src/PluginsPanel.tsx` changes narrowly scoped to refresh triggers, non-blocking fallback notices, and explicit update confirmation dialogs.
