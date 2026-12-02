import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ClientHttp2Session, type ServerHttp2Session } from "node:http2";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createPushSender } from "../src/hub/push/providers.js";

const route = vi.hoisted(() => ({ url: "", clients: [] as ClientHttp2Session[] }));
vi.mock("node:http2", async importOriginal => {
  const real = await importOriginal<typeof import("node:http2")>();
  return { ...real, connect: () => {
    const session = real.connect(route.url);
    route.clients.push(session);
    return session;
  } };
});

async function fixture(holdFirst = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "apns-local-"));
  const keyFile = path.join(root, "synthetic-key.pem");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  await writeFile(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  const sessions: ServerHttp2Session[] = [];
  let requests = 0;
  const tokens = new Set<string>();
  let firstSeen!: () => void, releaseFirst!: () => void;
  const started = new Promise<void>(resolve => { firstSeen = resolve; });
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  route.clients = [];
  const server = createServer();
  server.on("session", session => {
    sessions.push(session);
    session.on("error", () => {});
  });
  server.on("stream", async (stream, headers) => {
    const first = ++requests === 1;
    tokens.add(String(headers.authorization));
    stream.on("error", () => {});
    stream.resume();
    if (first) {
      firstSeen();
      if (holdFirst) await held;
    }
    if (stream.destroyed) return;
    const token = String(headers[":path"]).split("/").at(-1);
    stream.respond({ ":status": 200 });
    stream.end(token === "b".repeat(64) ? "x".repeat(5000) : undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local HTTP/2 address");
  route.url = `http://127.0.0.1:${address.port}`;
  const config = { apns: { keyFile, teamId: "TESTTEAM00", keyId: "TESTKEY000", topic: "com.example.test", sandbox: false } };
  const send = createPushSender(config);
  const close = async () => {
    releaseFirst();
    send.close();
    for (const session of sessions) session.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  };
  return { sessions, send, close, started, releaseFirst, tokens, get requests() { return requests; } };
}

const payload = { id: "msg_local_123", title: "TaroCub" as const, body: "example", conversationId: "conv_local_123", messageId: "msg_local_123", kind: "answer" as const, at: Date.now() };
const subscription = { provider: "apns" as const, token: "a".repeat(64) };

it("multiplexes 64 local HTTP/2 sends and reconnects on graceful drain", async () => {
  const f = await fixture(true);
  try {
    const first = Promise.all(Array.from({ length: 8 }, () => f.send(subscription, payload)));
    await f.started;
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(f.requests).toBe(1);
    f.releaseFirst();
    expect(await first).toEqual(Array(8).fill("sent"));
    for (let i = 1; i < 8; i++) {
      expect(await Promise.all(Array.from({ length: 8 }, () => f.send(subscription, payload)))).toEqual(Array(8).fill("sent"));
    }
    expect(f.requests).toBe(64);
    expect(f.tokens.size).toBe(1);
    expect(f.sessions).toHaveLength(1);
    const drained = once(route.clients[0]!, "goaway");
    f.sessions[0]!.goaway();
    await drained;
    expect(await f.send(subscription, payload)).toBe("sent");
    expect(f.sessions).toHaveLength(2);
    expect(f.requests).toBe(65);
  } finally { await f.close(); }
});

it("cancels an oversized response on its stream and lets another send complete", async () => {
  const f = await fixture();
  try {
    expect(await Promise.all([f.send({ ...subscription, token: "b".repeat(64) }, payload), f.send(subscription, payload)]))
      .toEqual(["retry", "sent"]);
    expect(f.requests).toBe(2);
    expect(f.sessions).toHaveLength(1);
    const closed = once(f.sessions[0]!, "close");
    f.send.close();
    await closed;
  } finally { await f.close(); }
});
