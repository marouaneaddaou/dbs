"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readJSON, writeJSON } from "@/lib/storage";
import { useAdminAuth } from "@/lib/admin-auth";
import { SHARED_SYNC_EVENT, apiGet, apiPut, applySharedDataToLocal, collectLocalSharedData, type SharedSyncState } from "@/lib/shared/client-sync";
import { deriveKeySets, mergeSharedDataWithLocal, type SharedKeySets } from "@/lib/shared/merge";
import type { SharedData } from "@/lib/shared/schema";

const POLL_INTERVAL = 10000;
const PUSH_DEBOUNCE = 500;
const MAX_PUSH_RETRY = 10000;
const PENDING_SYNC_KEY = "dbs_shared_pending_v1";
const MERGE_BASE_KEY = "dbs_shared_sync_base_v1";

const MERGE_BASE_FIELDS = [
  "boxConfigs",
  "boxGames",
  "boxParticipants",
  "boxGroupMemberships",
  "boxGroups",
  "votingRooms",
  "quizRooms",
  "quizSessions",
  "quizHistory",
] as const;

function persistPendingSync(pending: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (pending) window.localStorage.setItem(PENDING_SYNC_KEY, "1");
    else window.localStorage.removeItem(PENDING_SYNC_KEY);
  } catch {
    /* ignore */
  }
}

function readPendingSync(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PENDING_SYNC_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Persist the key sets of the last successfully synchronized state. This is the
 * common ancestor a dirty three-way merge compares against, so that entries
 * deleted locally (even before the pull started) are never resurrected while
 * remote-only entries are still adopted. Written with raw setItem so it does
 * not fire `dbs-storage-written` (which would mark the state dirty again).
 */
function saveMergeBase(data: SharedData): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(MERGE_BASE_KEY, JSON.stringify(deriveKeySets(data)));
  } catch {
    /* ignore */
  }
}

function readMergeBase(): SharedKeySets | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MERGE_BASE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const valid = MERGE_BASE_FIELDS.every((field) => Array.isArray((parsed as any)[field]));
    if (!valid) return null;
    return parsed as SharedKeySets;
  } catch {
    return null;
  }
}

