/**
 * How likely a change in pass rate is to be the model varying rather than a real change.
 *
 * Fisher's exact test, one-sided: given the attempts of both runs together, the chance that the
 * newer run gets this few passes (or this many, for "fixed") by luck alone. Small means "unlikely
 * to be chance". With 3 attempts per run, 3/3 -> 0/3 gives 0.05; 3/3 -> 1/3 gives 0.2.
 */

/** Below or at this, a change is called unlikely to be chance. */
export const CHANCE_LEVEL = 0.05;

const logFactorials: number[] = [0];

function logFactorial(n: number): number {
  for (let i = logFactorials.length; i <= n; i++) logFactorials[i] = (logFactorials[i - 1] as number) + Math.log(i);
  return logFactorials[n] as number;
}

function logChoose(n: number, k: number): number {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * Chance that the second run gets at most (`worse`) or at least (`better`) `passesAfter` passes in
 * `attemptsAfter` attempts, if both runs had the same pass rate. 1 when there is nothing to compare.
 */
export function chanceOf(direction: 'worse' | 'better', passesBefore: number, attemptsBefore: number, passesAfter: number, attemptsAfter: number): number {
  if (attemptsBefore <= 0 || attemptsAfter <= 0) return 1;
  const total = attemptsBefore + attemptsAfter;
  const passes = passesBefore + passesAfter;
  const lo = Math.max(0, passes - attemptsBefore);
  const hi = Math.min(passes, attemptsAfter);
  const denominator = logChoose(total, attemptsAfter);
  let p = 0;
  const [from, to] = direction === 'worse' ? [lo, passesAfter] : [passesAfter, hi];
  for (let x = from; x <= to; x++) p += Math.exp(logChoose(passes, x) + logChoose(total - passes, attemptsAfter - x) - denominator);
  return Math.min(1, p);
}

/** "5%", "20%", "0.4%", "<0.1%": enough digits to read, no false precision. */
export function formatChance(p: number): string {
  if (p < 0.001) return '<0.1%';
  return `${Number((p * 100).toPrecision(p < 0.01 ? 1 : 2))}%`;
}

/** True when a chance this small is below the level (with room for rounding). */
export function unlikelyChance(p: number): boolean {
  return p <= CHANCE_LEVEL + 1e-9;
}
