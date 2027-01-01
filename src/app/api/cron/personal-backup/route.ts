import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { denyCron } from "@/lib/cron-auth";
import { buildSnapshot, computeBackupSummary } from "@/lib/backup";
import { syncSnapshotForUser, uploadJsonBackupToDrive } from "@/lib/google";
import { clientForConnection } from "@/lib/google-personal";
import { encrypt } from "@/lib/crypto";
import { can } from "@/lib/rbac";

// Scheduled sync of every user's personal Google Sheet backup. Runs alongside
// the manual "Sync now" button — same buildSnapshot/syncSnapshotForUser path,
// just triggered on a schedule instead of a click. Wired to Vercel Cron in
// vercel.json. Protected by CRON_SECRET.
export async function GET(req: NextRequest) {
  const denied = denyCron(req);
  if (denied) return denied;

  const connections = await prisma.userGoogleConnection.findMany({
    where: { workspaceId: { not: null } },
  });

  const results: { userId: string; status: string }[] = [];

  for (const conn of connections) {
    const workspaceId = conn.workspaceId;
    if (!workspaceId) continue;
    try {
      // Asked every night, not only when they connected: people leave and roles
      // change, and this sends the whole workspace to somebody's own Drive.
      const member = await prisma.membership.findUnique({
        where: { userId_workspaceId: { userId: conn.userId, workspaceId } },
        select: { role: true, permissions: true },
      });
      if (!member || !can(member.role, "backup", "view", member.permissions)) {
        // Only if it still points here: they may have reconnected it elsewhere.
        await prisma.userGoogleConnection.updateMany({
          where: { userId: conn.userId, workspaceId },
          data: { workspaceId: null },
        });
        results.push({ userId: conn.userId, status: "SKIPPED" });
        continue;
      }

      const ws = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { name: true, slug: true },
      });
      const [snapshot, summary] = await Promise.all([
        buildSnapshot(workspaceId),
        computeBackupSummary(workspaceId, ws?.name ?? "Workspace"),
      ]);

      const client = clientForConnection(conn);
      const { sheetId } = await syncSnapshotForUser(client, snapshot, summary, conn.sheetId);

      const filename = `gedusuite-backup-${snapshot.exportedAt.slice(0, 10)}.json`;
      const { url: jsonUrl } = await uploadJsonBackupToDrive(
        client,
        JSON.stringify(snapshot, null, 2),
        filename,
      );

      const creds = client.credentials;
      await prisma.userGoogleConnection.update({
        where: { userId: conn.userId },
        data: {
          sheetId,
          lastJsonUrl: jsonUrl,
          lastSyncedAt: new Date(),
          ...(creds.access_token ? { accessToken: encrypt(creds.access_token) } : {}),
          ...(creds.expiry_date ? { expiryDate: BigInt(creds.expiry_date) } : {}),
        },
      });

      await prisma.backupLog.create({
        data: {
          workspaceId,
          type: "SHEETS",
          status: "SUCCESS",
          triggeredBy: null,
          error: "scheduled (personal)",
        },
      });
      await prisma.notification.deleteMany({
        where: { workspaceId, dedupeKey: `personal-backup-failed:${conn.userId}` },
      });

      results.push({ userId: conn.userId, status: "SUCCESS" });
    } catch (e) {
      // Reporting a failure can fail too, and must not end the run for the rest.
      await reportFailure(conn.userId, workspaceId, e).catch((err) =>
        console.error("[personal-backup] could not record a failure", err),
      );
      results.push({ userId: conn.userId, status: "FAILED" });
    }
  }

  return NextResponse.json({ ok: true, ran: results.length, results });
}

async function reportFailure(userId: string, workspaceId: string, e: unknown): Promise<void> {
  const msg = e instanceof Error ? e.message : "Unknown error";
  await prisma.backupLog.create({
    data: {
      workspaceId,
      type: "SHEETS",
      status: "FAILED",
      triggeredBy: null,
      error: `scheduled (personal): ${msg}`,
    },
  });
  const [user, wsFail] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    }),
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { slug: true } }),
  ]);
  await prisma.notification.upsert({
    where: { workspaceId_dedupeKey: { workspaceId, dedupeKey: `personal-backup-failed:${userId}` } },
    create: {
      workspaceId,
      type: "GENERAL",
      dedupeKey: `personal-backup-failed:${userId}`,
      message: `Personal backup sync failed for ${user?.name ?? user?.email ?? "a user"}: ${msg}. They should reconnect from Settings → Backup if this keeps happening.`,
      link: wsFail ? `/${wsFail.slug}/settings/backup` : null,
    },
    update: {
      message: `Personal backup sync failed for ${user?.name ?? user?.email ?? "a user"}: ${msg}. They should reconnect from Settings → Backup if this keeps happening.`,
      link: wsFail ? `/${wsFail.slug}/settings/backup` : null,
      read: false,
      createdAt: new Date(),
    },
  });
}
