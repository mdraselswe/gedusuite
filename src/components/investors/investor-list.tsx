"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { HandCoins } from "lucide-react";
import { saveInvestor, saveInvestorSettings, setInvestorSwitch } from "@/server/actions/investors";
import { ActionForm, Fold, KindBadges, NumberBox, TextBox } from "@/components/investors/bits";
import { InvestorBoxes } from "@/components/investors/contract-form";
import { DataTable, type Column } from "@/components/ui/data-table";
import { useFilterBar, type FilterDef } from "@/components/ui/filter-bar";
import { Money } from "@/components/ui/money";
import { toneForBalance } from "@/lib/money";
import { CONTRACT_KIND_INFO, bn } from "@/lib/investors/contract-kinds";
import { CONTRACT_KINDS } from "@/lib/investors/contract-rules";
import type { InvestorOverview } from "@/lib/investors/load";
import type { PoolSettings } from "@/lib/investors/pool-data";
import type { Switch } from "@/lib/investors/switches";
import { cn } from "@/lib/utils";

type Row = Omit<InvestorOverview, "history">;

export function InvestorList({ slug, rows, canManage }: { slug: string; rows: Row[]; canManage: boolean }) {
  const router = useRouter();
  const [kind, setKind] = useState<string | null>(null);
  const filters: FilterDef<Row>[] = [
    {
      key: "state", label: "অবস্থা", primary: true, kind: "select",
      options: [{ value: "live", label: "চালু" }, { value: "ended", label: "শেষ" }],
      match: (r, v) => r.live === (v === "live"),
    },
    {
      key: "result", label: "ফল", primary: true, kind: "select",
      options: [{ value: "profit", label: "লাভে" }, { value: "loss", label: "লসে" }],
      match: (r, v) => (v === "profit" ? r.net > 0 : r.net < 0),
    },
  ];
  const { rows: filtered, bar } = useFilterBar(rows, filters);
  const shown = filtered.filter((r) => !kind || r.badges.some((b) => b.kind === kind));
  const kinds = CONTRACT_KINDS.map((k) => {
    const people = rows.filter((r) => r.badges.some((b) => b.kind === k));
    return { k, people: people.length, money: people.reduce((s, r) => s + r.working, 0) };
  }).filter((x) => x.people > 0);

  const columns: Column<Row>[] = [
    {
      key: "name", header: "নাম", cardTitle: true, sortValue: (r) => r.name,
      cell: (r) => <Link href={`/${slug}/investors/${r.id}`} className="font-medium hover:underline">{r.name}</Link>,
    },
    { key: "badges", header: "ধরন", cell: (r) => <KindBadges badges={r.badges} /> },
    { key: "working", header: "খাটছে", align: "right", sortValue: (r) => r.working, cell: (r) => <Money value={r.working} /> },
    { key: "net", header: "মোট লাভ-লস", align: "right", sortValue: (r) => r.net, cell: (r) => <Money value={r.net} tone={toneForBalance(r.net)} /> },
    { key: "owed", header: "এখন পাওনা", align: "right", sortValue: (r) => r.owed, cell: (r) => <Money value={r.owed} /> },
    ...(rows.some((r) => r.debt > 0)
      ? [{ key: "debt", header: "দেনা বাকি", align: "right", sortValue: (r) => r.debt, cell: (r) => <Money value={r.debt} /> } satisfies Column<Row>]
      : []),
  ];

  return (
    <div className="space-y-4">
      {kinds.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {kinds.map(({ k, people, money }) => (
            <button
              key={k} type="button" title={CONTRACT_KIND_INFO[k].hint} aria-pressed={kind === k}
              onClick={() => setKind(kind === k ? null : k)}
              className={cn("rounded-xl border px-3 py-2 text-left text-sm", kind === k && "border-primary ring-2 ring-primary/30")}
            >
              <span className="flex items-center gap-1.5 font-medium">
                <span className={cn("size-2.5 rounded-full", CONTRACT_KIND_INFO[k].solid)} />
                {CONTRACT_KIND_INFO[k].label}
              </span>
              <span className="text-xs text-muted-foreground">{bn(people)} জন · <Money value={money} /></span>
            </button>
          ))}
        </div>
      )}
      {canManage && (
        <Fold title="+ নতুন investor" open={rows.length === 0}>
          <ActionForm
            action={(f) => saveInvestor(slug, null, f)} submit="যোগ করুন"
            done={(r) => router.push(`/${slug}/investors/${r.id}`)}
          >
            <InvestorBoxes />
          </ActionForm>
        </Fold>
      )}
      {bar}
      <DataTable
        columns={columns} rows={shown} rowKey={(r) => r.id}
        searchText={(r) => `${r.name} ${r.phone ?? ""}`} searchPlaceholder="নাম বা ফোন…"
        empty={{ icon: HandCoins, title: "কোনো investor নেই", description: "প্রথমজনকে যোগ করে চুক্তির খসড়া শুরু করুন।" }}
      />
    </div>
  );
}

