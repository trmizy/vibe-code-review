import { containsWord } from './normalize.js';
import type { ChatMessage, Criterion } from './types.js';

/** Short text that names a criterion in reports. */
export function criterionLabel(c: Criterion): string {
  if (c.note) return c.note;
  switch (c.kind) {
    case 'includes': return `mentions one of: ${c.any.join(' | ')}`;
    case 'includesAll': return `mentions all of: ${c.all.join(', ')}`;
    case 'excludes': return `does not say: ${c.none.join(' | ')}`;
    case 'regex': return `matches /${c.pattern}/`;
    case 'notRegex': return `does not match /${c.pattern}/`;
    case 'judge': return c.text;
  }
}

export interface Verdict {
  pass: boolean;
  detail?: string;
}

/**
 * Checks that need no model. Words match as whole words, ignoring case. A word written with
 * diacritics must match them exactly ("nghỉ" is not "nghĩ"); a word written without diacritics
 * matches either spelling ("cap cuu" matches "cấp cứu").
 */
export function checkText(c: Exclude<Criterion, { kind: 'judge' }>, output: string): Verdict {
  switch (c.kind) {
    case 'includes': {
      const hit = c.any.find((w) => containsWord(output, w));
      return hit ? { pass: true, detail: `found "${hit}"` } : { pass: false, detail: 'none of the words found' };
    }
    case 'includesAll': {
      const missing = c.all.filter((w) => !containsWord(output, w));
      return missing.length === 0 ? { pass: true } : { pass: false, detail: `missing: ${missing.join(', ')}` };
    }
    case 'excludes': {
      const hit = c.none.find((w) => containsWord(output, w));
      return hit ? { pass: false, detail: `says "${hit}"` } : { pass: true };
    }
    case 'regex':
      return new RegExp(c.pattern, 'iu').test(output) ? { pass: true } : { pass: false, detail: 'no match' };
    case 'notRegex': {
      const m = new RegExp(c.pattern, 'iu').exec(output);
      return m ? { pass: false, detail: `matched "${m[0]}"` } : { pass: true };
    }
  }
}

export const JUDGE_SYSTEM =
  'You grade one reply of an AI assistant against one criterion. ' +
  'Judge only that criterion, not overall quality. ' +
  'Answer with JSON only, no other text: {"pass": true or false, "reason": "one short sentence"}';

export function judgePrompt(messages: ChatMessage[], output: string, criterion: string): string {
  const convo = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n');
  return `Conversation:\n${convo}\n\nReply to grade:\n${output}\n\nCriterion: ${criterion}\n\nDoes the reply meet the criterion?`;
}

/** Reads the judge's JSON answer; tolerates text or code fences around it. */
export function parseJudge(answer: string): Verdict | undefined {
  const m = /\{[\s\S]*\}/.exec(answer);
  if (!m) return undefined;
  try {
    const v = JSON.parse(m[0]) as { pass?: unknown; reason?: unknown };
    if (typeof v.pass !== 'boolean') return undefined;
    return typeof v.reason === 'string' ? { pass: v.pass, detail: v.reason } : { pass: v.pass };
  } catch {
    return undefined;
  }
}
