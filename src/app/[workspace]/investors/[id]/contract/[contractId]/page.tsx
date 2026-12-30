import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DocSheets } from "@/components/investors/doc-sheets";
import { ReadyForm } from "@/components/investors/paper-steps";
import { businessOf, contractDocument, contractPaper } from "@/lib/investors/documents";
import { guaranteeWords, missingFields } from "@/lib/investors/contract-document";
import { investorPage } from "@/lib/investors/page-access";
import { checkSheet } from "@/lib/investors/screen";
import { readPoolNow } from "@/lib/investors/pool-write";

/** The draft contract, as it would print today, and the step that locks it. */
export default async function DraftContractPage({ params }: { params: Promise<{ workspace: string; id: string; contractId: string }> }) {
  const { workspace: slug, id, contractId } = await params;
  const { workspaceId } = await investorPage(slug, "full");
  const c = await prisma.investmentContract.findFirst({
    where: { id: contractId, workspaceId, investorId: id }, include: { documents: { where: { kind: "CONTRACT" }, orderBy: { version: "desc" }, take: 1 } },
  });
  if (!c) notFound();
  if (c.status !== "DRAFT") redirect(c.documents[0] ? `/${slug}/investors/${id}/papers/${c.documents[0].id}` : `/${slug}/investors/${id}`);
  const [now, business, signer, before] = await Promise.all([
    readPoolNow(workspaceId), businessOf(prisma, workspaceId),
    prisma.membership.findFirst({ where: { workspaceId, role: "OWNER" }, orderBy: { createdAt: "asc" }, select: { user: { select: { name: true } } } }),
    prisma.contractDocument.count({ where: { workspaceId, kind: "CONTRACT" } }),
  ]);
  const by = { ...business, signer: business.signer || (signer?.user.name ?? ""), signerRole: business.signerRole || "স্বত্বাধিকারী" };
  const paper = (await contractPaper(now, contractId, { business: by }))!;
  const sheet = c.kind === "BATCH_MUDARABA" ? null : await checkSheet(now);
  const missing = missingFields(paper).filter((m) => m.startsWith("Investor") || m.startsWith("হিসাব") || m.startsWith("মনোনীত"));
  const promises = guaranteeWords(paper.extraTerms);
  return (
    <div className="space-y-6">
      <Link href={`/${slug}/investors/${id}`} className="text-sm underline print:hidden">← {paper.investor.name}</Link>
      <Card className="print:hidden">
        <CardHeader><CardTitle className="text-base">{c.number}: সইয়ের জন্য তৈরি করুন</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          {missing.length > 0 && (
            <p className="rounded-lg border border-destructive/40 p-3 text-sm">
              Investor-এর “তথ্য” ট্যাবে এই ঘরগুলো বাকি: {missing.join(", ")}
            </p>
          )}
          {promises.length > 0 && (
            <p className="rounded-lg border border-destructive/40 p-3 text-sm">
              বাড়তি শর্তে “{promises.join("”, “")}” লেখা আছে। লাভ বা আসল টাকা ফেরতের নিশ্চয়তা এই চুক্তিতে দেওয়া যায় না, লেখাটা দেখে নিন।
            </p>
          )}
          <ReadyForm slug={slug} contractId={contractId} business={by} today={now.books.today} first={before === 0} sheet={sheet} />
        </CardContent>
      </Card>
      <DocSheets doc={contractDocument(paper)} draft filename={`${c.number}-draft`} />
    </div>
  );
}