const PARTS: { key: Switch; label: string; hint: string }[] = [
  { key: "investorsEnabled", label: "Investor", hint: "মুদারাবা পুল, চুক্তিপত্র, হিসাবের চক্র" },
  { key: "debtsEnabled", label: "দেনা", hint: "মুরাবাহায় বাকিতে মাল, আর সুদমুক্ত ধার" },
  { key: "batchEnabled", label: "চালান মুদারাবা", hint: "নির্দিষ্ট চালানে আলাদা টাকা, লাভ-লস শুধু সেই মালের" },
  { key: "sharesEnabled", label: "মুশারাকা ও কোম্পানির share", hint: "অংশীদারি চুক্তি, মালিকানা পূর্ণসংখ্যার share-এ, নতুন মালিক, বেচাকেনা" },
];

export function InvestorSettings({ slug, code, pool, on }: {
  slug: string; code: string | null; pool: PoolSettings; on: Partial<Record<Switch, boolean>>;
}) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Fold title="সেটিং" open={!code}>
        <ActionForm action={(f) => saveInvestorSettings(slug, f)} submit="সেভ করুন">
          <div className="grid gap-3 sm:grid-cols-2">
            <TextBox name="investorCode" label="ব্যবসার কোড" defaultValue={code ?? ""} placeholder="GS" hint="চুক্তি নম্বর হবে GS-INV-2026-001" required />
            <NumberBox name="badDebtDays" label="কত দিন পর অনাদায়ী ধরা হবে" step="1" min="15" max="365" defaultValue={pool.badDebtDays} required />
            <NumberBox name="ownerSalaryMonthly" label="কাজ করা মালিকের মাসিক বেতন" defaultValue={pool.ownerSalaryMonthly} hint="০ মানে বেতন ধরা হবে না" required />
            <NumberBox name="equipmentSpreadMin" label="কত টাকার যন্ত্রপাতি মাসে ভাগ হবে" defaultValue={pool.equipmentSpreadMin} required />
            <NumberBox name="equipmentSpreadMonths" label="কত মাসে ভাগ" step="1" min="6" max="60" defaultValue={pool.equipmentSpreadMonths} required />
          </div>
        </ActionForm>
      </Fold>
      <Fold title="কোন অংশ চালু" open={!on.investorsEnabled}>
        <div className="space-y-3">
          {PARTS.map((x) => (
            <div key={x.key} className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium">{x.label}</p>
                <p className="text-xs text-muted-foreground">{x.hint}</p>
              </div>
              <ActionForm
                action={() => setInvestorSwitch(slug, x.key, !on[x.key])}
                submit={on[x.key] ? "বন্ধ করুন" : "চালু করুন"} variant={on[x.key] ? "outline" : "default"}
              />
            </div>
          ))}
        </div>
      </Fold>
    </div>
  );
}
