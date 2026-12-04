import { vi } from "vitest";
import { GatewayTransport } from "../../src/gateway/transport.js";

/** Exercise the negotiated compatibility path through a real worker socket. */
export function omitWorkerCapabilities(botId: string, ...omitted: string[]) {
  const transport = GatewayTransport.prototype as unknown as { send(frame: { type?: string; botId?: string; capabilities?: string[] }): void };
  const send = transport.send;
  return vi.spyOn(transport, "send").mockImplementation(function (this: GatewayTransport, frame) {
    const next = frame.type === "instance.hello" && frame.botId === botId
      ? { ...frame, capabilities: frame.capabilities?.filter(capability => !omitted.includes(capability)) }
      : frame;
    return send.call(this, next);
  });
}
