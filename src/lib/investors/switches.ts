/** Which parts of the investor system may be turned on or off, and when (ভাগ ১–৪). */

export const SWITCHES = [
  "investorsEnabled",
  "sharesEnabled",
  "debtsEnabled",
  "batchEnabled",
] as const;
export type Switch = (typeof SWITCHES)[number];

export type SwitchState = {
  on: Record<Switch, boolean>;
  /** Live contracts, debts or shareholdings behind each switch. */
  live: Record<Switch, number>;
};

/**
 * Why a switch can't be moved, or null when it can.
 *
 * Turning one off also takes down the guards that keep an investor's money from
 * being handed out as profit, so nothing live may be left behind it.
 */
export function switchProblem(which: Switch, on: boolean, s: SwitchState): string | null {
  if (on) {
    return which !== "investorsEnabled" && !s.on.investorsEnabled
      ? "আগে Investor অংশটি চালু করুন"
      : null;
  }
  const behind = which === "investorsEnabled" ? SWITCHES : [which];
  if (behind.some((k) => s.live[k] > 0)) {
    return "চালু চুক্তি, দেনা, share বা আমানত থাকা অবস্থায় এটা বন্ধ করা যায় না";
  }
  if (which === "investorsEnabled" && SWITCHES.some((k) => k !== which && s.on[k])) {
    return "আগে বাকি অংশগুলো বন্ধ করুন";
  }
  return null;
}
