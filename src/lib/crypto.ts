import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
} from "crypto";

// AES-256-GCM at-rest encryption for stored OAuth tokens. The key is derived
// from BACKUP_ENCRYPTION_KEY (fall back to NEXTAUTH_SECRET) via SHA-256.
const keyFrom = (secret: string) => createHash("sha256").update(secret).digest();

/**
 * The secrets a stored value may have been locked with, the current one first.
 * A server that began without BACKUP_ENCRYPTION_KEY locked everything with the
 * login secret, and that must still open once the key is set. Only for
 * reading: new values are always locked with the first.
 */
export function readingSecrets(): string[] {
  const all = [process.env.BACKUP_ENCRYPTION_KEY, process.env.NEXTAUTH_SECRET];
  return [...new Set(all.filter((s): s is string => !!s))];
}

let warnedFallback = false;
function key(): Buffer {
  const secret = process.env.BACKUP_ENCRYPTION_KEY || process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("BACKUP_ENCRYPTION_KEY or NEXTAUTH_SECRET must be set");
  if (!process.env.BACKUP_ENCRYPTION_KEY && process.env.NODE_ENV === "production" && !warnedFallback) {
    // Tied to the session secret: rotating one silently breaks the other.
    warnedFallback = true;
    console.warn(
      "[crypto] BACKUP_ENCRYPTION_KEY is not set - stored credentials are encrypted with NEXTAUTH_SECRET. " +
        "Set a separate BACKUP_ENCRYPTION_KEY (and keep the old value until credentials are re-saved).",
    );
  }
  return keyFrom(secret);
}

/** Encrypt a string → "iv:tag:ciphertext" (all base64). */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

function open(payload: string, k: Buffer): string | null {
  try {
    const [ivB64, tagB64, dataB64] = payload.split(":");
    if (!ivB64 || !tagB64 || !dataB64) return null;
    const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64")),
      decipher.final(),
    ]);
    return dec.toString("utf8");
  } catch {
    return null;
  }
}

/** Decrypt a value produced by encrypt(). Returns null if malformed/invalid. */
export function decrypt(payload: string): string | null {
  for (const secret of readingSecrets()) {
    const value = open(payload, keyFrom(secret));
    if (value !== null) return value;
  }
  return null;
}
