# iOS Tailscale TLS Trust Investigation & Hardware Acceptance Runbook (#370)

Date: 2026-12-02 · Base audited: `main@516fea92dcda2930f8271ab8b03a65c98b900728` · Builds on `#342` / PR `#364`

## 1. Context & Relationship to `#342` (PR `#364`)

Issue `#370` reports a physical iPhone repeatedly failing over Tailscale with:

> `"The host’s TLS certificate is not trusted. Scan the host’s QR code again, or check the connection address and certificate settings."`

The user report did not include iOS/App/Host versions, whether pairing started directly over Tailscale or LAN-first, or whether the route came from a fresh Tailscale QR code vs. manual URL entry.

Prior investigation `#342` (PR `#364`) covered Node TLS, Android `HubTls.java`, Tauri `transport/core.rs`, and LAN/Tailscale/Lucky route diagnostics, but did **not** audit or exercise iOS `HubTLS.swift` / `HubTransport.swift` with real `desktopTls` (`@peculiar/x509` ECDSA P-256) certificates or audit the iOS Tailscale pairing and route-editing UX.

## 2. Root-Cause Findings Across Flow A and Flow B

### 2.1 Apple `Foundation` / `Security.framework` Core Audit (`HubTLS.swift` + `desktop-tls.ts`)

Running the real iOS Swift sources (`client/ios/App/App/HubTLS.swift`, `HubTransport.swift`, `HubScreenSession.swift`) compiled on macOS Apple `Foundation` / `Security.framework` against real `desktopTls` ECDSA P-256 certificates and real `HubServer` listeners shows:

- `desktopTls` emits RFC 5280 / Apple-compliant ECDSA P-256 SHA-256 certificates (90-day leaf with `BasicConstraints CA:FALSE`, `KeyUsage digitalSignature`, `serverAuth` EKU, SKI/AKI, IP/DNS SANs; 10-year private CA with `BasicConstraints CA:TRUE, pathlen:0`, `keyCertSign | cRLSign`, SKI).
- Real Apple `SecTrustEvaluateWithError` / `SecTrustEvaluateAsyncWithError` + `HubTLSSession` **accept** `desktopTls` chains for Tailscale IPv4 (`100.64.0.1`), Tailscale IPv6 (`fd7a:115c:a1e0::1`), and Tailscale MagicDNS hostnames when the route supplies its per-route `certificateAuthority`, and **accept** end-to-end `HubTransport(anchors: nil)` HTTP + WebSocket authentication over both IPv4 and IPv6 (`https://[::1]:<port>`).
- Real Apple `SecTrustEvaluateAsyncWithError` rejects:
  - Missing route `certificateAuthority` (`anchors == nil`) -> `errSecCreateChainFailed` (`-25318`) -> `native_tls_untrusted`
  - Wrong / rotated route `certificateAuthority` -> `errSecCreateChainFailed` (`-25318`) -> `native_tls_untrusted`
  - Hostname / IP SAN mismatch (e.g., LAN-only leaf served on Tailscale IP) -> `errSecHostNameMismatch` (`-67602`) -> `native_tls_hostname_mismatch`
  - Expired leaf -> `errSecCertificateExpired` (`-67818`) -> `native_tls_cert_expired`
  - Validity > 825 days -> `errSecCertificateValidityPeriodTooLong` (`-67901`) -> `native_tls_cert_policy_rejected`
  - Wrong Host Ed25519 identity key (even with valid CA + SAN) -> `tls_identity_mismatch`

### 2.2 Reproducible Code & UX Defects Fixed for `#370`

