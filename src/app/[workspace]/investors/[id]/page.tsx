import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { openSecret } from "@/lib/investors/secrets";
import { dhakaToday } from "@/lib/dhaka-time";
import { formatMoney, round2, toneForBalance } from "@/lib/money";
import { PageHeader } from "@/components/ui/page-header";
import { StatGrid, StatTile } from "@/components/ui/stat-tile";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ActionForm, Fold, KindBadges } from "@/components/investors/bits";
import { ContractForm, InvestorBoxes, type InvestorDetails } from "@/components/investors/contract-form";
import { ContractCard } from "@/components/investors/contract-card";
import { ContractSteps } from "@/components/investors/contract-steps";
import { DebtCard, DebtForm } from "@/components/investors/debt-forms";
import { HistoryView } from "@/components/investors/history-view";
import { Money } from "@/components/ui/money";
import { debtRows, goodsList } from "@/lib/investors/debt-screen";
import { businessOf } from "@/lib/investors/documents";
import { contractRow, investorsOverview } from "@/lib/investors/load";
import type { DocumentKind } from "@/lib/investors/document";
import { summarise } from "@/lib/investors/history";
import { termsOn } from "@/lib/investors/settlement";
import { contractForCycle, readPoolNow } from "@/lib/investors/pool-write";
import { capitalOf, checkSheet, contractState } from "@/lib/investors/screen";
import { saveInvestor } from "@/server/actions/investors";

