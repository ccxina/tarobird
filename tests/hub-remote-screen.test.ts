import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID, sign, createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HubServer } from "../src/hub/server.js";
import { HubRemoteScreen, type ScreenControlSink } from "../src/hub/remote-screen.js";
import { deviceProof, hashSecret } from "../src/hub/auth.js";
import { deviceActionProofText } from "../src/client-protocol/device-actions.js";
import { screenConfigureText, screenInputSchema, type ScreenConfigure, type ScreenDesktop, type ScreenJoin } from "../src/client-protocol/remote-screen.js";
import { SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_INPUT_FEATURE, SCREEN_RTC_SEQUENCE_START, screenRtcOfferText, screenRtcSdpSchema } from "../src/client-protocol/screen-rtc.js";
import { deviceFields, enrollTrusted, loginFor, testDevice } from "./helpers/pairing-invite.js";

let root: string, hub: HubServer, screen: HubRemoteScreen, clock: number;
const owner = testDevice("screen_local"), viewer = testDevice("screen_viewer"), other = testDevice("screen_other");
let local: Awaited<ReturnType<typeof loginFor>>, remote: Awaited<ReturnType<typeof loginFor>>;
const desktop: ScreenDesktop = { desktopId: "desktop_1", instanceId: "instance_1", loginSession: "login_1", platform: "macos", capture: "granted", accessibility: true, locked: false,
  displays: [{ id: "1", nativeId: "1", name: "Screen", revision: 1, x: -1920, y: 0, width: 1920, height: 1080, scale: 2, rotation: 0 }] };
const channel = () => {
  const messages: any[] = [], closed: string[] = [];
  return { messages, closed, configure: (v: unknown) => { messages.push(v); return true; }, send: (v: unknown) => { messages.push(v); return true; }, close: (v: string) => { closed.push(v); } };
};
beforeEach(async () => {
  clock = Date.now(); root = await mkdtemp(path.join(os.tmpdir(), "screen-authority-")); hub = await HubServer.start({ stateDir: root });
  await hub.enrollLocalController(deviceFields(owner)); local = await loginFor(hub.auth, owner);
  await enrollTrusted(hub.auth, viewer); remote = await loginFor(hub.auth, viewer); await enrollTrusted(hub.auth, other);
  screen = new HubRemoteScreen(hub.store, hub.auth, () => clock, () => clock);
});
afterEach(async () => { screen.dispose(); await hub.close(); await rm(root, { recursive: true, force: true }); });
async function configure(permission: "view" | "control" = "control", enabled = true, grants?: ScreenConfigure["grants"]) {
  const status = await screen.status(local.session);
  const command: ScreenConfigure = { operation: "screen.configure", expectedRevision: status.policy!.revision, enabled,
    grants: grants ?? [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission }, { deviceId: other.deviceId, publicKey: other.publicKey, permission }], requestId: randomUUID() };
  const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
  const proof = { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") };
  return { command, proof, result: await screen.configure(local.session, command, proof) };
}
function service(features?: string[]) { const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId); const grant = screen.registerService(ticket, desktop, sink, features); return { sink, ...grant }; }
async function join(localCursor = false) {
  const join = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID() }, { localCursor });
  const control = channel(), media = channel();
  await screen.attachViewer(join.controlTicket, "control", control); await screen.attachViewer(join.mediaTicket, "media", media);
  return { join, control, media };
}
const header = (sequence: number, streamGeneration = 1) => ({ key: true, codec: "vp8" as const, sequence, geometryRevision: 1, streamGeneration, captureMs: clock, width: 1920, height: 1080 });
const stream = (streamGeneration = 1) => ({ type: "stream", streamGeneration, geometryRevision: 1, codec: "vp8", codecString: "vp8", width: 1920, height: 1080, contentRect: { x: 0, y: 0, width: 1920, height: 1080 } });
function liveFrame(epoch: string, join: ScreenJoin, n = 1, gen = 1, config = true) {
  if (config) expect(screen.stream(epoch, join.session.id, join.session.generation, stream(gen))).toBe(true);
  expect(screen.frame(epoch, join.session.id, join.session.generation, header(n, gen), new Uint8Array([1, 2]))).toBe(true);
  screen.viewerCommand(join.session.id, { type: "ack", sessionId: join.session.id, generation: join.session.generation, frameSequence: n });
  screen.serviceFrameConfirmed(epoch, join.session.id, n, clock, gen);
}
function control(epoch: string, join: ScreenJoin, sink: ReturnType<typeof channel>) {
  screen.viewerCommand(join.session.id, { type: "control", sessionId: join.session.id, generation: join.session.generation, frameSequence: 1 });
  expect(sink.messages.at(-1).type).toBe("reset");
  liveFrame(epoch, join, 2, 2);
  const lease = sink.messages.findLast(v => v.type === "lease");
  screen.serviceLeaseReady(epoch, join.session.id, lease.leaseId); return lease;
}
function key(join: ScreenJoin, lease: { leaseId: string }, sequence = 1) {
  return { type: "input", sessionId: join.session.id, desktopId: desktop.desktopId, generation: join.session.generation, displayId: "1", displayRevision: 1,
    leaseId: lease.leaseId, sequence, frameSequence: 2, expiresAt: clock + 2000, event: { kind: "key", code: "MetaLeft", down: true } };
}
it("defaults disabled and paired owners do not inherit screen access", async () => {
  service();
  expect(await screen.status(remote.session)).toMatchObject({ enabled: false, permission: "none", desktop: null, canManage: false });
  await expect(screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: "first" })).rejects.toThrow("screen_not_authorized");
});
it("requires a local controller and a distinct signed configuration intent", async () => {
  const { command, proof } = await configure();
  await expect(screen.configure(remote.session, { ...command, requestId: "new" }, proof)).rejects.toThrow("local_controller_required");
  await expect(screen.configure(local.session, { ...command, requestId: "new", enabled: false }, proof)).rejects.toThrow("device_action_expired");
  expect((await screen.status(local.session)).policy!.enabled).toBe(true);
});
it("replays exact configuration receipt but rejects request-id substitution", async () => {
  const { command, proof, result } = await configure();
  expect(await screen.configure(local.session, command, proof)).toEqual(result);
  await expect(screen.configure(local.session, { ...command, enabled: false }, proof)).rejects.toThrow("screen_request_conflict");
  const restarted = new HubRemoteScreen(hub.store, hub.auth);
  try { expect((await restarted.status(local.session)).policy).toEqual(result); } finally { restarted.dispose(); }
});
it("service and viewer tickets are one-use and role-bound", async () => {
  await configure(); const { epoch } = service(); const { join: j } = await join();
  await expect(screen.attachViewer(j.controlTicket, "control", channel())).rejects.toThrow("screen_ticket_invalid");
  expect(() => screen.serviceMedia(j.mediaTicket)).toThrow("screen_ticket_invalid");
  screen.serviceLost(epoch); expect((await screen.status(remote.session)).sessions).toHaveLength(0);
});
it("view permission cannot send input or obtain a lease", async () => {
  await configure("view"); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j);
  expect(() => control(epoch, j, sink)).toThrow("screen_control_not_authorized");
  expect(sink.messages.some(v => v.type === "lease" || v.type === "input")).toBe(false);
});
it("one control lease per desktop, including different devices", async () => {
  await configure(); const { epoch, sink } = service(); const { join: a } = await join(); liveFrame(epoch, a); control(epoch, a, sink);
  const second = await loginFor(hub.auth, other);
  const b = await screen.open(second.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: "second" });
  const out = channel(), media = channel(); await screen.attachViewer(b.controlTicket, "control", out); await screen.attachViewer(b.mediaTicket, "media", media); liveFrame(epoch, b);
  screen.viewerCommand(b.session.id, { type: "control", sessionId: b.session.id, generation: b.session.generation, frameSequence: 1 });
  expect(out.messages.at(-1)).toMatchObject({ type: "state", session: { state: "viewing", reason: "screen_control_busy" } });
  expect(media.closed).toHaveLength(0);
  expect(sink.messages.filter(v => v.type === "lease")).toHaveLength(1);
});
it("releases input on replay or wrong display coordinates", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, key(j, lease));
  expect(() => screen.viewerCommand(j.session.id, key(j, lease))).toThrow("screen_input_stale");
  expect(sink.messages.filter(v => v.type === "input")).toHaveLength(1);
  expect(sink.messages.at(-1)).toMatchObject({ type: "release", reason: "screen_input_stale" });
});
it("stale picture releases held input even if no key-up arrives", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, key(j, lease)); clock += 2100; screen.tick();
  expect(sink.messages.at(-1)).toMatchObject({ type: "release" });
  expect(() => screen.viewerCommand(j.session.id, key(j, lease, 2))).toThrow("screen_frame_stale");
});
it("hide and resume require a fresh picture and explicit new control", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  for (const visible of [false, true]) screen.viewerCommand(j.session.id, { type: "visibility", sessionId: j.session.id, generation: j.session.generation, visible });
  expect(() => screen.viewerCommand(j.session.id, key(j, lease))).toThrow("screen_frame_stale");
  expect(sink.messages.filter(v => v.type === "release")).toHaveLength(1);
});
it.each(["lock", "geometry", "permission"])("%s invalidates old media and control", async cause => {
  await configure(); const { epoch, sink } = service(); const { join: j, media } = await join(); liveFrame(epoch, j); control(epoch, j, sink);
  const next = structuredClone(desktop);
  if (cause === "lock") next.locked = true; else if (cause === "geometry") next.displays[0]!.revision++; else next.capture = "denied";
  screen.serviceStatus(epoch, next);
  expect(media.closed).toHaveLength(1); expect((await screen.status(remote.session)).sessions).toHaveLength(0);
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(3, 2), new Uint8Array([3]))).toBe(false);
});
it("revoking a device immediately closes existing channels", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, media } = await join(); liveFrame(epoch, j); control(epoch, j, sink);
  await hub.auth.revoke(viewer.deviceId, "local-owner");
  expect(media.closed).toEqual(["device_revoked"]); expect(sink.messages.some(v => v.type === "release")).toBe(true);
});
it("the policy downgrade releases control while retaining the view", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, media } = await join(); liveFrame(epoch, j); control(epoch, j, sink);
  await configure("view"); expect(media.closed).toHaveLength(0);
  expect((await screen.status(remote.session)).sessions[0]).toMatchObject({ state: "viewing", controlAllowed: false });
  await configure("view", false); expect(media.closed).toHaveLength(1);
});
it("does not persist input text or video into messages or audit metadata", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, { ...key(j, lease), event: { kind: "text", text: "private-中文-input" } });
  await hub.store.flushAudit();
  expect(JSON.stringify(await hub.store.db.all("SELECT * FROM audit_log"))).not.toContain("private-中文-input");
  expect(await hub.store.db.all("SELECT id FROM messages")).toEqual([]);
});
it("rejects malformed text, nonfinite coordinates, and unlimited keys", () => {
  const base = { ...key({ session: { id: "s", generation: "g" } } as ScreenJoin, { leaseId: "a".repeat(43) }) };
  for (const event of [{ kind: "text", text: "\ud800" }, { kind: "text", text: "a\0" }, { kind: "move", x: Infinity, y: 0 }, { kind: "key", code: "RunCommand", down: true }]) expect(screenInputSchema.safeParse({ ...base, event }).success).toBe(false);
});

