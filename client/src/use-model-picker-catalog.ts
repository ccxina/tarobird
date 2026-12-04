import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { codexPickerSettingsSchema, modelSettingsSchema, type ModelPatch, type ModelSettings } from "../../src/client-protocol/model.js";
import type { HubConnection, Bot } from "./connection.js";
import { useConnectionSelection } from "./connection-selection.js";
import { useBotSettingsRequest } from "./bot-settings-request.js";

export type PreparedConversationCatalog = {
  settings?: ModelSettings;
  view: string;
  busy: boolean;
  error?: unknown;
  reload: () => Promise<void>;
};

const CODEX_PICKER_REFRESH_MS = 5_000;

/** Share the same account, workspace and connection guards across every picker. */
export function useModelPickerCatalog(connection: HubConnection, bot: Bot, online: boolean, open: boolean,
  openedAt: number, onSaved?: (settings: ModelSettings) => void) {
  const codex = bot.engine === "codex";
  const supported = !codex || !!connection.state.codexPickerAvailable;
  const [catalogView] = useState(() => codex ? crypto.randomUUID() : undefined);
  const request = useBotSettingsRequest(connection, bot.id, codex ? "codex-model" : "model",
    codex ? codexPickerSettingsSchema : modelSettingsSchema, codex, { autoLoad: !codex, catalogView });
  const { data, busy, saving, saved, load, save, receivedAt } = request;
  const { route, epoch, version } = useConnectionSelection(connection, value => ({
    route: value.state.routeSelection, epoch: value.sessionEpoch, version: codex ? value.codexCatalogVersion(bot.id) : 0,
  }));
  const scope = useMemo(() => ({ connection, botId: bot.id, workspace: bot.workspacePath, route, epoch, version }),
    [connection, bot.id, bot.workspacePath, route, epoch, version]);
  const advertised = useMemo(() => ({ model: bot.model, effort: bot.effort }), [bot.model, bot.effort]);
  type Check = { scope: typeof scope; advertised: typeof advertised; refresh: boolean };
  const [checked, setChecked] = useState<Check>();
  const [snapshot, setSnapshot] = useState<Check & { data: ModelSettings; receivedAt: number }>();
  const [lastReceipt, setLastReceipt] = useState<{ data: ModelSettings | null; at: number }>();
  const announced = useRef<ModelSettings>(undefined);
  const callback = useRef(onSaved); callback.current = onSaved;
  useLayoutEffect(() => { if (!online) setChecked(undefined); }, [online]);

  const inScope = checked?.scope === scope;
  const error = !supported ? new Error("codex_catalog_unsupported")
    : !codex || inScope || request.failedSave ? request.error : undefined;
  const matchesAdvertisement = (atCheck: typeof advertised, settings: ModelSettings) =>
    atCheck === advertised || settings.model === advertised.model && settings.effort === advertised.effort;
  const usable = online && error === undefined && snapshot?.scope === scope &&
    matchesAdvertisement(snapshot.advertised, snapshot.data) ? snapshot : undefined;

  // Keep the last accepted response separate from the in-flight read. A request
  // can update the Bot advertisement before its HTTP receipt arrives.
  if (codex && data !== undefined && receivedAt !== undefined &&
    (data !== lastReceipt?.data || receivedAt !== lastReceipt.at)) {
    setLastReceipt({ data, at: receivedAt });
    setSnapshot(online && data?.engine === "codex" && checked?.scope === scope &&
      matchesAdvertisement(checked.advertised, data)
      ? { scope, advertised, data, receivedAt, refresh: checked.refresh } : undefined);
  } else if (snapshot && !usable) {
    setSnapshot(undefined);
  }
  const fresh = usable !== undefined && usable.receivedAt >= openedAt - CODEX_PICKER_REFRESH_MS;
  const confirmingSave = saved && (!codex || inScope) && announced.current !== data;
  const read = useCallback((refresh = false) => {
    if (codex) setChecked({ scope, advertised, refresh });
    return load(refresh);
  }, [codex, scope, advertised, load]);
  useEffect(() => {
    if (!codex || !online || saving || confirmingSave || error !== undefined || busy && inScope) return;
    if (!inScope || !usable && data !== null) { void read(); return; }
    if (!checked.refresh && (data === null || usable?.data.catalogNeedsRefresh)) { void read(true); return; }
    if (usable && open && !fresh) void read();
  }, [codex, open, online, saving, confirmingSave, error, usable, fresh, busy, inScope, read, data, checked]);
  useEffect(() => {
    if (!confirmingSave || !data) return;
    announced.current = data;
    callback.current?.(data);
  }, [confirmingSave, data]);

  const settings = codex ? usable?.data : data ?? undefined;
  const loading = codex ? saving || online && !usable && error === undefined : busy;
  const reload = () => read(codex || bot.engine === "deepseek");
  const catalog: PreparedConversationCatalog | undefined = catalogView
    ? { view: catalogView, settings, busy: loading, error, reload }
    : undefined;
  return { catalog, settings, busy: loading, saving, error, reload, save: (next: ModelPatch) => {
    if (codex) setChecked({ scope, advertised, refresh: false });
    return save(next);
  } };
}