| Flow | Defect Found on `main` | Observed Failure | Fix Applied |
| --- | --- | --- | --- |
| **Flow B: LAN-first -> adding/switching to Tailscale** | `RouteFields.tsx` explicitly told users in **Edit routes -> Tailscale** to open **LAN and Tailscale** on the Host and copy-paste the full URL (`https://100.x.y.z:<port>`), and `LocalConnectionSettings.tsx` offered a Copy button with no certificate warning. Because `multipathConfiguration` intentionally refuses to inherit the LAN route's private CA onto a newly typed URL (`route-trust.ts`), saving that copied URL created an unanchored Tailscale route (`certificateAuthority: undefined`). | `HubTLS.swift` evaluated against system roots -> `native_tls_untrusted` -> `"The host’s TLS certificate is not trusted..."`. Worse, following `"Scan the host’s QR code again"` opened `DeviceInviteCode` which defaults to the **LAN** v1 QR on the local Host, so `RepairHostRoute` reported `"already matches; no update needed"` and the error looped. | Replaced the misleading `RouteFields.tsx` copy, added an inline pre-save warning in `RoutesEditor.tsx` when an entered LAN/Tailscale IP lacks a saved CA, and added a warning in `LocalConnectionSettings.tsx` next to copied Host IP addresses. |
| **Flow A: Direct first-time pairing over Tailscale** | In `Pairing.tsx`, if a user scanned a v2 multi-address QR (e.g., `[Direct LAN, Tailscale]`) and then selected/entered the second direct candidate (`Tailscale`) under **Manual connection & advanced options**, `Pairing.tsx` compared only against `legacyDirect` (`importedDirects[0]`), silently dropping the scanned Tailscale route's `certificateAuthority`. | `native_tls_untrusted` during first-time pairing despite having scanned a valid v2 QR carrying that exact Tailscale route and CA. | `Pairing.tsx` now matches `parsedAddress.origin` against `importedDirects` before falling back to `legacyDirect` (arbitrary unimported URLs still receive zero `certificateAuthority`). |
| **Both Flow A & Flow B diagnostics** | `route-diagnostics.ts` required *all* probed routes to fail with `tls-untrusted` (hiding Tailscale TLS errors when LAN timed out), masked non-LAN `tls-untrusted` behind generic Local Network permission copy when LAN returned `local_network_permission_denied`, dropped Tailscale QR guidance whenever another route (e.g., VPS or LAN) also failed with `tls-untrusted`, and returned one coarse message that could not distinguish `pairing` vs. `paired` or missing vs. present private CA. | Misleading recovery copy: hidden behind `"Neither LAN nor Tailscale..."`, LAN-only Local Network permission copy, or generic `"Scan the host’s QR code again"` in multi-route `tls-untrusted` failures, or recommending LAN auto-sync unconditionally (which only applies to owner devices on hosts supporting route sync). | `route-diagnostics.ts` surfaces `tls-untrusted` across mixed routes, preserves LAN Local Network permission evidence alongside observed non-LAN `tls-untrusted` causes/recovery (keeping `verificationFailure` highest priority), preserves Tailscale-specific QR guidance even when another route (VPS/public or LAN) also returns `tls-untrusted` (with a kind-accurate secondary notice), emits four evidence-based Tailscale messages (`pairing`/`paired` x missing-CA/present-CA) in `zh`/`en`/`ja`, and explicitly limits LAN auto-sync to owner devices on sync-capable hosts while guiding member devices to Tailscale QR import. |
| **iOS native TLS error classification** | `HubTLS.swift` classified URL-level `.serverCertificateHasBadDate` and `.serverCertificateNotYetValid` as `native_tls_untrusted` instead of `native_tls_cert_expired`, and omitted several Apple policy `OSStatus` codes (`errSecCertificatePolicyNotAllowed`, `errSecCertificateNameNotAllowed`, `errSecCertificateIsCA`, `errSecCertificateDuplicateExtension`). | Date/policy errors outside the normal `SecTrust` path collapsed into `native_tls_untrusted`. | Updated `HubNetworkError.classify` in `HubTLS.swift` without weakening any trust evaluation, pinning, or `/api/tls-identity` check. |

## 3. Verification Boundaries (Honest Separation)

### Verified Locally in This Environment

- **Apple `Foundation` / `Security.framework` on macOS running real iOS Swift sources (`node client/scripts/ios-transport-audit.mjs`)**:
  - Real `desktopTls` ECDSA P-256 certs evaluated by `SecTrustEvaluateWithError` for Tailscale IPv4 (`100.64.0.1`), Tailscale IPv6 (`fd7a:115c:a1e0::1`), MagicDNS, missing CA (`native_tls_untrusted`), wrong CA (`native_tls_untrusted`), and LAN-only SAN mismatch (`native_tls_hostname_mismatch`).
  - Production-mode `HubTransport(anchors: nil)` (per-route `certificateAuthority` only) against real `HubServer` over both IPv4 (`127.0.0.1`) and IPv6 (`[::1]`):
    - **Flow A**: Direct Tailscale pairing (`/health`, `/api/pair`, owner approval, WS auth on IPv4 & IPv6), document rotation (reopen/reconnect) with retained per-route CA, wrong-CA rejection (`native_tls_untrusted`), wrong-Hub-key rejection (`tls_identity_mismatch`), and SAN mismatch rejection (`native_tls_hostname_mismatch`).
    - **Flow B**: LAN-first per-route CA control -> unanchored manual Tailscale route rejected with `native_tls_untrusted` while LAN stays working -> QR repair with Tailscale per-route CA immediately recovers HTTP + WS without stale cache poisoning.
  - `HubTransportPlugin.swift` type-checked against `@capacitor/ios` headers.