it("retired hidden generation never resumes its decoder; a fresh keyframe is required", async () => {
  await configure(); const { epoch } = service(); const { join: j, media } = await join(); liveFrame(epoch, j);
  screen.viewerCommand(j.session.id, { type: "visibility", sessionId: j.session.id, generation: j.session.generation, visible: false });
  const count = media.messages.length;
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(2), new Uint8Array([1]))).toBe(true);
  expect(media.messages.length).toBe(count);
  screen.viewerCommand(j.session.id, { type: "visibility", sessionId: j.session.id, generation: j.session.generation, visible: true });
  screen.stream(epoch, j.session.id, j.session.generation, stream(2));
  expect(screen.frame(epoch, j.session.id, j.session.generation, { ...header(3, 2), key: false }, new Uint8Array([1]))).toBe(false);
  expect(media.closed).toEqual(["screen_frame_invalid_or_stale"]);
});
it("waits for a hidden connecting viewer to return before starting capture", async () => {
  await configure(); const { epoch, sink } = service();
  const j = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID() });
  const control = channel(), media = channel(), ids = { sessionId: j.session.id, generation: j.session.generation };
  await screen.attachViewer(j.controlTicket, "control", control);
  screen.viewerCommand(j.session.id, { type: "visibility", ...ids, visible: false });
  await screen.attachViewer(j.mediaTicket, "media", media);
  expect(sink.messages.filter(v => v.type === "start" || v.type === "pause")).toEqual([]);
  // Attached-but-hidden is not an incomplete ticket handshake. Its original
  // authentication expiry remains enforced independently.
  for (let i = 0; i < 8; i++) { clock += 5000; screen.serviceStatus(epoch, desktop); screen.tick(); }
  expect((await screen.status(remote.session)).sessions).toMatchObject([{ id: j.session.id, state: "paused" }]);
  screen.viewerCommand(j.session.id, { type: "visibility", ...ids, visible: true });
  expect(sink.messages.filter(v => v.type === "start")).toMatchObject([{ streamGeneration: 2 }]);
  expect(sink.messages.filter(v => v.type === "pause")).toEqual([]);
  liveFrame(epoch, j, 1, 2);
  expect(media.closed).toEqual([]);
  expect((await screen.status(remote.session)).sessions).toMatchObject([{ state: "viewing" }]);
});
it("an encoded send failure ends the session instead of continuing the broken reference chain", async () => {
  await configure(); const { epoch } = service(); const { join: j, media } = await join(); liveFrame(epoch, j);
  media.send = () => false;
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(2), new Uint8Array([1]))).toBe(false);
  expect(media.closed).toEqual(["screen_congested"]);
  expect((await screen.status(remote.session)).sessions).toHaveLength(0);
});
it("Hub arrival or a forged ACK alone cannot authorize input", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join();
  screen.stream(epoch, j.session.id, j.session.generation, stream());
  screen.frame(epoch, j.session.id, j.session.generation, header(1), new Uint8Array([1]));
  screen.serviceFrameConfirmed(epoch, j.session.id, 1, clock, 1);
  const request = { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 };
  expect(() => screen.viewerCommand(j.session.id, request)).toThrow("screen_frame_stale");
  screen.viewerCommand(j.session.id, { ...request, type: "ack" });
  screen.serviceFrameConfirmed(epoch, j.session.id, 1, clock + 1, 1);
  expect(() => screen.viewerCommand(j.session.id, request)).toThrow("screen_frame_stale");
  screen.serviceFrameConfirmed(epoch, j.session.id, 1, clock, 1);
  screen.viewerCommand(j.session.id, request);
  expect(sink.messages.at(-1).type).toBe("reset");
  expect(sink.messages.some(v => v.type === "lease")).toBe(false);
});
it("renewal challenge expires at issue time and cannot be replayed", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  const challenge = out.messages.findLast(v => v.type === "state" && v.lease)?.lease.challenge;
  clock += 1000; liveFrame(epoch, j, 3, 2, false);
  const renew = { type: "renew", sessionId: j.session.id, generation: j.session.generation, leaseId: lease.leaseId, frameSequence: 3, challenge };
  screen.viewerCommand(j.session.id, renew);
  expect(sink.messages.findLast(v => v.type === "lease").expiresAt).toBe(lease.expiresAt);
  expect(() => screen.viewerCommand(j.session.id, renew)).toThrow("screen_renew_expired");
  expect(sink.messages.at(-1).type).toBe("release");
});
it("a late renewal does not extend a lease even with fresh video", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  const challenge = out.messages.findLast(v => v.type === "state" && v.lease)?.lease.challenge;
  clock += 3100; liveFrame(epoch, j, 3, 2, false);
  expect(() => screen.viewerCommand(j.session.id, { type: "renew", sessionId: j.session.id, generation: j.session.generation, leaseId: lease.leaseId, frameSequence: 3, challenge })).toThrow("screen_renew_expired");
});

