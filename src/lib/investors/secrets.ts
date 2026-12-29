import { decrypt } from "@/lib/crypto";
import { PoolRefused } from "./pool-change";

/** Personal details kept encrypted: the ID number, the address, the father's name. */

/** A stored value, or that it is there and today's key can't open it. */
export function openSecret(enc: string | null): { value: string | null; lost: boolean } {
  if (!enc) return { value: null, lost: false };
  const value = decrypt(enc);
  return { value, lost: value === null };
}

/**
 * Without a key of its own, what is stored here would be locked with the
 * login secret, and changing that one day would lose it all without a word.
 */
export function assertOwnKey() {
  if (process.env.NODE_ENV === "production" && !process.env.BACKUP_ENCRYPTION_KEY) {
    throw new PoolRefused("ব্যক্তিগত তথ্য রাখার চাবি (BACKUP_ENCRYPTION_KEY) সার্ভারে বসানো নেই। এটা না বসিয়ে পরিচয়পত্র, ঠিকানা বা চুক্তিপত্র রাখা যাবে না।");
  }
}
