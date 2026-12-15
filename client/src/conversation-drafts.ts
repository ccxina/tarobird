import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from "react";
import type { Message } from "../../src/client-protocol/index.js";
import type { LinkPreviewStyle } from "../../src/client-protocol/links.js";
import type { ClientCache, ConversationDraft, Identity } from "./storage.js";
import { workbenchDraftFilesMatch, type WorkbenchDraft } from "./workbench-draft.js";

type Draft = ConversationDraft;
type Entry = { draft: Draft; revision?: string; ready: boolean; loading?: Promise<void>; tail: Promise<void>; pending: number; error?: string; edits: ((draft: Draft) => Draft)[]; replayBase?: Draft };
const empty = (): Draft => ({ files: [], previewStyle: "card" });

/** After a send receipt, clear only what the sent message used and is still
 * unchanged: edits made while the upload/send was in flight are kept. A
 * one-off reply target is used by this send; one picked meanwhile stays. */
export function settleSentDraft(current: Draft, sent: Draft, clearPreview: boolean): Draft {
  const files = current.files === sent.files && current.files.length ? [] : current.files;
  const reply = current.reply === sent.reply ? undefined : current.reply;
  const resetPreview = clearPreview && current.previewChoice === sent.previewChoice && current.previewStyle === sent.previewStyle;
  const previewChoice = resetPreview ? undefined : current.previewChoice;
  const previewStyle = resetPreview ? "card" as const : current.previewStyle;
  const workbench = current.workbench === sent.workbench ? undefined
    : current.workbench?.context.kind === "whiteboard" && !workbenchDraftFilesMatch(current.workbench, files) ? undefined
    : current.workbench;
  const replyRecipient = current.replyRecipient?.nonce === sent.replyRecipient?.nonce ? undefined : current.replyRecipient;
  const mentionTargets = current.mentionTargets === sent.mentionTargets ? undefined : current.mentionTargets;
  if (files === current.files && reply === current.reply && previewChoice === current.previewChoice && previewStyle === current.previewStyle && workbench === current.workbench && replyRecipient === current.replyRecipient && mentionTargets === current.mentionTargets) return current;
  return { ...current, files, reply, previewChoice, previewStyle, workbench, replyRecipient, mentionTargets };
}

/** The @ picker's records for labels still written in the draft text. Once a
 * picked mention is deleted, the same name typed by hand is read as typed. */
export function keptMentionTargets(targets: Draft["mentionTargets"], text: string): Draft["mentionTargets"] {
  const kept = targets?.filter(target => text.includes(`@${target.label}`) || text.includes(`＠${target.label}`));
  return kept?.length === targets?.length ? targets : kept?.length ? kept : undefined;
}

/** The cache belongs to one pairing. Delayed setters keep their conversation;
 * IDB compares revisions, so another window's edits cannot be silently erased. */
