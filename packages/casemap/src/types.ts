/** A chat message sent to the system under test. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * One rule an answer must meet. Exactly one of the check keys is set.
 * With `step`, a text rule checks what that agent or tool of the trace produced instead of the final reply.
 */
export type TextCriterion =
  | { kind: 'includes'; any: string[]; note?: string; step?: string }
  | { kind: 'includesAll'; all: string[]; note?: string; step?: string }
  | { kind: 'excludes'; none: string[]; note?: string; step?: string }
  | { kind: 'regex'; pattern: string; note?: string; step?: string }
  | { kind: 'notRegex'; pattern: string; note?: string; step?: string };

/** Rules about which agents and tools ran (they need a trace from the system). */
export type TraceCriterion =
  | { kind: 'calls'; names: string[]; note?: string }
  | { kind: 'notCalls'; names: string[]; note?: string }
  | { kind: 'order'; names: string[]; note?: string }
  /** At least one call of each named tool had these arguments (a partial match). */
  | { kind: 'calledWith'; calls: ToolArgs[]; note?: string }
  /** No call of the named tool had these arguments. */
  | { kind: 'notCalledWith'; calls: ToolArgs[]; note?: string }
  /** Each named agent or tool ran at most this many times (catches loops and retries). */
  | { kind: 'maxCalls'; limits: { name: string; max: number }[]; note?: string }
  /** The whole trace has at most this many steps. */
  | { kind: 'maxSteps'; max: number; note?: string };

/**
 * A tool and the arguments a rule expects. Only the keys written are compared; objects nest; an
 * array matches when each expected item is in it; `{$regex: "..."}` and `{$exists: false}` match by
 * pattern or absence.
 */
export interface ToolArgs {
  name: string;
  args: Record<string, unknown>;
}

export type Criterion = TextCriterion | TraceCriterion | { kind: 'judge'; text: string; note?: string; step?: string };

/** One step of a multi-agent or tool-using system: an agent's turn or a tool call. */
export interface TraceStep {
  /** Agent or tool name, as criteria refer to it with `step`, `calls`, `notCalls` and `order`. */
  name: string;
  /** "agent", "tool", or whatever the system calls it. */
  type?: string;
  input?: string;
  output?: string;
  ms?: number;
  /** When the step started (milliseconds since 1970). Steps from two sources are merged in this order. */
  at?: number;
}

export interface CaseDef {
  /** Stable id: `<node id>#<hash of the conversation>`. */
  id: string;
  nodeId: string;
  messages: ChatMessage[];
  /** Criteria from the case itself only (not inherited). */
  rubric: Criterion[];
  note?: string;
}

export interface CaseNode {
  /** Full id: ids from the root joined by `/`. */
  id: string;
  /** Last segment of the id. */
  key: string;
  title: string;
  parentId: string | undefined;
  dims: Record<string, string>;
  /** Criteria declared on this node (children inherit them). */
  rubric: Criterion[];
  cases: CaseDef[];
  children: CaseNode[];
  /** File the node was read from, for error messages. */
  file: string;
}

export interface CaseTree {
  roots: CaseNode[];
  byId: Map<string, CaseNode>;
  cases: CaseDef[];
}

export interface CheckResult {
  /** Index in the effective rubric of the case. */
  index: number;
  kind: Criterion['kind'];
  label: string;
  pass: boolean;
  detail?: string;
  /** Where the rule looked: a step name, "trace" for calls/notCalls/order; absent for the final reply. */
  step?: string;
}

export interface Attempt {
  output: string;
  pass: boolean;
  checks: CheckResult[];
  error?: string;
  refusal?: boolean;
  /** Model that produced the answer, when the provider reports it. */
  servedBy?: string;
  /** True when a fallback model answered instead of the configured one. */
  fallback?: boolean;
  /** Steps the system reported (command or replay provider). */
  trace?: TraceStep[];
  ms: number;
}

export interface CaseResult {
  id: string;
  nodeId: string;
  messages: ChatMessage[];
  attempts: Attempt[];
  /** Attempts that got a reply and met every criterion. */
  passes: number;
  /** Attempts that could not run (network, rate limit, crash). They count neither as pass nor as fail. */
  errors: number;
  /** passes / attempts that got a reply. */
  passRate: number;
  /** "error": no attempt got a reply, so the case says nothing about the system. */
  status: 'pass' | 'fail' | 'error';
}

export interface RunFile {
  format: 'casemap-run';
  version: 1;
  id: string;
  label?: string;
  createdAt: string;
  target: {
    provider: string;
    model?: string;
    systemHash: string;
    system?: string;
    /** Hash of the files listed in target.fingerprint (the harness code), when set. */
    harnessHash?: string;
    fingerprint?: string[];
  };
  repeats: number;
  passThreshold: number;
  /** Snapshot of the tree (titles, dims and criteria) so reports work without the case files. */
  nodes: RunNode[];
  cases: CaseResult[];
}

export interface RunNode {
  id: string;
  title: string;
  parentId: string | undefined;
  dims: Record<string, string>;
  rubric: Criterion[];
}
