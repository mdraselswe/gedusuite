import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decrypt, encrypt } from "@/lib/crypto";
import { openSnapshot, sealSnapshot } from "@/lib/offsite-backup";

/**
 * A server that began without BACKUP_ENCRYPTION_KEY has stored everything
 * under the login secret. Setting the key must not lock those away.
 */
describe("giving the server an encryption key of its own", () => {
  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_SECRET", "unit-login-secret");
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("still opens what was stored before the key was set", () => {
    const stored = encrypt("courier-api-key");
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "unit-own-key");
    expect(decrypt(stored)).toBe("courier-api-key");
  });

  it("still opens an off-site backup made before the key was set", () => {
    const blob = sealSnapshot('{"orders":[]}');
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "unit-own-key");
    expect(openSnapshot(blob)).toBe('{"orders":[]}');
  });

  it("locks new values with the new key, not the login secret", () => {
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "unit-own-key");
    const stored = encrypt("national-id");
    const blob = sealSnapshot("{}");

    vi.stubEnv("NEXTAUTH_SECRET", "a-rotated-login-secret");
    expect(decrypt(stored)).toBe("national-id");
    expect(openSnapshot(blob)).toBe("{}");

    vi.stubEnv("NEXTAUTH_SECRET", "unit-login-secret");
    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "");
    expect(decrypt(stored)).toBeNull();
    expect(() => openSnapshot(blob)).toThrow();
  });

  it("refuses a value neither secret locked, or one that was altered", () => {
    vi.stubEnv("NEXTAUTH_SECRET", "someone-elses-secret");
    const foreign = encrypt("x");
    vi.stubEnv("NEXTAUTH_SECRET", "unit-login-secret");
    const [iv, tag, data] = encrypt("value").split(":");
    const altered = Buffer.from(data, "base64");
    altered[0] ^= 0xff;

    vi.stubEnv("BACKUP_ENCRYPTION_KEY", "unit-own-key");
    expect(decrypt(foreign)).toBeNull();
    expect(decrypt(`${iv}:${tag}:${altered.toString("base64")}`)).toBeNull();
    expect(decrypt("not-a-stored-value")).toBeNull();
  });
});
