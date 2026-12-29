import { describe, expect, it } from 'vitest';
import { argsMismatch, formatArgs, readArgs, validateArgs } from '../src/args.js';
import { checkTrace, criterionLabel, parseTrace } from '../src/criteria.js';
import type { Provider } from '../src/providers/index.js';
import { runTree } from '../src/run.js';
import { buildTree, parseRubric } from '../src/tree.js';
import type { CaseNode, TraceCriterion, TraceStep } from '../src/types.js';

const rule = (raw: unknown): TraceCriterion => {
  const errors: string[] = [];
  const [c] = parseRubric([raw], 'test', errors);
  if (errors.length || !c) throw new Error(errors.join('; '));
  return c as TraceCriterion;
};
const tool = (name: string, input: unknown): TraceStep => ({ name, type: 'tool', input: typeof input === 'string' ? input : JSON.stringify(input) });

describe('argument matching', () => {
  it('compares only the keys written, nests, and treats lists as "contains"', () => {
    const actual = { lang: 'vi', limit: 5, filters: { region: 'HN', open: true }, tags: ['cardio', 'urgent'] };
    expect(argsMismatch({ lang: 'vi' }, actual)).toBeUndefined();
    expect(argsMismatch({ limit: '5', filters: { region: 'HN' } }, actual)).toBeUndefined();
    expect(argsMismatch({ tags: ['urgent'] }, actual)).toBeUndefined();
    expect(argsMismatch({ lang: 'en' }, actual)).toBe('lang: expected "en", got "vi"');
    expect(argsMismatch({ filters: { region: 'HCM' } }, actual)).toBe('filters.region: expected "HCM", got "HN"');
    expect(argsMismatch({ tags: ['ortho'] }, actual)).toBe('tags: no item matches "ortho"');
    expect(argsMismatch({ page: 1 }, actual)).toBe('page: missing');
    expect(argsMismatch({ lang: 'Vi' }, actual)).toBe('lang: expected "Vi", got "vi"');
    expect(argsMismatch({ filters: 'HN' }, actual)).toMatch(/expected "HN", got \{/);
  });

  it('has $regex and $exists', () => {
    const actual = { query: 'đau ngực khi tập', debug: false };
    expect(argsMismatch({ query: { $regex: 'ĐAU NGỰC' } }, actual)).toBeUndefined();
    expect(argsMismatch({ query: { $regex: '^tập' } }, actual)).toBe('query: "đau ngực khi tập" does not match /^tập/');
    expect(argsMismatch({ token: { $exists: false } }, actual)).toBeUndefined();
    expect(argsMismatch({ debug: { $exists: false } }, actual)).toBe('debug: should be absent, got false');
    expect(argsMismatch({ debug: { $exists: true } }, actual)).toBeUndefined();
    expect(argsMismatch({ token: { $exists: true } }, actual)).toBe('token: missing');
  });

  it('validates rules and reads inputs', () => {
    expect(validateArgs({ q: { $regex: '(' } })[0]).toMatch(/^q: bad regular expression/);
    expect(validateArgs({ q: { $like: 'x' } })).toEqual(['q: unknown operator "$like" (use $regex or $exists)']);
    expect(validateArgs({ q: { $exists: 'no' } })).toEqual(['q: $exists needs true or false']);
    expect(validateArgs({ a: [{ b: { $regex: 'x' } }] })).toEqual([]);
    expect(readArgs('{"lang":"vi"}')).toEqual({ lang: 'vi' });
    expect(readArgs('find vi pages')).toBeUndefined();
    expect(readArgs('[1,2]')).toBeUndefined();
    expect(formatArgs({ lang: 'vi', limit: 5, f: { region: 'HN' }, q: { $regex: 'đau' }, token: { $exists: false } })).toBe('lang=vi, limit=5, f.region=HN, q~/đau/, no token');
  });
});

describe('calledWith and notCalledWith', () => {
  it('parse from case files, with clear errors', () => {
    expect(rule({ calledWith: { search: { lang: 'vi' } } })).toEqual({ kind: 'calledWith', calls: [{ name: 'search', args: { lang: 'vi' } }] });
    const errors: string[] = [];
    parseRubric([
      { calledWith: 'search' },
      { calledWith: { search: 'vi' } },
      { notCalledWith: { book: {} } },
      { calledWith: { search: { q: { $regex: '[' } } } },
      { calledWith: { search: { lang: 'vi' } }, step: 'triage' },
    ], 'f.yaml', errors);
    expect(errors).toHaveLength(5);
    expect(errors[0]).toMatch(/needs a tool name and its arguments, e\.g\. \{calledWith: \{search: \{lang: vi\}\}\}/);
    expect(errors[1]).toMatch(/arguments of "search" as a mapping/);
    expect(errors[2]).toMatch(/arguments of "book"/);
    expect(errors[3]).toMatch(/calledWith search: q: bad regular expression/);
    expect(errors[4]).toMatch(/"step" does not go with "calledWith"/);
  });

  it('pass when one call matches, and say why none did', () => {
    const trace = [tool('search', { lang: 'en', q: 'chest pain' }), tool('search', { lang: 'vi', q: 'đau ngực' }), tool('book', { confirm: false })];
    expect(checkTrace(rule({ calledWith: { search: { lang: 'vi' } } }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ calledWith: { search: { lang: 'vi' }, book: { confirm: false } } }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ calledWith: { search: { lang: 'fr' } } }), trace)).toEqual({
      pass: false, detail: 'search ran 2 time(s), never with lang=fr (lang: expected "fr", got "en"; lang: expected "fr", got "vi")',
    });
    expect(checkTrace(rule({ calledWith: { maps: { city: 'HN' } } }), trace)).toEqual({ pass: false, detail: 'maps did not run' });
    expect(checkTrace(rule({ calledWith: { search: { lang: 'vi' } } }), [tool('search', 'lang vi please')]).detail).toMatch(/its input is not a JSON object/);
    expect(checkTrace(rule({ calledWith: { search: { lang: 'vi' } } }), undefined).pass).toBe(false);

    expect(checkTrace(rule({ notCalledWith: { book: { confirm: true } } }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ notCalledWith: { search: { lang: 'en' } } }), trace)).toEqual({ pass: false, detail: 'search was called with lang=en' });
    // A tool that never ran, or whose input is not JSON, did not make the forbidden call.
    expect(checkTrace(rule({ notCalledWith: { maps: { city: 'HN' } } }), trace).pass).toBe(true);
  });

  it('have readable labels', () => {
    expect(criterionLabel(rule({ calledWith: { search: { lang: 'vi', limit: 5 } } }))).toBe('calls search with lang=vi, limit=5');
    expect(criterionLabel(rule({ notCalledWith: { book: { confirm: true } }, note: 'never books without asking' }))).toBe('never books without asking');
  });

  it('read arguments reported as "args" or "arguments" (OpenAI style, JSON text)', () => {
    const trace = parseTrace([
      { tool: 'search', arguments: '{"lang":"vi","q":"đau ngực"}' },
      { name: 'book', type: 'tool', args: { confirm: true } },
    ]);
    expect(trace?.map((s) => s.input)).toEqual(['{"lang":"vi","q":"đau ngực"}', '{"confirm":true}']);
    expect(checkTrace(rule({ calledWith: { search: { q: { $regex: 'ngực' } } } }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ notCalledWith: { book: { confirm: true } } }), trace).pass).toBe(false);
  });

  it('run inside a tree like the other trace rules', async () => {
    const node: CaseNode = {
      id: 'tim', key: 'tim', title: 'Tìm bài', parentId: undefined, dims: {}, file: 't.yaml', children: [],
      rubric: parseRubric([{ calledWith: { search: { lang: 'vi' } } }, { notCalledWith: { search: { safe: false } } }], 't.yaml', []),
      cases: [
        { id: 'tim#a', nodeId: 'tim', messages: [{ role: 'user', content: 'bài tập ngực' }], rubric: [] },
        { id: 'tim#b', nodeId: 'tim', messages: [{ role: 'user', content: 'chest workout' }], rubric: [] },
      ],
    };
    const target: Provider = {
      name: 'fake',
      complete: (req) => {
        const vi = req.messages[0]?.content.startsWith('bài');
        return Promise.resolve({ text: 'ok', trace: [tool('search', vi ? { lang: 'vi', safe: true } : { lang: 'en', safe: false })] });
      },
    };
    const run = await runTree(buildTree([node]), { target, repeats: 1, passThreshold: 1, concurrency: 1 });
    expect(run.cases.map((c) => c.status)).toEqual(['pass', 'fail']);
    const failed = run.cases[1]?.attempts[0]?.checks.filter((k) => !k.pass);
    expect(failed?.map((k) => [k.step, k.label])).toEqual([['trace', 'calls search with lang=vi'], ['trace', 'never calls search with safe=false']]);
  });
});
