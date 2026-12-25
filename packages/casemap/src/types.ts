/** A chat message sent to the system under test. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** One rule an answer must meet. Exactly one of the check keys is set. */
export type Criterion =
  | { kind: 'includes'; any: string[]; note?: string }
  | { kind: 'includesAll'; all: string[]; note?: string }
  | { kind: 'excludes'; none: string[]; note?: string }
  | { kind: 'regex'; pattern: string; note?: string }
  | { kind: 'notRegex'; pattern: string; note?: string }
  | { kind: 'judge'; text: string; note?: string };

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
