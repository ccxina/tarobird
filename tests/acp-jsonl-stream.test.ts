import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createAcpReadable } from "../src/codex/acp-jsonl-stream.js";

function fixture() {
  const stdout = new EventEmitter();
  const onFailure = vi.fn();
  const reader = createAcpReadable(stdout, {
    maxFrameBytes: 40,
    overflowMessage: "record too large",
    invalidJsonMessage: () => "invalid JSON",
    onActivity: () => {},
    onFailure,
  }).getReader();
  return { stdout, reader, onFailure };
}

it.each(["oversized", "invalid"] as const)("delivers valid records before the %s record error", async failure => {
  const { stdout, reader, onFailure } = fixture();
  const good = JSON.stringify({ text: "汉🙂" });
  const bad = failure === "oversized" ? JSON.stringify({ text: "a".repeat(36) }) : "{\"text\":";
  const expected = failure === "oversized" ? "record too large" : "invalid JSON";
  const waiting = reader.read();
  stdout.emit("data", Buffer.from(`${good}\r\n${good}\n${bad}\n`));
  await expect(waiting).resolves.toEqual({ done: false, value: { text: "汉🙂" } });
  await expect(reader.read()).resolves.toEqual({ done: false, value: { text: "汉🙂" } });
  expect(onFailure).not.toHaveBeenCalled();
  await expect(reader.read()).rejects.toThrow(expected);
  expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expected }));
});

it("produces the same UTF-8 JSONL records across seeded fragment boundaries and EOF", async () => {
  const messages = [{ text: "汉🙂" }, { text: "second" }, { text: "tail" }];
  const wire = Buffer.from(messages.map(message => JSON.stringify(message)).join("\r\n"));
  for (const seed of [1, 3, 17, 42]) {
    const { stdout, reader, onFailure } = fixture();
    let state = seed;
    for (let start = 0; start < wire.length;) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const end = start + (state % 7) + 1;
      stdout.emit("data", wire.subarray(start, end));
      start = end;
    }
    stdout.emit("end");
    for (const message of messages) await expect(reader.read()).resolves.toEqual({ done: false, value: message });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(onFailure).not.toHaveBeenCalled();
  }
});
