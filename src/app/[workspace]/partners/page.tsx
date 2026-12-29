import Link from "next/link";
import { redirect } from "next/navigation";
import { workspaceAccess } from "@/lib/authz";
import { round2 } from "@/lib/money";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { balancesWithInvestors, ownersCapital, ownersDistributable } from "@/lib/investors/owner-view";
import { ownerShares } from "@/lib/investors/owner-shares";
import { EarmarkNotice } from "@/components/investors/earmark-notice";
import { unlinkedPartnerFundingCount } from "@/lib/partner-credit";
import { sharesAreNormalized } from "@/lib/profit-share";
import { serverT } from "@/lib/session";
import { PartnerManager } from "@/components/partners/partner-manager";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StatGrid, StatTile } from "@/components/ui/stat-tile";
import { FigureList, FigureRow } from "@/components/ui/figure-list";
import { InfoNote } from "@/components/ui/info-note";
import { Money } from "@/components/ui/money";
import { toneForBalance } from "@/lib/money";
import { Handshake, PiggyBank, Receipt, Wallet } from "lucide-react";

export default async function PartnersPage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace: slug } = await params;
  const access = await workspaceAccess(slug);
  if (!access) redirect("/");
  if (!can(access.role, "partners", "view", access.permissions)) {
    redirect(`/${slug}/dashboard`);
  }
  const workspaceId = access.workspaceId;
  const canManage = can(access.role, "partners", "full", access.permissions);
  const canReconcile = can(access.role, "partners", "edit", access.permissions);

  const [partners, { partners: balances }, owners, members, capital, unreconciled] = await Promise.all([
    prisma.partner.findMany({
      where: { workspaceId },
      include: { user: { select: { name: true, email: true } } },
      orderBy: { createdAt: "asc" },
    }),
    balancesWithInvestors(workspaceId),
    ownersDistributable(workspaceId),
    prisma.membership.findMany({
      where: { workspaceId },
      include: { user: { select: { id: true, name: true, email: true } } },
    }),
    ownersCapital(workspaceId),
    canReconcile ? unlinkedPartnerFundingCount(workspaceId) : Promise.resolve(0),
  ]);

  const { profit } = owners;

  // Full transparency model (owner's decision): every partner sees every
  // partner's record. Managing (add/edit/delete) is still gated by canManage.
  //
  // Shares come from ownerShares — the same function a distribution pays out
  // with — against profit AFTER the ads and internal purchases are covered.
  // Both of those used to be missing here, so this table promised each partner
  // a cut of money the business had already spent.
  const { cuts, shares: byShares } = await ownerShares(workspaceId, {
    kind: "EARNED", amount: round2(profit.netProfit + owners.waived + owners.found - owners.investorShare),
  });
  const cutById = new Map(cuts.map((c) => [c.partnerId, c]));
  const elsewhere = cuts.filter((c) => !c.partnerId);

  const rows = partners.map((p) => {
    const b = balances.get(p.id);
    const cut = cutById.get(p.id);
    return {
      id: p.id,
      name: p.user.name ?? p.user.email,
      profitSharePercent: Number(p.profitSharePercent),
      effectiveSharePercent: cut?.effectivePercent ?? 0,
      invested: b?.invested ?? 0,
      withdrawn: b?.withdrawn ?? 0,
      capitalWithdrawn: b?.capitalWithdrawn ?? 0,
      customerProductSpend: b?.customerProductSpend ?? 0,
      internalPurchaseSpend: b?.internalPurchaseSpend ?? 0,
      boostSpend: b?.boostSpend ?? 0,
      miscExpense: b?.miscExpense ?? 0,
      expenses: b?.expenses ?? 0,
      depositedToTreasury: b?.depositedToTreasury ?? 0,
      treasuryCapitalSpend: b?.treasuryCapitalSpend ?? 0,
      netCapital: b?.netCapital ?? 0,
      remaining: b?.remaining ?? 0,
      profitShareAmount: cut?.amount ?? 0,
    };
  });
  const sharesNormalized = sharesAreNormalized(rows.map((r) => ({ percent: r.profitSharePercent })));

  // Members who aren't partners yet (for the add form).
  const partnerUserIds = new Set(partners.map((p) => p.userId));
  const memberOptions = members
    .filter((m) => !partnerUserIds.has(m.userId))
    .map((m) => ({ userId: m.userId, label: m.user.name ?? m.user.email }));

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<Handshake />}
        color="cyan"
        count={partners.length}
        title={(await serverT())("partners")}
        action={
          <span className="text-sm text-muted-foreground">
            Left to distribute:{" "}
            <Money
              value={owners.distributable}
              tone={toneForBalance(owners.distributable)}
              className="font-semibold"
            />
          </span>
        }
      />

      {/* The derivation, not just the answer: a partner asking why their share
          moved should be able to read the reason off this card rather than
          take the total on trust. */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">How distributable profit is worked out</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <FigureList>
            <FigureRow
              label="Order profit (returns and cancellations applied)"
              value={profit.tradingProfit}
            />
            {profit.adSpend !== 0 && (
              <FigureRow label="Ad spend" value={-profit.adSpend} tone="muted" />
            )}
            {profit.internalPurchaseSpend !== 0 && (
              <FigureRow
                label="Internal purchases"
                value={-profit.internalPurchaseSpend}
                tone="muted"
              />
            )}
            {profit.miscExpense !== 0 && (
              <FigureRow
                label="Other partner expenses"
                value={-profit.miscExpense}
                tone="muted"
              />
            )}
            {profit.stockLoss !== 0 && (
              <FigureRow label="Damaged / lost stock" value={-profit.stockLoss} tone="muted" />
            )}
            {owners.found !== 0 && (
              <FigureRow label="Lost stock found again" value={owners.found} tone="muted" />
            )}
            {owners.waived !== 0 && (
              <FigureRow label="Debt lenders let go of" value={owners.waived} tone="muted" />
            )}
            {owners.investorShare !== 0 && (
              <FigureRow label="Investors' part of the profit" value={-owners.investorShare} tone="muted" />
            )}
            {profit.distributed > 0 && (
              <FigureRow
                label="Already distributed to partners"
                value={-profit.distributed}
                tone="muted"
              />
            )}
            <FigureRow
              label="Left to distribute"
              value={owners.distributable}
              tone={toneForBalance(owners.distributable)}
              total
            />
            {profit.prepaidExpenses > 0 && (
              <FigureRow
                label="Paid for but not yet expensed"
                hint="spread costs with months left to run — already out of the account"
                value={profit.prepaidExpenses}
                tone="muted"
                sub
              />
            )}
          </FigureList>

          <InfoNote title="When a cost lands on this list">
            <p>
              Expenses come off in the period they were paid for, unless a purchase says
              how many months it covers. Stock bought to resell is separate again: that
              reaches profit as cost of goods sold when it sells, not when it&apos;s
              bought.
            </p>
          </InfoNote>
          {!sharesNormalized && (
            <InfoNote tone="warn" title="The profit shares don't add up to 100%">
              <p>
                Each partner is paid their percent of the total in use rather than of 100
                — the &quot;Effective %&quot; column below. A distribution splits the
                money exactly the same way, so what they read and what they&apos;re paid
                still agree.
              </p>
            </InfoNote>
          )}
        </CardContent>
      </Card>

      <EarmarkNotice workspaceId={workspaceId} always />

      {/* Purchases made before the credit was derived from the purchase — until
          they're resolved, these partners' "invested" totals may be missing
          money they actually put in. Disappears once the list is empty. */}
      {unreconciled > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <p className="font-semibold text-amber-800 dark:text-amber-300">
            {unreconciled} partner-funded {unreconciled === 1 ? "purchase has" : "purchases have"}{" "}
            no investment credit linked
          </p>
          <p className="mt-1 text-muted-foreground">
            Those purchases count as spending but the money the partner put in to make them
            isn&apos;t counted, so &quot;Remaining&quot; reads lower than it is.{" "}
            <Link
              href={`/${slug}/partners/reconcile`}
              className="font-medium text-foreground underline"
            >
              Reconcile them
            </Link>
            .
          </p>
        </div>
      )}

      {/* The two figures somebody actually came for, then the breakdown that
          explains them. This used to be eight identical tiles in a six-column
          grid — every category at the same weight as the answer, and the
          answer last. */}
      <StatGrid className="lg:grid-cols-3">
        <StatTile
          label="Capital in the business"
          value={capital.netInvested}
          icon={<Wallet />}
          color="indigo"
          sub={
            capital.totalCapitalWithdrawn > 0 ? (
              <>
                <Money value={capital.totalInvested} /> put in,{" "}
                <Money value={capital.totalCapitalWithdrawn} /> taken back
              </>
            ) : (
              "what the partners have put in"
            )
          }
        />
        <StatTile
          label="What the business holds"
          value={capital.businessHoldings}
          tone={toneForBalance(capital.businessHoldings)}
          icon={<PiggyBank />}
          color="emerald"
          sub={
            <>
              <Money value={capital.treasuryBalance} /> in the treasury
              {capital.inventoryValue > 0 && (
                <>
                  {" "}
                  · <Money value={capital.inventoryValue} /> as stock (
                  {capital.inventoryUnits} pcs)
                </>
              )}
              {/* Named separately from the shelf: it is stock the shop owns
                  and cannot sell yet, and a week of cancellations would
                  otherwise look like value that came and went. */}
              {capital.inventoryInTransitValue > 0 && (
                <>
                  {" "}
                  · <Money value={capital.inventoryInTransitValue} /> coming back (
                  {capital.inventoryInTransitUnits} pcs)
                </>
              )}
              {capital.supplierDue > 0 && (
                <>
                  {" "}
                  · less <Money value={capital.supplierDue} /> owed
                </>
              )}
              {capital.loans > 0 && <> · less <Money value={capital.loans} /> borrowed</>}
            </>
          }
        />
        {capital.supplierDue > 0 ? (
          <StatTile
            label="Owed to suppliers"
            value={capital.supplierDue}
            tone="negative"
            icon={<Receipt />}
            color="amber"
            sub="bought on credit, not paid for yet"
          />
        ) : (
          <StatTile
            label="Spent so far"
            value={capital.totalExpenses}
            icon={<Receipt />}
            color="orange"
            sub="every recorded purchase, however it was funded"
          />
        )}
      </StatGrid>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Where the money went</CardTitle>
          </CardHeader>
          <CardContent>
            {/* Sub-rows sit under the number they break down, instead of the
                prose paragraph that used to carry the same three facts. */}
            <FigureList>
              <FigureRow label="Customer products" value={capital.customerProductSpend} />
              <FigureRow label="Internal purchases" value={capital.internalPurchaseSpend} />
              <FigureRow label="Boosting (ads)" value={capital.boostSpend} />
              <FigureRow label="Other (rent, food…)" value={capital.miscExpense} />
              <FigureRow label="Total spent" value={capital.totalExpenses} total />
              {capital.treasuryFundedSpend > 0 && (
                <FigureRow
                  label="paid from the treasury"
                  value={capital.treasuryFundedSpend}
                  tone="muted"
                  sub
                />
              )}
              {/* Gated on the split existing, not on there still being partner
                  money in the pot — a deposit the treasury has already spent
                  leaves that at zero, and the row explaining where the rest of
                  the spending came from used to vanish with it. */}
              {capital.treasuryFundedSpend > 0 && capital.salesFundedSpend > 0 && (
                <FigureRow
                  label="…of that, the shop's own takings"
                  hint="the rest of it spent partner money the treasury was holding"
                  value={capital.salesFundedSpend}
                  tone="muted"
                  sub
                />
              )}
              {capital.investorSpend > 0 && (
                <FigureRow label="…of that, investors' money" value={capital.investorSpend} tone="muted" sub />
              )}
              {capital.supplierDue > 0 && (
                <FigureRow
                  label="still owed to suppliers"
                  value={capital.supplierDue}
                  tone="muted"
                  sub
                />
              )}
              <FigureRow
                label="came out of partner capital"
                value={capital.capitalSpend}
                tone="muted"
                sub
              />
            </FigureList>
          </CardContent>
        </Card>

        <div className="space-y-3">
          {capital.salesFundedSpend > 0 && (
            <InfoNote title="Not all of that spending used partner capital">
              <p>
                Sales takings are the business&apos;s own money, so spending them uses up
                nobody&apos;s capital. Of the <Money value={capital.totalExpenses} />{" "}
                spent, <Money value={capital.salesFundedSpend} /> came out of takings, and
                only the remaining <Money value={capital.capitalSpend} /> counts against
                what the partners have in.
              </p>
            </InfoNote>
          )}
          {(capital.partnerCashInTreasury > 0 || capital.treasuryCapitalSpend > 0) && (
            <InfoNote title="Some of the treasury is partner money">
              {capital.partnerCashInTreasury > 0 && (
                <p>
                  <Money value={capital.partnerCashInTreasury} /> of what the treasury
                  holds was deposited by partners rather than earned by the shop, and is
                  still there — spending it will spend their capital wherever the cash
                  happens to be sitting.
                </p>
              )}
              {capital.treasuryCapitalSpend > 0 && (
                <p>
                  Of the <Money value={capital.treasuryFundedSpend} /> the treasury has
                  spent, <Money value={capital.treasuryCapitalSpend} /> came out of partner
                  deposits and counts against their capital. Otherwise handing money over
                  and spending it yourself would give two different answers for the same
                  purchase.
                </p>
              )}
              <p>
                In the table below it&apos;s charged to each partner by what they had in
                the pot at the time of each purchase, not by profit share — and only
                purchases made after their money arrived. Profit is what the shares divide;
                capital is whatever each partner put in, and a partner who has deposited
                nothing pays none of it.
              </p>
            </InfoNote>
          )}
          <InfoNote title="What the headline figure counts, and what it doesn't">
            <p>
              Cash in the treasury plus stock at what it cost, less what&apos;s owed to
              suppliers. It answers what the business is holding — not how much of it is
              the partners&apos; capital and how much the shop earned, which is what
              everything else on this page is about.
            </p>
            <p>
              Money the couriers are still carrying and money customers still owe
              aren&apos;t in it. They&apos;re real and they&apos;re coming, but they
              aren&apos;t held yet — the dashboard is where they&apos;re tracked until
              they arrive.
            </p>
          </InfoNote>
          {capital.inventoryValue > 0 && (
            <InfoNote title="Stock bought is capital moved, not capital lost">
              <p>
                Buying <Money value={capital.inventoryValue} /> of stock drops the unspent
                capital figure by the same amount, but the goods are on the shelf and
                still belong to the business — which is why they count in the headline
                just as the cash does.
              </p>
              {capital.inventoryFromCorrections > 0 && (
                <p>
                  <Money value={capital.inventoryFromCorrections} /> of that stock was
                  added by a manual correction rather than a purchase — real if the count
                  was genuinely wrong, and worth checking if it wasn&apos;t, because no
                  money is recorded as having bought it.
                </p>
              )}
            </InfoNote>
          )}
          <InfoNote title="Why this doesn't match the per-partner table below">
            <p>
              These totals count every recorded purchase, tagged or not. The table below
              counts only the ones with a &quot;Paid by&quot; partner on them, so an
              untagged purchase appears here and against nobody there.
            </p>
          </InfoNote>
        </div>
      </div>

      {byShares && (
        <Card>
          <CardContent className="space-y-1 pt-6 text-sm">
            <p>
              মালিকানা এখন share-এ লেখা, তাই % হাতে বদলানো যায় না।{" "}
              <Link href={`/${slug}/investors/shares`} className="underline">কোম্পানির share</Link>
            </p>
            {elsewhere.map((c) => (
              <p key={c.id} className="text-muted-foreground">
                {c.name} (লগইন ছাড়া মালিক): {c.effectivePercent.toFixed(2)}% · লাভের ভাগ <Money value={c.amount} />
              </p>
            ))}
          </CardContent>
        </Card>
      )}
      <PartnerManager
        slug={slug}
        partners={rows}
        memberOptions={memberOptions}
        canManage={canManage}
      />
    </div>
  );
}
