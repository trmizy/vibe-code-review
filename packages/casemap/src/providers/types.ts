import type { ChatMessage, TraceStep } from '../types.js';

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
  /** Agents and tools that ran to produce the reply, when the system reports them. */
  trace?: TraceStep[];
}

export interface Provider {
  name: string;
  model?: string;
  complete(req: CompletionRequest): Promise<Reply>;
}
