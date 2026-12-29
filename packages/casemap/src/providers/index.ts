import type { ProviderConfig } from '../config.js';
import { anthropicProvider } from './anthropic.js';
import { commandProvider } from './command.js';
import { openaiProvider } from './openai.js';
import { replayProvider } from './replay.js';
import type { Provider } from './types.js';

export type { CompletionRequest, Provider, Reply } from './types.js';

/** env: extra environment variables for the command provider's program. */
export function createProvider(p: ProviderConfig, dir: string, env?: Record<string, string>): Provider {
  switch (p.provider) {
    case 'anthropic': return anthropicProvider(p);
    case 'openai': return openaiProvider(p);
    case 'command': return commandProvider(p, dir, env);
    case 'replay': return replayProvider(p, dir);
  }
}