export function useSharedSync() {
  const { authed } = useAdminAuth();
  const [state, setState] = useState<SharedSyncState>({
    enabled: false,
    syncing: false,
    error: null,
    conflict: false,
    revision: 0,
    updatedAt: null,
    lastSyncedAt: null,
  });
  const etagRef = useRef<string | null>(null);
  const revisionRef = useRef<number>(0);
  const pushingRef = useRef<boolean>(false);
  const timerRef = useRef<any>(null);
  const pushTimerRef = useRef<any>(null);
  const retryRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(false);
  const writeVersionRef = useRef<number>(0);
  const applyingRemoteRef = useRef<boolean>(false);
  const schedulePushRef = useRef<(delay?: number) => void>(() => {});

  const markDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    persistPendingSync(dirty);
  }, []);

  const push = useCallback(async () => {
    if (!authed || pushingRef.current) return;
    pushingRef.current = true;
    const version = writeVersionRef.current;
    setState((s) => ({ ...s, syncing: true, error: null }));
    try {
      const local = collectLocalSharedData(readJSON);
      const res = await apiPut(local, revisionRef.current, etagRef.current);
      if (res.error === "conflict") {
        if (res.current) revisionRef.current = res.current.revision;
        etagRef.current = res.etag ?? etagRef.current;
        markDirty(true);
        retryRef.current += 1;
        const delay = Math.min(1000 * 2 ** (retryRef.current - 1), MAX_PUSH_RETRY);
        setState((s) => ({
          ...s,
          syncing: false,
          conflict: true,
          error: "Konflikt erkannt. Die lokalen Änderungen werden erneut gesendet.",
          revision: revisionRef.current,
        }));
        schedulePushRef.current(delay);
        return;
      }
      if (res.ok && res.state) {
        etagRef.current = res.etag ?? etagRef.current;
        revisionRef.current = res.state.revision;
        retryRef.current = 0;
        const stillDirty = writeVersionRef.current !== version;
        markDirty(stillDirty);
        if (!stillDirty) {
          // Local now matches what the server accepted: this is the next
          // three-way merge ancestor.
          saveMergeBase(collectLocalSharedData(readJSON));
        }
        setState((s) => ({
          ...s,
          syncing: false,
          conflict: false,
          error: null,
          revision: res.state!.revision,
          updatedAt: res.state!.updatedAt,
          lastSyncedAt: Date.now(),
        }));
        if (stillDirty) schedulePushRef.current(0);
        if (typeof window !== "undefined") window.dispatchEvent(new Event(SHARED_SYNC_EVENT));
        return;
      }
      throw new Error("failed");
    } catch (e: any) {
      if (e?.message === "unauthorized") {
        setState((s) => ({ ...s, enabled: false, syncing: false }));
      } else {
        retryRef.current += 1;
        const delay = Math.min(1000 * 2 ** (retryRef.current - 1), MAX_PUSH_RETRY);
        setState((s) => ({ ...s, syncing: false, error: "Synchronisierung fehlgeschlagen." }));
        schedulePushRef.current(delay);
      }
    } finally {
      pushingRef.current = false;
    }
  }, [authed, markDirty]);

  const pull = useCallback(async (force = false) => {
    if (!authed || pushingRef.current) return;
    try {
      // Common ancestor for the three-way merge: the persisted key sets from
      // the last successful sync (covers deletions made before this pull even
      // started), falling back to a pre-fetch snapshot for first runs. The
      // pre-fetch fallback alone is not enough — a deletion right before the
      // pull would already be missing from it and could get resurrected.
      const baseKeys = readMergeBase() ?? deriveKeySets(collectLocalSharedData(readJSON));
      const res = await apiGet();
      if (!force && pushingRef.current) {
        // A push went out while we were fetching; its response owns the
        // revision and the next pull will see the post-push state.
        schedulePushRef.current(0);
        return;
      }
      etagRef.current = res.etag;
      revisionRef.current = res.state.revision;
      applyingRemoteRef.current = true;
      try {
        if (force || !dirtyRef.current) {
          // Clean pull (or explicit force): remote wins wholesale.
          applySharedDataToLocal(res.state.data, writeJSON);
          if (force) markDirty(false);
          saveMergeBase(res.state.data);
        } else {
          // Dirty pull: never clobber pending local edits and never drop
          // remote entries — merge the three states before writing.
          const localNow = collectLocalSharedData(readJSON);
          const merged = mergeSharedDataWithLocal(baseKeys, localNow, res.state.data);
          applySharedDataToLocal(merged, writeJSON);
          // The merged view becomes the next ancestor (it reflects local
          // deletions correctly; local-only entries will be replaced by this
          // key set on the next successful push anyway).
          saveMergeBase(merged);
        }
      } finally {
        applyingRemoteRef.current = false;
      }
      setState((s) => ({
        ...s,
        enabled: true,
        syncing: false,
        conflict: false,
        error: null,
        revision: res.state.revision,
        updatedAt: res.state.updatedAt,
        lastSyncedAt: Date.now(),
      }));
      if (typeof window !== "undefined") window.dispatchEvent(new Event(SHARED_SYNC_EVENT));
      if (!force && dirtyRef.current) schedulePushRef.current(0);
    } catch (e: any) {
      if (e?.message === "unauthorized") {
        setState((s) => ({ ...s, enabled: false }));
      }
    }
  }, [authed, markDirty]);

  const schedulePush = useCallback((delay = PUSH_DEBOUNCE) => {
    if (!authed || pushTimerRef.current !== null) return;
    pushTimerRef.current = window.setTimeout(() => {
      pushTimerRef.current = null;
      if (pushingRef.current) {
        schedulePushRef.current(200);
        return;
      }
      void push();
    }, delay);
  }, [authed, push]);

  useEffect(() => {
    schedulePushRef.current = schedulePush;
  }, [schedulePush]);

  useEffect(() => {
    if (!authed) {
      setState((s) => ({ ...s, enabled: false }));
      if (timerRef.current) clearInterval(timerRef.current);
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
      timerRef.current = null;
      pushTimerRef.current = null;
      return;
    }
    dirtyRef.current = readPendingSync();
    setState((s) => ({ ...s, enabled: true }));
    // Always pull first, even when local changes are pending: the pull merges
    // remote state into local storage and then schedules the push, so a stale
    // or empty local snapshot can never be pushed as the whole truth.
    void pull();
    timerRef.current = setInterval(pull, POLL_INTERVAL);
    const onFocus = () => pull();
    const onVis = () => { if (document.visibilityState === "visible") pull(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    const onWritten = () => {
      if (applyingRemoteRef.current) return;
      writeVersionRef.current += 1;
      markDirty(true);
      schedulePush();
    };
    window.addEventListener("dbs-storage-written", onWritten as EventListener);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (pushTimerRef.current) clearTimeout(pushTimerRef.current);
      timerRef.current = null;
      pushTimerRef.current = null;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("dbs-storage-written", onWritten as EventListener);
    };
  }, [authed, pull, push, markDirty, schedulePush]);

  const forcePush = useCallback(async () => {
    revisionRef.current = 0;
    markDirty(true);
    writeVersionRef.current += 1;
    await push();
  }, [push, markDirty]);

  const forcePull = useCallback(async () => {
    await pull(true);
  }, [pull]);

  return { ...state, push, pull: forcePull, forcePush };
}
