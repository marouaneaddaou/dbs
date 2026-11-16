"use client";

import type { SharedData, SharedStateDocument } from "@/lib/shared/schema";
import { STORAGE_KEYS } from "@/lib/storage";

export const SHARED_SYNC_EVENT = "dbs-shared-sync-changed";

export interface SharedSyncState {
  enabled: boolean;
  syncing: boolean;
  error: string | null;
  conflict: boolean;
  revision: number;
  updatedAt: number | null;
  lastSyncedAt: number | null;
}

interface GetResponse {
  state?: SharedStateDocument;
  etag?: string | null;
}

interface PutResponse {
  ok?: boolean;
  state?: SharedStateDocument;
  etag?: string | null;
  error?: string;
  current?: SharedStateDocument;
}

export async function apiGet(): Promise<{ state: SharedStateDocument; etag: string | null }> {
  const res = await fetch("/api/shared", { cache: "no-store", credentials: "include" });
  if (res.status === 401) throw new Error("unauthorized");
  const data = (await res.json().catch(() => ({}))) as GetResponse;
  return { state: data.state as SharedStateDocument, etag: data.etag ?? null };
}

export async function apiPut(data: SharedData, baseRevision: number, ifMatch?: string | null): Promise<PutResponse> {
  const res = await fetch("/api/shared", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ data, baseRevision, ifMatch }),
  });
  if (res.status === 401) throw new Error("unauthorized");
  return (await res.json().catch(() => ({}))) as PutResponse;
}

export function collectLocalSharedData(readJSONFn: <T>(key: string, fallback: T) => T): SharedData {
  return {
    boxConfigs: readJSONFn(STORAGE_KEYS.boxConfigs, [] as any),
    boxGames: readJSONFn(STORAGE_KEYS.boxGames, {} as any),
    boxParticipants: readJSONFn(STORAGE_KEYS.boxParticipants, [] as any),
    boxGroupMemberships: readJSONFn(STORAGE_KEYS.boxGroupMembers, {} as any),
    boxGroups: readJSONFn(STORAGE_KEYS.boxGroups, [] as any),
    boxGroupSeedVersion: 0,
    // Tombstones are server-owned; a local push must never claim deletions.
    deletedGroupIds: [],
    votingRooms: readJSONFn(STORAGE_KEYS.votingRooms, [] as any),
    quizRooms: readJSONFn(STORAGE_KEYS.quizRooms, [] as any),
    quizSessions: readJSONFn(STORAGE_KEYS.quizSessions, {} as any),
    quizHistory: readJSONFn(STORAGE_KEYS.quizHistory, {} as any),
  };
}

export function applySharedDataToLocal(
  data: SharedData,
  writeJSONFn: <T>(key: string, value: T) => boolean,
): void {
  try {
    writeJSONFn(STORAGE_KEYS.boxConfigs, data.boxConfigs ?? []);
    writeJSONFn(STORAGE_KEYS.boxGames, data.boxGames ?? {});
    if (Array.isArray(data.boxParticipants)) {
      writeJSONFn(STORAGE_KEYS.boxParticipants, data.boxParticipants);
    }
    if (data.boxGroupMemberships && typeof data.boxGroupMemberships === "object") {
      writeJSONFn(STORAGE_KEYS.boxGroupMembers, data.boxGroupMemberships);
    }
    if (Array.isArray(data.boxGroups)) {
      writeJSONFn(STORAGE_KEYS.boxGroups, data.boxGroups);
    }
    writeJSONFn(STORAGE_KEYS.votingRooms, data.votingRooms ?? []);
    writeJSONFn(STORAGE_KEYS.quizRooms, data.quizRooms ?? []);
    writeJSONFn(STORAGE_KEYS.quizSessions, data.quizSessions ?? {});
    writeJSONFn(STORAGE_KEYS.quizHistory, data.quizHistory ?? {});
  } catch {
    /* ignore */
  }
}
