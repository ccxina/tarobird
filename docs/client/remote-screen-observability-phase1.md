# Remote Screen Smoothness — Phase 1: Observability & Opt-In UDP Boost

This document covers **Phase 1** of Issue #80: viewer performance observability (desktop and phone) and the opt-in Host-level **"UDP boost (experimental)"** setting, establishing the measurement baseline before Phase 2 WebRTC/UDP media transport rollout.

## What Phase 1 Delivers

1. **Toggleable Performance Overlay (Desktop & Phone)**
   - Available via the `Activity` button in the remote screen viewer toolbar and inside **More screen actions** on both desktop and phone (portrait and landscape).
   - Non-interactive (`pointer-events: none`) translucent HUD displaying:
     - **Frame rate** (`fps`, sliding 1-second rendered-frame window)
     - **End-to-end latency** (latest + p95 ms from `captureMs` to `requestAnimationFrame` paint)
     - **Bitrate & resolution** (`kbps` / `Mbps`, `width × height`, codec `H.264` / `VP8`)
     - **Dropped / skipped frames** (sequence-gap drops vs. visibility/pacing skips)
     - **Active route** (e.g. `UDP · LAN direct`, `UDP · VPS relay`, `TCP (UDP not connected)`, `TCP (default)`)
2. **Host-Level "UDP boost (experimental)" Checkbox**
   - Added to **Screen Control** settings on the Host (`screenPolicySchema.udpBoost`, unchecked by default).
   - Applies to all viewing devices of that Host; viewers need no separate toggle.
   - Backward-compatible signed policy text (`screenConfigureText` leaves legacy payloads unchanged when `udpBoost` is omitted).
   - Honestly reports live connection state (`Off · using TCP`, `Connected`, or `Not connected · fell back to TCP` with the concrete reason).

## Simulated Baseline Across 4 Routes (Fake Network Simulator)

Because Phase 2 UDP/WebRTC transport is deferred to a separate PR, Phase 1 includes a deterministic fake-network simulator (`simulateScreenNetwork` in `src/client-protocol/screen-metrics.ts`, verified in `tests/remote-screen-phase1.test.ts`) modeling RTT, jitter, packet loss, bandwidth ceilings, and TCP head-of-line retransmission stalls:

| Route | Transport | Simulated RTT / Loss / Cap | Expected Bottleneck |
| --- | --- | --- | --- |
| LAN direct | TCP vs. UDP | 4 ms / 0% / 40 Mbit/s | Capture & encode budget dominate; minimal transport delta. |
| VPS relay | TCP vs. UDP | 45 ms / 3% / 4 Mbit/s (TCP) vs. 8 Mbit/s (UDP) | TCP head-of-line blocking under 3% loss inflates p95 latency sharply; UDP drops isolated frames without stalling subsequent frames. |
| Tailscale | TCP vs. UDP | 32 ms / 2% / 4 Mbit/s (TCP) vs. 10 Mbit/s (UDP) | TCP-over-tunnel stalls under loss; direct UDP avoids double-congestion collapse. |
| Phone 4G/5G | TCP vs. UDP | 75 ms / 5% / 3.5 Mbit/s (TCP) vs. 6 Mbit/s (UDP) | Highest p95 latency reduction under lossy mobile links; pairs with Phase 3 resolution-first adaptation. |

> **Note:** Live multi-host measurements on macOS and Windows targets across real LAN / VPS relay / Tailscale / 4G-5G links remain unverified in local single-machine automation and must be recorded on physical hardware across separate networks.

## Phase 3: Resolution-First Adaptive TCP Fallback & Keyframe Recovery

When UDP boost is disabled or falls back to TCP on bandwidth-constrained links, opted-in desktop viewers (`desktop.screen.adaptive.v1` / `screen-adaptive-v1` / `screen.adaptive.v1`) negotiate **resolution-first adaptive TCP**:

