import type { ChatMessage } from '../types.js';

export interface CompletionRequest {
  system?: string;
  messages: ChatMessage[];
  /** Used by the replay provider to find recorded replies. */
  caseId?: string;
  /** 0-based attempt number when a case runs several times. */
  attempt?: number;
}

export interface Reply {
  text: string;
  refusal?: boolean;
  servedBy?: string;
  fallback?: boolean;
}

export interface Provider {
  name: string;
  model?: string;
  complete(req: CompletionRequest): Promise<Reply>;
}
