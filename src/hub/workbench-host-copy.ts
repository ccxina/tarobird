import { createHash } from "node:crypto";
import { currentWhiteboardCopy, validateBoardCopyScene, workbenchHostCopyListSchema, workbenchHostCopySchema, workbenchHostCopySummarySchema, WORKBENCH_BOARD_BYTES, type WorkbenchHostCopyWrite } from "../client-protocol/workbench-host-copy.js";
import { HubError, type HubStore } from "./store.js";

const PREFIX = "workbench-host-copy:";
const RETIRED_PREFIX = "workbench-host-copy-retired:";
const CONVERSATION_BYTES = 64 * 1024 * 1024;
const HOST_BYTES = 256 * 1024 * 1024;

// The copy belongs to the authenticated user, even in a shared conversation.
// All methods run in the caller's authorized database queue or transaction.
export class WorkbenchHostCopies {
  private readonly prefix: string;
  private readonly retiredPrefix: string;
  constructor(private readonly store: HubStore, private readonly userId: string, private readonly conversationId: string) {
    const scope = createHash("sha256").update(JSON.stringify([userId, conversationId])).digest("hex") + ":";
    this.prefix = PREFIX + scope;
    this.retiredPrefix = RETIRED_PREFIX + scope;
  }

  async list() {
    await this.store.requireMember(this.userId, this.conversationId);
    const rows = await this.store.db.all(
      "SELECT substr(key,?) AS id, json_extract(value,'$.title') AS title, json_extract(value,'$.kind') AS kind, json_extract(value,'$.revision') AS revision, json_extract(value,'$.updatedAt') AS updatedAt FROM meta WHERE key GLOB ? ORDER BY updatedAt DESC,id LIMIT 64",
      [this.prefix.length + 1, this.prefix + "*"],
    );
    return workbenchHostCopyListSchema.parse(rows);
  }
  async read(id: string) {
    await this.store.requireMember(this.userId, this.conversationId);
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [this.prefix + id]);
    return row ? workbenchHostCopySchema.parse(JSON.parse(row.value)) : undefined;
  }
  private async retiredRevision(id: string): Promise<number | undefined> {
    const row = await this.store.db.get<{ value: string }>("SELECT value FROM meta WHERE key=?", [this.retiredPrefix + id]);
    return row ? Number(row.value) : undefined;
  }

  async delete(id: string, expectedRevision: number): Promise<void> {
    const current = await this.read(id);
    if (!current) {
      if (await this.retiredRevision(id) === expectedRevision) return;
      throw new HubError("workbench_host_copy_missing", 404);
    }
    if (current.revision !== expectedRevision) throw new HubError("workbench_host_copy_conflict", 409);
    // Retire the ID without retaining document metadata or bytes. This also
    // keeps a delayed first save or retry from recreating the deleted copy.
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?)", [this.retiredPrefix + id, String(expectedRevision)]);
    await this.store.db.run("DELETE FROM meta WHERE key=?", [this.prefix + id]);
  }

  async write(id: string, input: WorkbenchHostCopyWrite) {
    const previous = await this.read(id);
    if (!previous && await this.retiredRevision(id) !== undefined) throw new HubError("workbench_host_copy_removed", 410);
    const content = input.content.kind === "whiteboard" ? currentWhiteboardCopy(input.content.scene, input.content.files) : input.content;
    if (content.kind === "whiteboard") {
      try { validateBoardCopyScene(content.scene, content.files); }
      catch { throw new HubError("workbench_host_copy_invalid", 422); }
    }
    // An identical retry can recover a lost receipt. A differing stale edit
    // always conflicts, even when sent immediately after the connection resumes.
    if (previous && previous.kind === input.content.kind && previous.title === input.title &&
        JSON.stringify(previous.content) === JSON.stringify(content) &&
        (previous.revision === input.expectedRevision || previous.revision === input.expectedRevision + 1)) {
      return workbenchHostCopySummarySchema.parse({ id, title: previous.title, kind: previous.kind, revision: previous.revision, updatedAt: previous.updatedAt });
    }
    if ((previous?.revision ?? 0) !== input.expectedRevision || previous && previous.kind !== input.content.kind) {
      throw new HubError("workbench_host_copy_conflict", 409);
    }
    const summary = { id, title: input.title, kind: input.content.kind, revision: input.expectedRevision + 1, updatedAt: Date.now() };
    const value = JSON.stringify({ ...summary, content });
    const bytes = Buffer.byteLength(value);
    if (bytes > WORKBENCH_BOARD_BYTES) throw new HubError("workbench_host_copy_limit", 413);
    const totals = await this.store.db.get<{ count: number; conversationBytes: number; hostBytes: number }>(
      "SELECT COUNT(CASE WHEN key GLOB ? THEN 1 END) AS count, COALESCE(SUM(CASE WHEN key GLOB ? AND key<>? THEN length(CAST(value AS BLOB)) ELSE 0 END),0) AS conversationBytes, COALESCE(SUM(CASE WHEN key<>? THEN length(CAST(value AS BLOB)) ELSE 0 END),0) AS hostBytes FROM meta WHERE key GLOB ?",
      [this.prefix + "*", this.prefix + "*", this.prefix + id, this.prefix + id, PREFIX + "*"],
    );
    if (!totals || !previous && totals.count >= 64 || totals.conversationBytes + bytes > CONVERSATION_BYTES || totals.hostBytes + bytes > HOST_BYTES) {
      throw new HubError("workbench_host_copy_limit", 413);
    }
    await this.store.db.run("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [this.prefix + id, value]);
    return summary;
  }
}
