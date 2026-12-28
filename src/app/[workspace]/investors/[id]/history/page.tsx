import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { DocSheets } from "@/components/investors/doc-sheets";
import { businessOf } from "@/lib/investors/documents";
import { historySlice } from "@/lib/investors/history-slice";
import { historyPaper } from "@/lib/investors/papers";
import { investorPage } from "@/lib/investors/page-access";

export default async function HistoryPaperPage({ params, searchParams }: {
  params: Promise<{ workspace: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspace: slug, id } = await params;
  const { workspaceId } = await investorPage(slug);
  const d = await historySlice(workspaceId, id, await searchParams);
  if (!d) notFound();
  const doc = historyPaper(
    { number: "History", day: dhakaToday(), business: await businessOf(prisma, workspaceId), investor: d.person.name, contractNumber: "" },
    { ...d, badges: d.person.badges.map((b) => b.text), filter: d.only },
  );
  return (
    <div className="space-y-4">
      <Link href={`/${slug}/investors/${id}`} className="text-sm underline print:hidden">← {d.person.name}</Link>
      <DocSheets doc={doc} filename={`investor-history-${d.to}`} />
    </div>
  );
}