it("only a currently held up may bypass stale frame and geometry checks", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, key(j, lease));
  clock += 2100;
  const up = { ...key(j, lease, 2), displayRevision: 99, expiresAt: 1, event: { kind: "key", code: "MetaLeft", down: false } };
  screen.viewerCommand(j.session.id, up);
  expect(sink.messages.at(-1)).toMatchObject({ type: "input", sequence: 2, event: { down: false } });
  const count = sink.messages.filter(v => v.type === "input").length;
  expect(() => screen.viewerCommand(j.session.id, { ...up, sequence: 3 })).toThrow("screen_frame_stale");
  expect(sink.messages.filter(v => v.type === "input")).toHaveLength(count);
  expect(sink.messages.at(-1).type).toBe("release");
});
it("held up cannot revive an expired lease", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, key(j, lease));
  clock += 6100;
  const up = { ...key(j, lease, 2), expiresAt: 1, event: { kind: "key", code: "MetaLeft", down: false } };
  expect(() => screen.viewerCommand(j.session.id, up)).toThrow("screen_frame_stale");
  expect(sink.messages.filter(v => v.type === "input")).toHaveLength(1);
  expect(sink.messages.at(-1).type).toBe("release");
});
it.each(["screen_input_denied", "screen_takeover_unavailable"] as const)("target lease rejection %s retains viewing and only affects that exact lease", async reason => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out, media } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.serviceLeaseDenied("old_epoch", j.session.id, lease.leaseId, "screen_input_denied");
  screen.serviceLeaseDenied(epoch, j.session.id, "x".repeat(43), "screen_input_denied");
  expect(out.messages.at(-1).session.state).toBe("controlling");
  screen.serviceLeaseDenied(epoch, j.session.id, lease.leaseId, reason);
  expect(out.messages.at(-1)).toMatchObject({ type: "state", session: { state: "viewing", reason } });
  expect(media.closed).toHaveLength(0);
  const count = out.messages.length;
  screen.serviceLeaseDenied(epoch, j.session.id, lease.leaseId, "screen_lease_invalid");
  expect(out.messages).toHaveLength(count);
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
  liveFrame(epoch, j, 3, 3);
  const next = sink.messages.findLast(v => v.type === "lease"); screen.serviceLeaseReady(epoch, j.session.id, next.leaseId);
  screen.serviceLeaseDenied(epoch, j.session.id, lease.leaseId, "screen_input_denied");
  expect(out.messages.at(-1).session.state).toBe("controlling");
  expect(out.messages.at(-1).session.reason).toBeUndefined();
});
it("shared key own-properties, triple clicks and pixel wheel bounds form the input allowlist", () => {
  const base = key({ session: { id: "s", generation: "g" } } as ScreenJoin, { leaseId: "a".repeat(43) });
  for (const code of ["Numpad1", "NumpadEnter", "F13", "F19", "IntlBackslash", "Insert", "NumLock"]) expect(screenInputSchema.safeParse({ ...base, event: { kind: "key", code, down: true } }).success).toBe(true);
  for (const code of ["constructor", "__proto__", "toString", "F20", "Numpad999"]) expect(screenInputSchema.safeParse({ ...base, event: { kind: "key", code, down: true } }).success).toBe(false);
  for (const clicks of [1,2,3]) expect(screenInputSchema.safeParse({ ...base, event: { kind: "button", x: 1, y: 1, button: 0, down: true, clicks } }).success).toBe(true);
  expect(screenInputSchema.safeParse({ ...base, event: { kind: "button", x: 1, y: 1, button: 0, down: true, clicks: 4 } }).success).toBe(false);
  expect(screenInputSchema.safeParse({ ...base, event: { kind: "wheel", x: .5, y: .5, dx: -2000, dy: 2000 } }).success).toBe(true);
  expect(screenInputSchema.safeParse({ ...base, event: { kind: "wheel", x: .5, y: .5, dx: 0, dy: 2001 } }).success).toBe(false);
});
it("held up cannot cross desktops or survive permission revocation", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  screen.viewerCommand(j.session.id, key(j, lease));
  expect(() => screen.viewerCommand(j.session.id, { ...key(j, lease, 2), desktopId: "different", event: { kind: "key", code: "MetaLeft", down: false } })).toThrow("screen_input_stale");
  await configure("view");
  expect(() => screen.viewerCommand(j.session.id, { ...key(j, lease, 3), event: { kind: "key", code: "MetaLeft", down: false } })).toThrow("screen_control_not_authorized");
  expect(sink.messages.filter(v => v.type === "input")).toHaveLength(1);
});
it("concurrent policy edits use persisted compare-and-swap, so a stale edit cannot overwrite authorization", async () => {
  await configure(); const current = (await screen.status(local.session)).policy!;
  const commands = await Promise.all([true, false].map(async enabled => {
    const command: ScreenConfigure = { operation: "screen.configure", expectedRevision: current.revision, enabled, grants: current.grants, requestId: randomUUID() };
    const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
    return { command, proof: { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") } };
  }));
  const results = await Promise.allSettled(commands.map(({command,proof}) => screen.configure(local.session, command, proof)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason.message).toBe("screen_policy_changed");
  expect((await screen.status(local.session)).policy!.revision).toBe(current.revision + 1);
});

it("late decoder ACKs return credits without authorizing control from stale video", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out } = await join();
  screen.stream(epoch, j.session.id, j.session.generation, stream());
  const captured = clock;
  for (const sequence of [1, 2, 3]) screen.frame(epoch, j.session.id, j.session.generation, header(sequence), new Uint8Array([1]));
  clock += 2100;
  for (const sequence of [1, 2, 3, 3, 99]) {
    screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: sequence });
    screen.serviceFrameConfirmed(epoch, j.session.id, sequence, captured, 1);
  }
  expect(sink.messages.filter(v => v.type === "ack").map(v => v.frameSequence)).toEqual([1, 2, 3]);
  expect(out.messages.some(v => v.type === "frame-ready")).toBe(false);
  expect(sink.messages.some(v => v.type === "lease")).toBe(false);
  expect(() => screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 3 })).toThrow("screen_frame_stale");
  liveFrame(epoch, j, 4, 1, false);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 4 });
  screen.viewerCommand(j.session.id, { type: "visibility", sessionId: j.session.id, generation: j.session.generation, visible: false });
  const acks = sink.messages.filter(v => v.type === "ack").length;
  screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
  expect(sink.messages.filter(v => v.type === "ack")).toHaveLength(acks);
});

it.each(["revoked", "rekeyed"])("a carried-over %s grant cannot lock policy changes or authorize the new device key", async cause => {
  await configure();
  const stale = (await screen.status(local.session)).policy!.grants;
  if (cause === "revoked") await hub.auth.revoke(viewer.deviceId, "local-owner");
  else await hub.store.db.run("UPDATE devices SET public_key=? WHERE id=?", [testDevice("replacement").publicKey, viewer.deviceId]);
  const altered = stale.map(g => g.deviceId === viewer.deviceId ? { ...g, permission: "view" as const } : g);
  await expect(configure("control", true, altered)).rejects.toThrow("screen_device_changed");
  const { command, proof, result } = await configure("control", false, stale);
  expect(result.enabled).toBe(false); expect(result.grants.map(g => g.deviceId)).toEqual([other.deviceId]);
  expect(await screen.configure(local.session, command, proof)).toEqual(result);
  // Once removed, even an unchanged old-key grant is a new invalid grant.
  await expect(configure("control", true, stale)).rejects.toThrow("screen_device_changed");
  const enabled = await configure("view", true, [{ deviceId: other.deviceId, publicKey: other.publicKey, permission: "view" }]);
  expect(enabled.result).toMatchObject({ enabled: true, grants: [{ deviceId: other.deviceId, permission: "view" }] });
});

it("failed credit delivery ends the stream instead of silently exhausting its encoder window", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, media } = await join();
  screen.stream(epoch, j.session.id, j.session.generation, stream());
  screen.frame(epoch, j.session.id, j.session.generation, header(1), new Uint8Array([1]));
  sink.send = () => false;
  screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
  expect(media.closed).toEqual(["screen_service_offline"]);
  expect((await screen.status(local.session)).sessions).toHaveLength(0);
});

it.each([1, 16])("retains the control budget for movement spaced %i ms apart", async spacing => {
  await configure(); const { epoch, sink } = service(); const { join: j } = await join(); liveFrame(epoch, j); const lease = control(epoch, j, sink);
  const expiresAt = clock + 2000;
  let rejected = "", sent = 0;
  for (let elapsed = spacing; elapsed <= 1000; elapsed += spacing) {
    clock += spacing;
    try { screen.viewerCommand(j.session.id, { ...key(j, lease, sent + 1), expiresAt, event: { kind: "move", x: elapsed / 1000, y: .5 } }); sent++; }
    catch (error) { rejected = (error as Error).message; break; }
  }
  if (spacing === 1) {
    expect(rejected).toBe("screen_input_rate_limited");
    expect(sent).toBeLessThan(210);
    expect((await screen.status(remote.session)).sessions).toHaveLength(0);
  } else {
    expect(rejected).toBe(""); expect(sent).toBe(62);
    expect((await screen.status(remote.session)).sessions[0]?.state).toBe("controlling");
  }
});

it("a first receipt of a forwarded frame does not draw on the input budget; unknown or repeated receipts still do", async () => {
  await configure(); const { epoch } = service(); const { join: j } = await join();
  expect(screen.stream(epoch, j.session.id, j.session.generation, stream())).toBe(true);
  const ack = (frameSequence: number) => screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence });
  // Twelve seconds of a 30 fps picture, every frame acknowledged once, beside 111 charged commands a second
  // (receipts for frames that never existed). Charged together, 141 a second would exhaust the 120/s budget
  // and its burst of 180 in under nine seconds.
  let sequence = 0;
  for (let ms = 1; ms <= 12_000; ms++) {
    clock += 1;
    if (ms % 33 === 0) { expect(screen.frame(epoch, j.session.id, j.session.generation, header(++sequence), new Uint8Array([1]))).toBe(true); ack(sequence); }
    if (ms % 9 === 0) ack(9_000_000 + ms);
  }
  expect((await screen.status(remote.session)).sessions).toHaveLength(1);
  // Each kind on its own, at one instant (no refill): only the first receipt of a forwarded frame is free.
  const budget = () => (screen as any).sessions.get(j.session.id).rateBudget as number;
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(++sequence), new Uint8Array([1]))).toBe(true);
  const before = budget();
  ack(sequence); expect(budget()).toBe(before);                              // first receipt: untouched
  ack(sequence); const once = budget(); expect(once).toBeLessThan(before);   // repeated: charged (the refill since the last charge is under one)
  ack(7_000_000); expect(budget()).toBe(once - 1);                           // never existed: charged
  // A repeated receipt of a real frame is charged like an unknown one, and the budget itself is unchanged.
  let rejected = "";
  try { for (let i = 0; i < 400; i++) ack(i % 2 ? sequence : 8_000_000 + i); } catch (error) { rejected = (error as Error).message; }
  expect(rejected).toBe("screen_input_rate_limited");
  expect((await screen.status(remote.session)).sessions).toHaveLength(0);
});

