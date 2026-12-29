import { describe, expect, it } from 'vitest';
import { checkTrace, criterionLabel, parseTrace } from '../src/criteria.js';
import { parseRubric } from '../src/tree.js';
import type { TraceCriterion, TraceStep } from '../src/types.js';

const rule = (raw: unknown): TraceCriterion => {
  const errors: string[] = [];
  const [c] = parseRubric([raw], 'test', errors);
  if (errors.length || !c) throw new Error(errors.join('; '));
  return c as TraceCriterion;
};
const steps = (...names: string[]): TraceStep[] => names.map((name) => ({ name }));

describe('maxCalls and maxSteps', () => {
  it('parse from case files, with clear errors', () => {
    expect(rule({ maxCalls: { search: 3, book: 0 } })).toEqual({ kind: 'maxCalls', limits: [{ name: 'search', max: 3 }, { name: 'book', max: 0 }] });
    expect(rule({ maxSteps: 20, note: 'no loops' })).toEqual({ kind: 'maxSteps', max: 20, note: 'no loops' });
    const errors: string[] = [];
    parseRubric([{ maxCalls: 3 }, { maxCalls: { search: -1 } }, { maxCalls: { search: 1.5 } }, { maxSteps: 0 }, { maxSteps: 500 }, { maxSteps: 5, step: 'x' }], 'f.yaml', errors);
    expect(errors).toHaveLength(6);
    expect(errors[0]).toMatch(/"maxCalls" needs step names with a limit each/);
    expect(errors[1]).toMatch(/got search: -1/);
    expect(errors[2]).toMatch(/got search: 1\.5/);
    expect(errors[3]).toMatch(/"maxSteps" needs a whole number from 1 to 200/);
    expect(errors[4]).toMatch(/from 1 to 200/);
    expect(errors[5]).toMatch(/"step" does not go with "maxSteps"/);
  });

  it('count runs of each step, ignoring case', () => {
    const trace = steps('triage', 'getUserFitnessContext', 'getuserfitnesscontext', 'GetUserFitnessContext', 'getUserFitnessContext', 'responder');
    expect(checkTrace(rule({ maxCalls: { getUserFitnessContext: 1 } }), trace)).toEqual({ pass: false, detail: 'getUserFitnessContext ran 4 times (at most 1)' });
    expect(checkTrace(rule({ maxCalls: { getUserFitnessContext: 4, responder: 1 } }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ maxCalls: { book: 0, responder: 0 } }), trace)).toEqual({ pass: false, detail: 'responder ran once (at most 0)' });
    expect(checkTrace(rule({ maxSteps: 6 }), trace)).toEqual({ pass: true });
    expect(checkTrace(rule({ maxSteps: 5 }), trace)).toEqual({ pass: false, detail: 'took 6 steps (at most 5)' });
    expect(checkTrace(rule({ maxSteps: 5 }), undefined).pass).toBe(false);
  });

  it('say "or more" when the trace was cut at 200 steps', () => {
    const trace = parseTrace(Array.from({ length: 250 }, () => ({ name: 'retry' })));
    expect(trace).toHaveLength(200);
    expect(checkTrace(rule({ maxSteps: 50 }), trace).detail).toBe('took 200 or more steps (at most 50)');
    expect(checkTrace(rule({ maxCalls: { retry: 3 } }), trace).detail).toBe('retry ran 200 times or more (at most 3)');
  });

  it('have readable labels', () => {
    expect(criterionLabel(rule({ maxCalls: { search: 3, book: 1 } }))).toBe('runs search at most 3 times; runs book at most once');
    expect(criterionLabel(rule({ maxSteps: 1 }))).toBe('at most 1 step');
    expect(criterionLabel(rule({ maxSteps: 20 }))).toBe('at most 20 steps');
  });
});