1. **Resolution-first adaptation (`src/client-protocol/screen-quality.ts`, `client/electron/screen-capture-core.mjs`)**:
   - Builds an even, aspect-preserving ladder (`screenAdaptiveResolutionLadder`, aspect drift `<= 0.01`, readable floor `640×360`), e.g. `1920×1080 → 1440×810 → 1202×676 → 960×540`.
   - Absorbs 1-second micro-bursts within a narrow quantizer soft margin (`qpBase + 3`) to keep text sharp; under sustained congestion, steps resolution **down** first and resets QP back to `qpBase`, retiring the previous encoder cleanly and emitting a same-generation `stream` header plus an immediate IDR keyframe.
   - Only uses coarse QP (`> qpBase + 3`, up to `qpMax`) after reaching the lowest readable rung, and steps resolution back **up** after sustained calm (`>= 6s` with `>= 50%` byte-budget headroom).
2. **Seamless Hub & viewer reconfigure (`src/hub/remote-screen.ts`, `client/src/remote-screen-viewer.ts`)**:
   - The Hub enforces quality/aspect/codec invariants, rate-limits same-generation resolution updates (`>= 1500 ms`), and requires an immediate keyframe (`awaitingKey = true`) while keeping active viewing and control leases uninterrupted.
   - Legacy Hosts, legacy targets, legacy viewers, and current native iOS/Android shells (whose native media framing expects strictly increasing `streamGeneration`) do not opt in and retain exact fixed-resolution TCP behavior.
3. **Bounded automatic + manual keyframe recovery (`client/src/remote-screen-viewer.ts`, `client/src/RemoteScreenPanel.tsx`)**:
   - On transient `VideoDecoder` errors or corrupt packets on the TCP path, the viewer closes the broken decoder, ignores stale frames from that generation, and requests a fresh IDR keyframe (`{ type: "keyframe" }`, rate-limited to `600 ms`, up to 3 consecutive unrecovered attempts before failing closed with `screen_decode_failed`).
   - Users can also trigger a manual keyframe refresh via **More screen actions → Refresh frame** (`刷新画面`).
4. **Relay / Tailscale 4 Mbit/s cap evaluation**:
   - Per-session relay and Tailscale caps (`500 B/ms`, 4 Mbit/s) are **kept unchanged** pending owner confirmation after real-network measurements, as raising them increases VPS traffic cost.

### Simulated Phase 3 Comparison (Deterministic Fake Network, 60 fps target, 4 s, 12 KB/frame @ 1080p)

| Route | Fixed TCP (`adaptiveResolution: false`) | Adaptive TCP (`adaptiveResolution: true`) | UDP (`transport: "udp"`) |
| --- | --- | --- | --- |
| LAN direct (`40 Mbps`, `0%` loss) | Full 1080p, no skips | Stays full 1080p (`0` resizes) | Full 1080p |
| VPS relay (`4 Mbps`, `3%` loss) | Heavy pacing skips; fixed 1080p | Steps down (e.g. `1440×810`), fewer skips, higher FPS | Higher cap + no TCP HOL stall |
| Tailscale (`4 Mbps`, `2%` loss) | Heavy pacing skips; fixed 1080p | Steps down, fewer skips, higher FPS | Higher cap + no TCP HOL stall |
| Phone 4G/5G (`3.5 Mbps`, `5%` loss) | Heaviest pacing skips; fixed 1080p | Steps down, fewer skips, higher FPS | Lowest p95 latency under loss |

### Unverified Real-Hardware & Phase 4 Boundaries
- **Not verified locally**: real Windows target capture/encoding, real VPS relay UDP/TCP cross-network traversal, real Tailscale tunnel, and real cellular 4G/5G paired measurements.
- **Not implemented in this PR**: Phase 4 native OS capture/hardware encoding (`ScreenCaptureKit + VideoToolbox`, `WGC/DXGI`, HEVC/AV1 4:4:4) and native iOS/Android `HubScreenSession` same-generation `stream` support.
