/**
 * Is a session cookie older than the account's "valid after" marker?
 *
 * `authAt` is when the person signed in, in seconds; `validAfter` is when the
 * password was last reset. A second of slack covers it being floored to whole
 * seconds. Not the JWT's own iat: that is stamped afresh every time the cookie
 * is refreshed, so a stolen one could outlive the reset by asking again.
 *
 * A cookie without a sign-in time is from before they were recorded. After a
 * reset it cannot show it is newer, so it is refused; without one it carries on.
 */
export function sessionIsVoid(
  authAt: number | undefined,
  validAfter: Date | null | undefined,
): boolean {
  if (!validAfter) return false;
  if (authAt === undefined) return true;
  return authAt * 1000 < validAfter.getTime() - 1000;
}
