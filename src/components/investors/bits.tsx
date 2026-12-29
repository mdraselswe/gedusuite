"use client";

import * as React from "react";
import { toast } from "sonner";
import { usePathname } from "next/navigation";
import { broadcastRefresh } from "@/lib/live-refresh";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FormError, type FieldError } from "@/components/ui/field";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { cn } from "@/lib/utils";
import { CONTRACT_KIND_INFO, type KindBadge } from "@/lib/investors/contract-kinds";
import { askEarmark } from "@/components/investors/ask-earmark";
import type { InvestorResult } from "@/lib/investors/gate";

/** The badges somebody wears. Always the name as well as the colour. */
export function KindBadges({ badges }: { badges: KindBadge[] }) {
  if (badges.length === 0) return <span className="text-xs text-muted-foreground">চুক্তি নেই</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {badges.map((b) => (
        <span
          key={b.kind}
          title={CONTRACT_KIND_INFO[b.kind].hint}
          className={cn(
            "inline-flex h-5 items-center rounded-full border px-2 text-xs font-medium whitespace-nowrap",
            b.ended
              ? cn("bg-transparent", CONTRACT_KIND_INFO[b.kind].line)
              : cn("border-transparent", CONTRACT_KIND_INFO[b.kind].solid),
          )}
        >
          {b.text}
        </span>
      ))}
    </span>
  );
}

const ErrorContext = React.createContext<FieldError>(null);

/**
 * A form around one server action.
 *
 * It carries a key made when the form was drawn, so pressing the button twice
 * sends the same request twice and the server can see that it did.
 */
export function ActionForm({
  action, submit, children, confirm, done, className, variant,
}: {
  action: (form: FormData) => Promise<InvestorResult>;
  submit: string;
  children?: React.ReactNode;
  confirm?: string;
  done?: string | ((r: InvestorResult & { ok: true }) => void);
  className?: string;
  variant?: "default" | "outline" | "destructive";
}) {
  const workspace = usePathname().split("/")[1] ?? "";
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<FieldError>(null);
  const [key, setKey] = React.useState(newKey);
  const [, lookAgain] = React.useReducer((n: number) => n + 1, 0);
  const ref = React.useRef<HTMLFormElement>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    form.set("requestKey", key);
    if (confirm && !(await confirmDialog({ title: submit, description: confirm }))) return;
    setBusy(true);
    try {
      const r = await askEarmark(form, action);
      if (!r) return;
      if (!r.ok) {
        setError(r);
        toast.error(r.error);
        return;
      }
      setError(null);
      setKey(newKey());
      ref.current?.reset();
      if (typeof done === "function") done(r);
      else toast.success(r.message ?? done ?? "সেভ হয়েছে");
      // The action sends this tab its new page; only the other tabs are told.
      broadcastRefresh(workspace);
      // React can miss that the page has arrived and wait for it for good, with
      // the old list still on the screen. Any update makes it look again.
      for (const ms of [100, 500, 1500, 4000, 10000]) setTimeout(lookAgain, ms);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ErrorContext.Provider value={error}>
      <form ref={ref} onSubmit={onSubmit} className={cn("space-y-3", className)}>
        {children}
        <FormError error={error} />
        <Button type="submit" size="sm" variant={variant} disabled={busy}>
          {busy ? "হচ্ছে…" : submit}
        </Button>
      </form>
    </ErrorContext.Provider>
  );
}

function newKey() {
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

type BoxProps = { name: string; label: React.ReactNode; hint?: React.ReactNode; required?: boolean };

export function TextBox({
  name, label, hint, required, ...props
}: BoxProps & Omit<React.ComponentProps<typeof Input>, "name">) {
  const error = React.useContext(ErrorContext);
  return (
    <Field name={name} label={label} hint={hint} error={error} required={required}>
      <Input name={name} required={required} {...props} />
    </Field>
  );
}

export function NumberBox(props: BoxProps & Omit<React.ComponentProps<typeof Input>, "name">) {
  return <TextBox type="number" inputMode="decimal" step="0.01" min="0" {...props} />;
}

export function LongBox({
  name, label, hint, required, ...props
}: BoxProps & Omit<React.ComponentProps<typeof Textarea>, "name">) {
  const error = React.useContext(ErrorContext);
  return (
    <Field name={name} label={label} hint={hint} error={error} required={required}>
      <Textarea name={name} required={required} rows={2} {...props} />
    </Field>
  );
}

/** The browser's own dropdown, dressed as an Input: it submits with the form. */
export function PickBox({
  name, label, hint, required, options, ...props
}: BoxProps & { options: { value: string; label: string; disabled?: boolean }[] } & Omit<React.ComponentProps<"select">, "name">) {
  const error = React.useContext(ErrorContext);
  return (
    <Field name={name} label={label} hint={hint} error={error} required={required}>
      <select
        name={name}
        required={required}
        className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        {...props}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function TickBox({ name, label, ...props }: { name: string; label: React.ReactNode } & Omit<React.ComponentProps<"input">, "name">) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" name={name} value="1" className="mt-0.5 size-4 accent-primary" {...props} />
      <span>{label}</span>
    </label>
  );
}

/** A form that stays folded until somebody wants it. */
export function Fold({ title, children, open }: { title: React.ReactNode; children: React.ReactNode; open?: boolean }) {
  return (
    <details open={open} className="rounded-lg border">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium select-none">{title}</summary>
      <div className="border-t p-3">{children}</div>
    </details>
  );
}
