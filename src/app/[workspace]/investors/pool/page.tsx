import Link from "next/link";
import { redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { workspaceAccess } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { formatMoney, toneForBalance } from "@/lib/money";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatGrid, StatTile } from "@/components/ui/stat-tile";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { InfoNote } from "@/components/ui/info-note";
import { Money } from "@/components/ui/money";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DeliveryDays, MarkForms, OwnersCapitalForm, TagForms, WhatIf } from "@/components/investors/pool-forms";
import { readPoolNow } from "@/lib/investors/pool-write";
import { checkSheet, poolScreen } from "@/lib/investors/screen";
import { CAUSE_LABEL, LINE_LABEL } from "@/lib/investors/labels";
import { bn } from "@/lib/investors/contract-kinds";

export default async function PoolPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "investors", "view", access.permissions)) redirect(`/${slug}/dashboard`);
  const canManage = can(access.role, "investors", "full", access.permissions);
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: access.workspaceId }, select: { investorsEnabled: true } });
  if (!ws.investorsEnabled) redirect(`/${slug}/investors`);
  const now = await readPoolNow(access.workspaceId);
  const [s, sheet] = await Promise.all([poolScreen(now), checkSheet(now)]);
  const whole = s.capital.owners + s.capital.investors;
  const short = s.risk.need > s.risk.cash;
  const heavy = s.people.filter((p) => p.shareBps > 5000);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<HandCoins />} color="indigo" title="পুল ও হিসাব"
        action={<Link href={`/${slug}/investors`} className="text-sm underline">সব investor</Link>}
      />
      <StatGrid>
        <StatTile label="ব্যবসায় মোট মূলধন" value={whole} sub={s.running ? `পুল চালু ${bn(s.startDay!)} থেকে` : "পুল এখনো চালু হয়নি"} />
        <StatTile label="মালিকদের মূলধন" value={s.capital.owners} tone={toneForBalance(s.capital.owners)} sub={s.running ? <>না-তোলা লাভ <Money value={s.ownersUndrawn} /></> : undefined} />
        <StatTile label="Investor-দের মূলধন" value={s.capital.investors} sub={s.held > 0 ? <>আরও আমানত <Money value={s.held} /></> : undefined} />
        <StatTile
          label="সবাই আজ সব চাইলে লাগবে" value={s.risk.need} tone={short ? "negative" : "neutral"}
          sub={<>দেওয়ার মতো নগদ আছে <Money value={s.risk.cash} /></>}
        />
      </StatGrid>

      {s.running && short && (
        <InfoNote tone="warn" title={`সবাই আজ সব টাকা চাইলে ${formatMoney(s.risk.need - s.risk.cash)} কম পড়বে`}>
          বাকি টাকা মাল ও পাওনায় আছে। বড় খরচ বা টাকা তোলার আগে এটা মাথায় রাখুন।
        </InfoNote>
      )}
      {heavy.map((p) => (
        <InfoNote key={p.contractId} tone="warn" title={`${p.name}-এর টাকা ব্যবসার ${bn((p.shareBps / 100).toFixed(2))}%`}>
          একজনের টাকা অর্ধেকের বেশি। তিনি বের হতে চাইলে ব্যবসায় বড় টান পড়বে।
        </InfoNote>
      ))}

      <Card>
        <CardHeader><CardTitle className="text-base">নিলে কী হবে</CardTitle></CardHeader>
        <CardContent><WhatIf ownersCapital={s.capital.owners} others={s.others} /></CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">নতুন টাকা খাটানো বা হিসাব বন্ধের আগে</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          {s.problems.length === 0 ? (
            <p className="text-sm">কোনো বাধা নেই। স্টক ও নগদ হাতে মিলিয়ে নিলেই হবে।</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {s.problems.map((p) => (
                <li key={p.key} className="rounded-lg border border-destructive/40 p-3">
                  {p.message}
                  {p.items && p.items.length > 0 && (
                    <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                      {p.items.slice(0, 20).map((x, i) => <li key={i}>{x}</li>)}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canManage && s.untagged.length > 0 && <TagForms slug={slug} entries={s.untagged} fixable={s.fixable} />}
          {canManage && s.needsDate.length > 0 && <DeliveryDays slug={slug} orders={s.needsDate} today={dhakaToday()} />}
          {(s.marks?.big ?? []).map((x) => (
            <InfoNote key={x.name} tone="warn" title={`"${x.name}": ${formatMoney(x.amount)} একবারেই খরচ ধরা হচ্ছে`}>
              বহুদিন চলবে এমন জিনিস হলে খরচটা কয়েক মাসে ভাগ করুন, না হলে এখনকার investor-রা পুরোটা বহন করবেন। Internal Purchases থেকে মাস লিখে দিন।
            </InfoNote>
          ))}
          {s.courierLate.length > 0 && (
            <InfoNote tone="warn" title={`${bn(s.courierLate.length)}টি পার্সেলের টাকা কুরিয়ার অনেক দিন আটকে রেখেছে`}>
              {s.courierLate.map((o) => o.label).join(" · ")}
            </InfoNote>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">আজকের মূল্যায়ন</CardTitle></CardHeader>
          <CardContent>
            <FigureList>
              {s.lines.filter((l) => l.amount !== 0).map((l) => (
                <FigureRow key={l.key} label={LINE_LABEL[l.key] ?? l.key} value={l.amount} exact signed />
              ))}
              <FigureRow total label={s.running ? "সবার মূলধন" : "মালিকদের মূলধন"} value={s.total} exact />
            </FigureList>
          </CardContent>
        </Card>
        {s.reconcile && (
          <Card>
            <CardHeader><CardTitle className="text-base">দুই দিক থেকে মিল</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <FigureList>
                <FigureRow label="খাতা অনুযায়ী থাকার কথা" value={s.reconcile.ledger} exact />
                {s.reconcile.causes.map((c) => (
                  <FigureRow key={c.key} sub label={CAUSE_LABEL[c.key] ?? c.key} value={c.amount} exact signed />
                ))}
                <FigureRow label="গুনে আসলে আছে" value={s.reconcile.actual} exact />
                <FigureRow total label="কারণ না জানা ফারাক" value={s.reconcile.unexplained} exact tone={s.reconcile.matches ? "neutral" : "negative"} />
              </FigureList>
              <p className="text-sm text-muted-foreground">
                {s.reconcile.matches ? "মিলেছে।" : "মেলেনি। কারণ না পাওয়া পর্যন্ত হিসাব বন্ধ বা টাকা দেওয়া যাবে না।"}
              </p>
            </CardContent>
          </Card>
        )}
      </div>

      {s.running && (
        <Card>
          <CardHeader><CardTitle className="text-base">কার কত অংশ</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>কে</TableHead><TableHead className="text-right">মূলধন</TableHead>
                  <TableHead className="text-right">অংশ</TableHead><TableHead className="text-right">লাভের ভাগ</TableHead>
                  <TableHead className="text-right">না-তোলা লাভ</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.people.map((p) => (
                  <TableRow key={p.contractId}>
                    <TableCell>
                      <Link href={`/${slug}/investors/${p.investorId}`} className="font-medium underline decoration-dotted underline-offset-4">{p.name}</Link>
                      <span className="block text-xs text-muted-foreground">{p.number}</span>
                    </TableCell>
                    <TableCell className="text-right"><Money value={p.capital} exact /></TableCell>
                    <TableCell className="text-right">{bn((p.shareBps / 100).toFixed(2))}%</TableCell>
                    <TableCell className="text-right">{p.rate.of === "TOTAL" ? "মোটের" : "নিজের অংশের"} {bn(p.rate.bps / 100)}%</TableCell>
                    <TableCell className="text-right"><Money value={p.undrawn} exact /></TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-medium">মালিকরা</TableCell>
                  <TableCell className="text-right"><Money value={s.capital.owners} exact /></TableCell>
                  <TableCell className="text-right">{whole > 0 ? bn(((s.capital.owners / whole) * 100).toFixed(2)) : "০"}%</TableCell>
                  <TableCell className="text-right">বাকি {bn(((10000 - s.claimBps) / 100).toFixed(2))}%</TableCell>
                  <TableCell className="text-right"><Money value={s.ownersUndrawn} exact /></TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {s.periods.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">অনুপাত-পর্ব</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>কবে থেকে কবে</TableHead><TableHead>কেন</TableHead>
                  <TableHead className="text-right">মালিকদের অংশ</TableHead><TableHead className="text-right">শেষ হওয়া অর্ডার ধরে লাভ-লস</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.periods.map((p) => (
                  <TableRow key={p.seq}>
                    <TableCell>{p.to && p.to < p.from ? "একই দিনে আবার বদলেছে" : `${bn(p.from)} – ${p.to ? bn(p.to) : "চলছে"}`}</TableCell>
                    <TableCell>{p.reason}</TableCell>
                    <TableCell className="text-right">{bn((p.ownersBps / 100).toFixed(2))}%</TableCell>
                    <TableCell className="text-right">
                      <Money value={p.profit} exact signed tone={toneForBalance(p.profit)} />
                      {p.running > 0 && <span className="block text-xs text-muted-foreground">{bn(p.running)}টি অর্ডার এখনো চলছে</span>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {canManage && s.marks && (s.marks.rows.length > 0 || s.marks.marked.length > 0) && (
        <Card>
          <CardHeader><CardTitle className="text-base">মালিক বা আত্মীয়ের কাছ থেকে কেনা, আর মালিকের নিজের খরচ</CardTitle></CardHeader>
          <CardContent><MarkForms slug={slug} marks={s.marks} /></CardContent>
        </Card>
      )}

      {canManage && s.running && (
        <Card>
          <CardHeader><CardTitle className="text-base">মালিকদের মূলধন বদলানো</CardTitle></CardHeader>
          <CardContent><OwnersCapitalForm slug={slug} sheet={sheet} partners={s.partners} undrawn={s.ownersUndrawn} /></CardContent>
        </Card>
      )}
    </div>
  );
}
