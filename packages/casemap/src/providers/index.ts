import type { ProviderConfig } from '../config.js';
import { anthropicProvider } from './anthropic.js';
import { commandProvider } from './command.js';
import { openaiProvider } from './openai.js';
import { replayProvider } from './replay.js';
import type { Provider } from './types.js';

export type { CompletionRequest, Provider, Reply } from './types.js';

export function createProvider(p: ProviderConfig, dir: string): Provider {
  switch (p.provider) {
    case 'anthropic': return anthropicProvider(p);
    case 'openai': return openaiProvider(p);
    case 'command': return commandProvider(p, dir);
    case 'replay': return replayProvider(p, dir);
  }
}
