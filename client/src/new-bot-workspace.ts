import { workspaceDisplayName, type SavedWorkspace } from "../../src/client-protocol/saved-workspaces.js";
import type { Bot } from "./connection.js";

/** Normalize a workspace path for equality checks across trailing slashes and Windows drive casing. */
export function normalizeWorkspaceKey(rawPath: string | undefined): string {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed) return "";
  const windowsDrive = /^[A-Za-z]:[\\/]/u.test(trimmed);
  let normalized = windowsDrive ? trimmed.replace(/\//gu, "\\") : trimmed;
  if (windowsDrive) {
    normalized = normalized.replace(/\\+$/u, "");
    if (/^[A-Za-z]:$/u.test(normalized)) normalized = `${normalized}\\`;
    return normalized.toLowerCase();
  }
  normalized = normalized.replace(/\/+$/u, "");
  return normalized || "/";
}

/** Return active Bots on this Host whose default workspace matches `targetPath`. */
export function otherBotsUsingWorkspace(bots: readonly Bot[], targetPath: string): Bot[] {
  const key = normalizeWorkspaceKey(targetPath);
  if (!key) return [];
  return bots.filter((bot) => !bot.deletedAt && bot.role !== "worker" && normalizeWorkspaceKey(bot.workspacePath) === key);
}

export type NewBotSavedWorkspaceChoice = {
  id: string;
  path: string;
  name: string;
  key: string;
  bots: Bot[];
};

export type NewBotSharedWorkspaceChoice = {
  path: string;
  name: string;
  key: string;
  bots: Bot[];
};

/** Partition saved workspaces and other Bots' workspaces without duplicating paths
 * that appear in both lists, while attaching Bot usage metadata to every matching entry. */
export function collectNewBotWorkspaceChoices(
  bots: readonly Bot[],
  savedWorkspaces: readonly SavedWorkspace[],
): {
  saved: NewBotSavedWorkspaceChoice[];
  fromBots: NewBotSharedWorkspaceChoice[];
} {
  const botsByKey = new Map<string, { path: string; bots: Bot[] }>();
  for (const bot of bots) {
    if (bot.deletedAt || bot.role === "worker" || !bot.workspacePath?.trim()) continue;
    const key = normalizeWorkspaceKey(bot.workspacePath);
    if (!key) continue;
    const existing = botsByKey.get(key);
    if (existing) existing.bots.push(bot);
    else botsByKey.set(key, { path: bot.workspacePath.trim(), bots: [bot] });
  }

  const savedKeys = new Set<string>();
  const saved: NewBotSavedWorkspaceChoice[] = [];
  for (const item of savedWorkspaces) {
    if (item.exists === false) continue;
    const key = normalizeWorkspaceKey(item.path);
    if (!key || savedKeys.has(key)) continue;
    savedKeys.add(key);
    saved.push({
      id: item.id,
      path: item.path,
      name: item.name || workspaceDisplayName(item.path),
      key,
      bots: botsByKey.get(key)?.bots ?? [],
    });
  }

  const fromBots: NewBotSharedWorkspaceChoice[] = [];
  for (const [key, entry] of botsByKey) {
    if (savedKeys.has(key)) continue;
    fromBots.push({
      path: entry.path,
      name: workspaceDisplayName(entry.path),
      key,
      bots: entry.bots,
    });
  }

  return { saved, fromBots };
}