export default async function InvestorPage({ params }: { params: Promise<{ workspace: string; id: string }> }) {
  const { workspace: slug, id } = await params;
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "investors", "view", access.permissions)) redirect(`/${slug}/dashboard`);
  const canManage = can(access.role, "investors", "full", access.permissions);
  const investor = await prisma.investor.findFirst({
    where: { id, workspaceId: access.workspaceId, workspace: { investorsEnabled: true } },
    include: {
      contracts: { orderBy: { createdAt: "desc" }, include: { terms: { orderBy: { createdAt: "asc" } }, txns: true, documents: { orderBy: { createdAt: "desc" }, select: { id: true, kind: true, number: true, version: true, status: true, signedDay: true } } } },
    },
  });
  if (!investor) notFound();
  const today = dhakaToday();
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: access.workspaceId }, select: { debtsEnabled: true, batchEnabled: true, sharesEnabled: true } });
  const [batchGoods, suppliers] = ws.batchEnabled
    ? await Promise.all([goodsList(access.workspaceId), prisma.supplier.findMany({ where: { workspaceId: access.workspaceId }, orderBy: { name: "asc" }, select: { id: true, name: true } })])
    : [[], []];
  const [debts, goods, business, papers] = ws.debtsEnabled
    ? await Promise.all([
        debtRows(access.workspaceId, id), goodsList(access.workspaceId), businessOf(prisma, access.workspaceId),
        prisma.contractDocument.count({ where: { workspaceId: access.workspaceId, kind: "CONTRACT" } }),
      ])
    : [[], [], null, 0];
  const [[overview], now] = await Promise.all([
    investorsOverview(access.workspaceId, id),
    readPoolNow(access.workspaceId),
  ]);
  const capital = capitalOf(now);
  const [sheet, ...states] = await Promise.all([
    checkSheet(now),
    ...investor.contracts.map(async (c) => contractState(now, (await contractForCycle(access.workspaceId, c.id))!)),
  ]);
  const sum = summarise(overview.history);
  // Only an owner's page is ever given these; the others don't get them to hide.
  const read = (v: string | null) => (canManage ? openSecret(v).value : null);
  const details: InvestorDetails = {
    name: investor.name, phone: investor.phone, statementTo: investor.statementTo, nomineeName: investor.nomineeName,
    nomineeRelation: investor.nomineeRelation, notes: investor.notes,
    fatherName: read(investor.fatherNameEnc), address: read(investor.addressEnc), nationalId: read(investor.nationalIdEnc),
    lost: canManage && [investor.fatherNameEnc, investor.addressEnc, investor.nationalIdEnc].map((v) => openSecret(v).lost).some(Boolean)
      ? { fatherName: openSecret(investor.fatherNameEnc).lost, address: openSecret(investor.addressEnc).lost, nationalId: openSecret(investor.nationalIdEnc).lost }
      : undefined,
  };
  const contracts = investor.contracts.map((c) => {
    const total = (...types: string[]) => c.txns.filter((t) => types.includes(t.type)).reduce((s, t) => s + Number(t.amount), 0);
    const heldNow = round2(
      total("HELD_IN") - total("HELD_RETURNED") -
        c.txns.filter((t) => t.type === "CAPITAL_IN" && t.via === "HELD").reduce((s, t) => s + Number(t.amount), 0),
    );
    const row = contractRow(c);
    return {
      ...row,
      held: heldNow,
      papers: c.documents.map((d) => ({ ...d, kind: d.kind as DocumentKind, personal: d.kind === "CONTRACT" })),
      left: round2(row.capital - total("HELD_IN") + total("HELD_RETURNED") - c.txns.filter((t) => t.type === "CAPITAL_IN" && t.via === "TRANSFER").reduce((n, t) => n + Number(t.amount), 0)),
      editable: {
        id: c.id, kind: c.kind, capital: row.capital, ratePercent: row.rate.bps / 100, termDays: c.termDays,
        investorWorks: c.investorWorks, extraTerms: c.extraTerms,
        terms: { ...termsOn(c.terms, today), exitRoute: c.terms[0].exitRoute as "CASH_OR_SELL" },
      },
    };
  });

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<HandCoins />} color="indigo" title={investor.name}
        action={
          <span className="flex items-center gap-3">
            <KindBadges badges={overview.badges} />
            <Link href={`/${slug}/investors`} className="text-sm underline">সব investor</Link>
          </span>
        }
      />
      <StatGrid>
        <StatTile label="মোট জমা" value={sum.deposited} />
        <StatTile label="এখন খাটছে" value={overview.working} />
        <StatTile label="মোট লাভ" value={sum.profit} tone={toneForBalance(sum.profit)} sub="আগের ফল, ভবিষ্যতের প্রতিশ্রুতি নয়" />
        <StatTile label="মোট লস" value={sum.loss} tone={toneForBalance(sum.loss)} sub={sum.refilled > 0 ? `এর ${formatMoney(sum.refilled)} পরে পূরণ হয়েছে` : undefined} />
        <StatTile label="মোট পেয়েছেন" value={sum.received} />
        <StatTile label="এখন পাওনা" value={sum.owed} sub="শেষ বন্ধ করা হিসাব পর্যন্ত" />
      </StatGrid>
      <Tabs defaultValue={overview.history.length ? "history" : "contracts"}>
        <TabsList>
          <TabsTrigger value="history">History</TabsTrigger>
          <TabsTrigger value="contracts">চুক্তি</TabsTrigger>
          {business && <TabsTrigger value="debts">দেনা</TabsTrigger>}
          {canManage && <TabsTrigger value="details">তথ্য</TabsTrigger>}
        </TabsList>
        <TabsContent value="history">
          <HistoryView
            slug={slug} investorId={id} rows={overview.history}
            contracts={[...contracts, ...debts].map((c) => ({ id: c.id, number: c.number }))}
          />
        </TabsContent>
        <TabsContent value="contracts" className="space-y-4">
          {canManage && (
            <Fold title="+ নতুন চুক্তির খসড়া" open={contracts.length === 0}>
              <ContractForm slug={slug} investorId={id} today={today} ownersCapital={capital.owners} others={capital.investors} batchOn={ws.batchEnabled} musharakaOn={ws.sharesEnabled} />
            </Fold>
          )}
          {contracts.map((c, i) => (
            <ContractCard
              key={c.id} slug={slug} investorId={id} c={c} canManage={canManage} today={today}
              ownersCapital={capital.owners} others={capital.investors}
            >
              <ContractSteps
                slug={slug} investorId={id} c={c} s={states[i]} sheet={sheet} today={today} canManage={canManage}
                statementTo={investor.statementTo ?? investor.phone}
                goods={c.kind === "BATCH_MUDARABA" ? batchGoods : undefined} suppliers={suppliers.map((x) => ({ value: x.id, label: x.name }))}
              />
            </ContractCard>
          ))}
        </TabsContent>
        {business && (
          <TabsContent value="debts" className="space-y-4">
            {overview.debt > 0 && <p className="text-sm">ব্যবসার কাছে তাঁর পাওনা দেনা: <Money value={overview.debt} exact />। বিনিয়োগের হিসাবের সাথে এর যোগ নেই।</p>}
            {canManage && (
              <Fold title="+ নতুন দেনার খসড়া" open={debts.length === 0}><DebtForm slug={slug} investorId={id} goods={goods} today={today} /></Fold>
            )}
            {debts.map((d) => <DebtCard key={d.id} slug={slug} d={d} goods={goods} business={business} today={today} canManage={canManage} first={papers === 0} />)}
          </TabsContent>
        )}
        {canManage && (
          <TabsContent value="details">
            <ActionForm action={saveInvestor.bind(null, slug, id)} submit="সেভ করুন">
              <InvestorBoxes v={details} />
              <p className="text-xs text-muted-foreground">
                পিতা/মাতার নাম, ঠিকানা ও পরিচয়পত্রের নম্বর এনক্রিপ্ট করে রাখা হয়, শুধু OWNER দেখেন।
              </p>
            </ActionForm>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
