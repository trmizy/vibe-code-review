import Anthropic from '@anthropic-ai/sdk';
import type { ProviderConfig } from '../config.js';
import type { CompletionRequest, Provider, Reply } from './types.js';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** The part of the SDK client this provider uses (lets tests pass a fake). */
export interface AnthropicLike {
  beta: { messages: { create(params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming): PromiseLike<Anthropic.Beta.Messages.BetaMessage> } };
}

/**
 * Claude through the official SDK. Credentials come from the environment
 * (ANTHROPIC_API_KEY, or a profile from `ant auth login`); nothing is read from the config file.
 *
 * Server-side fallback is on by default: if the model declines, the API retries on a fallback model.
 * Such answers are marked `fallback` with the model that served them, so a report never
 * mistakes them for the configured model's own answer. Set `fallbacks: false` to turn it off.
 */
export function anthropicProvider(p: ProviderConfig, client?: AnthropicLike): Provider {
  const model = p.model ?? DEFAULT_ANTHROPIC_MODEL;
  const useFallbacks = p.fallbacks !== false;
  let api = client;
  return {
    name: 'anthropic',
    model,
    async complete(req: CompletionRequest): Promise<Reply> {
      api ??= new Anthropic();
      const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
        model,
        max_tokens: p.maxTokens ?? 16000,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      };
      if (req.system) params.system = req.system;
      if (p.effort) params.output_config = { effort: p.effort };
      if (useFallbacks) {
        params.betas = [FALLBACK_BETA];
        params.fallbacks = 'default';
      }
      const res = await api.beta.messages.create(params);
      const fallback = (res.usage.iterations ?? []).some((it) => it.type === 'fallback_message');
      const reply: Reply = { text: '', servedBy: res.model };
      if (fallback) reply.fallback = true;
      if (res.stop_reason === 'refusal') {
        reply.refusal = true;
        return reply;
      }
      reply.text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      return reply;
    },
  };
}
