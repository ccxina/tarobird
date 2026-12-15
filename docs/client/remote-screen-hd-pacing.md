# HD screen playback and congestion

## Where 30 FPS comes from

A 60 Hz desktop can produce 60 fresh pictures per second during motion. A
static desktop can produce very few. Compare the source counter, encoded
frames, decoder output and **distinct visible** frame counters separately.
The RTP capture receipts are rate limited to about one per 40 ms. Counting
receipts as displayed frames gives a misleading rate.

| Path | 2K | Up to 3K |
| --- | --- | --- |
| Maximum picture | 2560 × 1440 | 3072 × 1920 |
| HD UDP with H.264 in the answer | 60 FPS | 60 FPS |
| HD UDP without H.264 in the answer | 30 FPS | 30 FPS |
| UDP encoder ceiling on LAN, Tailscale and P2P | 16 Mbit/s | 20 Mbit/s |
| UDP encoder ceiling on relay | 8 Mbit/s | 9 Mbit/s |
| Adaptive TCP H.264 encoder rates tried | 60, 30, 15 FPS | 60, 30, 15 FPS |

See [quality budgets](../../src/client-protocol/screen-quality.ts),
[HD negotiation](../../src/client-protocol/screen-rtc.ts) and
[sender parameters](../../client/electron/screen-rtc-sender.mjs).
The capture service checks encoder support at the actual size. TCP can
fall to half the initial dimensions on both axes when byte or flight
credit runs out. The 4 Mbit/s Hub route in the lab leaves roughly
425,000 bytes per second for paced TCP video, about 7 KB per picture
at 60 FPS. The higher direct TCP budget requires separate negotiation.

In a 10 s unshaped video sample on the initial PR revision, a 2K
H.264 stream decoded 55.5 FPS but the viewer saw 34.5 FPS. At 3K the
corresponding rates were 60 and 43.2. The viewer measured distinct
source counters at each refresh. WebRTC stats span the interior samples
of each window, so the two rates are diagnostic and have slightly
different endpoints. Hardware encoding and a fast link alone did not
eliminate the gap.

## Source comparisons

These are code observations at pinned revisions. We did not run the
other applications against this test source.

