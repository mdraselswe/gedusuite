"use client";

import { bn } from "@/lib/investors/contract-kinds";
import { TAG_LABEL } from "@/lib/investors/labels";
import { formatMoney } from "@/lib/money";
import type { FixableEntry } from "@/lib/investors/pool-guards";

/** Which wrong entry this one puts right: always one going the other way. */
export function FixesPick({ entries, type }: { entries: FixableEntry[]; type: string }) {
  const other = entries.filter((e) => e.type !== type);
  return (
    <div className="space-y-1">
      <select
        name="fixesId" required defaultValue="" aria-label="কোন ভুল এন্ট্রি"
        className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm"
      >
        <option value="" disabled>কোন ভুল এন্ট্রিটা ঠিক করছেন</option>
        {other.map((e) => (
          <option key={e.id} value={e.id}>
            {bn(e.day)} · {e.source} · {TAG_LABEL[e.kind]} · {formatMoney(e.left, { exact: true })}
          </option>
        ))}
      </select>
      <p className="text-xs text-muted-foreground">
        ভুল এন্ট্রিটা যেভাবে ধরা হয়েছিল, সংশোধনও সেভাবেই ধরা হবে। গুনে নগদ কম পেলে সেটা সংশোধন নয়: ব্যবসার বা মালিকের খরচ বাছুন।
      </p>
    </div>
  );
}