it("a control request refused for a picture past its freshness tells the viewer, so it never waits for a lease", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out } = await join();
  liveFrame(epoch, j, 1);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 1 });
  // The viewer still shows frame 1 (its own window is 1.5 s from arrival), but
  // the Hub measures 2 s from capture: a slow round trip lands between them.
  clock += 2100;
  const before = out.messages.length;
  expect(() => screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 })).toThrow("screen_frame_stale");
  // Nothing was leased or reset, and the refusal reached the viewer with its reason.
  expect(sink.messages.some(v => v.type === "reset" || v.type === "lease")).toBe(false);
  expect(out.messages.slice(before)).toEqual([expect.objectContaining({ type: "state", controlPending: false, lease: undefined, session: expect.objectContaining({ state: "viewing", reason: "screen_frame_stale" }) })]);
  // A fresh picture then lets the same viewer ask again and obtain control.
  liveFrame(epoch, j, 2, 1, false);
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
  expect(sink.messages.at(-1).type).toBe("reset");
  liveFrame(epoch, j, 3, 2);
  screen.serviceLeaseReady(epoch, j.session.id, sink.messages.findLast(v => v.type === "lease").leaseId);
  expect(out.messages.findLast(v => v.type === "state")).toMatchObject({ session: { state: "controlling" }, lease: { id: expect.any(String) } });
});

it("gates DataChannel SDP on rtcInput, strips encoder telemetry for legacy viewers, and rejects mismatched dual DTLS fingerprints", async () => {
  // Enable UDP boost policy so RTC signaling is permitted.
  const status = await screen.status(local.session);
  const cmd: ScreenConfigure = { operation: "screen.configure", expectedRevision: status.policy!.revision, enabled: true, udpBoost: true,
    grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }], requestId: randomUUID() };
  const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(cmd)) }, local.token, local.session);
  await screen.configure(local.session, cmd, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") });

  // Mismatched dual SHA-256 fingerprints in SDP must be rejected by schema.
  const fp1 = Array(32).fill("aa").join(":");
  const fp2 = Array(32).fill("bb").join(":");
  expect(screenRtcSdpSchema.safeParse([
    "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp1}`,
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp2}`,
  ].join("\n")).success).toBe(false);

  const sink = channel(), { ticket } = screen.serviceTicket(desktop.desktopId);
  let nextAnswerSdp: string | undefined;
  const origSend = sink.send;
  sink.send = (v: any) => {
    origSend(v);
    if (v?.type === "rtc-offer" && nextAnswerSdp) {
      const answer = nextAnswerSdp;
      nextAnswerSdp = undefined;
      queueMicrotask(() => screen.rtcAnswer(epoch, v.sessionId, v.nonce, answer));
    }
    return true;
  };
  const { epoch } = screen.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_INPUT_FEATURE]);

  const dcOfferSdp = [
    "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp1}`,
    "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp1}`,
  ].join("\n");

  // 1. Legacy viewer (rtc: true, no rtcH264 / rtcInput): DataChannel SDP is rejected and encoder telemetry is stripped.
  const legacyJoin = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["h264"] }, { rtc: true });
  expect(legacyJoin.rtc).toBe(true);
  expect(legacyJoin.rtcInput).toBeUndefined();
  const legacyControl = channel();
  await screen.attachViewer(legacyJoin.controlTicket, "control", legacyControl);
  await screen.attachViewer(legacyJoin.mediaTicket, "media", channel());
  const prep1 = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: legacyJoin.session.id, generation: legacyJoin.session.generation, mode: "lan" }) as { nonce: string };
  const proof1 = sign(null, deviceProof(viewer.deviceId, prep1.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: legacyJoin.session.id, generation: legacyJoin.session.generation, deviceId: viewer.deviceId, nonce: prep1.nonce, mode: "lan", sdp: dcOfferSdp })).digest("base64url")), viewer.privateKey).toString("base64");
  await expect(screen.rtcRequest(remote.session, { type: "offer", sessionId: legacyJoin.session.id, generation: legacyJoin.session.generation, nonce: prep1.nonce, sdp: dcOfferSdp, signature: proof1 })).rejects.toThrow("screen_rtc_description_invalid");

  // Even when a video-only offer succeeds, rtc-frame strips encoder/powerEfficient for legacy viewers.
  const videoOnlyOffer = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${fp1}`, "a=candidate:1 1 udp 1 127.0.0.1 9999 typ host"].join("\n");
  const videoOnlyAnswer = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp1}`, "a=candidate:1 1 udp 1 127.0.0.1 9998 typ host"].join("\n");
  const proof1b = sign(null, deviceProof(viewer.deviceId, prep1.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: legacyJoin.session.id, generation: legacyJoin.session.generation, deviceId: viewer.deviceId, nonce: prep1.nonce, mode: "lan", sdp: videoOnlyOffer })).digest("base64url")), viewer.privateKey).toString("base64");
  nextAnswerSdp = videoOnlyAnswer;
  await screen.rtcRequest(remote.session, { type: "offer", sessionId: legacyJoin.session.id, generation: legacyJoin.session.generation, nonce: prep1.nonce, sdp: videoOnlyOffer, signature: proof1b });
  screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: legacyJoin.session.id, nonce: prep1.nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 100, captureMs: clock, encoder: "VideoToolbox", powerEfficient: true });
  const legacyForwarded = legacyControl.messages.findLast(m => m.type === "rtc-frame");
  expect(legacyForwarded).toBeDefined();
  expect("encoder" in legacyForwarded).toBe(false);
  expect("powerEfficient" in legacyForwarded).toBe(false);
  screen.closeSession(legacyJoin.session.id, "screen_session_ended");

  // 2. Modern viewer (rtc + rtcH264 + rtcInput): DataChannel SDP is admitted and encoder telemetry is preserved.
  const modernJoin = await screen.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["h264"] }, { rtc: true, rtcH264: true, rtcInput: true });
  expect(modernJoin.rtc).toBe(true);
  expect(modernJoin.rtcInput).toBe(true);
  const modernControl = channel();
  await screen.attachViewer(modernJoin.controlTicket, "control", modernControl);
  await screen.attachViewer(modernJoin.mediaTicket, "media", channel());
  const prep2 = await screen.rtcRequest(remote.session, { type: "prepare", sessionId: modernJoin.session.id, generation: modernJoin.session.generation, mode: "lan" }) as { nonce: string };
  const proof2 = sign(null, deviceProof(viewer.deviceId, prep2.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: modernJoin.session.id, generation: modernJoin.session.generation, deviceId: viewer.deviceId, nonce: prep2.nonce, mode: "lan", sdp: dcOfferSdp })).digest("base64url")), viewer.privateKey).toString("base64");
  const dcAnswerSdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${fp1}`, "a=candidate:1 1 udp 1 127.0.0.1 9998 typ host", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fingerprint:sha-256 ${fp1}`].join("\n");
  nextAnswerSdp = dcAnswerSdp;
  await expect(screen.rtcRequest(remote.session, { type: "offer", sessionId: modernJoin.session.id, generation: modernJoin.session.generation, nonce: prep2.nonce, sdp: dcOfferSdp, signature: proof2 })).resolves.toMatchObject({ sdp: dcAnswerSdp });
  screen.rtcFrame(epoch, { type: "rtc-frame", sessionId: modernJoin.session.id, nonce: prep2.nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 200, captureMs: clock, encoder: "VideoToolbox", powerEfficient: true });
  const modernForwarded = modernControl.messages.findLast(m => m.type === "rtc-frame");
  expect(modernForwarded).toMatchObject({ encoder: "VideoToolbox", powerEfficient: true });
});

