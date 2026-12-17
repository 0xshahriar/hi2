import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { compileSystemPrompt } from "./harness.ts";
import {
  executeCoreTool,
  HARNESS_SCRIPT_TOOL,
  HARNESS_SUBAGENT_TOOL,
  PI_CORE_TOOLS,
  truncateOutput,
} from "./tools.ts";
import type {
  ChatMessage,
  HarnessPlugin,
  HarnessSnapshot,
  LLMProvider,
  PluginContext,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface AgentRunOptions {
  provider: LLMProvider;
  workspaceDir: string;
  harnessDir: string;
  snapshot: HarnessSnapshot;
  plugins?: HarnessPlugin[];
  history?: ChatMessage[];
  userInput: string;
  maxSteps?: number;
  allowedTools?: string[];
  signal?: AbortSignal;
  onToken?: (chunk: string) => void;
  onEvent?: (event: AgentEvent) => void;
}

export type AgentEvent =
  | { type: "step"; step: number }
  | { type: "tool_call"; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; name: string; output: string; isError: boolean }
  | { type: "assistant"; content: string };

export interface AgentRunResult {
  output: string;
  newMessages: ChatMessage[];
  steps: number;
  toolCallsCount: number;
  toolErrors: number;
  durationMs: number;
  succeeded: boolean;
  aborted: boolean;
  usage: Required<TokenUsage>;
}

export async function runAgentTurn(opts: AgentRunOptions): Promise<AgentRunResult> {
  const startedAt = Date.now();
  const maxSteps = opts.maxSteps ?? 12;
  const plugins = opts.plugins ?? [];

  const tools: ToolDefinition[] = [...PI_CORE_TOOLS];
  if (Object.keys(opts.snapshot.scripts).length > 0) tools.push(HARNESS_SCRIPT_TOOL);
  if (Object.keys(opts.snapshot.subagents).length > 0) tools.push(HARNESS_SUBAGENT_TOOL);

  const activeTools = opts.allowedTools ? tools.filter((t) => opts.allowedTools!.includes(t.name)) : tools;

  const systemPrompt = compileSystemPrompt(opts.snapshot);
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...(opts.history || []).filter((m) => m.role !== "system"),
    { role: "user", content: opts.userInput },
  ];
  const newMessages: ChatMessage[] = [{ role: "user", content: opts.userInput }];

  let steps = 0;
  let toolCallsCount = 0;
  let toolErrors = 0;
  let finalOutput = "";
  let succeeded = true;
  let aborted = false;
  const usage: Required<TokenUsage> = { inputTokens: 0, outputTokens: 0 };

  try {
    while (steps < maxSteps) {
      if (opts.signal?.aborted) {
        aborted = true;
        succeeded = false;
        finalOutput = "[hi2] Turn cancelled.";
        break;
      }

      steps++;
      opts.onEvent?.({ type: "step", step: steps });

      const ctx: PluginContext = {
        workspaceDir: opts.workspaceDir,
        harnessDir: opts.harnessDir,
        step: steps,
        messages,
      };

      for (const plugin of plugins) {
        await plugin.beforeModel?.(ctx);
      }

      const response = await opts.provider.chat(messages, activeTools, {
        signal: opts.signal,
        onToken: opts.onToken,
      });

      usage.inputTokens += response.usage?.inputTokens ?? 0;
      usage.outputTokens += response.usage?.outputTokens ?? 0;

      for (const plugin of plugins) {
        await plugin.afterModel?.(ctx, response);
      }

      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: response.content,
        ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}),
      };
      messages.push(assistantMsg);
      newMessages.push(assistantMsg);

      if (response.toolCalls.length === 0) {
        finalOutput = response.content;
        opts.onEvent?.({ type: "assistant", content: finalOutput });
        break;
      }

      for (const rawCall of response.toolCalls) {
        if (opts.signal?.aborted) {
          aborted = true;
          succeeded = false;
          finalOutput = "[hi2] Turn cancelled.";
          break;
        }

        toolCallsCount++;
        let call: ToolCall = rawCall;
        let blockedReason: string | undefined;

        for (const plugin of plugins) {
          const decision = await plugin.beforeTool?.(ctx, call);
          if (decision?.call) call = decision.call;
          if (decision?.block) {
            blockedReason = decision.reason || `Blocked by plugin ${plugin.name}`;
            break;
          }
        }

        opts.onEvent?.({ type: "tool_call", name: call.name, args: call.arguments });

        let output: string;
        let isError = false;

        if (blockedReason) {
          output = `Tool call blocked: ${blockedReason}`;
          isError = true;
        } else if (call.name === "run_script") {
          const res = await executeHarnessScript(
            opts.workspaceDir,
            opts.harnessDir,
            opts.snapshot,
            call.arguments,
            opts.signal
          );
          output = res.output;
          isError = res.isError;
        } else if (call.name === "delegate_subagent") {
          const res = await executeSubagent(opts, call.arguments);
          output = res.output;
          isError = res.isError;
        } else {
          const res = await executeCoreTool(opts.workspaceDir, call.name, call.arguments, opts.signal);
          output = res.output;
          isError = res.isError;
        }

        for (const plugin of plugins) {
          const transformed = await plugin.afterTool?.(ctx, call, output, isError);
          if (typeof transformed === "string") output = transformed;
        }

        if (isError) toolErrors++;
        opts.onEvent?.({ type: "tool_result", name: call.name, output, isError });

        const toolMsg: ChatMessage = {
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          content: output,
        };
        messages.push(toolMsg);
        newMessages.push(toolMsg);
      }

      if (aborted) break;
    }

    if (!aborted && !finalOutput && steps >= maxSteps) {
      finalOutput = "[hi2] Reached maximum step budget before final response.";
      succeeded = false;
    }
  } catch (err) {
    succeeded = false;
    const error = err instanceof Error ? err : new Error(String(err));
    if (opts.signal?.aborted || error.message === "Aborted") {
      aborted = true;
      finalOutput = "[hi2] Turn cancelled.";
    } else {
      const ctx: PluginContext = {
        workspaceDir: opts.workspaceDir,
        harnessDir: opts.harnessDir,
        step: steps,
        messages,
      };
      for (const plugin of plugins) {
        await plugin.onError?.(ctx, error);
      }
      finalOutput = `Error: ${error.message}`;
    }
  }

  return {
    output: finalOutput,
    newMessages,
    steps,
    toolCallsCount,
    toolErrors,
    durationMs: Date.now() - startedAt,
    succeeded,
    aborted,
    usage,
  };
}

