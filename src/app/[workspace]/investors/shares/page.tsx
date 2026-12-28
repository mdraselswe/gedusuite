import Link from "next/link";
import { redirect } from "next/navigation";
import { HandCoins } from "lucide-react";
import { prisma } from "@/lib/prisma";
import { toneForBalance } from "@/lib/money";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Money } from "@/components/ui/money";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { StatGrid, StatTile } from "@/components/ui/stat-tile";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Fold } from "@/components/investors/bits";
import { DraftCard, DraftForm, HolderForm, Offers, OpenSharesForm } from "@/components/investors/share-forms";
import { bn } from "@/lib/investors/contract-kinds";
import { PRIOR_LABEL, SHARE_EVENT_LABEL } from "@/lib/investors/labels";
import { ownersDistributable } from "@/lib/investors/owner-view";
import { investorPage } from "@/lib/investors/page-access";
import { readPoolNow } from "@/lib/investors/pool-write";
import { checkSheet } from "@/lib/investors/screen";
import { shareScreen } from "@/lib/investors/share-screen";

const count = (n: number) => bn(n.toLocaleString("en-IN"));
const percent = (n: number) => `${bn(n.toFixed(2))}%`;

export default async function SharesPage({ params, searchParams }: {
  params: Promise<{ workspace: string }>; searchParams: Promise<{ day?: string }>;
}) {
  const { workspace: slug } = await params;
  const { access } = await investorPage(slug);
  const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: access.workspaceId }, select: { sharesEnabled: true } });
  if (!ws.sharesEnabled) redirect(`/${slug}/investors`);
  const canManage = access.role === "OWNER";
  const [s, now] = await Promise.all([shareScreen(access.workspaceId, (await searchParams).day), readPoolNow(access.workspaceId)]);
  const [sheet, owners] = await Promise.all([checkSheet(now), ownersDistributable(access.workspaceId, now.view)]);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<HandCoins />} color="indigo" title="কোম্পানির share"
        action={<Link href={`/${slug}/investors`} className="text-sm underline">সব investor</Link>}
      />
      {!s.open && (canManage ? <OpenSharesForm slug={slug} people={s.opening} /> : <p className="text-sm text-muted-foreground">এখনো share বসানো হয়নি।</p>)}
      {s.open && (
        <>
          <StatGrid>
            <StatTile label="মোট share" value={count(s.total)} />
            <StatTile label="মালিক" value={bn(s.people.filter((p) => p.shares > 0).length)} />
            <StatTile label="মালিকদের না-তোলা লাভ" value={s.prior} tone={toneForBalance(s.prior)} sub={<>চলমান অর্ডারসহ। এখন বণ্টন করা যাবে <Money value={Math.max(0, owners.distributable)} />, ট্রেজারির পাতা থেকে</>} />
          </StatGrid>
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
              <CardTitle className="text-base">কার কত</CardTitle>
              <form className="flex items-center gap-2 text-sm">
                <label htmlFor="day">এই দিনে মালিকানা</label>
                <Input id="day" name="day" type="date" defaultValue={s.day} className="w-auto" />
                <Button type="submit" size="sm" variant="outline">দেখুন</Button>
              </form>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>মালিক</TableHead>
                    <TableHead className="text-right">{bn(s.day)} তারিখে</TableHead>
                    <TableHead className="text-right">সব ঘটনা মিলিয়ে</TableHead>
                    <TableHead className="text-right">মোট লাভের ভাগ</TableHead>
                    <TableHead className="text-right">পাওয়া বা মেটানো</TableHead>
                    <TableHead className="text-right">জের</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {s.people.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell>
                        <Link href={`/${slug}/investors/shares/${p.id}`} className="font-medium underline decoration-dotted underline-offset-4">{p.name}</Link>
                        {p.shares === 0 && <span className="ml-1 text-xs text-muted-foreground">সাবেক</span>}
                        {p.investorId && <Link href={`/${slug}/investors/${p.investorId}`} className="ml-1 text-xs text-muted-foreground underline">investor</Link>}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{count(p.onDay)} · {percent(p.onDayPercent)}</TableCell>
                      <TableCell className="text-right tabular-nums">{count(p.shares)} · {percent(p.percent)}</TableCell>
                      <TableCell className="text-right"><Money value={p.earned} exact signed /></TableCell>
                      <TableCell className="text-right"><Money value={p.paid} exact signed /></TableCell>
                      <TableCell className="text-right"><Money value={p.left} exact signed tone={toneForBalance(p.left)} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="mt-3 text-xs text-muted-foreground">নতুন মালিকানা ধরা হয় ঘটনার পরের দিন থেকে। সিস্টেম শুধু হিসাব রাখে, আইনি মালিকানা হয় দলিলে।</p>
            </CardContent>
          </Card>

          {s.drafts.map((d) => canManage && <DraftCard key={d.id} slug={slug} d={d} sheet={sheet} poolOpen={!!now.view} />)}
          {canManage && <Fold title="+ share দেওয়া, বেচা বা ফেরত কেনা"><DraftForm slug={slug} s={s} /></Fold>}
          <Offers slug={slug} s={s} canManage={canManage} />

          <Card>
            <CardHeader><CardTitle className="text-base">মালিকানার খাতা</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-sm">
              {s.events.map((e) => (
                <div key={e.id} className="border-b pb-3 last:border-0 last:pb-0">
                  <p className="font-medium">{bn(e.day ?? "")} · {SHARE_EVENT_LABEL[e.kind]} · {[e.from, e.to].filter(Boolean).join(" → ")} · {count(e.shares)}টি</p>
                  <p className="text-muted-foreground">
                    {e.amount > 0 && <>টাকা <Money value={e.amount} exact /> · </>}
                    {e.companyValue !== null && <>কোম্পানির মূল্য <Money value={e.companyValue} exact /> · </>}
                    {e.docNumber && <>দলিল {e.docNumber} ({bn(e.docDay ?? "")}) · </>}
                    {e.prior && <>আগের লাভ: {PRIOR_LABEL[e.prior as "PAID"]}{e.settled !== 0 && <> (<Money value={e.settled} exact signed />)</>} · </>}
                    {e.reason}
                  </p>
                </div>
              ))}
            </CardContent>
          </Card>
          {canManage && (
            <Fold title="মালিকদের নাম ও ফোন">
              <div className="space-y-4">{s.people.map((p) => <HolderForm key={p.id} slug={slug} p={p} partners={s.freePartners} />)}</div>
            </Fold>
          )}
        </>
      )}
    </div>
  );
}
