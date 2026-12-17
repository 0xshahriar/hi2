export type ProviderKind = "openai" | "gemini" | "anthropic" | "ollama" | "mock";

export interface ModelConfig {
  provider: ProviderKind;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface LLMResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  raw?: unknown;
}

export interface ChatOptions {
  signal?: AbortSignal;
  onToken?: (chunk: string) => void;
  retries?: number;
}

export interface LLMProvider {
  readonly config: ModelConfig;
  chat(messages: ChatMessage[], tools: ToolDefinition[], options?: ChatOptions): Promise<LLMResponse>;
}

/**
 * Harness²'s 8 cleanly isolated editable components.
 */
export type HarnessComponent =
  | "system_prompt"
  | "guardrails"
  | "memory"
  | "skills"
  | "tool_guidance"
  | "scripts"
  | "subagents"
  | "plugins";

export interface SubagentSpec {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  maxSteps?: number;
}

export interface HarnessSnapshot {
  system_prompt: string;
  guardrails: string;
  memory: string;
  tool_guidance: string;
  skills: Record<string, string>;
  scripts: Record<string, string>;
  subagents: Record<string, SubagentSpec>;
  plugins: Record<string, string>;
}

export interface HarnessEdit {
  component: HarnessComponent;
  /** File/entry key for skills, scripts, subagents, plugins (ignored for single-file components). */
  name?: string;
  /** "replace" overwrites, "append" adds to existing text, "delete" removes a named entry. */
  action: "replace" | "append" | "delete";
  content?: string;
  rationale: string;
}

export interface HarnessSnapshotRecord {
  id: string;
  timestamp: string;
  reason: string;
  snapshot: HarnessSnapshot;
}

export interface FlavourCandidate {
  id: string;
  title: string;
  hypothesis: string;
  edits: HarnessEdit[];
}

export interface TrajectoryStep {
  step: number;
  tool: string;
  argsPreview: string;
  isError: boolean;
  resultPreview: string;
}

export interface ProbeTrace {
  candidateId: string;
  title: string;
  output: string;
  steps: number;
  toolErrors: number;
  succeeded: boolean;
  durationMs: number;
  editsApplied: number;
  gitDiffStat?: string;
  verifyPassed?: boolean;
  verifyOutput?: string;
  pluginsLoaded?: number;
  trajectory: TrajectoryStep[];
  summary: string;
}

export interface BenchTask {
  id: string;
  prompt: string;
  verifyCommand?: string;
}

export interface BenchTaskResult {
  taskId: string;
  baselineSucceeded: boolean;
  flavourSucceeded: boolean;
  baselineErrors: number;
  flavourErrors: number;
  appliedEdits: number;
  lesson: string;
}

export interface ExperienceEntry {
  id: string;
  timestamp: string;
  taskSummary: string;
  tags: string[];
  lesson: string;
  winningEdits: HarnessEdit[];
  scoreDelta: number;
  scope?: "project" | "global";
}

export type FlavourMode = "auto" | "full" | "light";

export interface FlavourConfig {
  /** Always-on by default per user design; can be paused via /flavour off if needed. */
  enabled: boolean;
  /** Adaptive mode: auto (light for trivial, full for coding/multi-step), full, or light. */
  mode: FlavourMode;
  /** Number of Propose-Probe-Compose recursion rounds per task (default: 1). */
  rounds: number;
  /** Number of candidate flavours to propose & probe per round (default: 2). */
  candidates: number;
  /** Max agent steps allowed during a probe trial (default: 5). */
  probeMaxSteps: number;
  /** Whether to run probes in parallel (default: true). */
  parallel: boolean;
  /** Persist winning structural adaptations into the Experience Library. */
  distillExperience: boolean;
  /** Also read/write global cross-project Experience Library (~/.hi2/flavour/experience.jsonl). */
  useGlobalExperience: boolean;
  /** Optional shell command run inside probes for objective pass/fail verification. */
  verifyCommand?: string;
  /** Max lines per single-file component before automatic anti-bloat compaction triggers. */
  maxComponentLines: number;
  /** Auto-rollback a Flavour commit if live execution has worse errors than baseline probe. */
  autoRollback: boolean;
}

export interface PluginContext {
  workspaceDir: string;
  harnessDir: string;
  step: number;
  messages: ChatMessage[];
}

export interface HarnessPlugin {
  name: string;
  beforeModel?(ctx: PluginContext): Promise<void> | void;
  afterModel?(ctx: PluginContext, response: LLMResponse): Promise<void> | void;
  beforeTool?(
    ctx: PluginContext,
    call: ToolCall
  ): Promise<{ block?: boolean; reason?: string; call?: ToolCall } | void> | { block?: boolean; reason?: string; call?: ToolCall } | void;
  afterTool?(ctx: PluginContext, call: ToolCall, result: string, isError: boolean): Promise<string | void> | string | void;
  onError?(ctx: PluginContext, error: Error): Promise<void> | void;
}

export interface SessionNode {
  id: string;
  parentId: string | null;
  timestamp: string;
  label?: string;
  compacted?: boolean;
  message: ChatMessage;
}

export interface ExtensionManifest {
  name: string;
  version: string;
  description: string;
  author?: string;
  tags?: string[];
  /** Relative file paths (or inline content) inside the extension bundle. */
  files?: {
    skills?: Record<string, string>;
    scripts?: Record<string, string>;
    subagents?: Record<string, string>;
    plugins?: Record<string, string>;
    guardrails?: string;
    tool_guidance?: string;
  };
}

export interface InstalledExtensionRecord {
  name: string;
  version: string;
  description: string;
  source: string;
  installedAt: string;
  components: Array<{ component: HarnessComponent; name?: string }>;
}

export interface RegistryEntry {
  name: string;
  version: string;
  description: string;
  author?: string;
  tags?: string[];
  path?: string;
  url?: string;
}
