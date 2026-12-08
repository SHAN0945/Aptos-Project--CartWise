/** All amounts are integer minor units (cents). No floats ever hold money. */

/** percent (integer 1..100) of an amount, rounded half up. */
export function percentOf(amount: number, percent: number): number {
  return Math.floor((amount * percent + 50) / 100);
}

/**
 * Split `total` across `weights` so the parts sum to exactly `total`.
 * Largest-remainder method; equal remainders go to the later index ("ties to the last line").
 * Example: spread(1000, [1000, 1000, 1000]) -> [333, 333, 334].
 */
export function spread(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  if (n === 0) {
    if (total !== 0) throw new Error("cannot spread a non-zero amount over nothing");
    return [];
  }
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) {
    const out = new Array<number>(n).fill(0);
    out[n - 1] = total;
    return out;
  }
  const parts = new Array<number>(n);
  const rems = new Array<number>(n);
  let given = 0;
  for (let i = 0; i < n; i++) {
    const exact = total * weights[i];
    let q = Math.floor(exact / sum);
    // Guard against floating-point division landing one off for large values.
    while (q * sum > exact) q--;
    while ((q + 1) * sum <= exact) q++;
    parts[i] = q;
    rems[i] = exact - q * sum;
    given += q;
  }
  const order = parts.map((_, i) => i).sort((a, b) => rems[b] - rems[a] || b - a);
  for (let k = 0; k < total - given; k++) parts[order[k]] += 1;
  return parts;
}