it("poor-link Hub safeguards: delta confirms pending control, stale move/renew tolerate fresh successor, and held input releases strictly at 2 s", async () => {
  await configure(); const { epoch, sink } = service(); const { join: j, control: out } = await join();
  liveFrame(epoch, j, 1);
  // 1. Control reset: initial keyframe (seq 2) misses the 2 s confirmation window,
  //    but delta seq 3 of the same generation confirms cleanly -> grants lease.
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
  expect(screen.stream(epoch, j.session.id, j.session.generation, stream(2))).toBe(true);
  const keyCapture = clock;
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(2, 2, true), new Uint8Array([1]))).toBe(true);
  clock += 800;
  const deltaCapture = clock;
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(3, 2, false), new Uint8Array([1]))).toBe(true);
  clock += 1300; // keyCapture is now 2100 ms old (> 2000 ms); deltaCapture is 1300 ms old (fresh)
  screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
  screen.serviceFrameConfirmed(epoch, j.session.id, 2, keyCapture, 2);
  expect(sink.messages.some(v => v.type === "lease")).toBe(false);
  screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 3 });
  screen.serviceFrameConfirmed(epoch, j.session.id, 3, deltaCapture, 2);
  const leaseMsg = sink.messages.findLast(v => v.type === "lease");
  expect(leaseMsg).toMatchObject({ type: "lease", frameSequence: 3, streamGeneration: 2 });
  screen.serviceLeaseReady(epoch, j.session.id, leaseMsg.leaseId);
  const lease = out.messages.findLast(v => v.type === "state" && v.lease).lease;

  // 2. When frame 4 confirms fresh and frame 3 ages past 2000 ms, an in-flight
  //    ephemeral move or unheld key-up on frame 3 is dropped silently (never
  //    posted to target) and an in-flight renew on frame 3 renews against frame 4.
  clock += 500;
  liveFrame(epoch, j, 4, 2, false);
  clock += 400; // frame 3 is now 2200 ms old; frame 4 is 400 ms old
  const inputsBefore = sink.messages.filter(v => v.type === "input").length;
  screen.viewerCommand(j.session.id, { ...key(j, { leaseId: lease.id }, 1), frameSequence: 3, expiresAt: deltaCapture + 2000, event: { kind: "move", x: 0.4, y: 0.4 } });
  screen.viewerCommand(j.session.id, { ...key(j, { leaseId: lease.id }, 2), frameSequence: 3, expiresAt: deltaCapture + 2000, event: { kind: "key", code: "KeyX", down: false } });
  expect(sink.messages.filter(v => v.type === "input")).toHaveLength(inputsBefore);
  expect((await screen.status(remote.session)).sessions[0]?.state).toBe("controlling");
  screen.viewerCommand(j.session.id, { type: "renew", sessionId: j.session.id, generation: j.session.generation, leaseId: lease.id, challenge: lease.challenge, frameSequence: 3 });
  expect(sink.messages.at(-1)).toMatchObject({ type: "lease", leaseId: lease.id, frameSequence: 4 });

  // 3. Stale key/button input STILL strictly rejects and releases the lease.
  expect(() => screen.viewerCommand(j.session.id, { ...key(j, { leaseId: lease.id }, 3), frameSequence: 3, expiresAt: deltaCapture + 2000 })).toThrow("screen_frame_stale");
  expect(sink.messages.at(-1)).toMatchObject({ type: "release", reason: "screen_frame_stale" });

  // 4. Re-acquire control: idle lease tolerates a brief 250 ms inter-frame gap
  //    (still blocking stale inputs), while a held key releases strictly at 2000 ms.
  liveFrame(epoch, j, 5, 2, false);
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 5 });
  liveFrame(epoch, j, 6, 3);
  const lease2 = sink.messages.findLast(v => v.type === "lease");
  screen.serviceLeaseReady(epoch, j.session.id, lease2.leaseId);
  clock += 2250; // 250 ms past 2 s with nothing held -> idle grace keeps lease alive
  screen.serviceStatus(epoch, desktop);
  screen.tick();
  expect((await screen.status(remote.session)).sessions[0]?.state).toBe("controlling");
  // A new frame can arrive before its viewer ACK and service confirmation.
  expect(screen.frame(epoch, j.session.id, j.session.generation, header(7, 3), new Uint8Array([1, 2]))).toBe(true);
  screen.tick();
  expect((await screen.status(remote.session)).sessions[0]?.state).toBe("controlling");
  screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 7 });
  screen.serviceFrameConfirmed(epoch, j.session.id, 7, clock, 3);
  screen.viewerCommand(j.session.id, { ...key(j, lease2, 1), frameSequence: 7, expiresAt: clock + 2000, event: { kind: "key", code: "ShiftLeft", down: true } });
  clock += 2050; // with ShiftLeft held -> zero grace, released immediately on tick
  screen.serviceStatus(epoch, desktop);
  screen.tick();
  expect(sink.messages.at(-1)).toMatchObject({ type: "release", reason: "screen_frame_or_lease_expired" });
});

it("delivers cursor changes only to the opted-in desktop that holds the current control lease", async () => {
  await configure();
  const { epoch, sink } = service(["screen.cursor.v1"]);
  const f = await join(true);
  const legacy = await join();
  expect(f.join.localCursor).toBe(true);
  expect(legacy.join).not.toHaveProperty("localCursor");
  const starts = sink.messages.filter(m => m.type === "start");
  expect(starts[0].localCursor).toBe(true);
  expect(starts[1]).not.toHaveProperty("localCursor");
  liveFrame(epoch, f.join);
  const lease = control(epoch, f.join, sink);
  const cursor = { type: "cursor" as const, sessionId: f.join.session.id, leaseId: lease.leaseId, shape: "text" as const };
  screen.serviceCursor(epoch, { ...cursor, leaseId: "old" });
  screen.serviceCursor("old", cursor);
  expect(f.control.messages.filter(m => m.type === "cursor")).toHaveLength(0);
  screen.serviceCursor(epoch, cursor);
  expect(f.control.messages.at(-1)).toEqual(cursor);
  screen.viewerCommand(f.join.session.id, { type: "release", sessionId: f.join.session.id, generation: f.join.session.generation });
  screen.serviceCursor(epoch, cursor);
  expect(f.control.messages.filter(m => m.type === "cursor")).toHaveLength(1);
  expect(legacy.control.messages.some(m => m.type === "cursor")).toBe(false);
});
it("preserves embedded capture for older targets and view-only grants", async () => {
  await configure("view");
  const { epoch } = service(["screen.cursor.v1"]);
  expect((await join(true)).join).not.toHaveProperty("localCursor");
  screen.serviceLost(epoch);
  await configure("control");
  service();
  expect((await join(true)).join).not.toHaveProperty("localCursor");
});

it("survives forward and backward NTP wall-clock jumps without dropping control and logs structured release diagnostics", async () => {
  let wallClock = clock, monoClock = clock;
  const logs: string[] = [];
  screen = new HubRemoteScreen(hub.store, hub.auth, () => wallClock, () => monoClock, undefined, line => logs.push(line));
  await configure();
  const { epoch, sink } = service();
  const { join: j, control: out } = await join();
  const sendLiveFrame = (seq: number, gen = 1, keyFrame = true) => {
    if (keyFrame) screen.stream(epoch, j.session.id, j.session.generation, stream(gen));
    expect(screen.frame(epoch, j.session.id, j.session.generation, { key: keyFrame, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: gen, captureMs: wallClock, width: 1920, height: 1080 }, new Uint8Array([1]))).toBe(true);
    screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: seq });
    screen.serviceFrameConfirmed(epoch, j.session.id, seq, wallClock, gen);
  };
  sendLiveFrame(1, 1, true);
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
  sendLiveFrame(2, 2, true);
  const lease = sink.messages.findLast(v => v.type === "lease");
  screen.serviceLeaseReady(epoch, j.session.id, lease.leaseId);
  expect(out.messages.at(-1)).toMatchObject({ type: "state", session: { state: "controlling" } });

  // Forward NTP jump (+8 s wall, +250 ms mono): target stays registered, lease stays active, clock adjustment logged,
  // and viewer is notified with updated serverTime + projected lease/challenge deadlines.
  wallClock += 8000; monoClock += 250;
  screen.tick();
  expect(sink.closed).toEqual([]);
  const forwardState = out.messages.findLast(v => v.type === "state");
  expect(forwardState).toMatchObject({ type: "state", serverTime: wallClock, session: { state: "controlling" } });
  expect(forwardState.lease.expiresAt).toBe(wallClock + 5750);
  expect(forwardState.lease.challengeExpiresAt).toBe(wallClock + 2750);
  expect(logs.some(line => line.startsWith("screen_clock_adjusted"))).toBe(true);
  sendLiveFrame(3, 2, false);
  const challenge = out.messages.findLast(v => v.type === "state" && v.lease).lease.challenge;
  screen.viewerCommand(j.session.id, { type: "renew", sessionId: j.session.id, generation: j.session.generation, leaseId: lease.leaseId, frameSequence: 3, challenge });
  expect(out.messages.at(-1).session.state).toBe("controlling");

  // Backward NTP jump (-12 s wall, +250 ms mono): Host notifies viewer of the adjusted
  // serverTime and projected lease deadlines, accepts the next frame, and keeps the lease active across renewal.
  wallClock -= 12_000; monoClock += 250;
  screen.tick();
  const backwardState = out.messages.findLast(v => v.type === "state");
  expect(backwardState).toMatchObject({ type: "state", serverTime: wallClock, session: { state: "controlling" } });
  expect(backwardState.lease.expiresAt).toBe(wallClock + 5500);
  expect(backwardState.lease.challengeExpiresAt).toBe(wallClock + 2750);
  sendLiveFrame(4, 2, false);
  expect(out.closed).toEqual([]);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 4 });
  const challenge2 = out.messages.findLast(v => v.type === "state" && v.lease).lease.challenge;
  screen.viewerCommand(j.session.id, { type: "renew", sessionId: j.session.id, generation: j.session.generation, leaseId: lease.leaseId, frameSequence: 4, challenge: challenge2 });
  expect(out.messages.at(-1).session.state).toBe("controlling");

  // Non-manual lease release logs structured diagnostics without sensitive data and writes an audit entry.
  screen.serviceLeaseDenied(epoch, j.session.id, lease.leaseId, "screen_takeover_unavailable");
  expect(out.messages.at(-1)).toMatchObject({ type: "state", session: { state: "viewing", reason: "screen_takeover_unavailable" } });
  expect(logs.some(line => line.includes("screen_control_released") && line.includes("reason=screen_takeover_unavailable"))).toBe(true);
  await hub.store.flushAudit();
  const auditRow = await hub.store.db.get<{ kind: string; detail_json: string }>("SELECT kind, detail_json FROM audit_log WHERE kind='screen.control.released' ORDER BY id DESC LIMIT 1");
  expect(auditRow?.kind).toBe("screen.control.released");
  expect(JSON.parse(auditRow!.detail_json)).toMatchObject({ sessionId: j.session.id, reason: "screen_takeover_unavailable", transport: "tcp" });
});

