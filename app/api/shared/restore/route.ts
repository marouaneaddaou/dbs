import { NextRequest, NextResponse } from "next/server";
import { BlobPreconditionFailedError } from "@vercel/blob";
import { isAdminRequest } from "@/lib/server/request-auth";
import { readSharedState, writeSharedState } from "@/lib/server/shared-storage";
import { createBackup, readBackup } from "@/lib/server/backup-storage";
import { assertSharedPayloadSize, sanitizeSharedData } from "@/lib/shared/schema";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const pathname = typeof body?.pathname === "string" ? body.pathname : "";
    const backup = await readBackup(pathname);
    if (!backup) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }

    const current = await readSharedState();
    await createBackup(current.state, "before-restore");

    // A backup restore must never bring back groups that were permanently
    // deleted after the backup was taken: merge the current tombstones into
    // the restored state and drop every tombstoned record from it.
    const backupData = sanitizeSharedData(backup.data);
    const deletedGroupIds = Array.from(
      new Set([...backupData.deletedGroupIds, ...current.state.data.deletedGroupIds]),
    );
    const tombstoned = new Set(deletedGroupIds);
    const restoredData = sanitizeSharedData({
      ...backupData,
      deletedGroupIds,
      boxGroups: backupData.boxGroups.filter((group) => !tombstoned.has(group.id)),
      boxConfigs: backupData.boxConfigs.filter((config) => !tombstoned.has(config.id)),
      boxGroupMemberships: Object.fromEntries(
        Object.entries(backupData.boxGroupMemberships).filter(([id]) => !tombstoned.has(id)),
      ),
      boxGames: Object.fromEntries(
        Object.entries(backupData.boxGames).filter(([id]) => !tombstoned.has(id)),
      ),
    });

    const nextState = {
      ...backup,
      schemaVersion: 1,
      revision: current.state.revision + 1,
      updatedAt: Date.now(),
      updatedBy: "restore",
      data: restoredData,
    };
    assertSharedPayloadSize(JSON.stringify(nextState));

    try {
      const result = await writeSharedState(nextState, current.etag ?? undefined);
      return NextResponse.json({ ok: true, state: nextState, etag: result.etag ?? null });
    } catch (error: any) {
      if (error?.name === "BlobPreconditionFailedError" || error instanceof BlobPreconditionFailedError) {
        return NextResponse.json({ error: "conflict" }, { status: 409 });
      }
      throw error;
    }
  } catch {
    return NextResponse.json({ error: "failed" }, { status: 500 });
  }
}
