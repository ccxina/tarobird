import { expect, it, vi } from "vitest";
import { mobileNetwork } from "../src/native-network.js";

function fixture() {
  type NativeScreenEvent = { id: string; kind: string; reason?: string };
  let listener: ((event: NativeScreenEvent) => void) | undefined;
  const plugin = {
    document: vi.fn(),
    allocate: vi.fn(),
    cancel: vi.fn(),
    httpOpen: vi.fn(),
    httpRead: vi.fn(),
    socketOpen: vi.fn(),
    socketSend: vi.fn(),
    socketAck: vi.fn(),
    socketClose: vi.fn(),
    screenOpen: vi.fn(),
    screenClose: vi.fn().mockResolvedValue({ value: true }),
    addListener: async (_name: string, callback: (event: NativeScreenEvent) => void) => {
      listener = callback;
      return { remove: async () => {} };
    },
  };
  const invoke = mobileNetwork(plugin);
  const events = { onmessage: vi.fn() };
  const args = { id: "screen-1", events, network: {}, join: {} };
  const close = { id: args.id, kind: "close", reason: "screen_device_locked" };
  return { invoke, plugin, events, args, close, dispatch: (event: NativeScreenEvent) => listener!(event) };
}

it.each(["native_request_cancelled", "native_document_retired", "screen_inactive"])(
  "delivers the late native close after screenOpen rejects with %s",
  async code => {
    const { invoke, plugin, events, args, close, dispatch } = fixture();
    plugin.screenOpen.mockRejectedValue(Object.assign(new Error(code), { code }));
    await expect(invoke("net_screen_open", args)).rejects.toThrow(code);
    dispatch({ id: args.id, kind: "data" });
    expect(events.onmessage).not.toHaveBeenCalled();

    dispatch(close);
    dispatch(close);
    dispatch({ id: args.id, kind: "data" });
    expect(events.onmessage).toHaveBeenCalledExactlyOnceWith(close);
  },
);

it("discards late native events after an explicit screen close", async () => {
  const { invoke, plugin, events, args, close, dispatch } = fixture();
  plugin.screenOpen.mockRejectedValue(new Error("native_request_cancelled"));
  await expect(invoke("net_screen_open", args)).rejects.toThrow("native_request_cancelled");
  await expect(invoke("net_screen_close", { id: args.id })).resolves.toBe(true);
  expect(plugin.screenClose).toHaveBeenCalledExactlyOnceWith({ id: args.id });

  dispatch(close);
  dispatch({ id: args.id, kind: "data" });
  expect(events.onmessage).not.toHaveBeenCalled();
});
