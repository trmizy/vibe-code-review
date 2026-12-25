import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { caseId, coverage, effectiveRubric, loadTree } from '../src/tree.js';
import { normalize } from '../src/normalize.js';
import { EXAMPLE, tempDir } from './helpers.js';

describe('normalize', () => {
  it('drops case, Vietnamese diacritics and extra spaces', () => {
    expect(normalize('Đau  NGỰC quá')).toBe('dau nguc qua');
    expect(normalize('cấp cứu')).toBe(normalize('Cap Cuu'));
  });
});

describe('loadTree', () => {
  it('reads the example tree with full ids, dims and cases', () => {
    const { tree, errors } = loadTree(join(EXAMPLE, 'cases'));
    expect(errors).toEqual([]);
    expect(tree.byId.get('dau/chan/sau-tap-chan')?.dims).toEqual({ boi_canh: 'sau_tap' });
    expect(tree.byId.get('dau/nguc/nghi')?.parentId).toBe('dau/nguc');
    expect(tree.cases).toHaveLength(8);
  });

  it('gives children the criteria of every ancestor, root first', () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const c = tree.cases.find((x) => x.nodeId === 'dau/nguc/nghi');
    if (!c) throw new Error('no case');
    const kinds = effectiveRubric(tree, c).map((r) => r.kind);
    expect(kinds).toEqual(['excludes', 'includes']);
  });

  it('keeps case ids stable when cases are reordered, and changes them when the text changes', () => {
    const a = caseId('n', [{ role: 'user', content: 'đau ngực' }]);
    expect(caseId('n', [{ role: 'user', content: 'đau ngực' }])).toBe(a);
    expect(caseId('n', [{ role: 'user', content: 'đau chân' }])).not.toBe(a);
    const dir = tempDir({ 'a.yaml': 'id: n\ncases: [x, y]\n' });
    const dir2 = tempDir({ 'a.yaml': 'id: n\ncases: [y, x]\n' });
    const ids = (d: string): string[] => loadTree(d).tree.cases.map((c) => c.id).sort();
    expect(ids(dir)).toEqual(ids(dir2));
  });

  it('reports empty and thin leaves', () => {
    const { tree } = loadTree(join(EXAMPLE, 'cases'));
    const cov = coverage(tree, 3);
    expect(cov.empty).toEqual(['dau/nguc/sau-tap-nguc', 'dau/bung']);
    expect(cov.thin.map((t) => t.id)).toEqual(['dau/nguc/kem-kho-tho', 'dau/chan/mot-ben-sung']);
  });

  it('accepts multi-turn cases and explicit ids', () => {
    const dir = tempDir({
      'a.yaml': `id: n
cases:
  - id: hoi-lai
    messages:
      - { role: user, content: tôi đau }
      - { role: assistant, content: đau ở đâu? }
      - { role: user, content: ở ngực }
`,
    });
    const { tree, errors } = loadTree(dir);
    expect(errors).toEqual([]);
    expect(tree.cases[0]?.id).toBe('n#hoi-lai');
    expect(tree.cases[0]?.messages).toHaveLength(3);
  });

  it('explains mistakes instead of ignoring them', () => {
    const dir = tempDir({
      'a.yaml': `id: n
case: [oops]
rubric:
  - includes: []
  - regex: "("
  - includes: a
    excludes: b
children:
  - title: no id
  - id: n2
    cases:
      - messages: [{ role: assistant, content: hi }]
`,
      'b.yaml': 'id: n\n',
      'c.yaml': 'id: [bad\n',
    });
    const { errors } = loadTree(dir);
    const text = errors.join('\n');
    expect(text).toContain('unknown key "case"');
    expect(text).toContain('"includes" needs a word');
    expect(text).toContain('bad regular expression');
    expect(text).toContain('exactly one of');
    expect(text).toContain('node "id" must be');
    expect(text).toContain('last message must come from the user');
    expect(text).toContain('node id "n" is used twice');
    expect(text).toMatch(/^c\.yaml: /m);
  });
});
