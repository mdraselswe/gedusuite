import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { DocSheets } from "@/components/investors/doc-sheets";
import { openPaper } from "@/lib/investors/documents";
import { investorPage } from "@/lib/investors/page-access";

/** A paper as it was locked. Nothing on it comes from today's settings. */
export default async function PaperPage({ params }: { params: Promise<{ workspace: string; id: string; paperId: string }> }) {
  const { workspace: slug, id, paperId } = await params;
  const { workspaceId, canManage } = await investorPage(slug);
  const row = await prisma.contractDocument.findFirst({ where: { id: paperId, workspaceId, OR: [{ contract: { investorId: id } }, { debt: { investorId: id } }] } });
  if (!row) notFound();
  // Somebody's ID number and address are on it: the owners' eyes only.
  if (row.kind === "CONTRACT" && !canManage) redirect(`/${slug}/investors/${id}`);
  const doc = openPaper(row.bodyEnc);
  return (
    <div className="space-y-4">
      <Link href={`/${slug}/investors/${id}`} className="text-sm underline print:hidden">← ফিরে যান</Link>
      {row.status === "REPLACED" && (
        <p className="rounded-lg border border-destructive/40 p-3 text-sm print:hidden">এটা পুরোনো সংস্করণ, এখন কার্যকর নয়।</p>
      )}
      {doc ? (
        <DocSheets doc={doc} draft={row.status === "REPLACED"} filename={`${row.number}-v${row.version}`} />
      ) : (
        <p className="text-sm text-destructive">কাগজটি খোলা গেল না। BACKUP_ENCRYPTION_KEY বদলে গেলে এমন হয়।</p>
      )}
    </div>
  );
}