it("accepts real frames with non-zero capture latency across large and moderate backward wall-clock steps regardless of tick/frame order", async () => {
  let wallClock = clock, monoClock = clock;
  screen = new HubRemoteScreen(hub.store, hub.auth, () => wallClock, () => monoClock);
  await configure();
  const { epoch, sink } = service();
  const { join: j, control: out } = await join();
  const sendDelayedFrame = (seq: number, gen = 1, keyFrame = true, latencyMs = 25) => {
    const captureMs = wallClock - latencyMs;
    if (keyFrame) screen.stream(epoch, j.session.id, j.session.generation, stream(gen));
    expect(screen.frame(epoch, j.session.id, j.session.generation, { key: keyFrame, codec: "vp8", sequence: seq, geometryRevision: 1, streamGeneration: gen, captureMs, width: 1920, height: 1080 }, new Uint8Array([1]))).toBe(true);
    screen.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: seq });
    screen.serviceFrameConfirmed(epoch, j.session.id, seq, captureMs, gen);
  };
  sendDelayedFrame(1, 1, true, 25);
  screen.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
  sendDelayedFrame(2, 2, true, 25);
  const lease = sink.messages.findLast(v => v.type === "lease");
  screen.serviceLeaseReady(epoch, j.session.id, lease.leaseId);

  // 1. Large backward step (-4 s) with tick() before frame() and 25 ms capture latency.
  wallClock -= 4000; monoClock += 250;
  screen.tick();
  sendDelayedFrame(3, 2, false, 25);
  expect(out.closed).toEqual([]);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 3 });

  // 2. Large backward step (-5 s) where frame() arrives BEFORE tick() with 25 ms capture latency:
  //    frame() must notify viewer of the updated serverTime BEFORE frame-ready is emitted.
  const countBefore = out.messages.length;
  wallClock -= 5000; monoClock += 100;
  sendDelayedFrame(4, 2, false, 25);
  expect(out.closed).toEqual([]);
  const emitted = out.messages.slice(countBefore);
  const stateIdx = emitted.findIndex(m => m.type === "state" && m.serverTime === wallClock);
  const readyIdx = emitted.findIndex(m => m.type === "frame-ready" && m.frameSequence === 4);
  expect(stateIdx).toBeGreaterThanOrEqual(0);
  expect(readyIdx).toBeGreaterThan(stateIdx);
  screen.tick();
  expect(out.closed).toEqual([]);

  // 3. Moderate backward step (-500 ms, below 1000 ms wallJump) with tick() BEFORE frame() and 25 ms latency.
  wallClock -= 500; monoClock += 250;
  screen.tick();
  sendDelayedFrame(5, 2, false, 25);
  expect(out.closed).toEqual([]);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 5 });

  // 4. Moderate backward step (-500 ms) with frame() BEFORE tick() and 25 ms latency.
  wallClock -= 500; monoClock += 100;
  sendDelayedFrame(6, 2, false, 25);
  expect(out.closed).toEqual([]);
  expect(out.messages.at(-1)).toMatchObject({ type: "frame-ready", frameSequence: 6 });
});

it("revokes the service and closes sessions after OS sleep when wall/boot clocks advance while monotonic performance.now() pauses", async () => {
  // Case A: Sleep-inclusive boot clock (macOS kern.boottime / Linux CLOCK_BOOTTIME) detects 15 s sleep
  // while performance.now() pauses (~250 ms), and ignores a +45 s NTP step where boot clock does not jump.
  let wallClock = clock, monoClock = 10_000, bootClock = 500_000;
  screen = new HubRemoteScreen(hub.store, hub.auth, () => wallClock, () => monoClock, undefined, () => {}, () => bootClock);
  await configure();
  const s1 = service();
  const v1 = await join();
  liveFrame(s1.epoch, v1.join, 1, 1);

  wallClock += 45_000; monoClock += 250; bootClock += 250;
  screen.tick();
  expect(s1.sink.closed).toEqual([]);
  expect(v1.control.closed).toEqual([]);

  wallClock += 15_000; monoClock += 250; bootClock += 15_000;
  screen.tick();
  expect(s1.sink.closed).toEqual(["screen_clock_or_sleep_changed"]);
  expect(v1.control.closed).toEqual(["screen_clock_or_sleep_changed"]);

  // Case B: Fallback without a boot clock revokes on extreme forward wall gap (> 30 s) while mono pauses.
  wallClock = clock; monoClock = 10_000;
  screen = new HubRemoteScreen(hub.store, hub.auth, () => wallClock, () => monoClock);
  const s2 = service();
  const v2 = await join();
  expect(screen.stream(s2.epoch, v2.join.session.id, v2.join.session.generation, stream(1))).toBe(true);
  expect(screen.frame(s2.epoch, v2.join.session.id, v2.join.session.generation, { key: true, codec: "vp8", sequence: 1, geometryRevision: 1, streamGeneration: 1, captureMs: wallClock, width: 1920, height: 1080 }, new Uint8Array([1]))).toBe(true);

  wallClock += 35_000; monoClock += 250;
  screen.tick();
  expect(s2.sink.closed).toEqual(["screen_clock_or_sleep_changed"]);
  expect(v2.control.closed).toEqual(["screen_clock_or_sleep_changed"]);
});

it("rtcHandover preserves active control across TCP->UDP activation and UDP->TCP fallback, while static UDP screens do not trigger false fallback", async () => {
  let relayAlive = true;
  const hubWithRelay = new HubRemoteScreen(hub.store, hub.auth, () => clock, () => clock, {
    endpoint: () => ({ address: "127.0.0.1", port: 8443 }),
    lease: async () => ({
      address: "127.0.0.1",
      port: 8443,
      username: "u".repeat(24),
      credential: "p".repeat(32),
      isAlive: () => relayAlive,
      close: () => { relayAlive = false; },
    }),
  });
  try {
    const status = await hubWithRelay.status(local.session);
    const cmd: ScreenConfigure = {
      operation: "screen.configure", expectedRevision: status.policy!.revision, enabled: true, udpBoost: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }], requestId: randomUUID(),
    };
    const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(cmd)) }, local.token, local.session);
    await hubWithRelay.configure(local.session, cmd, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") });

    const sink = channel();
    const answerSdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${Array(32).fill("bb").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 8443 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    const offerSdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 8443 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    const origSend = sink.send;
    let serviceEpoch = "";
    sink.send = (v: any) => {
      origSend(v);
      if (v?.type === "rtc-offer") {
        queueMicrotask(() => hubWithRelay.rtcAnswer(serviceEpoch, v.sessionId, v.nonce, answerSdp));
      }
      return true;
    };
    const { ticket } = hubWithRelay.serviceTicket(desktop.desktopId);
    const reg = hubWithRelay.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, "screen.rtc-handover-v1"]);
    serviceEpoch = reg.epoch;

    const j = await hubWithRelay.open(
      remote.session,
      { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] },
      { rtc: true, rtcHandover: true },
    );
    expect(j.rtcHandover).toBe(true);
    const out = channel(), media = channel();
    await hubWithRelay.attachViewer(j.controlTicket, "control", out);
    await hubWithRelay.attachViewer(j.mediaTicket, "media", media);

    // 1. Acquire TCP control in generation 2.
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(1))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(1, 1), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 1, clock, 1);

    hubWithRelay.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(2))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(2, 2), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 2, clock, 2);
    const leaseMsg = sink.messages.findLast(m => m.type === "lease");
    hubWithRelay.serviceLeaseReady(serviceEpoch, j.session.id, leaseMsg.leaseId);
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");

    // 2. Activate UDP on generation 2 while controlling -> lease MUST stay alive!
    const prep = await hubWithRelay.rtcRequest(remote.session, { type: "prepare", sessionId: j.session.id, generation: j.session.generation, mode: "relay" }) as { nonce: string };
    await hubWithRelay.rtcRequest(remote.session, {
      type: "offer", sessionId: j.session.id, generation: j.session.generation, nonce: prep.nonce, sdp: offerSdp,
      signature: sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: j.session.id, generation: j.session.generation, desktopId: desktop.desktopId, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "relay", sdp: offerSdp })).digest("base64url")), viewer.privateKey).toString("base64"),
    });
    const rtcSeq = SCREEN_RTC_SEQUENCE_START;
    hubWithRelay.rtcFrame(serviceEpoch, { type: "rtc-frame", sessionId: j.session.id, nonce: prep.nonce, streamGeneration: 2, frameSequence: rtcSeq, rtpTimestamp: 9000, captureMs: clock });
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: rtcSeq });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, rtcSeq, clock, 2);
    expect(sink.messages.some(m => m.type === "rtc-activate" && m.nonce === prep.nonce)).toBe(true);
    expect(sink.messages.some(m => m.type === "release")).toBe(false);
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");

    // 3. UDP -> TCP fallback via rtc-failed (rtcAnswer with undefined sdp) during active control preserves lease across reset!
    hubWithRelay.rtcAnswer(serviceEpoch, j.session.id, prep.nonce);
    expect(sink.messages.some(m => m.type === "release")).toBe(false);
    expect(sink.messages.at(-1)).toMatchObject({ type: "reset", sessionId: j.session.id, streamGeneration: 3 });
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");
    clock += 500;
    hubWithRelay.serviceStatus(serviceEpoch, desktop);
    hubWithRelay.tick();
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(3))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(3, 3), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 3 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 3, clock, 3);
    expect(out.messages.some(m => m.type === "frame-ready" && m.frameSequence === 3 && m.streamGeneration === 3)).toBe(true);
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");

    // 4. Static screen (> 12 s with zero new RTC frames) NEVER kills active UDP while relay is alive;
    //    dead relay lease (isAlive() === false) still triggers clean fallback.
    hubWithRelay.viewerCommand(j.session.id, { type: "release", sessionId: j.session.id, generation: j.session.generation });
    relayAlive = true;
    const prep2 = await hubWithRelay.rtcRequest(remote.session, { type: "prepare", sessionId: j.session.id, generation: j.session.generation, mode: "relay" }) as { nonce: string };
    await hubWithRelay.rtcRequest(remote.session, {
      type: "offer", sessionId: j.session.id, generation: j.session.generation, nonce: prep2.nonce, sdp: offerSdp,
      signature: sign(null, deviceProof(viewer.deviceId, prep2.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: j.session.id, generation: j.session.generation, desktopId: desktop.desktopId, deviceId: viewer.deviceId, nonce: prep2.nonce, mode: "relay", sdp: offerSdp })).digest("base64url")), viewer.privateKey).toString("base64"),
    });
    const rtcSeq2 = SCREEN_RTC_SEQUENCE_START + 1;
    hubWithRelay.rtcFrame(serviceEpoch, { type: "rtc-frame", sessionId: j.session.id, nonce: prep2.nonce, streamGeneration: 3, frameSequence: rtcSeq2, rtpTimestamp: 18000, captureMs: clock });
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: rtcSeq2 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, rtcSeq2, clock, 3);
    const closesBeforeStatic = sink.messages.filter(m => m.type === "rtc-close").length;
    for (let i = 0; i < 6; i++) {
      clock += 2000;
      hubWithRelay.serviceStatus(serviceEpoch, desktop);
      hubWithRelay.tick();
    }
    expect(sink.messages.filter(m => m.type === "rtc-close").length).toBe(closesBeforeStatic);
    relayAlive = false;
    hubWithRelay.tick();
    expect(sink.messages.filter(m => m.type === "rtc-close").length).toBe(closesBeforeStatic + 1);
  } finally {
    hubWithRelay.dispose();
  }
});

