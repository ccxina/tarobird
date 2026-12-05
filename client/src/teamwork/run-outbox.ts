import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export interface PendingTeamworkRunWrite {
  key: string;
  token: string;
  scope: string;
  workflowId: string;
  runId: string;
  sequence: number;
  status: "completed" | "failed" | "stopped";
  body: string;
}

interface RunOutbox extends DBSchema {
  runs: {
    key: string;
    value: PendingTeamworkRunWrite;
    indexes: { scope: string; workflow: [string, string] };
  };
}

let database: Promise<IDBPDatabase<RunOutbox>> | undefined;

function openOutbox() {
  database ??= openDB<RunOutbox>("tarobird-teamwork-run-outbox", 1, {
    upgrade(db) {
      const runs = db.createObjectStore("runs", { keyPath: "key" });
      runs.createIndex("scope", "scope");
      runs.createIndex("workflow", ["scope", "workflowId"]);
    },
    terminated() { database = undefined; },
  }).catch(error => {
    database = undefined;
    throw error;
  });
  return database;
}

export async function enqueueTeamworkRunWrite(entry: PendingTeamworkRunWrite): Promise<boolean> {
  const db = await openOutbox();
  const tx = db.transaction("runs", "readwrite", { durability: "strict" });
  const previous = await tx.store.get(entry.key);
  const isNewest = !previous || previous.sequence <= entry.sequence;
  if (isNewest) await tx.store.put(entry);
  await tx.done;
  return isNewest;
}

export async function readTeamworkRunWrites(scope: string, workflowId?: string): Promise<PendingTeamworkRunWrite[]> {
  const db = await openOutbox();
  return workflowId === undefined
    ? db.getAllFromIndex("runs", "scope", scope)
    : db.getAllFromIndex("runs", "workflow", [scope, workflowId]);
}

export async function acknowledgeTeamworkRunWrite(entry: PendingTeamworkRunWrite): Promise<boolean> {
  const db = await openOutbox();
  const tx = db.transaction("runs", "readwrite");
  const current = await tx.store.get(entry.key);
  const matches = current?.token === entry.token;
  if (matches) await tx.store.delete(entry.key);
  await tx.done;
  return matches;
}
