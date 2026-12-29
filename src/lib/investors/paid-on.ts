import { dhakaDateField } from "@/lib/date-field";
import { dhakaDayKey, dhakaToday } from "@/lib/dhaka-time";

/** The day money changed hands: today or before, never one still to come. */
export const paidOnField = dhakaDateField.refine((d) => dhakaDayKey(d.at) <= dhakaToday(), "সামনের তারিখ দেওয়া যায় না");