export function useConversationDrafts(conversationId: string, cache: ClientCache, identity: Identity, readOnly = false) {
  const entries = useRef(new Map<string, Entry>());
  const activeConversation = useRef(conversationId); activeConversation.current = conversationId;
  const readOnlyRef = useRef(readOnly); readOnlyRef.current = readOnly;
  const [, render] = useState(0), mounted = useRef(true);
  const notify = useCallback(() => { if (mounted.current) render(value => value + 1); }, []);
  const entry = (id: string): Entry => {
    let value = entries.current.get(id);
    if (!value) { value = { draft: empty(), ready: false, tail: Promise.resolve(), pending: 0, edits: [] }; entries.current.set(id, value); }
    return value;
  };
  const persist = (id: string, value: Entry) => {
    const snapshot = value.draft;
    value.pending++; notify();
    value.tail = value.tail.then(async () => {
      // A failed write retains the visible draft. Subsequent edits can retry,
      // but CAS never adopts a foreign revision merely to force a write.
      try { value.revision = await cache.saveConversationDraft(id, snapshot, identity, value.revision); value.error = undefined; }
      catch (error) { value.error = error instanceof Error ? error.message : "draft_save_failed"; }
      finally { value.pending--; notify(); }
    });
  };
  const load = (id: string, value: Entry) => {
    if (!id || value.ready || value.loading) return;
    // A failed read may already have visible queued edits. Retrying must replay
    // them on the pre-edit baseline, not append them to themselves a second time.
    const baseline = value.replayBase ?? value.draft, revision = value.revision;
    value.replayBase = baseline;
    value.loading = cache.conversationDraft(id, identity).then(saved => {
      // An unchanged revision retains File/reference identity for in-flight
      // receipt comparisons. Edits made during this read replay exactly once.
      value.revision = saved.revision;
      const base = saved.revision === revision ? baseline : saved.draft;
      let loaded = value.edits.reduce((draft, edit) => edit(draft), base);
      let repaired = false;
      if (loaded.workbench?.context.kind === "whiteboard" && !workbenchDraftFilesMatch(loaded.workbench, loaded.files)) {
        loaded = { ...loaded, workbench: undefined };
        repaired = true;
      }
      value.draft = loaded;
      value.replayBase = undefined;
      value.ready = true; value.error = undefined;
      if (value.edits.length || (repaired && !readOnlyRef.current)) { value.edits = []; persist(id, value); }
    }).catch(error => { value.error = error instanceof Error ? error.message : "draft_read_failed"; })
      .finally(() => { value.loading = undefined; notify(); });
  };
  useLayoutEffect(() => {
    mounted.current = true;
    const protect = (event: BeforeUnloadEvent) => {
      if ([...entries.current.values()].some(value => value.pending || value.edits.length || value.error)) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", protect);
    return () => { mounted.current = false; window.removeEventListener("beforeunload", protect); };
  }, []);
  useLayoutEffect(() => {
    const refresh = () => {
      const value = entry(conversationId);
      // Never replace an unsaved edit, a queued write, or a failed save with a
      // different window's state. Explicit retry keeps CAS conflict protection.
      if (value.pending || value.edits.length || value.error || value.loading) return;
      value.ready = false;
      load(conversationId, value); notify();
    };
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", visible); };
  }, [conversationId, cache]);
  const updateDraft = (edit: (draft: Draft) => Draft) => {
    if (!conversationId) return;
    const value = entry(conversationId), next = edit(value.draft);
    if (next === value.draft) return;
    if (!value.ready) value.replayBase ??= value.draft;
    value.draft = next;
    if (value.ready) persist(conversationId, value); else { value.edits.push(edit); load(conversationId, value); }
    notify();
  };
  const update = <K extends keyof Draft>(key: K, action: SetStateAction<Draft[K]>) => updateDraft(draft => {
    const value = typeof action === "function" ? (action as (value: Draft[K]) => Draft[K])(draft[key]) : action;
    return value === draft[key] ? draft : { ...draft, [key]: value };
  });
  const value = entry(conversationId), snapshot = value.draft;
  return {
    ...snapshot, ready: !conversationId || value.ready, saving: !!value.pending, error: value.error,
    pendingAny: [...entries.current.values()].some(item => !!item.pending || !!item.edits.length && !item.error),
    failedAny: [...entries.current.values()].some(item => !!item.error),
    hasContent: !!(snapshot.files.length || snapshot.reply || snapshot.previewChoice !== undefined || snapshot.recipients?.length || snapshot.replyRecipient),
    retry: () => { if (value.pending) return; if (value.ready) persist(conversationId, value); else load(conversationId, value); },
    flush: async () => { await value.tail; if (value.error) throw new Error(value.error); return value.revision; },
    // Called using the render's snapshot. A receipt may only clear unchanged
    // fields, preserving an edit made while the upload/send was in flight.
    clearSent: (clearPreview: boolean) => updateDraft(current => settleSentDraft(current, snapshot, clearPreview)),
    // Read the current Entry, not a render snapshot: two editor callbacks may
    // run before React paints the first change. Never open a stale chat's draft.
    getWorkbenchDraft: () => {
      const current = entries.current.get(conversationId);
      if (!conversationId || activeConversation.current !== conversationId || !current?.ready) throw new Error("draft_not_ready");
      return current.draft.workbench;
    },
    setFiles: (action: SetStateAction<File[]>) => updateDraft(draft => {
      const files = typeof action === "function" ? action(draft.files) : action;
      if (files === draft.files) return draft;
      const workbench = draft.workbench?.context.kind === "whiteboard" && !workbenchDraftFilesMatch(draft.workbench, files)
        ? undefined : draft.workbench;
      return { ...draft, files, workbench };
    }),
    addWorkbenchAnnotation: (files:File[],workbench:WorkbenchDraft) => updateDraft(draft=>{
      if (draft.files.length+files.length>32) throw new Error("draft_capacity_exceeded");
      return {...draft,files:[...draft.files,...files],workbench};
    }),
    clearWorkbench: () => update("workbench",undefined),
    setReply: (action: SetStateAction<Message | undefined>) => update("reply", action),
    setPreviewChoice: (action: SetStateAction<string | null | undefined>) => update("previewChoice", action),
    setPreviewStyle: (action: SetStateAction<LinkPreviewStyle>) => update("previewStyle", action),
    // An explicit choice (recipient menu, member list) stays for later messages
    // and replaces a one-off reply target.
    setRecipients: (action: string[]) => updateDraft(draft => action === draft.recipients && !draft.replyRecipient ? draft : { ...draft, recipients: action, replyRecipient: undefined }),
    setReplyRecipient: (id: string) => update("replyRecipient", { id, nonce: crypto.randomUUID() }),
    keepMentionTargets: (text: string) => update("mentionTargets", targets => keptMentionTargets(targets, text)),
    // The @ picker records the member each written label was picked for.
    setMentionTarget: (label: string, id: string) => updateDraft(draft => draft.mentionTargets?.some(target => target.label === label && target.id === id) ? draft
      : { ...draft, mentionTargets: [...(draft.mentionTargets ?? []).filter(target => target.label !== label), { label, id }].slice(-32) }),
  };
}
