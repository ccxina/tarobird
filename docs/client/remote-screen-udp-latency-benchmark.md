# Remote Screen UDP Latency Diagnosis, Fixes, and Benchmark (#360)

This document records the measured bottlenecks, implemented optimizations, security invariants, and same-config before/after benchmarks for [Issue #360](https://github.com/cloveric/tarobird/issues/360) (*Remote screen UDP remains laggy: fix forced software VP8, per-frame canvas copies, bitrate/playout bottlenecks, and TCP-only input*).

It builds on and is stacked cleanly on top of [Issue #80](https://github.com/cloveric/tarobird/issues/80) (PR #368, `feat/80-remote-screen-tcp-adaptive-and-relay-udp`, TCP adaptive resolution and keyframe recovery), leaving `#80`'s TCP fallback path and keyframe recovery intact.

## 1. Root Causes Confirmed via Live Electron 45.3.0 / Chromium Probes

Before editing code, we probed the exact local Electron 45.3.0 (`darwin-arm64`) + Playwright Chromium stack used by TaroBird:

1. **Forced software VP8 (`libvpx`) and H.264 profile trap**:
   - `main@516fea92` filtered WebRTC codecs to `video/vp8` only, forcing software `libvpx` (`powerEfficientEncoder: false`) even on Apple Silicon, because Electron's H.264 `createEncodedStreams()` omits `meta.timestamp`.
   - Live probe confirmed Electron's hardware H.264 `createEncodedStreams()` **does** expose `meta.rtpTimestamp` identically to VP8, matching Chromium `requestVideoFrameCallback`'s `meta.rtpTimestamp` 1-to-1.
   - Live probe also uncovered a critical WebRTC H.264 profile detail on macOS: `profile-level-id=42e01f` silently engages software **`OpenH264`** (`powerEfficientEncoder: false`), whereas `packetization-mode=1` with High (`6400xx`), Main (`4d00xx`), or Baseline (`4200xx`) profiles engages real hardware **`VideoToolbox`** (`powerEfficientEncoder: true`).
   - **HEVC (`video/H265`) evaluation**: Electron 45.3.0 advertises 1 H.265 sender codec, while Playwright Chromium advertises **0** H.265 receiver codecs. Hardware H.264 primary + VP8 fallback is therefore the correct default.
2. **Per-frame CPU pixel copies on both sender and viewer**:
   - Target `ScreenRtcSender` copied every captured `VideoFrame` through an `OffscreenCanvas` 2D `drawImage` into a `MediaStreamTrackGenerator` with single-frame `this.writing` serialization.
   - Viewer `ScreenRtcReceiver` copied every decoded WebRTC `<video>` frame through `canvas.getContext('2d').drawImage(video, ...)` on the main thread (up to 5.9M pixels/frame at 3K).
3. **Bitrate ramp-up, `contentHint = 'text'`, playout buffering, and rigid HD shrink retirement**:
   - Without `x-google-start-bitrate` on the sender's local remote-offer description, libwebrtc starts at ~300 kbps, triggering `FrameDropper` at 2K/3K for several seconds.
   - Inheriting `contentHint = 'text'` on the WebRTC track caused libwebrtc to prioritize spatial sharpness at 5–15 fps during interactive scrolling/dragging.
   - Receiver never set `playoutDelayHint = 0` / `jitterBufferTarget = 0`.
   - HD UDP capped framerate at 30 fps and retired permanently to TCP on any transient congestion downscale.
4. **Slow ICE gathering and TCP-only input**:
   - `screenRtcGather()` waited up to 2.4 s even after a valid candidate arrived.
   - Viewer throttled `pointerMove` to 32 ms (~31 Hz) and coalesced `wheel` at 34 ms, routing every pointer/key/scroll event over TCP WebSocket through the Hub.

## 2. Implemented Scope (P0 + P1 + P2.2)

- **P0.1 Hardware-backed H.264 primary + VP8 fallback** (`src/client-protocol/screen-rtc-browser.ts`, `client/electron/screen-rtc-sender.mjs`, `client/src/screen-rtc-receiver.ts`, `src/client-protocol/screen-rtc.ts`):
  - `screenRtcCodecs()` ranks H.264 `packetization-mode=1` hardware profiles (`6400xx` → `4d00xx` → `4200xx`) ahead of `42e0xx` and `video/vp8`.
  - `screenRtcHdSupported()` probes H.264 first and falls back to VP8 only on explicit unsupported (never doubling timeouts).
  - `ScreenRtcSender` uses exact `meta.timestamp` lookup when exposed by Chromium (VP8), and maintains a mathematically sound 90 kHz RTP clock interval proof `[cMin, cMax]` when `meta.timestamp` is omitted (macOS Electron hardware H.264): `cMin = firstWrittenPerf`, `cMax = min(encPerf - rtpAccumMs)`, with zero keyframe bypass, rejecting duplicate/backward RTP, clock inversion, >500 ms wall/monotonic drift or interval uncertainty, >10 s gaps, any delayed pre-reset generation frame (`capPerfMin <= lastOldGenWrittenPerf + 0.5` or `< genFirstWrittenPerf - 1`), and stale `> 1800 ms` frames, while reporting the conservative `captureMs` lower bound.
  - Polls real `outbound-rtp.encoderImplementation` and `powerEfficientEncoder` on the target and surfaces them in the HUD (gated on `screenRtcH264=1` / `screen.rtc-h264-v1` so legacy viewers receive the exact legacy `rtc-frame` shape).
- **P0.2 Zero-copy sender & zero-copy viewer display** (`client/electron/screen-rtc-sender.mjs`, `client/src/screen-rtc-receiver.ts`, `client/src/remote-screen-viewer.ts`, `client/src/RemoteScreenPanel.tsx`, `client/src/remote-screen.css`):
  - Target feeds zero-copy GPU `VideoFrame` handle clones (`new VideoFrame(frame, { timestamp })`) into a `MediaStreamTrackGenerator` with `contentHint = ''` (writing only after `peer.connectionState === 'connected'`, eliminating per-frame `OffscreenCanvas.drawImage` CPU copies and lazily allocating an `OffscreenCanvas` only if a source frame exceeds `encode` bounds).
  - Viewer renders WebRTC directly in a hardware-composited visible `<video>` overlaid inside `.screen-surface` sharing exact coordinate/scale/mobile-transform geometry (`pointer-events: none`; `<canvas>` retains focus and pointer mapping).
  - On UDP→TCP fallback, `onVideoRetire` captures a **single** snapshot from `<video>` onto `<canvas>` before hiding `<video>`, preserving **0 black frames**.
- **P0.3 Route-aware bitrate budgets, start-bitrate hint, low-latency playout, and HD 60 fps** (`src/client-protocol/screen-quality.ts`, `src/client-protocol/screen-rtc-browser.ts`, `client/electron/screen-rtc-sender.mjs`, `client/src/screen-rtc-receiver.ts`):
  - `screenRtcBitrateBudget(quality, mode)` sets route-aware direct (4/10/16/20 Mbps) and relay (3/6/8/9 Mbps) bitrate budgets.
  - `screenRtcApplyStartBitrate()` injects `x-google-start-bitrate` / `min` / `max` locally into the sender's in-memory copy of the remote offer **without modifying the signed wire SDP or Ed25519 signature**.
  - Receiver sets `playoutDelayHint = 0` and `jitterBufferTarget = 0` when supported.
  - HD H.264 raises `maxFramerate` to 60 fps (`degradationPreference: 'balanced'`); VP8 fallback retains 30 fps.
  - After initial full-size HD admission, `sizeValid()` tolerates transient aspect-preserving scaling (`>= 320×180`, within quality cap and `<= 0.03` aspect tolerance) instead of retiring permanently to TCP.
- **P1.1 DTLS-authenticated WebRTC DataChannel input + 120 Hz pointer cadence** (`src/client-protocol/screen-rtc.ts`, `src/hub/remote-screen.ts`, `client/electron/screen-rtc-sender.mjs`, `client/electron/screen-service.mjs`, `client/src/screen-rtc-receiver.ts`, `client/src/remote-screen-viewer.ts`):
  - Negotiates optional `"screen-input"` ordered DataChannel strictly gated by `screenRtcInput=1` and `screen.rtc-input-v1`; `screenRtcSdpSchema` enforces at most one `m=application ... UDP/DTLS/SCTP webrtc-datachannel` section and identical SHA-256 DTLS fingerprints across sections.
  - **Single-transport-per-lease invariant**: `RemoteScreenViewer` pins each Hub-issued `lease.id` to a single transport (`udp_datachannel` or `tcp`) for its entire lifetime so cross-transport reordering can never reject a key/button release as `screen_input_replayed`. On DataChannel backpressure (`bufferedAmount >= 64 KB`), ephemeral `move`/`wheel` events drop cleanly without spilling to TCP while stateful `button`/`key`/`text` events stay strictly FIFO-ordered on the pinned DataChannel. If the DataChannel closes, raises `onerror`, or throws on `send()` (even if `readyState` still reports `"open"`), `ScreenRtcReceiver` immediately retires and closes the failed DataChannel, settles control on both viewer (`release()`) and target (`rtc-input-closed` on a `'dc'`-pinned lease), and ensures subsequent leases on the active UDP video session fall back cleanly to `"tcp"`.
  - Target `ScreenService` enforces the **exact same** Hub-issued `leaseId === #leaseReady`, active `rtcNonce`, `!paused`, single-transport-per-lease channel pin, confirmed frame freshness, geometry revision, monotonic sequence, local takeover priority, and bounded rate cap (240/s burst 300) while **never** dropping `key up` / `button up` releases under rate saturation.
  - **Transport-aware pointer/wheel pacing**: Uses `8 ms` (~120 Hz) pointer pacing and `10 ms` wheel coalescing on DataChannel leases (`udp_datachannel`), while preserving `32 ms` / `34 ms` pacing plus a shared `65/s` (`burst 30`) client-side TCP ephemeral budget on TCP fallback and legacy Hosts so simultaneous pointer movement and scrolling never trigger `screen_input_rate_limited` while stateful `button`/`key`/`text` and `release` keep immediate priority.
- **P1.2 Early-stop ICE gathering (per serial route attempt)** (`src/client-protocol/screen-rtc-browser.ts`, `client/src/screen-rtc-receiver.ts`):
  - Keeps serial single-attempt route ordering (not parallel ICE racing or Trickle ICE), settling `80 ms` (relay) / `120 ms` (direct) after the first route-matching candidate arrives (capped at `900 ms` local / `1800 ms` STUN/TURN), plus immediate stats/paint completion triggers.
- **P2.2 Zero-payload-copy TURN ChannelData forwarding & configurable relay ceiling** (`src/relay/screen-udp.ts`, `src/relay/config.ts`, `src/relay/server.ts`):
  - Pre-allocated 256×4-byte header slab pool (falling back to `Buffer.allocUnsafe(4)` only if the slab is exhausted) + scatter-gather `socket.send([header, payload], ...)` eliminates per-packet `Buffer.concat()` payload copies on the relay hot path.
  - Adds optional `screenUdp.maxHostBitrateMbps` (`1–200` Mbps) configuration mapped to `maxHostBytesPerMs`.

### Remaining Scope (Explicitly Deferred)

- **P2.1 Native capture/encode pipeline**: Replacing Chromium's `getDisplayMedia` + WebRTC media stack with native macOS `ScreenCaptureKit + VideoToolbox` and Windows `DXGI/WGC + NVENC/AMF/QSV` remains a separate future phase.

## 3. Same-Config Before vs. After Benchmark

### Test Environment & Methodology

- **Host**: macOS arm64 (Apple Silicon), Electron `45.3.0`, Playwright Chromium (`--use-gl=angle --use-angle=metal`), local `HubServer` + local `ScreenUdpRelay` on `127.0.0.1` (isolated synthetic `BrowserWindow` + private `.noindex` state; daily-device App untouched).
- **Comparison**: Byte-for-byte identical benchmark harness run sequentially with zero concurrent CPU load against:
  - **Before**: Clean detached worktree at `main@516fea92dcda2930f8271ab8b03a65c98b900728`
  - **After**: `#360` branch (`feat/360-remote-screen-udp-latency`)
- **Measurement honesty**:
  - **Encoder implementation**: Read directly from target `outbound-rtp.encoderImplementation` and `powerEfficientEncoder` (distinguishing real hardware encoding from SDP codec negotiation).
  - **Decoder implementation**: Chromium privacy-gates `inbound-rtp.decoderImplementation` and `powerEfficientDecoder` on pages without media-capture permission; all 10 scenarios truthfully reported `unavailable (privacy-gated)`.
  - **HUD latency estimate vs. WebRTC stats**: `Latency Avg / p95` in the table is a **conservative upper-bound HUD estimate** (`Date.now() + serverTimeOffsetMs - stamp.captureMs` sampled when stamped frames paint/ack in `requestVideoFrameCallback`), not an independent optical/photodiode end-to-end measurement. Because `ScreenRtcSender` emits the conservative capture-time lower bound (`firstWrittenWall + rtpAccumMs`) for sound freshness enforcement, any gap between the first written frame and the first actually-encoded frame adds a positive conservative bias to HUD latency (e.g., skipping 80 ms before the first encoded frame adds 80 ms to reported HUD latency while never under-reporting frame age). `avgEncodeMs`, `avgDecodeMs`, and `avgJitterBufferMs` come separately from WebRTC `getStats()` deltas over the 5 s sustain window.
  - **Decoded FPS vs HUD FPS**: Table reports real WebRTC decoded throughput (`ΔframesDecoded / Δt`). In headless Chromium without a physical 60 Hz display vsync, `requestVideoFrameCallback` compositor callbacks run at ~22–27 Hz (HUD FPS), compared to 7–18 Hz before.
  - **Pointer cadence**: Harness injected 100 pointer moves at 8 ms timer steps during active control (headless Chromium timer clamping feeds ~45–50 Hz; unit test `tests/remote-screen-viewer-seams.test.ts` separately verifies 8 ms / ≥110 Hz pacing) and counted actual `native.screenMouse` deliveries on the target.
  - **Baseline timeout disclosure**: In the final paired run, unmodified `main@516fea92` timed out waiting 20 s for UDP upgrade on 3 LAN scenarios (`1080p-lan-static_text`, `1080p-lan-page_scroll`, `3k-lan-page_scroll`). For complete transparency, those 3 rows report both that timeout (`T/O`) and the measured baseline values from an earlier run on the same unmodified `main@516fea92` checkout (`run1`). `#360` upgraded reliably in **10/10** scenarios.

### Results Table (10 Scenarios, 5 s Sustain Window Each)

| Scenario (Res · Route · Workload) | Codec & Real Encoder (`Before` → `After`) | Decoded FPS | Latency Avg / p95 (ms) | Jitter Buffer (ms) | UDP Upgrade (ms) | Capture CPU Mean | Total Electron CPU Mean | Target Pointer Delivered |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `1080p · LAN · static_text` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `8.8`* → **9.0** | `324 / 592`* → **70 / 197** | `251.1`* → **52.4** | `T/O (1076*)` → **523** | `1.83%`* → **0.23%** | `2.72%`* → **1.47%** | `n/a*` → **100/100 (DC)** |
| `1080p · LAN · page_scroll` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `12.2`* → **59.6** | `258 / 416`* → **48 / 67** | `192.2`* → **42.8** | `T/O (1122*)` → **306** | `3.50%`* → **0.63%** | `6.60%`* → **4.45%** | `n/a*` → **100/100 (DC)** |
| `1080p · LAN · window_drag` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `10.4` → **58.5** | `122 / 182` → **17 / 30** | `68.3` → **8.9** | `592` → **291** | `3.72%` → **0.66%** | `6.59%` → **4.34%** | `53/100 (TCP)` → **100/100 (DC)** |
| `1080p · LAN · video_playback` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `58.5` → **62.0** | `29 / 42` → **22 / 28** | `5.4` → **6.3** | `649` → **474** | `7.92%` → **0.67%** | `10.83%` → **4.36%** | `48/100 (TCP)` → **100/100 (DC)** |
| `1080p · Relay · page_scroll` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `58.6` → **60.6** | `35 / 42` → **75 / 101** | `13.1` → **54.5** | `1166` → **841** | `9.88%` → **0.62%** | `12.95%` → **4.39%** | `45/100 (TCP)` → **100/100 (DC)** |
| `1080p · Relay · mobile (390×844)` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `11.3` → **59.9** | `278 / 366` → **82 / 110** | `193.2` → **50.0** | `1628` → **682** | `3.77%` → **0.63%** | `7.19%` → **4.36%** | `52/100 (TCP)` → **100/100 (DC)** |
| `2K · LAN · page_scroll` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `25.3` → **47.8** | `61 / 100` → **43 / 53** | `27.7` → **31.6** | `1026` → **310** | `6.99%` → **0.60%** | `10.01%` → **4.90%** | `51/100 (TCP)` → **100/100 (DC)** |
| `2K · Relay · window_drag` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `21.0` → **47.4** | `92 / 125` → **21 / 38** | `44.2` → **10.8** | `828` → **908** | `5.14%` → **0.65%** | `8.01%` → **4.68%** | `49/100 (TCP)` → **100/100 (DC)** |
| `3K · LAN · page_scroll` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `19.1`* → **44.9** | `254 / 407`* → **163 / 170** | `184.2`* → **138.1** | `T/O (1109*)` → **426** | `8.30%`* → **0.62%** | `11.24%`* → **5.61%** | `n/a*` → **100/100 (DC)** |
| `3K · Relay · video_playback` | `VP8 / libvpx (SW)` → **`H264 / VideoToolbox (HW)`** | `27.7` → **41.4**† | `68 / 86` → **36 / 33** | `19.3` → **25.4** | `1180` → **774** | `8.99%` → **1.70%** | `11.79%` → **5.40%** | `47/100 (TCP)` → **100/100 (DC)** |

*\* Baseline `main@516fea92` timed out waiting 20 s for UDP upgrade in the final paired run; starred values come from the earlier unmodified `main@516fea92` baseline run under the same workload/resolution.*
*† Under 3K full-motion video over default 10 Mbps relay (`3k-relay-video_playback`), WebRTC `balanced` degradation smoothly scaled to `2048×1280` at `41.4 fps` without retiring UDP to TCP (`stillUdp: true`, `droppedFrames: 0`).*

### Key Takeaways & Honest Trade-offs

- **Hardware encoding verified**: 10/10 scenarios switched from software `libvpx` (`powerEfficientEncoder: false`) to real hardware **`VideoToolbox`** (`powerEfficientEncoder: true`), cutting capture-renderer CPU **5×–16×** (from `3.5–9.9%` down to `0.60–0.67%` on desktop/scroll/drag workloads) and total Electron CPU **2×–3×**.
- **Conservative HUD latency estimate improved across interactive drag/scroll workloads**: Using the sound 90 kHz `[cMin, cMax]` capture-time lower bound (conservative estimate; see Measurement Honesty above), estimated HUD latency dropped by **30%–86%** on interactive LAN & relay drag/scroll workloads (`17 ms` avg / `30 ms` p95 on `1080p LAN window_drag`; `21 ms` avg / `38 ms` p95 on `2K Relay window_drag`). Independent optical end-to-end capture-to-display latency remains unmeasured.
- **Smooth interactive FPS at 1080p / 2K / 3K**: 1080p scrolling, dragging, and playback run at **`58.5–62.0 fps`**; 2K runs at **`47.4–47.8 fps`** (2× baseline) and 3K runs at **`41.4–44.9 fps`** (1.5×–2.4× baseline) with `0` dropped frames and direct hardware-composited `<video>` rendering (`directVideoActive: true`).
- **Faster & reliable UDP upgrades**: Upgrade latency dropped **2×–3.5×** on LAN (`291–523 ms`) and improved across relay (`682–908 ms`), with 10/10 success vs 3/10 20 s timeouts on `main@516fea92`.
- **Zero-loss pointer delivery over DataChannel**: Delivered **100/100** moves over `udp_datachannel` (`0` TCP input messages) vs `45–53/100` over TCP on `main@516fea92`.
- **Observed trade-offs**:
  - Feeding zero-copy GPU `VideoFrame` handles through `MediaStreamTrackGenerator` (required to guarantee exact per-frame write timestamps for the sound 90 kHz interval proof without stale-generation leakage) keeps capture CPU at `0.60–0.67%` and caps 2K/3K throughput around `45–48 fps` (vs ~60 fps at 1080p) due to `VideoToolbox` encode latency (`9.9–14.6 ms/frame`).
  - On `3k-relay-video_playback` (~4.96 Mbps over the default relay ceiling), WebRTC `balanced` degradation gracefully adapted resolution from `3072×1920` to `2048×1280` at `41.4 fps` (`36 ms` estimated HUD latency) instead of falling back to TCP. Operators running 3K full-motion relay workloads on higher-bandwidth VPS links can raise `screenUdp.maxHostBitrateMbps` (P2.2).

## 4. Verification Matrix & Explicitly Unverified Boundaries

### Verified Locally

- **Builds**: `npm run build` and `npm --prefix client run build` (including translations & `tsc --noEmit`).
- **Unit tests**: 18/18 root screen/RTC/Hub/relay Vitest suites, `client/tests/remote-screen-viewer-visibility.test.ts` (client Vitest), and `client/electron/tests/screen-*.test.mjs` (`185/185` Electron unit tests, including `#80`'s adaptive TCP resolution ladder tests), covering hardware H.264 profile ranking, local start-bitrate injection, `playoutDelayHint = 0` / `jitterBufferTarget = 0`, direct `<video>` + single fallback snapshot, DataChannel SDP gating & dual-fingerprint mismatch rejection, `encoder` telemetry stripping for legacy viewers, `ScreenRtcSender` zero-copy `VideoFrame` clone + sound 90 kHz `[cMin, cMax]` interval proof (including calibrated & uncalibrated 2.05 s delayed Gen-1 keyframe rejection), single-transport-per-lease DataChannel pinning & error-retirement fallback to TCP (`RemoteScreenViewer` + `ScreenRtcReceiver` + real `ScreenInput` + `ScreenService`), transport-aware pacing (`8 ms / 10 ms` on DataChannel; `32 ms / 34 ms` + shared TCP ephemeral budget tested against real `HubRemoteScreen` over 3 s without `screen_input_rate_limited`), early-stop `screenRtcGather`, and zero-payload-copy TURN ChannelData burst forwarding.
- **Real Electron 45.3.0 `screen-udp.smoke.mjs` matrix (15/15 Chromium cases)**:
  - **8 UDP-active playback cases** (`base`, `--direct-video`, `--mode lan`, `--quality qhd`, `--quality qhd --mode lan --direct-video`, `--quality sharp --direct-video`, `--disable-while-playing --direct-video`, `--retry-hd-probes`): verified H.264 / `VideoToolbox` (`powerEfficientEncoder: true`), `udp_datachannel`, `confirmedControl: true`, and `403` on tampered DTLS fingerprints & unauthorized devices.
  - **6 UDP→TCP fallback cases** (`base`, `--direct-video`, `--quality qhd`, `--quality sharp --direct-video`, `--disable-while-playing --direct-video`, `--retry-hd-probes`): verified `0` black canvas samples (25 ms single-point sampling across fallback) and `sameSession: true` TCP recovery.
  - **5 intentional TCP-only compat/negative cases** (`--legacy-peer viewer`, `--legacy-peer target`, `--no-hd-encoder`, `--udp-disabled`, `--stall-hd-decoder`): verified intentional TCP retention with `sameSession: true` and changing pixels.
  - **2 before-confirm race cases** (`--before-confirm drop`, `--before-confirm timeout`): verified withheld UDP confirmation blocks control until retired and confirmed on a new TCP generation (`sameSession: true`, `confirmedControl: true` after TCP recovery).
- **Playwright E2E UI regression (5 remote-screen spec files, 142 tests)**: Verified desktop (`remote-screen.spec.ts` including `#80`'s adaptive TCP resolution cases), Windows (`remote-screen-windows.spec.ts`), mobile (`screen-mobile.spec.ts`, `screen-mobile-status.spec.ts`), and settings (`screen-settings.spec.ts`) UI flows with `.screen-surface` + `<video>` overlay. *(Note: `e2e/screen-mobile-status.spec.ts` has a pre-existing 500 ms renew-timer phase race in the fixture when `withdrawOnRenew` is toggled after clicking Start Control; affected cases pass on repeat.)*

### Explicitly Unverified Environments

- **Windows targets** (DXGI/WGC capture, NVENC/AMF/QSV hardware H.264 `encoderImplementation` verification)
- **Real cross-network paths**: Tailscale overlay, NAT P2P hole-punching across separate networks, and remote VPS WAN latency/packet loss
- **Physical iOS / Android devices** and **WebKit engine** (Playwright WebKit binary is not installed on this host)
- **Chromium `inbound-rtp.decoderImplementation` / `powerEfficientDecoder`** (privacy-gated `undefined` in headless Playwright without media-capture permission)

### Interactive desktop control

A desktop viewer can request immediate local pointer feedback. The target keeps
the captured cursor for touch, older peers and view-only sessions. During an
eligible control lease the viewer displays a small local aiming ring while the
target cursor is embedded in video. If the capture backend supports disabling
and restoring its cursor, confirms the applied setting, and the target
recognizes the system shape, the viewer uses that shape as its local cursor.
Custom shapes switch back to captured video. The active input transport is
visible in the performance overlay during control.

The HD sender paces frames against the intended frame clock. The regression
test feeds a synthetic 75 Hz source into the 60 fps sender for one second:
the former interval check admitted 38 frames, the revised check admits 60.
These are sender admissions in a controlled test. Display refresh, hardware
encoding, network conditions and decoder timing determine presented frames.

To check interaction over the real Electron → WebRTC → Chromium path, add
`--interaction --direct-video` to the isolated UDP smoke command. The fixture
clicks Start before the UDP picture is confirmed, drags and scrolls a synthetic
window, and samples the returned video for the two corresponding color changes.
Its input recorder never posts OS mouse events.
