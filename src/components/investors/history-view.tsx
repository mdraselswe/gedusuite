"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { History } from "lucide-react";
import { Input } from "@/components/ui/input";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Money } from "@/components/ui/money";
import { toneForBalance } from "@/lib/money";
import { HISTORY_EVENTS, sliceHistory, type HistoryEvent, type HistoryRow } from "@/lib/investors/history";
import { bn } from "@/lib/investors/contract-kinds";

const ONLY: Record<string, HistoryEvent[]> = {
  all: [],
  profit: ["PROFIT", "REFILL"],
  loss: ["LOSS"],
  money: ["CAPITAL_IN", "PROFIT_PAID", "PROFIT_ADVANCE", "CAPITAL_RETURN", "EXIT_PAID", "HELD_IN", "HELD_RETURNED", "PROFIT_REINVESTED"],
};

/** Everything that happened, filtered. What is owed before and after stays true. */
export function HistoryView({ slug, investorId, rows, contracts }: {
  slug: string; investorId: string; rows: HistoryRow[]; contracts: { id: string; number: string }[];
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [contract, setContract] = useState("");
  const [only, setOnly] = useState("all");
  const cut = useMemo(
    () => sliceHistory(rows, { from: from || undefined, to: to || undefined, contractIds: contract ? [contract] : [], events: ONLY[only] }),
    [rows, from, to, contract, only],
  );
  const number = new Map(contracts.map((c) => [c.id, c.number]));
  const pick = "h-9 rounded-lg border border-input bg-background px-2.5 text-sm";
  const query = new URLSearchParams(Object.entries({ from, to, contract, only }).filter(([, v]) => v && v !== "all")).toString();

  const columns: Column<HistoryRow>[] = [
    { key: "day", header: "তারিখ", cell: (r) => bn(r.day) },
    {
      key: "event", header: "ঘটনা", cardTitle: true, wrap: true,
      cell: (r) => (
        <span>
          {r.settlementId ? (
            <Link href={`/${slug}/investors/${investorId}/settlements/${r.settlementId}`} className="font-medium underline decoration-dotted underline-offset-4">
              {HISTORY_EVENTS[r.event]}
            </Link>
          ) : (
            <span className="font-medium">{HISTORY_EVENTS[r.event]}</span>
          )}
          {r.note && <span className="block text-xs text-muted-foreground">{r.note}</span>}
        </span>
      ),
    },
    { key: "contract", header: "চুক্তি", cell: (r) => <span className="text-xs text-muted-foreground">{number.get(r.contractId)}</span> },
    { key: "amount", header: "অঙ্ক", align: "right", cell: (r) => r.amount === null ? "" : <Money value={r.amount} signed exact tone={toneForBalance(r.amount)} /> },
    { key: "owed", header: "তাঁর পাওনা", align: "right", cell: (r) => <Money value={r.owed} exact /> },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input type="date" aria-label="কবে থেকে" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input type="date" aria-label="কবে পর্যন্ত" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} />
        <select aria-label="চুক্তি" className={pick} value={contract} onChange={(e) => setContract(e.target.value)}>
          <option value="">সব চুক্তি</option>
          {contracts.map((c) => <option key={c.id} value={c.id}>{c.number}</option>)}
        </select>
        <select aria-label="ঘটনা" className={pick} value={only} onChange={(e) => setOnly(e.target.value)}>
          <option value="all">সব ঘটনা</option>
          <option value="profit">শুধু লাভ</option>
          <option value="loss">শুধু লস</option>
          <option value="money">শুধু টাকা দেওয়া-নেওয়া</option>
        </select>
        <span className="ml-auto flex gap-3 text-sm">
          <Link className="underline" href={`/${slug}/investors/${investorId}/history?${query}`}>PDF</Link>
          <a className="underline" href={`/${slug}/investors/${investorId}/history/csv?${query}`}>CSV</a>
        </span>
      </div>
      <p className="text-sm text-muted-foreground">শুরুর জের: <Money value={cut.opening} exact /></p>
      <DataTable
        columns={columns} rows={cut.rows} rowKey={(r) => r.key}
        empty={{ icon: History, title: "এই সময়ে কোনো ঘটনা নেই" }}
      />
      <p className="text-sm font-medium">শেষের জের: <Money value={cut.closing} exact /></p>
    </div>
  );
}
