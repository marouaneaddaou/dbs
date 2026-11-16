"use client";

import { useEffect, useState } from "react";
import { normalizeParticipantName } from "@/lib/participants";

/**
 * Session-scoped temporary participant hiding.
 *
 * A temporarily deleted participant name is hidden ONLY for the current
 * browser session and ONLY within the scope it was hidden for (a group id, a
 * game config id or the "draft" scope of a not-yet-saved group):
 *  - state lives in sessionStorage, so it survives a page refresh while a game
 *    is in progress but is gone after the browser/session restarts,
 *  - changes are broadcast to other tabs of the same browser via a transient
 *    localStorage signal (storage events are only delivered live, never on
 *    page load, so a restart never resurrects old hides),
 *  - the persistent group/participant database is NEVER touched by this module.
 */

const SESSION_KEY = "dbs_hidden_participants_session_v1";
const SIGNAL_KEY = "dbs_hidden_participants_signal_v1";
const TAB_ID = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

/** Scope used for participant lists of groups that are not saved yet. */
export const DRAFT_SCOPE = "draft";

let cache: string[] | null = null;
let applyingRemote = false;
const listeners = new Set<() => void>();

function sanitizeKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** Stable hide key: scope + case-insensitive participant name. */
export function participantHideKey(scope: string, name: string): string {
  const cleanScope = scope.trim() || DRAFT_SCOPE;
  return `${cleanScope}\u241f${normalizeParticipantName(name)}`;
}

function loadSession(): string[] {
  if (typeof window === "undefined") return [];
  if (cache !== null) return cache;
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    cache = sanitizeKeys(raw ? JSON.parse(raw) : []);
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
        JSON.stringify({ source: TAB_ID, keys: next, ts: Date.now() }),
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
      const payload = JSON.parse(event.newValue) as { source?: string; keys?: unknown };
      if (!payload || payload.source === TAB_ID) return;
      const keys = sanitizeKeys(payload.keys);
      applyingRemote = true;
      try {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(keys));
      } finally {
        applyingRemote = false;
      }
      cache = keys;
      emit();
    } catch {
      /* ignore */
    }
  });
}

export function getHiddenParticipantKeys(): string[] {
  return loadSession();
}

export function isParticipantHidden(scope: string, name: string): boolean {
  return loadSession().includes(participantHideKey(scope, name));
}

/** Temporarily hide a participant name inside one scope (session only). */
export function hideParticipant(scope: string, name: string): void {
  if (!name.trim()) return;
  const key = participantHideKey(scope, name);
  const current = loadSession();
  if (current.includes(key)) return;
  persist([...current, key]);
}

export function restoreParticipant(scope: string, name: string): void {
  if (!name.trim()) return;
  const key = participantHideKey(scope, name);
  const current = loadSession();
  if (!current.includes(key)) return;
  persist(current.filter((entry) => entry !== key));
}

/** Restore every temporarily hidden participant (game finished, reset or cancelled). */
export function restoreAllHiddenParticipants(): void {
  if (loadSession().length === 0) return;
  persist([]);
}

/** Names that are visible for the given scope, in their original order. */
export function filterVisibleParticipants(
  scope: string,
  names: readonly string[],
): string[] {
  const hidden = new Set(loadSession());
  return names.filter((name) => !hidden.has(participantHideKey(scope, name)));
}

export function subscribeHiddenParticipants(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook: current hidden participant keys for this session (SSR-safe). */
export function useHiddenParticipantKeys(): string[] {
  const [keys, setKeys] = useState<string[]>([]);
  useEffect(() => {
    const sync = () => setKeys(getHiddenParticipantKeys());
    sync();
    return subscribeHiddenParticipants(sync);
  }, []);
  return keys;
}
