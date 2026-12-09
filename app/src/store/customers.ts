import type { PricingContext } from "../engine/types.js";
import type { Db } from "./db.js";

/**
 * The customer facts pricing needs, read before pricing starts so the engine never touches the
 * database: visit number this calendar month (UTC; a visit is a completed order) and the limited
 * rules the customer holds a live claim on.
 */
export async function customerContext(db: Db, customerId: string | null): Promise<PricingContext> {
  if (!customerId) return {};
  const [visits, claims] = await Promise.all([
    db.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM orders WHERE customer_id = $1 AND created_at >= date_trunc('month', now(), 'UTC')",
      [customerId],
    ),
    db.query<{ rule_id: string }>(
      "SELECT DISTINCT rule_id FROM claims WHERE customer_id = $1 AND expires_at > now() ORDER BY rule_id",
      [customerId],
    ),
  ]);
  return { customerId, visitNumber: visits.rows[0].n + 1, claimedRuleIds: claims.rows.map((r) => r.rule_id) };
}

/** Whether two contexts would price the same: same visit number and same claimed rules. */
export function sameContext(a: PricingContext, b: PricingContext): boolean {
  return (
    a.visitNumber === b.visitNumber &&
    (a.claimedRuleIds ?? []).join("\u0000") === (b.claimedRuleIds ?? []).join("\u0000")
  );
}
