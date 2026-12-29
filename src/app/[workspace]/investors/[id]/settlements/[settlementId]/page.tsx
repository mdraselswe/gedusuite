import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { toneForBalance } from "@/lib/money";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { Money } from "@/components/ui/money";
import { ACK_LABEL, PROFIT_LINE_LABEL } from "@/lib/investors/labels";
import { bn } from "@/lib/investors/contract-kinds";
import { GoodsTable } from "@/components/investors/batch-steps";
import { ackState } from "@/lib/investors/settlement";
import { dhakaToday } from "@/lib/dhaka-time";
import { statementNumber, type SettlementSnapshot } from "@/lib/investors/pool-write";

/** পুরো হিসাব: the locked working behind one settlement. Nothing is recalculated. */
export default async function SettlementPage({ params }: {
  params: Promise<{ workspace: string; id: string; settlementId: string }>;
}) {
  const { workspace: slug, id, settlementId } = await params;
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "investors", "view", access.permissions)) redirect(`/${slug}/dashboard`);
  const s = await prisma.investmentSettlement.findFirst({
    where: { id: settlementId, workspaceId: access.workspaceId, contract: { investorId: id }, workspace: { investorsEnabled: true } },
    include: { ack: true, txns: true, contract: { include: { investor: { select: { name: true } } } } },
  });
  if (!s) notFound();
  const snap = s.snapshot as unknown as SettlementSnapshot;
  const orders = await prisma.order.findMany({
    where: { workspaceId: access.workspaceId, id: { in: snap.periods.flatMap((p) => p.orders.map((o) => o.id)) } },
    select: { id: true, orderNo: true },
  });
  const number = new Map(orders.map((o) => [o.id, o.orderNo]));
  const paper = await prisma.contractDocument.findFirst({
    where: { workspaceId: access.workspaceId, contractId: s.contractId, kind: "STATEMENT", number: statementNumber(s.contract.number, s.cycle) }, select: { id: true },
  });
  const n = (v: unknown) => Number(v);
  const paid = s.txns.filter((t) => t.type === "PROFIT_PAID").reduce((a, t) => a + n(t.amount), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<HandCoins />} color="indigo" title={`${s.contract.number} · চক্র ${bn(s.cycle)}`}
        action={
          <span className="flex gap-4 text-sm">
            {paper && <Link href={`/${slug}/investors/${id}/papers/${paper.id}`} className="font-medium underline">PDF</Link>}
            <Link href={`/${slug}/investors/${id}`} className="underline">{s.contract.investor.name}</Link>
          </span>
        }
      />
      <p className="text-sm text-muted-foreground">{bn(s.asOfDay)} পর্যন্ত হিসাব, তালাবদ্ধ। এর পরে কিছু বদলালে পরের চক্রে আসবে।</p>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">এই চক্রে</CardTitle></CardHeader>
          <CardContent>
            <FigureList>
              <FigureRow label={snap.periods[0]?.batch ? "চালানের লাভ-লস" : "ব্যবসার লাভ-লস"} value={n(s.poolProfitChange)} exact signed tone={toneForBalance(n(s.poolProfitChange))} />
              <FigureRow label="আগে পর্যন্ত মোট প্রাপ্য" value={n(s.previousEntitled)} exact signed />
              {n(s.refilled) > 0 && <FigureRow sub label="আগের লস পূরণ" value={n(s.refilled)} exact signed />}
              {n(s.profitPart) > 0 && <FigureRow sub label="লাভ" value={n(s.profitPart)} exact signed tone="positive" />}
              {n(s.lossPart) !== 0 && <FigureRow sub label="লস" value={-Math.abs(n(s.lossPart))} exact signed tone="negative" />}
              <FigureRow total label="এখন পর্যন্ত মোট প্রাপ্য" value={n(s.entitled)} exact signed />
              <FigureRow label="আগে নেওয়া" value={n(s.taken)} exact />
              <FigureRow total label="এবার দেওয়ার কথা" value={n(s.due)} exact />
              <FigureRow label="দেওয়া হয়েছে" value={paid} exact />
              <FigureRow label="সেদিন পুরো অংশের মূল্য" value={n(s.value)} exact />
            </FigureList>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">পাঠানো ও উত্তর</CardTitle></CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p className="font-medium">{ACK_LABEL[ackState(s.ack, dhakaToday())]}</p>
            {s.ack && (
              <>
                {s.ack.atPayment ? (
                  <p>টাকা নেওয়ার সময় মেনেছেন, আলাদা করে পাঠানো হয়নি</p>
                ) : (
                  <>
                    <p>{bn(s.ack.sentDay)} · {s.ack.sentVia} · {s.ack.sentTo}</p>
                    <p className="text-muted-foreground">প্রমাণ: {s.ack.sentRef}</p>
                  </>
                )}
                {s.ack.lateDay && <p>সময়ের পরের আপত্তি {bn(s.ack.lateDay)}: {s.ack.lateNote}</p>}
                {s.ack.answer && <p>উত্তর {bn(s.ack.answerDay ?? "")}: {s.ack.answerVia}</p>}
                {s.ack.disputedAmount !== null && <p>আপত্তি <Money value={n(s.ack.disputedAmount)} exact /> নিয়ে: {s.ack.disputeReason}</p>}
                {s.ack.resolution && <p>মীমাংসা {bn(s.ack.resolvedDay ?? "")}: {s.ack.resolution}</p>}
              </>
            )}
          </CardContent>
        </Card>
      </div>
      {/* Two changes on one day leave a period with no day in it. */}
      {snap.periods.filter((p) => p.from <= p.to).map((p) => (
        <Card key={p.from}>
          <CardHeader>
            <CardTitle className="text-base">{p.batch ? "চালান" : "অনুপাত-পর্ব"} {bn(p.from)} – {bn(p.to)}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              তাঁর মূলধন <Money value={p.capital} exact />{!p.batch && <>, সবার মোট <Money value={p.totalCapital} exact /></>}।
              লাভের ভাগ {p.batch ? "এই চালানের লাভের" : p.rateOf === "TOTAL" ? "মোট লাভের" : "নিজের অংশের লাভের"} {bn(p.rateBps / 100)}%।{" "}
              {p.batch ? "লস হলে পুরোটা তাঁর মূলধন থেকে।" : "লস হলে মূলধনের অনুপাতে।"}
            </p>
            {p.goods && <GoodsTable goods={p.goods} />}
            <FigureList>
              {p.lines.map((l) => <FigureRow key={l.key} label={PROFIT_LINE_LABEL[l.key] ?? l.key} value={l.amount} exact signed />)}
              <FigureRow total label="পর্বের লাভ-লস" value={p.profit} exact signed tone={toneForBalance(p.profit)} />
            </FigureList>
            {p.runningOrders > 0 && (
              <p className="text-xs text-muted-foreground">{bn(p.runningOrders)}টি অর্ডার তখনো চলছিল, এখানে ধরা হয়নি।</p>
            )}
            {p.orders.length > 0 && (
              <details className="rounded-lg border">
                <summary className="cursor-pointer px-3 py-2 text-sm font-medium select-none">{bn(p.orders.length)}টি অর্ডার, একটা একটা করে</summary>
                <FigureList className="border-t p-3">
                  {p.orders.map((o) => (
                    <FigureRow
                      key={o.id} value={o.profit} exact signed tone={toneForBalance(o.profit)}
                      label={
                        number.has(o.id)
                          ? <Link className="underline" href={`/${slug}/sales/orders/${o.id}/breakdown`}>#{number.get(o.id)}{o.state === "BAD_DEBT" && " · টাকা পাওয়া যায়নি"}</Link>
                          : "মুছে ফেলা অর্ডার"
                      }
                    />
                  ))}
                </FigureList>
              </details>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