it("negotiates rtcHandover in ScreenJoin only when viewer, policy, and target support it, and strips it on idempotent retry if revoked", async () => {
  const setUdpBoost = async (udpBoost: boolean) => {
    const status = await screen.status(local.session);
    const command: ScreenConfigure = {
      operation: "screen.configure", expectedRevision: status.policy!.revision, enabled: true, udpBoost,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }], requestId: randomUUID(),
    };
    const statement = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(command)) }, local.token, local.session);
    await screen.configure(local.session, command, { nonce: statement.nonce, signature: sign(null, Buffer.from(deviceActionProofText(statement)), owner.privateKey).toString("base64") });
  };
  await setUdpBoost(true);
  // 1. Target WITHOUT screen.rtc-handover-v1 -> rtcHandover omitted even if viewer asks.
  const { epoch: legacyEpoch } = service([SCREEN_RTC_FEATURE, "screen.rtc-input-v1"]);
  const openLegacyTarget = await screen.open(
    remote.session,
    { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] },
    { rtc: true, rtcInput: true, rtcHandover: true },
  );
  expect(openLegacyTarget.rtc).toBe(true);
  expect(openLegacyTarget.rtcInput).toBe(true);
  expect(openLegacyTarget.rtcHandover).toBeUndefined();
  screen.serviceLost(legacyEpoch);

  // 2. Target WITH screen.rtc-handover-v1:
  service([SCREEN_RTC_FEATURE, "screen.rtc-input-v1", "screen.rtc-handover-v1"]);
  // Older viewer (no rtcHandover flag) -> omitted for strict backward compatibility.
  const oldViewerJoin = await screen.open(
    remote.session,
    { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] },
    { rtc: true, rtcInput: true },
  );
  expect(oldViewerJoin.rtc).toBe(true);
  expect(oldViewerJoin.rtcHandover).toBeUndefined();

  // Modern viewer (rtcHandover: true) -> returned in ScreenJoin; idempotent retry strips it when viewer drops flag or udpBoost turns off.
  const reqId = randomUUID();
  const body = { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: reqId, codecs: ["vp8"] as const };
  const modernJoin = await screen.open(remote.session, body, { rtc: true, rtcInput: true, rtcHandover: true });
  expect(modernJoin.rtcHandover).toBe(true);

  const retryWithoutFlag = await screen.open(remote.session, body, { rtc: true, rtcInput: true });
  expect(retryWithoutFlag.session.id).toBe(modernJoin.session.id);
  expect(retryWithoutFlag.rtc).toBe(true);
  expect(retryWithoutFlag.rtcHandover).toBeUndefined();

  await setUdpBoost(false);
  const retryAfterUdpOff = await screen.open(remote.session, body, { rtc: true, rtcInput: true, rtcHandover: true });
  expect(retryAfterUdpOff.session.id).toBe(modernJoin.session.id);
  expect(retryAfterUdpOff.rtc).toBeUndefined();
  expect(retryAfterUdpOff.rtcInput).toBeUndefined();
  expect(retryAfterUdpOff.rtcHandover).toBeUndefined();
});

it("preserves control lease during UDP->TCP handover grace when in-flight renew or TCP input arrives before generation+1 confirms", async () => {
  const hubWithRelay = new HubRemoteScreen(hub.store, hub.auth, () => clock, () => clock, {
    endpoint: () => ({ address: "127.0.0.1", port: 8443 }),
    lease: async () => ({
      address: "127.0.0.1",
      port: 8443,
      username: "u".repeat(24),
      credential: "p".repeat(32),
      isAlive: () => true,
      close: () => {},
    }),
  });
  try {
    const status = await hubWithRelay.status(local.session);
    const cmd: ScreenConfigure = {
      operation: "screen.configure", expectedRevision: status.policy!.revision, enabled: true, udpBoost: true,
      grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }], requestId: randomUUID(),
    };
    const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(cmd)) }, local.token, local.session);
    await hubWithRelay.configure(local.session, cmd, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") });

    const sink = channel();
    const answerSdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly", `a=fingerprint:sha-256 ${Array(32).fill("bb").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 8443 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    const offerSdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 8443 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    const origSend = sink.send;
    let serviceEpoch = "";
    sink.send = (v: any) => {
      origSend(v);
      if (v?.type === "rtc-offer") {
        queueMicrotask(() => hubWithRelay.rtcAnswer(serviceEpoch, v.sessionId, v.nonce, answerSdp));
      }
      return true;
    };
    const { ticket } = hubWithRelay.serviceTicket(desktop.desktopId);
    serviceEpoch = hubWithRelay.registerService(ticket, desktop, sink, [SCREEN_RTC_FEATURE, "screen.rtc-handover-v1"]).epoch;

    const j = await hubWithRelay.open(
      remote.session,
      { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] },
      { rtc: true, rtcHandover: true },
    );
    const out = channel(), media = channel();
    await hubWithRelay.attachViewer(j.controlTicket, "control", out);
    await hubWithRelay.attachViewer(j.mediaTicket, "media", media);

    // Acquire control on gen 2, then activate UDP on gen 2.
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(1))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(1, 1), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 1, clock, 1);
    hubWithRelay.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(2))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(2, 2), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 2, clock, 2);
    const leaseMsg = sink.messages.findLast(m => m.type === "lease");
    hubWithRelay.serviceLeaseReady(serviceEpoch, j.session.id, leaseMsg.leaseId);
    const initialState = out.messages.findLast(m => m.type === "state" && m.lease);
    const initialExpiresAt = initialState.lease.expiresAt;
    const initialChallenge = initialState.lease.challenge;

    const prep = await hubWithRelay.rtcRequest(remote.session, { type: "prepare", sessionId: j.session.id, generation: j.session.generation, mode: "relay" }) as { nonce: string };
    await hubWithRelay.rtcRequest(remote.session, {
      type: "offer", sessionId: j.session.id, generation: j.session.generation, nonce: prep.nonce, sdp: offerSdp,
      signature: sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: j.session.id, generation: j.session.generation, desktopId: desktop.desktopId, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "relay", sdp: offerSdp })).digest("base64url")), viewer.privateKey).toString("base64"),
    });
    const rtcSeq = SCREEN_RTC_SEQUENCE_START;
    hubWithRelay.rtcFrame(serviceEpoch, { type: "rtc-frame", sessionId: j.session.id, nonce: prep.nonce, streamGeneration: 2, frameSequence: rtcSeq, rtpTimestamp: 9000, captureMs: clock });
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: rtcSeq });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, rtcSeq, clock, 2);

    // Trigger UDP -> TCP handover (clears live.frames, sets handoverUntil, resets to gen 3).
    const inputsToServiceBefore = sink.messages.filter(m => m.type === "input").length;
    hubWithRelay.rtcAnswer(serviceEpoch, j.session.id, prep.nonce);
    expect(sink.messages.some(m => m.type === "release")).toBe(false);

    // 1. In-flight TCP input referencing pre-handover rtcSeq arrives during handoverUntil:
    //    must silently drop (never forward to target), advance sequence, and keep lease alive!
    clock += 200;
    expect(() => hubWithRelay.viewerCommand(j.session.id, {
      type: "input", sessionId: j.session.id, desktopId: desktop.desktopId, generation: j.session.generation,
      displayId: "1", displayRevision: 1, leaseId: leaseMsg.leaseId, sequence: 1,
      frameSequence: rtcSeq, expiresAt: clock + 1800, event: { kind: "key", code: "KeyA", down: true },
    })).not.toThrow();
    expect(sink.messages.filter(m => m.type === "input").length).toBe(inputsToServiceBefore);
    expect(sink.messages.some(m => m.type === "release")).toBe(false);
    expect((await hubWithRelay.status(remote.session)).sessions[0]?.state).toBe("controlling");

    // 2. In-flight renew referencing pre-handover rtcSeq arrives during handoverUntil:
    //    must keep lease alive, NOT extend expiresAt yet, and rotate challenge via state notify!
    clock += 200;
    const statesBeforeRenew = out.messages.filter(m => m.type === "state").length;
    expect(() => hubWithRelay.viewerCommand(j.session.id, {
      type: "renew", sessionId: j.session.id, generation: j.session.generation,
      leaseId: leaseMsg.leaseId, frameSequence: rtcSeq, challenge: initialChallenge,
    })).not.toThrow();
    expect(sink.messages.some(m => m.type === "release")).toBe(false);
    const statesAfterRenew = out.messages.filter(m => m.type === "state");
    expect(statesAfterRenew.length).toBe(statesBeforeRenew + 1);
    const rotated = statesAfterRenew.at(-1);
    expect(rotated.lease?.id).toBe(leaseMsg.leaseId);
    expect(rotated.lease?.expiresAt).toBe(initialExpiresAt);
    expect(rotated.lease?.challenge).not.toBe(initialChallenge);

    // 3. First gen-3 TCP frame confirms -> viewer renews with rotated challenge and sends seq 2 cleanly!
    clock += 200;
    expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(3))).toBe(true);
    expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(3, 3), new Uint8Array([1]))).toBe(true);
    hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 3 });
    hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 3, clock, 3);

    hubWithRelay.viewerCommand(j.session.id, {
      type: "renew", sessionId: j.session.id, generation: j.session.generation,
      leaseId: leaseMsg.leaseId, frameSequence: 3, challenge: rotated.lease.challenge,
    });
    expect(out.messages.findLast(m => m.type === "state" && m.lease).lease.expiresAt).toBeGreaterThan(initialExpiresAt);

    // Replayed sequence 1 must be rejected (sequence was advanced during handover); sequence 2 succeeds!
    hubWithRelay.viewerCommand(j.session.id, {
      type: "input", sessionId: j.session.id, desktopId: desktop.desktopId, generation: j.session.generation,
      displayId: "1", displayRevision: 1, leaseId: leaseMsg.leaseId, sequence: 2,
      frameSequence: 3, expiresAt: clock + 2000, event: { kind: "key", code: "KeyB", down: true },
    });
    expect(sink.messages.filter(m => m.type === "input").length).toBe(inputsToServiceBefore + 1);
  } finally {
    hubWithRelay.dispose();
  }
});