async function executeHarnessScript(
  workspaceDir: string,
  harnessDir: string,
  snapshot: HarnessSnapshot,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ output: string; isError: boolean }> {
  const name = String(args.name || "").trim();
  const scriptContent = snapshot.scripts[name];
  if (!scriptContent) {
    return { output: `Error: script "${name}" not found in harness.`, isError: true };
  }
  const scriptPath = path.join(harnessDir, "scripts", name);
  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.writeFile(scriptPath, scriptContent, { mode: 0o755 });

  const extraArgs = String(args.args || "").trim();
  const ext = path.extname(name).toLowerCase();
  const runner =
    ext === ".ts" || ext === ".js" || ext === ".mjs"
      ? process.execPath
      : ext === ".py"
        ? "python3"
        : process.env.SHELL || "/bin/sh";

  try {
    const cmdArgs = extraArgs ? [scriptPath, ...extraArgs.split(/\s+/)] : [scriptPath];
    const { stdout, stderr } = await execFileAsync(runner, cmdArgs, {
      cwd: workspaceDir,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      signal,
    });
    const combined = [stdout, stderr ? `[stderr]\n${stderr}` : ""].filter(Boolean).join("\n");
    return { output: truncateOutput(combined || "(no output)"), isError: false };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      output: truncateOutput([e.stdout, e.stderr, e.message].filter(Boolean).join("\n")),
      isError: true,
    };
  }
}

async function executeSubagent(
  parentOpts: AgentRunOptions,
  args: Record<string, unknown>
): Promise<{ output: string; isError: boolean }> {
  const name = String(args.name || "").trim();
  const task = String(args.task || "").trim();
  const spec = parentOpts.snapshot.subagents[name];
  if (!spec) {
    return { output: `Error: subagent "${name}" not found in harness.`, isError: true };
  }
  if (!task) {
    return { output: "Error: task is required for delegate_subagent.", isError: true };
  }

  const childSnapshot: HarnessSnapshot = {
    ...parentOpts.snapshot,
    system_prompt: spec.systemPrompt,
    subagents: {},
  };

  const res = await runAgentTurn({
    provider: parentOpts.provider,
    workspaceDir: parentOpts.workspaceDir,
    harnessDir: parentOpts.harnessDir,
    snapshot: childSnapshot,
    userInput: task,
    maxSteps: spec.maxSteps ?? 6,
    allowedTools: spec.tools,
    signal: parentOpts.signal,
  });

  return { output: res.output, isError: !res.succeeded };
}
