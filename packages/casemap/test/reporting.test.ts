import { describe, expect, it } from 'vitest';
import { crashPayload, feedbackPayload, feedbackTarget, reportTarget, scrub, sendReport, VERSION } from '../src/reporting.js';

describe('reportTarget', () => {
  it('is off unless CASEMAP_REPORT_URL is set, and CASEMAP_REPORT=off wins', () => {
    expect(reportTarget({})).toBeUndefined();
    expect(reportTarget({ CASEMAP_REPORT_URL: 'https://errors.example.com' })).toEqual({ url: 'https://errors.example.com/' });
    expect(reportTarget({ CASEMAP_REPORT_URL: 'https://errors.example.com', CASEMAP_REPORT: 'off' })).toBeUndefined();
    expect(reportTarget({ CASEMAP_REPORT_URL: 'https://e.example.com', CASEMAP_REPORT_TOKEN: 't' })).toEqual({ url: 'https://e.example.com/', token: 't' });
  });

  it('requires https except for a collector on this machine', () => {
    expect(reportTarget({ CASEMAP_REPORT_URL: 'http://errors.example.com' })).toBeUndefined();
    expect(reportTarget({ CASEMAP_REPORT_URL: 'http://localhost:8787' })).toEqual({ url: 'http://localhost:8787/' });
    expect(reportTarget({ CASEMAP_REPORT_URL: 'not a url' })).toBeUndefined();
  });
});

describe('the collector built into a release', () => {
  const builtin = 'https://casemap-collector.example.workers.dev';
  it('gets crash reports only after CASEMAP_REPORT=on', () => {
    expect(reportTarget({}, builtin)).toBeUndefined();
    expect(reportTarget({ CASEMAP_REPORT: 'on' }, builtin)).toEqual({ url: `${builtin}/` });
    expect(reportTarget({ CASEMAP_REPORT: 'on' }, undefined)).toBeUndefined();
  });
  it('gives way to the user\'s own collector, and never gets the user\'s token', () => {
    expect(reportTarget({ CASEMAP_REPORT: 'on', CASEMAP_REPORT_URL: 'https://mine.example.com' }, builtin)).toEqual({ url: 'https://mine.example.com/' });
    expect(reportTarget({ CASEMAP_REPORT: 'on', CASEMAP_REPORT_TOKEN: 'secret-token' }, builtin)).toEqual({ url: `${builtin}/` });
    expect(feedbackTarget({ CASEMAP_REPORT_TOKEN: 'secret-token' }, builtin)).toEqual({ url: `${builtin}/` });
  });
  it('gets feedback the user types without CASEMAP_REPORT=on, and nothing at all with CASEMAP_REPORT=off', () => {
    expect(feedbackTarget({}, builtin)).toEqual({ url: `${builtin}/` });
    expect(feedbackTarget({}, undefined)).toBeUndefined();
    expect(feedbackTarget({ CASEMAP_REPORT: 'off' }, builtin)).toBeUndefined();
    expect(reportTarget({ CASEMAP_REPORT: 'off', CASEMAP_REPORT_URL: 'https://mine.example.com' }, builtin)).toBeUndefined();
  });
});

describe('scrub', () => {
  it('replaces the working and home folders, keys and emails', () => {
    const text = 'Error at C:\\Users\\an\\proj\\casemap.yaml and C:/Users/an/.config/x; key sk-ant-abcdefghijklmnop, Bearer abcdefghijklmnopqrst, token=abcdef123456, mail an@example.com';
    const out = scrub(text, 'C:\\Users\\an\\proj', 'C:\\Users\\an', 'D:\\tools\\casemap\\dist');
    expect(out).toBe('Error at <cwd>\\casemap.yaml and ~/.config/x; key <secret>, Bearer <secret>, token=<secret>, mail <email>');
  });

  it('hides the folder casemap is installed in', () => {
    expect(scrub('at readRun (D:\\tools\\casemap\\dist\\casemap.cjs:10:2)', '/w', '/h', 'D:\\tools\\casemap\\dist')).toBe('at readRun (<casemap>\\casemap.cjs:10:2)');
  });

  it('caps the length', () => {
    expect(scrub('x'.repeat(5000), '/w', '/h', '/i').length).toBe(2001);
  });
});

describe('payloads', () => {
  it('a crash report holds the error and environment, and no case data', () => {
    const err = new TypeError('cannot read "x" of undefined');
    const p = crashPayload(err, 'run');
    expect(p).toMatchObject({ schema: 1, kind: 'crash', casemap: VERSION, command: 'run', platform: process.platform });
    expect(p.error?.name).toBe('TypeError');
    expect(p.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(Object.keys(p).sort()).toEqual(['arch', 'casemap', 'command', 'error', 'fingerprint', 'kind', 'node', 'platform', 'schema']);
    // Same error type from the same place: same fingerprint, whatever the message.
    const at = (msg: string): unknown => {
      try {
        throw new TypeError(msg);
      } catch (e) {
        return e;
      }
    };
    expect(crashPayload(at('first text'), 'run').fingerprint).toBe(crashPayload(at('other text'), 'run').fingerprint);
    expect(crashPayload(new RangeError('first text'), 'run').fingerprint).not.toBe(crashPayload(at('first text'), 'run').fingerprint);
  });

  it('feedback is scrubbed too', () => {
    expect(feedbackPayload('my key is sk-abcdefghijklmnop').message).toBe('my key is <secret>');
  });
});

describe('sendReport', () => {
  it('posts to /v1/reports with the token and returns the id', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const res = await sendReport({ url: 'https://e.example.com/base', token: 'tok' }, feedbackPayload('hi'), (url, init) => {
      calls.push({ url, headers: init.headers });
      return Promise.resolve({ ok: true, status: 201, text: () => Promise.resolve('{"id":"r_1"}') });
    });
    expect(res).toEqual({ ok: true, id: 'r_1' });
    expect(calls[0]?.url).toBe('https://e.example.com/base/v1/reports');
    expect(calls[0]?.headers['authorization']).toBe('Bearer tok');
  });

  it('never throws', async () => {
    const res = await sendReport({ url: 'https://e.example.com' }, feedbackPayload('hi'), () => Promise.reject(new Error('offline')));
    expect(res).toEqual({ ok: false, error: 'offline' });
    const bad = await sendReport({ url: 'https://e.example.com' }, feedbackPayload('hi'), () => Promise.resolve({ ok: false, status: 401, text: () => Promise.resolve('') }));
    expect(bad).toEqual({ ok: false, error: 'HTTP 401' });
  });
});
