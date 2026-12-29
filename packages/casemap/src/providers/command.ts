import { spawn } from 'node:child_process';
import type { ProviderConfig } from '../config.js';
import { parseTrace } from '../criteria.js';
import type { CompletionRequest, Provider, Reply } from './types.js';

/**
 * Your own harness or multi-agent app as the system under test.
 * casemap starts the program (no shell), writes JSON `{system, messages, caseId}` to its stdin,
 * and takes stdout as the reply. If stdout is JSON with a "text" field, that field is the reply
 * (and an optional "model" is recorded as the model that served it). A multi-agent system can add
 * "trace": a list of steps {name, type, input, output, ms}, one per agent turn or tool call, so rules
 * can check each step and not only the final reply.
 */
export function commandProvider(p: ProviderConfig, cwd: string, env?: Record<string, string>): Provider {
  const [program, ...args] = p.command ?? [];
  if (!program) throw new Error('command provider needs "command"');
  const timeoutMs = (p.timeoutSeconds ?? 300) * 1000;
  return {
    name: 'command',
    ...(p.model ? { model: p.model } : {}),
    complete(req: CompletionRequest): Promise<Reply> {
      return new Promise((resolvePromise, reject) => {
        const child = spawn(program, args, { cwd, ...(env ? { env: { ...process.env, ...env } } : {}), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`timed out after ${timeoutMs / 1000}s`));
        }, timeoutMs);
        child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
        child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(new Error(`cannot start ${program}: ${e.message}`));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`exit code ${code}: ${err.trim().slice(-300)}`));
            return;
          }
          resolvePromise(parseOutput(out));
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(JSON.stringify({ system: req.system ?? null, messages: req.messages, caseId: req.caseId ?? null }));
      });
    },
  };
}

function parseOutput(out: string): Reply {
  const trimmed = out.trim();
  if (trimmed.startsWith('{')) {
    try {
      const v = JSON.parse(trimmed) as { text?: unknown; model?: unknown; trace?: unknown };
      if (typeof v.text === 'string') {
        const reply: Reply = { text: v.text };
        if (typeof v.model === 'string') reply.servedBy = v.model;
        const trace = parseTrace(v.trace);
        if (trace) reply.trace = trace;
        return reply;
      }
    } catch {
      // Not JSON: use the raw text.
    }
  }
  return { text: trimmed };
}
