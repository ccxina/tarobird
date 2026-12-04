/** Model discovery may run before turn/start when native defaults are absent.
 * Respond on its actual request ID and keep this background probe separate
 * from the frames each test drives manually. */
export function answerFakeCodexModelList(line: string, emit: (chunk: string) => void): boolean {
  const frame = JSON.parse(line) as { method?: string; id?: number };
  if (frame.method !== "model/list" || frame.id === undefined) return false;
  queueMicrotask(() => emit(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { data: [] } }) + "\n"));
  return true;
}
