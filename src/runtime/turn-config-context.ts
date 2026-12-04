import { AsyncLocalStorage } from "node:async_hooks";

export interface TurnConfigContext {
  committedConfig?: { model?: string; effort?: string };
  onTurnConfigCaptured?: () => void;
}

const turnConfigStorage = new AsyncLocalStorage<TurnConfigContext>();

export function runWithTurnConfigContext<T>(ctx: TurnConfigContext, fn: () => T): T {
  return turnConfigStorage.run(ctx, fn);
}

export function currentTurnConfigContext(): TurnConfigContext | undefined {
  return turnConfigStorage.getStore();
}
