# Mobile Certificate Trust Investigation: Tailscale IP & Lucky Forwarding (#342)

Date: 2026-12-01 · Base audited: `main@516fea92dcda2930f8271ab8b03a65c98b900728`

## 1. Root-Cause Findings

A working LAN connection uses the Host's private CA (`desktop-tls/authority.json`) scoped strictly to `(origin, hubPublicKey)` (`client/src/route-trust.ts`). Both Tailscale IP and Lucky forwarding fail TLS verification for distinct, predictable reasons when configured outside the supported trust paths, and three diagnostic defects previously lumped distinct failures into a coarse "Certificate untrusted" or "unreachable" message:

| Route / Configuration | Native App Failure Stage | Exact Cause | Supported? | Recovery |
| --- | --- | --- | --- | --- |
| **LAN control** (`https://<lan-ip>:<port>` from QR/sync) | Passes TLS + `/api/tls-identity` | Route carries `certificateAuthority`; leaf SAN covers LAN IP; Ed25519 proof binds leaf SHA-256. | **Supported** | Keep unchanged. |
| **Tailscale IP — fresh Tailscale invite or LAN route sync** | Passes TLS + `/api/tls-identity` | Host has Tailscale enabled (`desktop-tailscale-enabled.json`), `desktopTls` issues leaf covering Tailscale IP SAN, route carries `certificateAuthority`. | **Supported** | Enable Tailscale in Host settings, then scan the Tailscale QR via **Scan QR to update connection** or reconnect once on LAN for automatic Host-route sync. |
| **Tailscale IP — manually edited/typed URL** | TLS verification (`native_tls_untrusted` or `native_tls_hostname_mismatch`) | `connection-routes.ts` intentionally refuses to copy the LAN route's private CA to a newly entered URL (`routeTrust` returns `{}`). Without route CA, system roots reject the private CA; if Tailscale was not enabled on Host, leaf SAN also lacks the Tailscale IP. | **Rejected by design** | Do not edit LAN IP into Tailscale IP manually. Enable Tailscale on the Host and import via **Scan QR to update connection** (or sync via working LAN). |
| **Tailscale IP in mobile browser (Safari/Chrome)** | Browser TLS error | Browsers use OS public trust stores only and cannot import TaroBird's per-route private CA. | **Unsupported for private-CA IP** | Use the native TaroBird mobile App, or access over a public CA HTTPS domain (VPS relay / Cloudflare Tunnel / reverse proxy with `origins`). |
| **Lucky — TCP/TLS passthrough to LAN-only Hub** | TLS verification (`native_tls_untrusted` + `native_tls_hostname_mismatch`) | Route has no private CA (system roots reject Host's private CA) AND Hub's managed leaf SAN contains only LAN/Tailscale IPs, not Lucky's domain/public IP. | **Rejected by design** | Only supported if the Hub itself presents a certificate whose SAN covers the forwarded domain/IP AND the client trusts its CA (public CA on Hub or explicit route CA with matching SAN). |
| **Lucky — HTTPS reverse proxy (TLS termination) with self-signed or incomplete chain** | TLS verification (`native_tls_untrusted`) | System trust rejects self-signed cert or missing intermediate chain. | **Rejected by design** | Install a full public CA chain, or switch to a supported remote route below. |
| **Lucky — HTTPS reverse proxy (TLS termination) with valid public ACME cert -> Hub TLS** | Hub identity verification (`tls_identity_mismatch`) | TLS handshake succeeds against Lucky's leaf cert, then `/api/tls-identity` returns a proof signed for the **Hub's** leaf cert rather than Lucky's leaf cert. | **Unsupported for native leaf-pinned Direct/VPS routes** | Native App pins the Hub's TLS leaf (`tls.identity`) unless using the dedicated Cloudflare Tunnel edge-TLS path (`/api/edge-identity`). Use **Tailscale**, a **TaroBird VPS relay** (TLS passthrough), or **Cloudflare Tunnel**. |
| **Lucky — HTTPS reverse proxy (TLS termination) -> Hub loopback HTTP** | Hub identity verification (`426 tls_required` -> `hub_tls_identity_required`) | `/api/tls-identity` requires a direct TLS socket; `/api/edge-identity` is restricted to the loopback edge listener and explicitly configured Cloudflare origins. | **Unsupported for native Direct/VPS routes** | Use **Tailscale**, **TaroBird VPS relay**, or **Cloudflare Tunnel** (web browser pairing can use a trusted public HTTPS reverse proxy if listed in Hub `origins`, per `docs/client/web-client.md`). |

## 2. Diagnostic & Classification Fixes Applied

1. **Android TLS classification parity (`client/android/app/src/main/java/com/tarobot/client/HubTls.java`)**:
   - Previously collapsed `SSLPeerUnverifiedException` (SAN/hostname mismatch) and `CertificateExpiredException` / `CertificateNotYetValidException` into `native_tls_untrusted`. Now classifies them as `native_tls_hostname_mismatch` and `native_tls_cert_expired` (matching iOS `HubTLS.swift`), while keeping `tls_identity_mismatch` highest priority.
2. **Desktop Tauri TLS classification parity (`client/src-tauri/src/transport/core.rs`)**:
   - Distinguishes `rustls::CertificateError::NotValidForName` / `NotValidForNameContext` (`native_tls_hostname_mismatch`) and `Expired` / `NotValidYet` / `AlertDescription::CertificateExpired` (`native_tls_cert_expired`) from `UnknownIssuer` (`native_tls_untrusted`).
3. **Route-aware diagnostics & mixed-route visibility (`client/src/route-diagnostics.ts`)**:
   - Previously required *all* attempted routes to return `tls-untrusted`; if LAN timed out away from home while Tailscale or Lucky returned `native_tls_untrusted`, the TLS failure was hidden under `lan-and-tailscale-unreachable`.
   - Now surfaces `tls-untrusted` whenever any attempted route presents an untrusted certificate, with specific recovery steps for Tailscale IP routes vs forwarded/reverse-proxy (Lucky) routes, without weakening any certificate or Hub identity rejection.

## 3. Verification Boundaries

- **Verified locally**:
  - Real `desktopTls` + `HubServer` + Node TLS integration tests (`tests/mobile-cert-trust-routes.test.ts`) covering LAN control, Tailscale IP SAN + route-scoped CA acceptance, manual LAN-to-Tailscale edit CA stripping & rejection, Lucky TCP/TLS passthrough SAN/CA rejection, Lucky TLS-termination leaf-pin mismatch (`tls_identity_mismatch`), and loopback HTTP `426 tls_required`.
  - Route diagnostics & verification unit suites (`client/tests/route-diagnostics.test.ts`, `tests/ios-pairing-tls-diagnostics.test.ts`, `tests/pairing-candidate-race.test.ts`) in zh/en.
  - Rust `cargo test` for `transport::core::tests::classify_error_chain_*` (Tauri transport classification).
- **Not verified in this environment**:
  - Physical iPhone / Android devices over a real Tailscale tailnet or a live Lucky installation on a router/NAS.
  - Gradle Android JVM test execution (`gradle` is not installed in this macOS environment; `HubTls.java` and `HubTlsErrorClassificationTest.java` were verified by code audit and `javac` syntax check where dependencies allow).
