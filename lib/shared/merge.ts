import type { SharedData } from "@/lib/shared/schema";
import type { QuizHistoryEntry, QuizHistoryMap } from "@/types/quiz";

/**
 * Three-way merge for shared-state pulls while local changes are pending.
 *
 * The sync engine must never blindly overwrite local storage with remote data
 * (that would destroy unsynced edits) and it must never push a stale/partial
 * local snapshot as the whole truth (that would wipe other devices' games and
 * configs on the server). A dirty pull therefore merges:
 *
 *   - entries only on the local side               → kept (pending local work)
 *   - entries deleted locally since `baseKeys`     → still deleted (deletions win)
 *   - entries only on the remote side              → adopted (fixes empty/stale locals)
 *   - entries on both sides                        → newest by timestamp wins
 *     (collections without timestamps keep the local copy)
 *
 * `baseKeys` is the set of ids/keys as of the last successful sync (the common
 * ancestor). Deriving it from a snapshot taken before the pull only covers
 * deletions made during the fetch window, which is why the sync engine
 * persists it across pulls and reloads.
 */

/** Ids/keys per collection as of the last successful synchronization. */
export interface SharedKeySets {
  boxConfigs: string[];
  boxGames: string[];
  boxParticipants: string[];
  boxGroupMemberships: string[];
  boxGroups: string[];
  votingRooms: string[];
  quizRooms: string[];
  quizSessions: string[];
  quizHistory: string[];
}

export function deriveKeySets(data: SharedData): SharedKeySets {
  return {
    boxConfigs: data.boxConfigs.map((config) => config.id),
    boxGames: Object.keys(data.boxGames),
    boxParticipants: data.boxParticipants.map((participant) => participant.id),
    boxGroupMemberships: Object.keys(data.boxGroupMemberships),
    boxGroups: data.boxGroups.map((group) => group.id),
    votingRooms: data.votingRooms
      .map((record) => (record.room && typeof record.room.code === "string" ? record.room.code : ""))
      .filter((code) => code.length > 0),
    quizRooms: data.quizRooms.map((room) => room.code),
    quizSessions: Object.keys(data.quizSessions),
    quizHistory: Object.keys(data.quizHistory),
  };
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function updatedAtOf(value: unknown): number {
  if (value && typeof value === "object") {
    const candidate = (value as { updatedAt?: unknown }).updatedAt;
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return Number.NEGATIVE_INFINITY;
}

const NEVER = Number.NEGATIVE_INFINITY;

function mergeArray<T extends object>(
  baseKeys: readonly string[],
  local: readonly T[],
  remote: readonly T[],
  keyOf: (item: T) => string,
  timeOf: (item: T) => number = updatedAtOf as (item: T) => number,
): T[] {
  const result: T[] = [];
  const indexByKey = new Map<string, number>();
  for (const item of local) {
    const key = keyOf(item);
    if (!key || indexByKey.has(key)) continue;
    indexByKey.set(key, result.length);
    result.push(item);
  }

  const deletedLocally = new Set<string>();
  for (const key of baseKeys) {
    if (key && !indexByKey.has(key)) deletedLocally.add(key);
  }

  for (const item of remote) {
    const key = keyOf(item);
    if (!key || deletedLocally.has(key)) continue;
    const index = indexByKey.get(key);
    if (index === undefined) {
      indexByKey.set(key, result.length);
      result.push(item);
    } else if (timeOf(item) > timeOf(result[index])) {
      result[index] = item;
    }
  }
  return result;
}

function mergeMap<V>(
  baseKeys: readonly string[],
  local: Record<string, V>,
  remote: Record<string, V>,
  timeOf: (value: V) => number = () => NEVER,
): Record<string, V> {
  const result: Record<string, V> = { ...local };
  const deletedLocally = new Set<string>();
  for (const key of baseKeys) {
    if (key && !hasOwn(local, key)) deletedLocally.add(key);
  }
  for (const [key, remoteValue] of Object.entries(remote)) {
    if (hasOwn(local, key)) {
      if (timeOf(remoteValue) > timeOf(result[key])) result[key] = remoteValue;
      continue;
    }
    if (deletedLocally.has(key)) continue; // deleted locally since base
    result[key] = remoteValue;
  }
  return result;
}

function mergeHistory(
  baseKeys: readonly string[],
  local: QuizHistoryMap,
  remote: QuizHistoryMap,
): QuizHistoryMap {
  const result: QuizHistoryMap = { ...local };
  const clearedLocally = new Set<string>();
  for (const code of baseKeys) {
    if (code && !hasOwn(local, code)) clearedLocally.add(code);
  }
  for (const [code, remoteRuns] of Object.entries(remote)) {
    const localRuns = result[code];
    if (!Array.isArray(localRuns)) {
      if (clearedLocally.has(code)) continue; // cleared locally
      result[code] = remoteRuns;
      continue;
    }
    const seen = new Set(localRuns.map((run) => run.id));
    const merged = [...localRuns];
    for (const run of remoteRuns as QuizHistoryEntry[]) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      merged.push(run);
    }
    merged.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    result[code] = merged;
  }
  return result;
}

export function mergeSharedDataWithLocal(
  baseKeys: SharedKeySets,
  local: SharedData,
  remote: SharedData,
): SharedData {
  return {
    boxConfigs: mergeArray(
      baseKeys.boxConfigs,
      local.boxConfigs,
      remote.boxConfigs,
      (config) => config.id,
    ),
    boxGames: mergeMap(baseKeys.boxGames, local.boxGames, remote.boxGames, updatedAtOf),
    boxParticipants: mergeArray(
      baseKeys.boxParticipants,
      local.boxParticipants,
      remote.boxParticipants,
      (participant) => participant.id,
    ),
    boxGroupMemberships: mergeMap(
      baseKeys.boxGroupMemberships,
      local.boxGroupMemberships,
      remote.boxGroupMemberships,
    ),
    boxGroups: mergeArray(baseKeys.boxGroups, local.boxGroups, remote.boxGroups, (group) => group.id),
    // Server-owned values: the push route ignores the client's copy anyway.
    boxGroupSeedVersion: Math.max(local.boxGroupSeedVersion ?? 0, remote.boxGroupSeedVersion ?? 0),
    deletedGroupIds: remote.deletedGroupIds ?? [],
    votingRooms: mergeArray(
      baseKeys.votingRooms,
      local.votingRooms,
      remote.votingRooms,
      (record) => (record.room && typeof record.room.code === "string" ? record.room.code : ""),
      () => NEVER,
    ),
    quizRooms: mergeArray(
      baseKeys.quizRooms,
      local.quizRooms,
      remote.quizRooms,
      (room) => room.code,
      () => NEVER,
    ),
    quizSessions: mergeMap(
      baseKeys.quizSessions,
      local.quizSessions,
      remote.quizSessions,
      (record) => updatedAtOf(record.session),
    ),
    quizHistory: mergeHistory(baseKeys.quizHistory, local.quizHistory, remote.quizHistory),
  };
}