- **Automated TypeScript / Vitest & Playwright suites**:
  - `tests/ios-tailscale-tls-trust.test.ts` (real `desktopTls` + `HubServer` + Flow A/B route-trust/QR/sync lifecycle).
  - `client/tests/route-diagnostics.test.ts` (all 4 Flow A/B Tailscale `tls-untrusted` branches in `zh`/`en`/`ja`).
  - `tests/ios-pairing-tls-diagnostics.test.ts`, `tests/i18n-catalogs.test.ts`.
  - Playwright Chromium E2E: `client/e2e/ios-tailscale-tls-trust.spec.ts`, `client/e2e/multipath-routes.spec.ts`, `client/e2e/tailscale-pairing.spec.ts`, `client/e2e/pairing-route-repair.spec.ts`, `client/e2e/native-transport.spec.ts`.

### Pending / NOT Verified in This Environment (Hardware Acceptance Required)

- **Physical iPhone + iOS runtime (ATS / `trustd` / `URLSession` / Capacitor WebView on device)**: No physical iPhone was connected over USB and Xcode (`devicectl` / `simctl`) is not installed in this environment. macOS `Foundation` / `Security.framework` exercises the same Swift code and Apple Security APIs, **not** an iOS device binary or iOS `trustd` policy runtime.
- **Live Tailscale tailnet**: Tailscale is stopped in this environment; real tailnet routing, WireGuard/DERP paths, ACLs, and physical cellular/off-LAN transitions were not exercised live.
- **Keep `#370` open** until the physical iPhone + live Tailscale hardware acceptance checklist below is executed and recorded.

## 4. Physical iPhone + Live Tailscale Acceptance Checklist (Redacted Template)

Run against an **isolated QA Host state directory** and a **clean/isolated iPhone App setup** so daily pairing and network settings stay untouched. **Never record device IDs, real IPs, tailnet names, certificates, or pairing credentials in issue comments or commits.**

### Environment Header (Record Before Testing)
- [ ] iOS version: `iOS <major.minor>`
- [ ] iOS TaroBird App version / build: `<version (build)>`
- [ ] Desktop/CLI Host OS & version: `<OS + TaroBird Host version>`
- [ ] Tailscale client versions (Host & iPhone): `<host-ts-version> / <ios-ts-version>`

### Matrix A — Direct First-Time Pairing Over Tailscale (No LAN Reachability)
- [ ] Start isolated QA Host with Tailscale enabled; confirm `HostRoutes` shows Tailscale listening.
- [ ] On iPhone (cellular or separate Wi-Fi where Host LAN IP is unreachable, Tailscale connected), start from a clean App state.
- [ ] Generate a fresh **Add Device -> Tailscale** QR code on the Host (`v1`, and optionally `v2`).
- [ ] Scan (or paste) the Tailscale pairing code on iPhone and pair.
  - Record actual selected route kind (`Tailscale`), TLS verification result, Host identity proof result, 8-digit approval result, and initial sync result.
- [ ] Disconnect (toggle airplane mode / Tailscale off-on), force-quit and reopen the iOS App, and verify automatic reconnect over Tailscale.
  - If any stage fails, record the **last successful stage**, the exact on-screen message, and the diagnostic code under **Technical diagnostics**.

### Matrix B — LAN-First Control, Then Adding Tailscale
- [ ] On the same physical iPhone (fresh isolated Host entry), complete first-time pairing over **LAN** first and confirm online sync.
- [ ] Verify the **supported** Tailscale addition path:
  - Either: (owner device on a host supporting route sync) enable Tailscale on Host -> verify automatic LAN route sync adds Tailscale with CA; **or** (any device, including member devices and older hosts) switch to **Add Device -> Tailscale** on Host and import via **Connection Status & Routes -> Scan QR to update connection**.
  - Disconnect from LAN Wi-Fi (switch iPhone to cellular with Tailscale on) and verify failover/reconnect onto Tailscale; record before/after route diagnostics and actual active route kind.
- [ ] Verify the **expected rejection + actionable recovery** path:
  - In **Edit routes -> Tailscale**, manually enter a Tailscale IP without a saved CA -> confirm the inline pre-save warning appears.
  - Save while off-LAN -> confirm rejection shows the specific Tailscale missing-CA recovery message (directing to **Add Device -> Tailscale** + **Scan QR to update connection**, and noting that automatic LAN route sync applies only to owner devices on hosts supporting route sync).
  - Follow that exact on-screen recovery step -> confirm Tailscale connects and stays online across App reopen.
