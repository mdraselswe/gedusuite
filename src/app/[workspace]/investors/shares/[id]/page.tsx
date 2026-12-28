import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { DocSheets } from "@/components/investors/doc-sheets";
import { businessOf } from "@/lib/investors/documents";
import { ownershipPaper } from "@/lib/investors/papers";
import { investorPage } from "@/lib/investors/page-access";
import { holderStatement } from "@/lib/investors/share-screen";

/** An owner's own page of the ledger. Not a share certificate, and says so. */
export default async function HolderPage({ params }: { params: Promise<{ workspace: string; id: string }> }) {
  const { workspace: slug, id } = await params;
  const { workspaceId } = await investorPage(slug);
  const d = await holderStatement(workspaceId, id);
  if (!d) notFound();
  const doc = ownershipPaper({ business: await businessOf(prisma, workspaceId), ...d });
  return (
    <div className="space-y-4">
      <Link href={`/${slug}/investors/shares`} className="text-sm underline print:hidden">← কোম্পানির share</Link>
      <DocSheets doc={doc} filename={`ownership-${d.today}`} />
    </div>
  );
}
