import { workspaceDisplayName, type SavedWorkspace } from "../../src/client-protocol/saved-workspaces.js";
import type { Bot } from "./connection.js";

/** Match path.resolve on absolute Host paths, without following links or probing the disk. */
export function normalizeWorkspaceKey(rawPath: string | undefined, hostRoot?: string): string {
  const trimmed = rawPath?.trim() ?? "";
  const windows = hostRoot !== undefined ? hostRoot !== "/" : /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(trimmed);
  const separator = windows ? "\\" : "/";
  let path = windows ? trimmed.replace(/\//gu, "\\") : trimmed;
  let root = separator;
  if (windows) {
    const unc = /^\\\\([^\\]+)\\+([^\\]+)(?:\\+|$)/u.exec(path);
    const drive = /^[A-Za-z]:\\/u.exec(path);
    if (unc) root = `${separator}${separator}${unc[1]}${separator}${unc[2]}${separator}`;
    else if (drive) root = drive[0];
    else if (path.startsWith(separator) && hostRoot) root = hostRoot;
    else return "";
    const mount = unc ?? drive;
    if (mount) path = path.slice(mount[0].length);
  } else if (!path.startsWith(separator)) {
    return "";
  }

  const segments: string[] = [];
  for (const segment of path.split(separator)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const key = root + segments.join(separator);
  return windows ? key.toLowerCase() : key;
}

/** Return active Bots on this Host whose default workspace matches `targetPath`. */
export function otherBotsUsingWorkspace(bots: readonly Bot[], targetPath: string, hostRoot?: string): Bot[] {
  const key = normalizeWorkspaceKey(targetPath, hostRoot);
  if (!key) return [];
  return bots.filter((bot) => !bot.deletedAt && bot.role !== "worker" && normalizeWorkspaceKey(bot.workspacePath, hostRoot) === key);
}

export function privateWorkspaceOwners(
  targetPath: string, ownersByPath: ReadonlyMap<string, Bot>, hostRoot?: string,
): Bot | undefined {
  const key = normalizeWorkspaceKey(targetPath, hostRoot);
  if (!key) return undefined;
  const separator = hostRoot && hostRoot !== "/" ? "\\" : "/";
  for (const [privatePath, owner] of ownersByPath) {
    if (key === privatePath || key.startsWith(privatePath + separator)) return owner;
  }
  return undefined;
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
  hostRoot?: string,
  ownersByPath?: ReadonlyMap<string, Bot>,
): {
  saved: NewBotSavedWorkspaceChoice[];
  fromBots: NewBotSharedWorkspaceChoice[];
} {
  const botsByKey = new Map<string, { path: string; bots: Bot[] }>();
  for (const bot of bots) {
    if (bot.deletedAt || bot.role === "worker" || !bot.workspacePath?.trim()) continue;
    const key = normalizeWorkspaceKey(bot.workspacePath, hostRoot);
    if (!key) continue;
    const existing = botsByKey.get(key);
    if (existing) existing.bots.push(bot);
    else botsByKey.set(key, { path: bot.workspacePath.trim(), bots: [bot] });
  }

  const savedKeys = new Set<string>();
  const saved: NewBotSavedWorkspaceChoice[] = [];
  for (const item of savedWorkspaces) {
    if (item.exists === false) continue;
    const key = normalizeWorkspaceKey(item.path, hostRoot);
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
    if (!ownersByPath || savedKeys.has(key) || privateWorkspaceOwners(entry.path, ownersByPath, hostRoot)) continue;
    fromBots.push({
      path: entry.path,
      name: workspaceDisplayName(entry.path),
      key,
      bots: entry.bots,
    });
  }

  return { saved, fromBots };
}
