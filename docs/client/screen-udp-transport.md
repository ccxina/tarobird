# Experimental UDP screen transport

[Issue #80](https://github.com/cloveric/tarobird/issues/80) adds an opt-in
Host policy. New viewers and capture services negotiate the feature when a
screen session opens. The existing **UDP boost (experimental)** checkbox is
off by default and uses the saved Host preference. Off means TCP at every
quality. On applies to 720p, 1080p, 2K and Up to 3K alike. A session upgrades
only after both peers support its selected quality and UDP delivers a verified
picture. Turning the checkbox off retires UDP for the current viewing session
and keeps it on TCP. To use UDP again, turn the checkbox on and reopen screen
viewing to start a new session. The existing screen grant, device membership,
capture permission and control lease apply on every route.

On TCP, an adaptive stream that can still step down in resolution reserves
up to half its burst budget for the keyframe that starts the next size.
The reserve uses the last keyframe size. When the remaining delta budget
falls below a quarter of the burst, quantizer-mode encoders can use the
existing three-point QP margin for motion immediately. At the smallest
supported size, a recent oversized delta and low burst credit can raise
the next delta's QP by three or six, within the profile ceiling. Text may
soften briefly. Keyframes keep their normal QP. The output gate still charges
the actual size of every packet. Starting a TCP stream, including after
UDP failure, starts a new size-change cooldown to match the Hub.

The viewer starts with TCP while it attempts LAN, Tailscale, UDP hole punching
through the configured VPS STUN endpoint, and paired VPS UDP forwarding in
that order. The Hub accepts offers only for an active screen session. It
verifies a device signature over the attempt, viewer and SDP, including the
DTLS fingerprint. The authenticated Hub returns its signature over both
descriptions and the exact viewer and target identities. Signaling uses the
existing pinned Hub API and the private target service socket. WebRTC
authenticates the advertised certificates and carries the video over DTLS-SRTP.

The viewer switches after painting a video frame matched to the target's RTP
timestamp, with UDP confirmed by the selected ICE pair. A receipt for that
frame goes through the existing control connection. The target confirms its
original capture time and geometry before a control lease can use the frame.
On viewers with a hardware-composited `<video>` overlay, WebRTC normally
renders directly. If the first picture arrives before route statistics, the
viewer keeps its dimensions and RTP timestamp until positive verification.
Only a matching stamp for the latest picture can start playback. An invalid
route discards the waiting picture.

Once playback is confirmed, the UDP picture may outrun its control message
by several refreshes. For each active attempt the viewer remembers up to
64 recent paint times keyed by exact RTP timestamp. A late match for an
earlier picture is eligible for 500 ms. The sequence must advance and the
picture must have been drawn successfully. A dropped frame cannot authorize
input. Latency uses the time of that paint. This history never starts
playback or promotes a probe. The generator preserves the capture
track clock across OS frames and canvas keepalives. A persistent backwards jump in the
sender's H.264 RTP clock retires that attempt without assigning new
capture times to unverified pictures.

After confirmation, a sustained gap between decoded and displayed frames
can activate [refresh pacing](remote-screen-hd-pacing.md) on viewers that
supply exact per-frame RTP timestamps. That path draws onto the canvas and
keeps the latest drawing during fallback. When retiring direct playback,
the viewer takes a best-effort snapshot onto the canvas before detaching
the video.
After the first UDP picture the viewer watches for a video-only stall.
If the target keeps reporting new encoded frames for three seconds without
a single new paint, the viewer returns to TCP and schedules the usual UDP
retry. A gap longer than 1.5 seconds between new stamps starts the check
over. A paint clears it. This lets an idle screen stay on UDP and handles
video loss even when ICE and the input channel remain healthy.

If UDP stalls after a frame stamp was forwarded, the Hub requests a fresh TCP
keyframe even if the UDP frame was never confirmed. Control then requires a
fresh confirmed frame of the new generation. In Auto the viewer also returns
to TCP by itself when UDP is clearly slower (`client/src/screen-transport-gate.ts`):
in a 5 s window holding at least 30 stamped UDP frames, each half of the
window must have a median capture-to-display latency above the larger of
150 ms and this session's TCP median plus 100 ms. The viewer then holds UDP
off for 60 s, the next time 180 s, after that 600 s, shows "UDP was slower.
Using TCP." and tries UDP again when the hold ends. Choosing UDP bypasses the
gate; any change of the choice starts it over. A still screen never trips it,
and neither does a session whose control would end with the transport change
(a pending Start, or an older Host without control hand-over). The HUD classifies the selected
ICE pair when the browser exposes sufficient evidence and shows the target's
reported WebRTC `encoderImplementation` and active input channel (`UDP DataChannel`
or `TCP`) when negotiated. The Hub can confirm UDP playback without observing the
exact path. Older peers and unavailable WebRTC runtimes use TCP.

With [Issue #360](https://github.com/cloveric/tarobird/issues/360) (`screen.rtc-h264-v1`
and `screen.rtc-input-v1`), all qualities (720p, 1080p, 2K, and Up to 3K) prefer
hardware-backed H.264 (`packetization-mode=1`, High/Main/Baseline profiles ahead
of software `42e0` / OpenH264) over WebRTC with automatic VP8 fallback. The
capture App feeds zero-copy GPU `VideoFrame` handle clones into a
`MediaStreamTrackGenerator` (clearing `contentHint` so interactive motion stays
smooth, without per-frame `OffscreenCanvas` copies unless explicit downscaling
is required), applies route-aware bitrate budgets and local start-bitrate hints
without altering the signed wire SDP, and attests encoded frame timestamps via
exact `meta.timestamp` (VP8) or a sound 90 kHz RTP clock interval proof
`[cMin, cMax]` (hardware H.264) so delayed pre-reset or stale frames can never
pass freshness or generation checks. The viewer sets `playoutDelayHint = 0` and
`jitterBufferTarget = 0` when supported. Those two only lower the minimum
delay, so since [Issue #747](https://github.com/cloveric/tarobird/issues/747)
the desktop App also forces one WebRTC field trial before Electron is ready
(`client/electron/screen-rtc-trials.mjs`): its screen sender marks every frame
with a playout delay of 0, so a viewer shows a frame when it arrives instead
of after the jitter buffer. On a LAN route the sender also pins its bandwidth
estimate at five times the encoder ceiling, so the pacer does not queue an
encoder overshoot. It gives that pin up for the rest of the session, back to
the adaptive estimate, when the receiver's reports show the link cannot carry
it (sustained loss, retransmission or round-trip time). The sender also checks
its own byte counters every 125 ms during motion while pinned. Idle screens
return to the regular one-second stats cadence. It releases the pin early
when retransmissions alone reach the encoder bitrate ceiling and account
for at least half of all bytes sent in each of two consecutive intervals.
Other routes always use the adaptive estimate.
Measurements and limits are in
[remote-screen-udp-lan-latency.md](remote-screen-udp-lan-latency.md). The viewer optionally opens a
DTLS-authenticated `"screen-input"` ordered DataChannel (strictly gated by
`screenRtcInput=1`, pinned to one single input transport per control lease so
key/button releases never reorder across UDP and TCP, settling held keys via
explicit release if the channel closes mid-lease, and verified by the target
against the Hub-issued control lease, local takeover priority, and fresh
confirmed frames).

The Hub, capture App and viewer must all support HD UDP for 2K and Up to 3K, and
the opt-in applies to both paths. Old peers and runtimes without the required
encoding or decoding capability keep the H.264 TCP stream. The initial visible
picture is always TCP. Only an opted-in HD session probes the viewer's decoder
(H.264 first, falling back to VP8 only on explicit unsupported) after that first
picture and at its exact dimensions and orientation. The capture App checks its
encoder for each HD UDP offer. Each decoder or encoder check waits up to one
second per query, with at most two queries on timeout. TCP carries the picture
throughout. Retiring the viewer or capture attempt cancels the wait and discards
late results. The viewer admits HD UDP only when a verified frame matches that
session's TCP dimensions. The capture App requests up to 60 fps for HD H.264 (30
fps for VP8 fallback) with `balanced` degradation; once playing on UDP, the
viewer tolerates transient aspect-preserving downscaling within profile bounds
instead of permanently retiring the session to TCP. A smaller source may have
smaller dimensions at either quality, since capture uses the display's available
physical pixels.

See [Remote Screen UDP Latency Diagnosis, Fixes, and Benchmark](remote-screen-udp-latency-benchmark.md)
for the same-config before/after measurements and verification boundaries.

## Relay and operations

The relay runs inside the existing service on the same numeric IPv4 UDP port
as the TCP mTLS tunnel. Its STUN/TURN-compatible exchange supports only two
allocations for a Hub-authorized pair. The relay forwards opaque datagrams to
that pair and limits traffic across each Host's pairs. A Host issues individual
credentials over its authenticated mTLS control channel. They expire when its
lease ends, the control channel is lost or it stops renewing for 90 seconds.
Configure one pilot Host with the relay's fingerprint allowlist.
When the external TCP port is mapped to a different relay port, TCP forwarding
continues and the mismatched UDP endpoint is ignored.

An online authenticated TCP ingress without UDP may use one ready alternate.
The Host requires the same configured VPS address, local Hub TLS listener,
relay CA and Host client certificate. Each tunnel verifies its own server name.
Only an online tunnel that received an eligible UDP endpoint on its own mTLS
connection is a candidate. The VPS will announce it only to a Host allowed by
its screen UDP policy.

The ingress takes precedence when it advertises UDP. A lease refusal or
outage on a known UDP ingress stays on TCP. A TCP-only ingress uses its
unique eligible alternate automatically. With several eligible alternates it
stays on TCP and Host settings show the ambiguity. The Host administrator
can set `screenUdpFallbackRelayId` on that ingress to an existing alternate
entry's ID. An unavailable or mismatched explicit selection stays on TCP
without automatic substitution.

The viewer retains its HTTPS address and pairing. TCP and signaling stay on
the original route. A supporting viewer can try the nominated relay first
after the TCP picture appears. The actual media socket's authenticated
origin governs lease allocation. The lease and first confirmed-relay-picture
audit records include the selected relay ID and selection mode. Host settings
show the mode or failure reason without addresses or credentials, and older
viewers can continue using the original session and status shapes.

Standard VPS deployment keeps one HTTPS entry for each Host. For an in-place
upgrade, reuse its deployment file and existing certificates. Apply without
transport flags uses the choice in the file or checks the installed preference
over read-only SSH before any fresh-install prompt. If that preference changes
before apply, review the current setting and rerun deployment. The server
administrator handles UDP on the shared tunnel port. Viewer setup only needs
the existing HTTPS entry.
A dry run uses the local file and leaves any installed preference unknown.

This ordering draws on [RustDesk's path-aware connect and relay retry](https://github.com/rustdesk/rustdesk/blob/1210eb292c7b91b2435b7f53b5e4ae57a3805cca/src/client.rs#L1399).
Its rendezvous and simultaneous candidate sessions do not fit the Host's
single authorized RTC attempt, so they are not part of this change.
[Moonlight's IDR recovery](https://github.com/moonlight-stream/moonlight-common-c/blob/b618ef257573b49d779ed8bf47ff1f46deca7154/src/VideoDepacketizer.c#L132)
was compared with the existing TCP generation and keyframe recovery.
The recovery changes no timers or frame admission here. No upstream source is
incorporated.

[English deployment guide](vps-relay-manual.md#optional-udp-boost-for-remote-screens) ·
[中文部署指南](vps-relay-manual.zh-CN.md#可选的远程屏幕-udp-加速)

## Reproduce with an isolated synthetic source

Install the repository's root and client dependencies. Use the Electron
version pinned in `client/package.json` on macOS, OpenSSL and the Playwright
browser engines. The executable exposes a synthetic window to the production
capture renderer and records native input calls in the fixture. It creates
private Hub/relay state and ephemeral certificates under a physical
`.noindex` path.

```sh
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser webkit
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium --quality qhd
node --import tsx client/electron/tests/screen-udp.smoke.mjs \
  --lab "$SCREEN_LAB" --electron "$ELECTRON_BIN" --browser chromium --quality sharp
```

The default relay check requires a selected UDP pair, rendered synthetic
frames, increasing per-Host relay bytes, an authorized control lease and
continued TCP frames on the same viewing session after UDP loss. A second
enrolled device without a screen grant must receive HTTP 403. Use
`--mode lan` to exercise local ICE instead of relay-only ICE. The WebKit run
uses a 390×844 touch viewport. The HD runs require full-size changing synthetic
video (2560×1440 or 3072×1920), a selected UDP candidate pair, increasing decoded
frames and media bytes, and full-size H.264 on the original TCP session
after relay interruption. Run either HD command with `--legacy-peer viewer`
or `--legacy-peer target` to exercise the previous capability contract. Use
`--no-hd-encoder` to exercise TCP when the target rejects the HD encoder probe.
Use `--udp-disabled` to verify TCP with the default-off Host policy,
`--disable-while-playing` to test a live switch-off while the relay remains
reachable, and `--deny-all-udp` to exercise all four rejected UDP routes while TCP continues.
Add `--retry-hd-probes` to either HD Chromium command to stall the first
decoder and encoder queries. The smoke run checks for TCP first, then a
full-size moving H.264 (or VP8 fallback) picture on UDP after the retries and
full-size H.264 on the same session after relay interruption. Pass
`--direct-video` to verify visible `<video>` overlay playback and the single
pre-retire canvas snapshot with zero black frames on UDP→TCP fallback. Use
`--stall-hd-decoder` to exhaust both decoder queries and keep the same TCP
session with no UDP prepare requests. With `--udp-disabled` the decoder must
never be queried.
Add `--sustain-seconds 20` to either HD media run or the default-off control
run to sample full-size, progressing pictures and isolated Electron CPU.
CPU readings cover the synthetic capture renderer and target process group.
They do not measure the viewer, device thermals, or high-motion workloads.
These are isolated macOS Electron and Chromium checks. Native App acceptance
requires the installed viewer on the intended platform.

For the first-frame race, run the Chromium command with `--before-confirm drop`
and then with `--before-confirm timeout`. Both variants withhold only the Hub's
UDP frame confirmation and exercise the receiver without the modern
`AbortSignal` helpers. They require a new confirmed TCP generation, changed
canvas pixels and authorized synthetic input on the original session.

## Cross-network pilot

1. Use a pilot Host and a display that shows only a generated moving test
   pattern. Record the exact Host, relay and viewer builds. Allow only the
   pilot tunnel certificate and pair an explicitly authorized viewer.
2. Run the relay UDP check from the viewer's network. Start the screen across
   separate networks, then record the HUD route and sustained FPS, jitter,
   capture-to-display latency, bitrate and dropped frames. For the VPS path,
   require per-Host forwarded bytes to increase while the viewer renders.
3. Test the same screen from a device with no view grant. Test a view-only
   device and verify it cannot obtain control. With an authorized control
   device, confine input to the synthetic test window.
4. With the operator's coordination, interrupt UDP for the test viewer while
   leaving its existing Hub control/TCP connection online. Record the last UDP
   and first TCP frames, how long the displayed image held, and whether the
   session ID and connection persisted. Restore the test network rule.
5. Repeat on desktop and physical iOS/Android with the same pattern. Verify
   background closes the media, foreground makes a new viewing session if
   needed, and old clients still see TCP. Collect the corresponding LAN,
   Tailscale and separate-network hole-punch measurements where available.
