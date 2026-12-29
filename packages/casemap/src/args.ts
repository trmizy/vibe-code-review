/**
 * Matching a tool call's arguments against what a rule expects (`calledWith`, `notCalledWith`).
 *
 * - Only the keys the rule writes are compared; extra arguments are fine.
 * - Objects nest. An expected array matches when each of its items matches some item of the actual array.
 * - Scalars are equal when their text is equal (`5` matches `"5"`); text is compared exactly.
 * - `{$regex: "..."}` matches text by pattern (ignoring case); `{$exists: false}` needs the key absent,
 *   `{$exists: true}` only present.
 */

const OPERATORS = new Set(['$regex', '$exists']);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOperator = (v: unknown): v is Record<string, unknown> => isObject(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));

/** Checks a rule's expected arguments; returns problems (empty when fine). */
export function validateArgs(expected: unknown, path = ''): string[] {
  if (isOperator(expected)) {
    const problems: string[] = [];
    for (const [k, v] of Object.entries(expected)) {
      if (!OPERATORS.has(k)) problems.push(`${path || 'arguments'}: unknown operator "${k}" (use $regex or $exists)`);
      else if (k === '$regex') {
        if (typeof v !== 'string' || !v) problems.push(`${path}: $regex needs a pattern`);
        else {
          try {
            new RegExp(v, 'iu');
          } catch (e) {
            problems.push(`${path}: bad regular expression: ${(e as Error).message}`);
          }
        }
      } else if (typeof v !== 'boolean') problems.push(`${path}: $exists needs true or false`);
    }
    return problems;
  }
  if (isObject(expected)) return Object.entries(expected).flatMap(([k, v]) => validateArgs(v, path ? `${path}.${k}` : k));
  if (Array.isArray(expected)) return expected.flatMap((v, i) => validateArgs(v, `${path}[${i}]`));
  return [];
}

/** Why `actual` does not match `expected`, or undefined when it does. */
export function argsMismatch(expected: unknown, actual: unknown, path = ''): string | undefined {
  const at = path || 'arguments';
  if (isOperator(expected)) {
    if ('$exists' in expected && expected['$exists'] === false) return actual === undefined ? undefined : `${at}: should be absent, got ${show(actual)}`;
    if (actual === undefined) return `${at}: missing`;
    const pattern = expected['$regex'];
    if (typeof pattern === 'string') {
      const text = typeof actual === 'string' ? actual : JSON.stringify(actual);
      if (!new RegExp(pattern, 'iu').test(text)) return `${at}: ${show(actual)} does not match /${pattern}/`;
    }
    return undefined;
  }
  if (isObject(expected)) {
    if (!isObject(actual)) return actual === undefined ? `${at}: missing` : `${at}: expected an object, got ${show(actual)}`;
    for (const [k, v] of Object.entries(expected)) {
      const why = argsMismatch(v, actual[k], path ? `${path}.${k}` : k);
      if (why) return why;
    }
    return undefined;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return actual === undefined ? `${at}: missing` : `${at}: expected a list, got ${show(actual)}`;
    for (const item of expected) {
      if (!actual.some((a) => argsMismatch(item, a) === undefined)) return `${at}: no item matches ${show(item)}`;
    }
    return undefined;
  }
  if (actual === undefined) return `${at}: missing`;
  if (expected === null) return actual === null ? undefined : `${at}: expected null, got ${show(actual)}`;
  if (isObject(actual) || Array.isArray(actual) || actual === null) return `${at}: expected ${show(expected)}, got ${show(actual)}`;
  return String(expected) === String(actual) ? undefined : `${at}: expected ${show(expected)}, got ${show(actual)}`;
}

/** A tool call's input as arguments: the JSON object it holds, or undefined when it holds none. */
export function readArgs(input: string | undefined): Record<string, unknown> | undefined {
  if (input === undefined) return undefined;
  try {
    const v = JSON.parse(input) as unknown;
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Short text for labels: lang=vi, limit=5, query~/đau/. */
export function formatArgs(args: Record<string, unknown>, prefix = ''): string {
  return Object.entries(args)
    .map(([k, v]) => {
      const key = prefix + k;
      if (isOperator(v)) {
        if (v['$exists'] === false) return `no ${key}`;
        if (typeof v['$regex'] === 'string') return `${key}~/${v['$regex']}/`;
        return `${key} set`;
      }
      if (isObject(v)) return formatArgs(v, `${key}.`);
      return `${key}=${typeof v === 'string' ? v : JSON.stringify(v)}`;
    })
    .join(', ');
}

function show(v: unknown): string {
  const t = typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}