it("preserves pendingControl when an unactivated UDP attempt closes concurrently with a TCP control request", async () => {
  for (const [rtcHandover, currentStamp] of [[false, false], [true, false], [true, true]] as const) {
    const relay = {
      endpoint: () => ({ address: "127.0.0.1", port: 4444 }),
      lease: async () => ({ address: "127.0.0.1", port: 4444, viewer: { username: "v", credential: "c" }, sender: { username: "s", credential: "c" }, close() {}, isAlive: () => true }),
    };
    const hubWithRelay = new HubRemoteScreen(hub.store, hub.auth, () => clock, () => clock, relay);
    const offerSdp = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly",
      `a=fingerprint:sha-256 ${Array(32).fill("aa").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 4444 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    const answerSdp = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=sendonly",
      `a=fingerprint:sha-256 ${Array(32).fill("bb").join(":")}`, "a=candidate:1 1 udp 1 127.0.0.1 4444 typ relay raddr 0.0.0.0 rport 0"].join("\n");
    try {
      const sink = channel(), { ticket } = hubWithRelay.serviceTicket(desktop.desktopId);
      const serviceEpoch = hubWithRelay.registerService(ticket, desktop, sink, [
        SCREEN_RTC_FEATURE, SCREEN_RTC_H264_FEATURE, SCREEN_RTC_INPUT_FEATURE, "screen.rtc-handover-v1",
      ]).epoch;
      sink.send = (v: any) => {
        sink.messages.push(v);
        if (v?.type === "rtc-offer") queueMicrotask(() => hubWithRelay.rtcAnswer(serviceEpoch, v.sessionId, v.nonce, answerSdp));
        return true;
      };
      const curStatus = await hubWithRelay.status(local.session);
      const policyCmd: ScreenConfigure = {
        operation: "screen.configure", expectedRevision: curStatus.policy!.revision, enabled: true, udpBoost: true, requestId: randomUUID(),
        grants: [{ deviceId: viewer.deviceId, publicKey: viewer.publicKey, permission: "control" }],
      };
      const stmt = await hub.auth.prepareDeviceAction({ operation: "screen-grant", target: hashSecret(screenConfigureText(policyCmd)) }, local.token, local.session);
      await hubWithRelay.configure(local.session, policyCmd, { nonce: stmt.nonce, signature: sign(null, Buffer.from(deviceActionProofText(stmt)), owner.privateKey).toString("base64") });

      const j = await hubWithRelay.open(remote.session, { desktopId: desktop.desktopId, displayId: "1", displayRevision: 1, requestId: randomUUID(), codecs: ["vp8"] }, {
        rtc: true, rtcH264: true, rtcInput: true, rtcHandover,
      });
      const out = channel(), media = channel();
      await hubWithRelay.attachViewer(j.controlTicket, "control", out);
      await hubWithRelay.attachViewer(j.mediaTicket, "media", media);

      // TCP gen 1 confirms, and an unactivated UDP attempt forwards a gen-1 rtc-frame.
      expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(1))).toBe(true);
      expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(1, 1), new Uint8Array([1]))).toBe(true);
      hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
      hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 1, clock, 1);

      const prep = await hubWithRelay.rtcRequest(remote.session, { type: "prepare", sessionId: j.session.id, generation: j.session.generation, mode: "relay" }) as { nonce: string };
      await hubWithRelay.rtcRequest(remote.session, {
        type: "offer", sessionId: j.session.id, generation: j.session.generation, nonce: prep.nonce, sdp: offerSdp,
        signature: sign(null, deviceProof(viewer.deviceId, prep.nonce, createHash("sha256").update(screenRtcOfferText({ sessionId: j.session.id, generation: j.session.generation, desktopId: desktop.desktopId, deviceId: viewer.deviceId, nonce: prep.nonce, mode: "relay", sdp: offerSdp })).digest("base64url")), viewer.privateKey).toString("base64"),
      });
      hubWithRelay.rtcFrame(serviceEpoch, { type: "rtc-frame", sessionId: j.session.id, nonce: prep.nonce, streamGeneration: 1, frameSequence: SCREEN_RTC_SEQUENCE_START, rtpTimestamp: 9000, captureMs: clock });

      // Viewer requests TCP control (bumps gen 1 -> 2, sets pendingControl) while the unactivated gen-1 RTC attempt closes concurrently.
      hubWithRelay.viewerCommand(j.session.id, { type: "control", sessionId: j.session.id, generation: j.session.generation, frameSequence: 1 });
      if (currentStamp) {
        hubWithRelay.rtcFrame(serviceEpoch, { type: "rtc-frame", sessionId: j.session.id, nonce: prep.nonce,
          streamGeneration: 2, frameSequence: SCREEN_RTC_SEQUENCE_START + 1, rtpTimestamp: 18000, captureMs: clock });
      }
      if (rtcHandover) {
        await hubWithRelay.rtcRequest(remote.session, { type: "close", sessionId: j.session.id, generation: j.session.generation, nonce: prep.nonce });
      } else {
        await expect(hubWithRelay.rtcRequest(remote.session, { type: "close", sessionId: j.session.id, generation: j.session.generation, nonce: prep.nonce })).rejects.toThrow("screen_rtc_attempt_changed");
      }

      // A stamp from the current generation must restart the decoder without dropping the request.
      const generation = currentStamp ? 3 : 2;
      expect(hubWithRelay.stream(serviceEpoch, j.session.id, j.session.generation, stream(generation))).toBe(true);
      expect(hubWithRelay.frame(serviceEpoch, j.session.id, j.session.generation, header(2, generation), new Uint8Array([1]))).toBe(true);
      hubWithRelay.viewerCommand(j.session.id, { type: "ack", sessionId: j.session.id, generation: j.session.generation, frameSequence: 2 });
      hubWithRelay.serviceFrameConfirmed(serviceEpoch, j.session.id, 2, clock, generation);
      const leaseMsg = sink.messages.findLast(m => m.type === "lease");
      expect(leaseMsg?.streamGeneration).toBe(generation);
    } finally {
      hubWithRelay.dispose();
    }
  }
});