- KuKu Remote separates [requested and effective FPS](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/server.rs#L13504-L13533).
  Manual requests reach 144. Preset caps and dynamic feedback can lower
  this substantially. Its [bitrate controller](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/server.rs#L13660-L13780)
  accounts for the route and short edge. For example, Ultra with a
  manually selected 1400–1999 pixel height starts from a 24–60 Mbit/s
  LAN range. At the [macOS capture boundary](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/macos_capture.m#L221-L249)
  it sets ScreenCaptureKit cadence and asks VideoToolbox for a half-second
  burst limit at 1.35 times the target rate. It [avoids most RGBA copies](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/macos_capture.m#L995-L1014)
  when hardware encoding succeeds. Its [viewer](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src/App.tsx#L7996-L8025)
  closes an obsolete pending picture and either draws immediately or
  schedules the latest one for refresh. Its [custom UDP implementation](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/crate/src/udp_fast.rs#L50-L117)
  can suppress parity when the path is clean.
- [Moonlight Qt](https://github.com/moonlight-stream/moonlight-qt/blob/c8b3e89113a08457ca3ec0d17a8dbc822f3d581e/app/streaming/video/ffmpeg-renderers/pacer/pacer.cpp#L237-L289)
  examines recent queue depth and drops surplus pictures before the
  next display deadline. [Sunshine](https://github.com/LizardByte/Sunshine/blob/0ed8e057611873a73e74a2e8653c4405a074b518/src/stream.cpp#L1854-L1937)
  paces groups of packets within a frame and generates recovery data.
  [Moonlight's receiver](https://github.com/moonlight-stream/moonlight-common-c/blob/268247a0165e806bfd842b4adb2442b269213e04/src/RtpVideoQueue.c)
  handles packet recovery separately from display pacing.
- [RustDesk](https://github.com/rustdesk/rustdesk/blob/db75331268219adedc271704aab150f109ed751c/src/server/video_qos.rs#L95-L171)
  waits for repeated congestion signals under ordinary conditions, gives
  bitrate reduction a chance to work, and monitors whether restored FPS
  immediately causes another backlog.

## Changes in TaroBird

The desktop sender already passes GPU frame handles to WebRTC at matching
dimensions. Chromium owns the UDP encoder, packet pacing and retransmission.
A second custom packet recovery protocol would duplicate that work and
require a wire change. The changes here stay at the boundaries the App
controls.

1. **Presentation.** Keep the direct video overlay until the route and
   first frame are confirmed. Two consecutive 450–1000 ms windows must
   each decode at least 40 FPS and paint more than zero but less than
   55 FPS and 85% of decoded frames. On a supported runtime the
   [frame pacer](../../client/src/screen-frame-pacer.ts) then reads the
   decoded track. It paints a free refresh immediately and keeps just
   the latest spare picture between refreshes. A canvas copy can cost
   GPU time and up to another display interval in normal operation.
   Missing RTP metadata, an unavailable processor or a reader stall
   with advancing video callbacks returns rendering to the video element.
   A superseded frame is closed without a receipt. The original route,
   timestamp, generation, geometry and control checks still apply.
2. **Congestion.** A LAN address can hide a slow link. A pinned estimate
   permits quick hardware bursts but can sustain a retransmission storm.
   The sender samples local counters during motion and relinquishes the
   pin after two consecutive intervals dominated by retries at or above
   the encoder budget. A clean keyframe burst alone cannot trigger this.
   Other routes retain standard WebRTC adaptation. TCP preserves credit
   for resize keyframes and applies temporary quantizer pressure to
   oversized deltas at the last size. This trades some motion detail for
   fewer long waits.
3. **Recovery.** Hold only the latest direct picture metadata while
   waiting for ICE statistics. Positive verification and its matching
   stamp are both required. If fresh stamps continue without painting for
   three seconds, fall back to TCP. Preserve the capture track's timestamp
   on generator writes. Chromium retains the OS capture time on a cloned
   picture and uses the supplied timestamp on a canvas picture. Replacing
   the latter with page uptime can make a keepalive appear days older
   than the previous picture. A persistent backwards clock jump in the
   hardware timestamp proof also retires the peer. A single late
   sample, duplicates and normal RTP wrap are tolerated. Restarting TCP
   resets the resize cooldown so a previous session timer cannot send a
   new size inside the Hub's 1.5 s exclusion window.

## Native capture on desktop

[KuKu's macOS callback](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/macos_capture.m#L761-L805)
passes an image buffer to VideoToolbox. Its
[Windows backend](https://github.com/kukuvm/kuku-remote/blob/b79ce987abc3030cae05e74395fa36babd8a3707/src-tauri/src/desktop_host_windows.rs#L8550-L8715)
can switch between DXGI Desktop Duplication, Windows Graphics Capture
and GDI. TaroBird can similarly own the source. Its existing WebRTC
sender takes a video track, so injecting a native H.264 bitstream would
also require changing the media transport and its frame receipts. The
desktop change keeps both encoders and delivers GPU-backed VideoFrames
to them through [Electron sharedTexture](https://www.electronjs.org/docs/latest/api/shared-texture).

- On macOS 13+ the [ScreenCaptureKit producer](../../client/src-desktop-native/src/screen_surface.m)
  selects the granted display by ID, checks existing capture access and
  holds the BGRA pixel buffer until the final GPU reference is released.
  [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos)
  scales to the requested size. The capture interval allows four extra
  samples per second to cover refresh jitter. Output remains capped at 60.
- On Windows the [WGC producer](../../client/src-desktop-native/src/surface_windows.rs)
  binds the monitor device identity and physical rectangle to the
  advertised display revision. Admission, media attachment and native
  capture recheck that identity, including after a pause. The identity
  stays private to the target. A laptop can report a forced internal
  output with no monitor interface. Only when both Windows APIs report
  one display and the active internal path matches the same GDI name
  may its source and target adapter identifiers and endpoint IDs stand
  in for that interface. A missing or ambiguous identity prevents a
  native probe. A changed identity invalidates the old display binding.
  The producer uses a free-threaded
  [capture frame pool](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture)
  and a bounded D3D11 texture pool. A GPU copy with a fence makes each
  shared handle independent of the short-lived WGC frame. A size mismatch
  (including 4K to 2K scaling), unsupported API or failed device setup
  leaves Chromium in charge. The Windows WARP test checks the handles,
  pixels and reuse on a second device. It does not exercise monitor
  capture, hardware encoding or the Electron GPU process.
- Only the desktop main process chooses the source and sees native
  handles. The sandbox receives transferable frames for its current
  binding. At most three surface leases are in flight, plus a replaceable
  pending sample. Pausing drops the stream. On resume a fresh binding
  rejects late frames. The renderer acknowledges takeover only when it
  claims the source. Errors before that point leave the browser track
  running. A native error after takeover ends the session.
  A blocked transfer has a deadline while a static desktop can stay idle.
  Audio, input grants, CLI behavior and the wire protocol are unchanged.

The HD request specifies both ideal and maximum frame rate. Only HD
sessions requesting 60 FPS without a separately controllable cursor
qualify. Two consecutive 500–800 ms intervals of 22–38 real capture FPS
trigger one comparison. Keepalives do not count. The original stream
continues until the renderer measures at least 46 native FPS over
500–800 ms. If the first complete sample is too slow, allow one more
independent sample on the same source within the existing timeout.
Recheck the original cadence, generation, display revision and live track
at takeover. If a stream reset interrupted measurement while the same
display is still slow, discard the stale result and allow one fresh
comparison with a new binding. Each binding has a 1.8 s deadline. A
second interruption, failed comparison or timeout retains the original
stream. Never infer the speed of a desktop from static content.

The TCP fallback rate previously limited the WebRTC probe. Probe the HD
H.264 capture target independently, with level 5.2 for 3072 × 1920 at
60 FPS and 5.1 at 30 FPS. Try a lower known TCP rate only on explicit
rejection. VP8 stays at 30 FPS or less. On adaptive routes the sender
ramps from the observed source FPS over 2.4 s to limit a burst at
takeover. A LAN sender that already relinquished its pinned estimate
after congestion takes 4.8 s. A healthy pinned LAN can step up immediately.
On the 3K relay path, WebRTC gets a resolution preference to preserve
desktop detail within the existing 9 Mbit/s ceiling. Under load this
can trade frame rate for sharpness. Other HD paths stay balanced.

## Reproducing the lab

Use Node 24 with the project dependencies, an isolated lab directory and
an Electron binary. Repeat with `QUALITY=qhd` and `QUALITY=sharp`.
The following shell variables designate a scratch directory, the executable
and a local non-loopback interface address. Keep the generated logs local.

```sh
node --import tsx client/electron/tests/screen-lan-bench.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --target-app-trials --bind 127.0.0.1 --local-viewer headless \
  --plan '{"rounds":1,"transports":["udp","tcp"],"scenarios":[{"name":"static","seconds":2,"settleMs":250},{"name":"video","seconds":10,"settleMs":0},{"name":"scroll","seconds":6,"settleMs":0}]}'

node --import tsx client/electron/tests/screen-lan-bench.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --target-app-trials --bind 127.0.0.1 --local-viewer headless \
  --shape-kbps 8000 --shape-queue-ms 100 --local-shape-ip "$LOCAL_IPV4" \
  --plan '{"rounds":1,"transports":["udp"],"scenarios":[{"name":"static","seconds":3,"settleMs":250},{"name":"video","seconds":15,"settleMs":0},{"name":"scroll","seconds":5,"settleMs":0}]}'
```

The local shaper keeps the page and isolated Hub on loopback. Only the
UDP shaper uses the selected interface and accepts datagrams from that
address. Check that each UDP run actually connected, then examine
`presentedFps`, first-second `series[0].frames`, `stalls100`,
`glassLatencyMs`, final dimensions and the sender's minimum frame size.
Intervals between fresh pictures exclude the wait before the first
motion frame. A lower count of visible pictures in the first second
can reveal a freeze that is missing from the interval count. A static
screen and repeated counters do not count as fresh motion.

## Delayed control messages

For a separate relay test, add 120 ms of delay only to frame metadata
after the initial picture and control checks. The fixture checks for
progress in both decoded and confirmed frames every second, then interrupts
the media path and checks same-session TCP fallback. Repeat at both sizes.

```sh
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$LAB" --electron "$ELECTRON" --quality "$QUALITY" \
  --mode relay --direct-video --interaction --sustain-seconds 8 --delay-stamps
```

Matching only the latest frame failed this check while ICE remained
connected and video kept decoding. The receiver now matches recent
successful paints by exact timestamp. The history is bounded by attempt,
age and count. It contains no pixels and does not extend the Host's
control freshness window.

## Reproducing a slow browser source

Use a separate lab build in a private scratch directory. Its monitor
path is compiled out. It accepts only the fixture's own window. The
normal add-on rejects window IDs. On macOS the fixture uses the current
process content API available from 14.4. On Windows use the built DLL
instead of the dylib and a desktop with WGC and hardware D3D11.

```sh
export CARGO_TARGET_DIR="$LAB/surface-target.noindex"
cargo build --locked --lib --features screen-lab \
  --manifest-path client/src-desktop-native/Cargo.toml
cp "$CARGO_TARGET_DIR/debug/libtarobot_desktop_native.dylib" "$LAB/surface-lab.node"
```

Run the LAN command above with `--limit-browser-capture`, then repeat
with both `--limit-browser-capture` and `--surface-lab "$LAB/surface-lab.node"`.
Only the Chromium source is constrained to 30 FPS. The synthetic content,
native source, encoders and viewer keep their original timing. Confirm
`native surface active` in the target log separately for each transport.
Run with only `--surface-lab` for a healthy-source control. The relay
smoke command accepts `--surface-lab "$LAB/surface-lab.node"`, applies
the same browser constraint and asserts takeover. Use a sustained window
long enough for the comparison and warm-up.

The benchmark counts distinct pictures at the viewer. Relay smoke FPS
counts decoded frames and checks confirmed control separately. Avoid
comparing these two counters directly. The synthetic window cannot
establish a real monitor or WAN frame rate.
