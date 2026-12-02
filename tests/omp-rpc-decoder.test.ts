import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { OmpRpcClient } from "../src/codex/omp-rpc-client.js";
import { encodeOmpRecord, OmpFrameDecoder, OmpFrameError } from "../src/codex/omp-rpc-protocol.js";

const ready = { type: "ready", protocolVersion: 2, maxFrameBytes: 128 };

function ordinaryFrame(remainingBytes: number) {
  const frame = { type: "command_output", text: "汉" };
  const emptyBytes = Buffer.byteLength(encodeOmpRecord(frame));
  return Buffer.from(encodeOmpRecord({ ...frame, text: frame.text + "x".repeat(ready.maxFrameBytes + remainingBytes - emptyBytes) }));
}

it("accepts exact-cap Unicode frames, including multiple records in a read", () => {
  const decoder = new OmpFrameDecoder();
  const wire = ordinaryFrame(0);
  const cut = wire.indexOf(Buffer.from("汉")) + 1;
  expect(decoder.push(Buffer.concat([Buffer.from(encodeOmpRecord(ready)), wire.subarray(0, cut)]))).toEqual([ready]);
  const frames = decoder.push(Buffer.concat([wire.subarray(cut), wire]));
  expect(frames).toEqual([JSON.parse(wire.toString()), JSON.parse(wire.toString())]);
  expect(decoder.end()).toEqual([]);
});

it("applies the announced byte limit when ready and the next frame share a read", () => {
  const decoder = new OmpFrameDecoder();
  expect(() => decoder.push(Buffer.concat([Buffer.from(encodeOmpRecord(ready)), ordinaryFrame(1)]))).toThrow(OmpFrameError);
});

it("limits the pending fragment before another newline arrives", () => {
  const decoder = new OmpFrameDecoder();
  const wire = ordinaryFrame(2).subarray(0, -1);
  decoder.push(Buffer.from(encodeOmpRecord(ready)));
  expect(decoder.push(wire.subarray(0, 50))).toEqual([]);
  expect(() => decoder.push(wire.subarray(50))).toThrow(OmpFrameError);
});

it("still flushes a complete final v1 record without a newline", () => {
  const decoder = new OmpFrameDecoder();
  decoder.push(Buffer.from(encodeOmpRecord({ type: "ready", protocolVersion: 1 })));
  const frame = { type: "command_output", text: "Finished" };
  expect(decoder.push(Buffer.from(encodeOmpRecord(frame).trimEnd()))).toEqual([]);
  expect(decoder.end()).toEqual([frame]);
});

it("reports a truncated chunk sequence to a pending command on natural process close", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const start = OmpRpcClient.start({ launch: { command: "omp", args: [] }, cwd: ".", env: {},
    spawnFn: () => child as never, killProcessTreeFn: () => {} });
  child.stdout.write(encodeOmpRecord({ type: "ready", protocolVersion: 2 }));
  const client = await start;
  const pending = client.getState();
  const payload = Buffer.from(encodeOmpRecord({ type: "response", command: "get_state", id: "omp_1", success: true, data: {} }).trimEnd());
  child.stdout.write(encodeOmpRecord({ type: "rpc_chunk", chunkId: "state", index: 0, count: 2,
    byteLength: payload.length, data: payload.subarray(0, 20).toString("base64") }));
  child.emit("close", 0, null);
  await expect(pending).rejects.toThrow(OmpFrameError);
  await expect(client.exited).resolves.toMatchObject({ expected: false, fatalError: expect.any(OmpFrameError) });
});
