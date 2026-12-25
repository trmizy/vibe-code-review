import type { ProviderConfig } from '../config.js';
import type { CompletionRequest, Provider, Reply } from './types.js';

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/**
 * Any server that speaks the OpenAI chat-completions format: OpenAI itself, or a local model
 * served by Ollama, vLLM, LM Studio, llama.cpp... (for a fine-tuned open model, point baseUrl at it).
 * The key, if any, comes from the environment variable named in `apiKeyEnv`.
 */
export function openaiProvider(p: ProviderConfig, fetchImpl?: FetchLike, env: Record<string, string | undefined> = process.env): Provider {
  const base = (p.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  return {
    name: 'openai',
    ...(p.model ? { model: p.model } : {}),
    async complete(req: CompletionRequest): Promise<Reply> {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const keyName = p.apiKeyEnv ?? (p.baseUrl ? undefined : 'OPENAI_API_KEY');
      if (keyName) {
        const key = env[keyName];
        if (!key) throw new Error(`Environment variable ${keyName} is not set`);
        headers['authorization'] = `Bearer ${key}`;
      }
      const messages = [...(req.system ? [{ role: 'system', content: req.system }] : []), ...req.messages];
      const body: Record<string, unknown> = { model: p.model, messages };
      if (p.maxTokens) body['max_tokens'] = p.maxTokens;
      const res = await doFetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout((p.timeoutSeconds ?? 300) * 1000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
      let data: { model?: string; choices?: { message?: { content?: string | null; refusal?: string | null } }[] };
      try {
        data = JSON.parse(text) as typeof data;
      } catch {
        throw new Error(`Reply is not JSON: ${text.slice(0, 200)}`);
      }
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('Reply has no choices[0].message');
      const reply: Reply = { text: msg.content ?? '' };
      if (data.model) reply.servedBy = data.model;
      if (msg.refusal) reply.refusal = true;
      return reply;
    },
  };
}
