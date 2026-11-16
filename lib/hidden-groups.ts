"use client";

import { useEffect, useState } from "react";

/**
 * Session-scoped temporary group hiding.
 *
 * Temporarily deleted groups are hidden ONLY for the current browser session:
 *  - state lives in sessionStorage, so it survives a page refresh while a game
 *    is in progress but is gone after the browser/session restarts,
 *  - changes are broadcast to other tabs of the same browser via a transient
 *    localStorage signal (storage events are only delivered live, never on
 *    page load, so a restart never resurrects old hides),
 *  - the permanent group database is NEVER touched by this module.
 */

const SESSION_KEY = "dbs_hidden_groups_session_v1";
const SIGNAL_KEY = "dbs_hidden_groups_signal_v1";
const TAB_ID = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

let cache: string[] | null = null;
let applyingRemote = false;
const listeners = new Set<() => void>();

function sanitizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function loadSession(): string[] {
  if (typeof window === "undefined") return [];
  if (cache !== null) return cache;
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    cache = sanitizeIds(raw ? JSON.parse(raw) : []);
  } catch {
    cache = [];
  }
  return cache;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function persist(next: string[]): void {
  if (typeof window === "undefined") return;
  cache = next;
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  if (!applyingRemote) {
    try {
      window.localStorage.setItem(
        SIGNAL_KEY,
        JSON.stringify({ source: TAB_ID, ids: next, ts: Date.now() }),
      );
    } catch {
      /* ignore */
    }
  }
  emit();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key !== SIGNAL_KEY || !event.newValue) return;
    try {
      const payload = JSON.parse(event.newValue) as { source?: string; ids?: unknown };
      if (!payload || payload.source === TAB_ID) return;
      const ids = sanitizeIds(payload.ids);
      applyingRemote = true;
      try {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(ids));
      } finally {
        applyingRemote = false;
      }
      cache = ids;
      emit();
    } catch {
      /* ignore */
    }
  });
}

export function getHiddenGroupIds(): string[] {
  return loadSession();
}

export function isGroupHidden(id: string): boolean {
  return loadSession().includes(id);
}

export function hideGroup(id: string): void {
  if (!id) return;
  const current = loadSession();
  if (current.includes(id)) return;
  persist([...current, id]);
}

export function restoreGroup(id: string): void {
  if (!id) return;
  const current = loadSession();
  if (!current.includes(id)) return;
  persist(current.filter((entry) => entry !== id));
}

/** Restore every temporarily hidden group (game finished, reset or cancelled). */
export function restoreAllHiddenGroups(): void {
  if (loadSession().length === 0) return;
  persist([]);
}

export function subscribeHiddenGroups(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook: current hidden group ids for this session (SSR-safe). */
export function useHiddenGroupIds(): string[] {
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => {
    const sync = () => setIds(getHiddenGroupIds());
    sync();
    return subscribeHiddenGroups(sync);
  }, []);
  return ids;
}
