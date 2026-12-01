import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { afterEach, expect, test } from "vitest";
import { createScreenRelayGrant, ScreenUdpRelay } from "../src/relay/screen-udp.js";
import { decodeStun, encodeStun, encodeStunAddress, STUN } from "../src/relay/screen-stun.js";

let relay: ScreenUdpRelay | undefined;
const clients: Socket[] = [];
afterEach(() => { relay?.close(); for (const client of clients.splice(0)) client.close(); });

function client() {
  const socket = createSocket("udp4");
  clients.push(socket);
  return socket;
}

async function receive(socket: Socket, send: () => void, timeout = 400): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    const done = (packet?: Buffer) => { clearTimeout(timer); socket.off("message", done); resolve(packet); };
    const timer = setTimeout(done, timeout);
    socket.once("message", done);
    send();
  });
}

test("admits only the authorised allocation pair on one real UDP port", async () => {
  relay = await ScreenUdpRelay.listen("127.0.0.1", 0, "127.0.0.1");
  const port = relay.port;
  const grant = relay.authorize("fixture-host", createScreenRelayGrant());
  const [sender, viewer, outsider] = [client(), client(), client()];
  const send = (socket: Socket, packet: Buffer) => socket.send(packet, port, "127.0.0.1");
  async function allocate(socket: Socket, user: typeof grant.sender, password = user.credential) {
    const transport = [STUN.transport, Buffer.from([17, 0, 0, 0])] as const;
    const probe = decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.allocate, randomBytes(12), [transport]))))!)!;
    expect(probe.type).toBe(0x0113);
    const realm = probe.attributes.get(STUN.realm)!;
    const key = createHash("md5").update(`${user.username}:${realm}:${password}`).digest();
    const attrs = [[STUN.username, Buffer.from(user.username)], [STUN.realm, realm], [STUN.nonce, probe.attributes.get(STUN.nonce)!], transport] as const;
    const reply = decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.allocate, randomBytes(12), attrs, key))))!)!;
    if (reply.type === 0x0103) {
      const addr = encodeStunAddress({address: "127.0.0.1", port});
      const permission = decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.permission, randomBytes(12), [...attrs.slice(0, 3), [STUN.peer, addr]], key))))!)!;
      expect(permission.type).toBe(0x0108);
    }
    return reply;
  }
  expect((await allocate(outsider, grant.sender, "invalid")).type).toBe(0x0113);
  expect((await allocate(sender, grant.sender)).type).toBe(0x0103);
  expect((await allocate(viewer, grant.viewer)).type).toBe(0x0103);
  const address = encodeStunAddress({ address: "127.0.0.1", port });
  const payload = Buffer.from("opaque payload");
  const indicate = () => encodeStun(STUN.send, randomBytes(12), [[STUN.peer, address], [STUN.data, payload]]);
  expect(await receive(viewer, () => send(outsider, indicate()), 100)).toBeUndefined();
  const forwarded = decodeStun((await receive(viewer, () => send(sender, indicate())))!);
  expect(forwarded?.type).toBe(STUN.dataIndication);
  expect(forwarded?.attributes.get(STUN.data)).toEqual(payload);
  expect(relay.usage("fixture-host")?.bytesForwarded).toBe(payload.length);
  relay.revoke("fixture-host", grant.id);
  expect(await receive(viewer, () => send(sender, indicate()), 100)).toBeUndefined();
});

test("forwards TURN ChannelData zero-copy burst without corruption and honors configurable host rate", async () => {
  relay = await ScreenUdpRelay.listen("127.0.0.1", 0, "127.0.0.1", undefined, { maxHostBytesPerMs: 5000 });
  expect(relay.maxHostBytesPerMs).toBe(5000);
  const port = relay.port;
  const grant = relay.authorize("fast-host", createScreenRelayGrant());
  const [sender, viewer] = [client(), client()];
  const send = (socket: Socket, packet: Buffer) => socket.send(packet, port, "127.0.0.1");
  async function bind(socket: Socket, user: typeof grant.sender, channel: number) {
    const transport = [STUN.transport, Buffer.from([17, 0, 0, 0])] as const;
    const probe = decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.allocate, randomBytes(12), [transport]))))!)!;
    const realm = probe.attributes.get(STUN.realm)!;
    const key = createHash("md5").update(`${user.username}:${realm}:${user.credential}`).digest();
    const attrs = [[STUN.username, Buffer.from(user.username)], [STUN.realm, realm], [STUN.nonce, probe.attributes.get(STUN.nonce)!], transport] as const;
    expect(decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.allocate, randomBytes(12), attrs, key))))!)?.type).toBe(0x0103);
    const addr = encodeStunAddress({ address: "127.0.0.1", port });
    const chanBuf = Buffer.alloc(4); chanBuf.writeUInt16BE(channel, 0);
    expect(decodeStun((await receive(socket, () => send(socket, encodeStun(STUN.channelBind, randomBytes(12), [...attrs.slice(0, 3), [STUN.channel, chanBuf], [STUN.peer, addr]], key))))!)?.type).toBe(0x0109);
  }
  await bind(sender, grant.sender, 0x4000);
  await bind(viewer, grant.viewer, 0x4001);

  const receivedPayloads: string[] = [];
  const done = new Promise<void>(resolve => {
    viewer.on("message", packet => {
      if (packet.length >= 4 && packet.readUInt16BE(0) === 0x4001) {
        const len = packet.readUInt16BE(2);
        receivedPayloads.push(packet.subarray(4, 4 + len).toString("utf8"));
        if (receivedPayloads.length === 40) resolve();
      }
    });
  });
  for (let i = 0; i < 40; i++) {
    const payload = Buffer.from(`pkt-${i.toString().padStart(3, "0")}-${"x".repeat(200)}`);
    const frame = Buffer.alloc(4 + payload.length);
    frame.writeUInt16BE(0x4000, 0);
    frame.writeUInt16BE(payload.length, 2);
    payload.copy(frame, 4);
    send(sender, frame);
  }
  await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("channel burst timeout")), 1500))]);
  expect(receivedPayloads).toHaveLength(40);
  for (let i = 0; i < 40; i++) {
    expect(receivedPayloads).toContain(`pkt-${i.toString().padStart(3, "0")}-${"x".repeat(200)}`);
  }
  expect(relay.usage("fast-host")?.bytesForwarded).toBe(40 * (8 + 200));
});
