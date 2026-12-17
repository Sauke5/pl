import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import db from "../../database";
import { platformUserIdentityTable } from "../../database/schema";
import { lockDirectory } from "../projects/transaction";
import { resolveDoskaIdentity } from "../http-identity";
import type { PlatformDirectoryClient } from "./client";
import { identitySchema, type DirectoryIdentity } from "./dto";

/** Only freshness may change at the same revision; rights changes arrive through the feed. */
export async function confirmIdentityFreshness(
  subject: string,
  identity: DirectoryIdentity,
) {
  identitySchema.parse(identity);
  if (identity.sub !== subject || identity.state !== "active") return false;
  return db.transaction(async (tx) => {
    await lockDirectory(tx);
    const [row] = await tx
      .select()
      .from(platformUserIdentityTable)
      .where(eq(platformUserIdentityTable.subject, subject))
      .for("update");
    const now = Date.now();
    if (
      Date.parse(identity.observed_at) > now ||
      Date.parse(identity.valid_until) <= now
    )
      return false;
    // null means the requested revision is absent. Other mismatches are final.
    if (!row || row.revision < identity.identity_revision) return null;
    if (
      row.sourceAbsent ||
      !row.active ||
      row.revision !== identity.identity_revision ||
      row.primaryDepartmentId !== identity.primary_department_id ||
      !isDeepStrictEqual(
        [...row.headDepartmentIds].sort(),
        [...identity.head_department_ids].sort(),
      ) ||
      Date.parse(identity.observed_at) < row.observedAt.getTime()
    )
      return false;
    if (Date.parse(identity.observed_at) > row.observedAt.getTime()) {
      await tx
        .update(platformUserIdentityTable)
        .set({
          observedAt: new Date(identity.observed_at),
          validUntil: new Date(identity.valid_until),
        })
        .where(eq(platformUserIdentityTable.subject, subject));
    } else if (Date.parse(identity.valid_until) !== row.validUntil.getTime())
      return false;
    return true;
  });
}

export function createIdentityRefresher(
  source: Pick<PlatformDirectoryClient, "identity">,
  catchUp: () => Promise<boolean>,
  confirm = confirmIdentityFreshness,
  resolve = resolveDoskaIdentity,
) {
  const pending = new Map<string, ReturnType<typeof resolveDoskaIdentity>>();
  return (subject: string) => {
    const existing = pending.get(subject);
    if (existing) return existing;
    if (pending.size >= 32) return Promise.resolve(null);
    const request = (async () => {
      try {
        const check = async () =>
          confirm(subject, await source.identity(subject));
        let current = await check();
        // The feed owns provisioning. Re-read PL after publication in case
        // the account changed or was revoked while waiting for the worker.
        if (current === null && (await catchUp())) current = await check();
        if (current !== true) return null;
        return await resolve(subject);
      } catch {
        return null;
      } finally {
        pending.delete(subject);
      }
    })();
    pending.set(subject, request);
    return request;
  };
}
