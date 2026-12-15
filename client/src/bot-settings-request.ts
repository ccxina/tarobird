import { DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS, DEEPSEEK_CATALOG_INTERACTIVE_QUERY } from "../../src/client-protocol/deepseek-catalog-timing.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HubConnection } from "./connection.js";

export const BOT_SETTINGS_REQUEST_TIMEOUT_MS = 22_000;
type Result<T> = { connection: HubConnection; botId: string; data?: T; receivedAt?: number; pending?: "read" | "save"; error?: unknown; failedSave?: boolean; saved?: boolean };
/** Settings reads can be abandoned; saves retain an explicit, bounded receipt.
 * A response belongs to one connection and Bot even if membership changes while
 * its request is in flight. Aborting a save does not imply it was rolled back. */
export function useBotSettingsRequest<T>(connection: HubConnection, botId: string, kind: "permissions" | "effort" | "persona" | "model" | "codex-model" | "chrome" | "dispatcher" | "workspace" | "deepseek-source", schema: { parse: (raw: unknown) => T }, retainReadData = false, { autoLoad = true, catalogView }: { autoLoad?: boolean; catalogView?: string } = {}) {
  const [result, setResult] = useState<Result<T>>({ connection, botId });
  const current = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout>; method: "GET" | "PUT" } | undefined>(undefined);
  const cancel = useCallback(() => {
    const previous = current.current; current.current = undefined;
    if (previous) { clearTimeout(previous.timer); previous.controller.abort(); }
  }, []);
  const request = useCallback(async (method: "GET" | "PUT", body?: unknown, refresh = false) => {
    if (!botId || current.current?.method === "PUT") return;
    cancel();
    const deepseek = (kind === "model" || kind === "effort") && connection.state.bots.some(bot => bot.id === botId && bot.engine === "deepseek");
    const timeout = deepseek ? DEEPSEEK_CATALOG_CLIENT_TIMEOUT_MS : BOT_SETTINGS_REQUEST_TIMEOUT_MS;
    const controller = new AbortController(), operation = { controller, timer: setTimeout(() => controller.abort(), timeout), method };
    current.current = operation;
    setResult(previous => ({ connection, botId, ...((method === "PUT" || retainReadData) && previous.connection === connection && previous.botId === botId ? { data: previous.data } : {}), pending: method === "GET" ? "read" : "save" }));
    try {
      const params = new URLSearchParams();
      if (kind === "model" && refresh) params.set("refresh", "1");
      if (deepseek) params.set(DEEPSEEK_CATALOG_INTERACTIVE_QUERY, "1");
      if (kind === "codex-model") {
        if (refresh) params.set("refresh", "1");
        if (catalogView) params.set("view", catalogView);
      }
      const query = params.size ? "?" + params.toString() : "";
      const raw = await connection.http(`/api/bots/${botId}/${kind}${query}`, { method, signal: controller.signal, ...(kind === "codex-model" ? { cache: "no-store" as const } : {}), ...(method === "PUT" ? { body: JSON.stringify(body) } : {}) });
      if (current.current !== operation) return;
      setResult({ connection, botId, data: schema.parse(raw), receivedAt: performance.now(), saved: method === "PUT" });
    } catch (error) {
      if (current.current === operation) setResult(previous => ({ connection, botId, error, failedSave: method === "PUT", ...((method === "PUT" || retainReadData) && previous.connection === connection && previous.botId === botId ? { data: previous.data } : {}) }));
    } finally {
      clearTimeout(operation.timer);
      if (current.current === operation) current.current = undefined;
    }
  }, [connection, botId, kind, schema, cancel, retainReadData, catalogView]);
  useEffect(() => {
    if (autoLoad) void request("GET");
    return cancel;
  }, [request, cancel, autoLoad]);
  const load = useCallback((refresh = false) => request("GET", undefined, refresh), [request]);
  const save = useCallback((body: unknown) => request("PUT", body), [request]);
  const active = result.connection === connection && result.botId === botId ? result : undefined;
  return { data: active?.data, receivedAt: active?.receivedAt, error: active?.error, failedSave: !!active?.failedSave, saved: !!active?.saved, busy: !active || !!active.pending, saving: active?.pending === "save", load, save };
}
