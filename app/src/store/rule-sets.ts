import type pg from "pg";
import { compileRuleSet, type Rule } from "../engine/rules.js";
import { ApiError, LOCK_PUBLISH, tx, type Db } from "./db.js";

/**
 * Immutable, numbered rule-set versions; the highest is live. Publishing inserts one row, which is
 * atomic, so every replica sees either the old version or the new one, never a mix.
 */
export class RuleSets {
  private readonly cache = new Map<number, Rule[]>();

  constructor(private readonly pool: pg.Pool) {}

  /** Validate, then store as the next version. Throws ZodError on invalid rules. */
  async publish(rules: unknown): Promise<{ version: number; publishedAt: string }> {
    compileRuleSet(0, rules); // validate before taking the lock
    return tx(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1, 0)", [LOCK_PUBLISH]);
      const { rows } = await c.query<{ version: number; published_at: Date }>(
        `INSERT INTO rule_sets (version, rules)
         SELECT COALESCE(MAX(version), 0) + 1, $1::jsonb FROM rule_sets
         RETURNING version, published_at`,
        [JSON.stringify(rules)],
      );
      return { version: rows[0].version, publishedAt: rows[0].published_at.toISOString() };
    });
  }

  async current(db: Db = this.pool): Promise<number> {
    const { rows } = await db.query<{ v: number | null }>("SELECT MAX(version) AS v FROM rule_sets");
    if (rows[0].v === null) throw new ApiError(503, "no_rule_set_published");
    return rows[0].v;
  }

  /** A version as published, with its timestamp; the live one when `version` is omitted. */
  async get(version?: number): Promise<{ version: number; rules: unknown; publishedAt: string }> {
    const v = version ?? (await this.current());
    const { rows } = await this.pool.query<{ rules: unknown; published_at: Date }>(
      "SELECT rules, published_at FROM rule_sets WHERE version = $1",
      [v],
    );
    if (rows.length === 0) throw new ApiError(404, "rule_set_not_found");
    return { version: v, rules: rows[0].rules, publishedAt: rows[0].published_at.toISOString() };
  }

  /** A version's rules, for pricing. Versions are immutable, so each is cached forever. */
  async rules(version: number, db: Db = this.pool): Promise<Rule[]> {
    const hit = this.cache.get(version);
    if (hit) return hit;
    const { rows } = await db.query<{ rules: Rule[] }>("SELECT rules FROM rule_sets WHERE version = $1", [version]);
    if (rows.length === 0) throw new ApiError(404, "rule_set_not_found");
    this.cache.set(version, rows[0].rules);
    return rows[0].rules;
  }
}
