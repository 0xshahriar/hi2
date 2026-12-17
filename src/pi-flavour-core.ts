import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type { Api, Context, Model } from "@earendil-works/pi-ai/compat";
import { runAgentTurn } from "./agent.ts";
import { loadMergedConfig } from "./config.ts";
import { ExtensionManager } from "./extensions.ts";
import { FlavourEngine } from "./flavour.ts";
import type { FlavourRunReport } from "./flavour.ts";
import {
  compileSystemPrompt,
  createDefaultSnapshot,
  diffSnapshots,
  HarnessStore,
} from "./harness.ts";
import { applySetupChoices } from "./setup.ts";
import { truncateOutput } from "./tools.ts";
import type {
  ChatMessage,
  ChatOptions,
  FlavourMode,
  HarnessComponent,
  HarnessPlugin,
  HarnessSnapshot,
  LLMProvider,
  LLMResponse,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Adapts Pi's active model + ModelRegistry.complete() into hi2's LLMProvider interface
 * so Flavour automatically supports OAuth refresh, custom baseUrls, proxy headers, and all 25+ Pi providers.
 */
export class PiModelAdapter implements LLMProvider {
  readonly config;
  private readonly model: Model<Api>;
  private readonly modelRegistry: ExtensionContext["modelRegistry"];

  constructor(model: Model<Api>, modelRegistry: ExtensionContext["modelRegistry"]) {
    this.model = model;
    this.modelRegistry = modelRegistry;
    this.config = {
      provider: "openai" as const,
      model: `${model.provider}:${model.id}`,
    };
  }

  async chat(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: ChatOptions
  ): Promise<LLMResponse> {
    const systemPrompt = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    const piMessages: Context["messages"] = [];
    for (const m of messages) {
      if (m.role === "system") continue;
      if (m.role === "user") {
        piMessages.push({
          role: "user",
          content: m.content,
          timestamp: Date.now(),
        });
      } else if (m.role === "assistant") {
        const content: Array<Record<string, unknown>> = [];
        if (m.content) content.push({ type: "text", text: m.content });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: tc.arguments });
          }
        }
        piMessages.push({
          role: "assistant",
          content: content as never,
          api: this.model.api,
          provider: this.model.provider,
          model: this.model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      } else if (m.role === "tool") {
        piMessages.push({
          role: "toolResult",
          toolCallId: m.toolCallId || "call_0",
          toolName: m.toolName || "tool",
          content: [{ type: "text", text: m.content }],
          isError: false,
          timestamp: Date.now(),
        });
      }
    }

    const piTools =
      tools.length > 0
        ? tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as never,
          }))
        : undefined;

    const context: Context = {
      systemPrompt: systemPrompt || undefined,
      messages: piMessages,
      tools: piTools,
    };

    // Uses Pi's ModelRegistry.complete() directly for full OAuth / custom baseUrl / header handling
    const res = await this.modelRegistry.complete(this.model, context, {
      signal: options?.signal,
    });

    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of res.content || []) {
      if (block.type === "text" && "text" in block) {
        texts.push(block.text);
      } else if (block.type === "toolCall" && "name" in block) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: (block.arguments as Record<string, unknown>) || {},
        });
      }
    }

    return {
      content: texts.join("\n"),
      toolCalls,
      usage: {
        inputTokens: res.usage?.input,
        outputTokens: res.usage?.output,
      },
      raw: res,
    };
  }
}

export interface Hi2BuiltinOptions {
  defaultFlavourMode?: FlavourMode;
  extensionStore?: string;
}

/**
 * Native Harness² ("Flavour") + Extension Store integration compiled directly into
 * Pi's real `main(cliArgs, { extensionFactories: [createHi2Builtin()] })`.
 */
export function createHi2Builtin(opts?: Hi2BuiltinOptions): InlineExtension {
  return {
    name: "hi2-flavour",
    builtin: true,
    hidden: true,
    factory: async (pi: ExtensionAPI) => {
      // Register native Harness² CLI flags directly on Pi
      pi.registerFlag("flavour-mode", {
        description: "Harness² Flavour self-evolution mode (auto | full | light)",
        type: "string",
        default: opts?.defaultFlavourMode || "auto",
      });
      pi.registerFlag("flavour-model", {
        description: "Dedicated provider/model for Flavour probing & composing",
        type: "string",
      });
      pi.registerFlag("no-flavour", {
        description: "Disable Harness² Flavour self-evolution for this run",
        type: "boolean",
        default: false,
      });
      pi.registerFlag("flavour-verify", {
        description: "Objective verifier command run inside Flavour probes",
        type: "string",
      });
      pi.registerFlag("verify", {
        description: "Alias for --flavour-verify",
        type: "string",
      });
      pi.registerFlag("flavour-rounds", {
        description: "Flavour Propose-Probe-Compose recursion rounds per task",
        type: "string",
        default: "1",
      });
      pi.registerFlag("flavour-candidates", {
        description: "Number of candidate flavours to probe per round",
        type: "string",
        default: "2",
      });

      let store: HarnessStore | null = null;
      let flavour: FlavourEngine | null = null;
      let extManager: ExtensionManager | null = null;
      let loadedPlugins: HarnessPlugin[] = [];
      let lastReports: FlavourRunReport[] = [];
      let lastPromptText = "";
      let turnToolErrors = 0;
      let turnToolCalls = 0;
      let flavourModelSpec: string | undefined;

      const ensureInit = async (cwd: string) => {
        if (store && flavour && extManager && store.workspaceDir === cwd) return;
        const userCfg = await loadMergedConfig(cwd);
        store = new HarnessStore(cwd);
        await store.ensureInitialized();
        loadedPlugins = await store.loadPlugins();

        const flagMode = pi.getFlag("flavour-mode") as FlavourMode | undefined;
        const flagNoFlavour = Boolean(pi.getFlag("no-flavour"));
        const flagVerify = (pi.getFlag("flavour-verify") || pi.getFlag("verify")) as string | undefined;
        const flagRounds = Number(pi.getFlag("flavour-rounds")) || userCfg.flavourRounds || 1;
        const flagCandidates = Number(pi.getFlag("flavour-candidates")) || userCfg.flavourCandidates || 2;
        flavourModelSpec = (pi.getFlag("flavour-model") as string | undefined) || userCfg.flavourModel;

        flavour = new FlavourEngine(cwd, {
          enabled: !flagNoFlavour,
          mode:
            flagMode === "auto" || flagMode === "full" || flagMode === "light"
              ? flagMode
              : userCfg.flavourMode || opts?.defaultFlavourMode || "auto",
          rounds: Math.max(1, flagRounds),
          candidates: Math.max(1, flagCandidates),
          verifyCommand: flagVerify || userCfg.verifyCommand,
        });

        extManager = new ExtensionManager({
          workspaceDir: cwd,
          store,
          storeRepo: opts?.extensionStore || userCfg.extensionStore,
        });
      };

      const makeProviderFromCtx = (ctx: ExtensionContext, preferFlavourModel = false): LLMProvider | null => {
        let model = ctx.model;
        if (preferFlavourModel && flavourModelSpec) {
          const sep = flavourModelSpec.includes("/") ? "/" : ":";
          const idx = flavourModelSpec.indexOf(sep);
          if (idx > 0) {
            const prov = flavourModelSpec.slice(0, idx).trim();
            const id = flavourModelSpec.slice(idx + 1).trim();
            const piProv = prov === "gemini" ? "google" : prov;
            const resolved = ctx.modelRegistry.getModelOfType("chat", piProv, id);
            if (resolved) model = resolved;
          }
        }
        if (!model) return null;
        return new PiModelAdapter(model, ctx.modelRegistry);
      };

      /**
       * Keeps Pi's default 4-tool surface pure, dynamically activating `run_script`
       * and `delegate_subagent` ONLY when Harness² actually defines scripts or subagents.
       */
      const syncDynamicHarnessTools = (snapshot: HarnessSnapshot) => {
        const active = new Set(pi.getActiveTools());
        const hasScripts = Object.keys(snapshot.scripts).length > 0;
        const hasSubagents = Object.keys(snapshot.subagents).length > 0;
        let changed = false;

        if (hasScripts && !active.has("run_script")) {
          active.add("run_script");
          changed = true;
        } else if (!hasScripts && active.has("run_script")) {
          active.delete("run_script");
          changed = true;
        }

        if (hasSubagents && !active.has("delegate_subagent")) {
          active.add("delegate_subagent");
          changed = true;
        } else if (!hasSubagents && active.has("delegate_subagent")) {
          active.delete("delegate_subagent");
          changed = true;
        }

        if (changed) pi.setActiveTools([...active]);
      };

      // Register Harness² `run_script` tool (inactive by default until scripts exist)
      pi.registerTool({
        name: "run_script",
        label: "Run Script",
        description: "Execute a helper script stored in the Harness² scripts component (.hi2/harness/scripts/).",
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Script filename inside .hi2/harness/scripts." },
            args: { type: "string", description: "Optional command-line arguments." },
          },
          required: ["name"],
        } as never,
        async execute(_id, params, signal, _onUpdate, ctx) {
          await ensureInit(ctx.cwd);
          const p = params as { name: string; args?: string };
          const snap = await store!.load();
          const scriptContent = snap.scripts[p.name];
          if (!scriptContent) {
            return {
              content: [{ type: "text", text: `Script "${p.name}" not found in .hi2/harness/scripts.` }],
              details: { error: true },
            };
          }
          const scriptPath = path.join(store!.harnessDir, "scripts", p.name);
          await fs.mkdir(path.dirname(scriptPath), { recursive: true });
          await fs.writeFile(scriptPath, scriptContent, { mode: 0o755 });
          const ext = path.extname(p.name).toLowerCase();
          const runner =
            ext === ".ts" || ext === ".js" || ext === ".mjs"
              ? process.execPath
              : ext === ".py"
                ? "python3"
                : process.env.SHELL || "/bin/sh";
          const extraArgs = (p.args || "").trim();
          const cmdArgs = extraArgs ? [scriptPath, ...extraArgs.split(/\s+/)] : [scriptPath];
          try {
            const { stdout, stderr } = await execFileAsync(runner, cmdArgs, {
              cwd: ctx.cwd,
              timeout: 30_000,
              maxBuffer: 2 * 1024 * 1024,
              signal,
            });
            const combined = [stdout, stderr ? `[stderr]\n${stderr}` : ""].filter(Boolean).join("\n");
            return { content: [{ type: "text", text: truncateOutput(combined || "(no output)") }], details: {} };
          } catch (err) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            return {
              content: [{ type: "text", text: truncateOutput([e.stdout, e.stderr, e.message].filter(Boolean).join("\n")) }],
              details: { error: true },
            };
          }
        },
      });

      // Register Harness² `delegate_subagent` tool (inactive by default until subagents exist)
      pi.registerTool({
        name: "delegate_subagent",
        label: "Delegate Subagent",
        description: "Delegate a focused subtask to a specialized Harness² subagent defined in .hi2/harness/subagents/.",
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Subagent name defined in .hi2/harness/subagents." },
            task: { type: "string", description: "Clear task description for the subagent." },
          },
          required: ["name", "task"],
        } as never,
        async execute(_id, params, signal, _onUpdate, ctx) {
          await ensureInit(ctx.cwd);
          const p = params as { name: string; task: string };
          const snap = await store!.load();
          const spec = snap.subagents[p.name];
          if (!spec) {
            return {
              content: [{ type: "text", text: `Subagent "${p.name}" not found in .hi2/harness/subagents.` }],
              details: { error: true },
            };
          }
          const provider = makeProviderFromCtx(ctx);
          if (!provider) {
            return { content: [{ type: "text", text: "No active model available for subagent." }], details: { error: true } };
          }
          const res = await runAgentTurn({
            provider,
            workspaceDir: ctx.cwd,
            harnessDir: store!.harnessDir,
            snapshot: { ...snap, system_prompt: spec.systemPrompt, subagents: {} },
            userInput: p.task,
            maxSteps: spec.maxSteps ?? 6,
            allowedTools: spec.tools,
            signal,
          });
          return { content: [{ type: "text", text: res.output }], details: { steps: res.steps, succeeded: res.succeeded } };
        },
      });

      // 1. Session Start: initialize Harness² store, sync dynamic tools & subtle Pi status bar indicator
      pi.on("session_start", async (_event, ctx) => {
        await ensureInit(ctx.cwd);
        if (store) {
          syncDynamicHarnessTools(await store.load());
        }
        if (flavour?.config.enabled) {
          ctx.ui.setStatus("flavour", `✦ flavour:${flavour.config.mode}`);
        }
      });

      // 2. Before Agent Start: silently evolve harness with Flavour and inject compiled Harness² sections
      pi.on("before_agent_start", async (event, ctx) => {
        await ensureInit(ctx.cwd);
        if (!store || !flavour) return;

        turnToolErrors = 0;
        turnToolCalls = 0;
        lastReports = [];
        lastPromptText = event.messageType === "user" ? event.prompt : "";

        const provider = makeProviderFromCtx(ctx, true);
        let snapshot = await store.load();
        let retrievedLessons: string[] = [];

        if (flavour.config.enabled && provider && lastPromptText.trim()) {
          try {
            ctx.ui.setWorkingMessage("evolving harness…");
            const evolved = await flavour.evolveForTask({
              provider,
              workspaceDir: ctx.cwd,
              store,
              task: lastPromptText,
              signal: ctx.signal,
            });
            snapshot = evolved.snapshot;
            lastReports = evolved.reports;
            retrievedLessons = evolved.retrievedExperiences.map((e) => e.lesson);
            loadedPlugins = await store.loadPlugins();
          } catch {
            // Never block Pi's turn if Flavour fails or is aborted
          } finally {
            ctx.ui.setWorkingMessage();
          }
        }

        syncDynamicHarnessTools(snapshot);

        // Compile Harness² components (keeping Pi's native system_prompt intact)
        const harnessOverlay = compileSystemPrompt({
          ...snapshot,
          system_prompt: "",
          memory: [
            snapshot.memory.trim(),
            retrievedLessons.length > 0
              ? "Experience Library:\n" + retrievedLessons.map((l) => `- ${l}`).join("\n")
              : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        });

        if (harnessOverlay.trim()) {
          return {
            systemPrompt: `${event.systemPrompt}\n\n${harnessOverlay}`,
          };
        }
      });

      // 3. Tool Call / Tool Result: run hot-loaded Harness² middleware plugins inside Pi's real tool loop
      pi.on("tool_call", async (event, ctx) => {
        turnToolCalls++;
        if (loadedPlugins.length === 0 || !store) return;
        const pluginCtx = {
          workspaceDir: ctx.cwd,
          harnessDir: store.harnessDir,
          step: turnToolCalls,
          messages: [],
        };
        let call: ToolCall = {
          id: event.toolCallId,
          name: event.toolName,
          arguments: (event.input as Record<string, unknown>) || {},
        };
        for (const plugin of loadedPlugins) {
          const decision = await plugin.beforeTool?.(pluginCtx, call);
          if (decision?.call?.arguments && event.input && typeof event.input === "object") {
            call = decision.call;
            Object.assign(event.input as Record<string, unknown>, decision.call.arguments);
          }
          if (decision?.block) {
            turnToolErrors++;
            return { block: true, reason: decision.reason || `Blocked by Harness² plugin ${plugin.name}` };
          }
        }
      });

      pi.on("tool_result", async (event, ctx) => {
        if (event.isError) turnToolErrors++;
        if (loadedPlugins.length === 0 || !store) return;
        const pluginCtx = {
          workspaceDir: ctx.cwd,
          harnessDir: store.harnessDir,
          step: turnToolCalls,
          messages: [],
        };
        const call: ToolCall = {
          id: event.toolCallId,
          name: event.toolName,
          arguments: (event.input as Record<string, unknown>) || {},
        };
        const text = event.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        let modified = text;
        let changed = false;
        for (const plugin of loadedPlugins) {
          const out = await plugin.afterTool?.(pluginCtx, call, modified, event.isError);
          if (typeof out === "string" && out !== modified) {
            modified = out;
            changed = true;
          }
        }
        if (changed) {
          return { content: [{ type: "text", text: modified }] };
        }
      });

      // 4. Agent End: auto-rollback regression guard + light distillation + subtle footer status
      pi.on("agent_end", async (event, ctx) => {
        if (!store || !flavour || !flavour.config.enabled) return;

        const lastMsg = [...event.messages].reverse().find((m) => m.role === "assistant");
        const outputText =
          lastMsg && "content" in lastMsg && Array.isArray(lastMsg.content)
            ? lastMsg.content
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";

        const liveResult = {
          output: outputText,
          newMessages: [],
          steps: Math.max(1, turnToolCalls),
          toolCallsCount: turnToolCalls,
          toolErrors: turnToolErrors,
          durationMs: 0,
          succeeded: turnToolErrors === 0,
          aborted: Boolean(ctx.signal?.aborted),
          usage: { inputTokens: 0, outputTokens: 0 },
        };

        const rb = await flavour.checkAutoRollback(store, lastReports, liveResult);
        if (rb.rolledBack) {
          syncDynamicHarnessTools(await store.load());
          ctx.ui.notify(rb.reason || "Flavour auto-rolled back harness.", "warning");
          ctx.ui.setStatus("flavour", `✦ flavour:${flavour.config.mode}`);
          return;
        }

        const lastReport = lastReports[lastReports.length - 1];
        if (lastReport?.effectiveMode === "light" && lastPromptText.trim()) {
          const provider = makeProviderFromCtx(ctx, true);
          if (provider) {
            await flavour
              .distillAfterLightTurn({
                provider,
                task: lastPromptText,
                liveResult,
              })
              .catch(() => {});
          }
        }

        const appliedCount = lastReports.reduce((sum, r) => sum + r.appliedEdits.length, 0);
        ctx.ui.setStatus(
          "flavour",
          appliedCount > 0 ? `✦ flavour:${flavour.config.mode} (+${appliedCount})` : `✦ flavour:${flavour.config.mode}`
        );
      });

      // 5. Native Pi TUI Slash Commands: /flavour, /harness, /ext, /setup
      pi.registerCommand("flavour", {
        description: "Inspect or configure Harness² Flavour self-evolution",
        handler: async (args, ctx) => {
          await ensureInit(ctx.cwd);
          if (!store || !flavour) return;

          const parts = args.trim().split(/\s+/).filter(Boolean);
          let sub = parts[0];
          const val = parts.slice(1).join(" ").trim();

          if (!sub && ctx.hasUI) {
            const picked = await ctx.ui.select("Flavour (Harness² Self-Evolution)", [
              `status (mode=${flavour.config.mode}, enabled=${flavour.config.enabled})`,
              "mode: auto (recommended)",
              "mode: full (always Propose-Probe-Compose)",
              "mode: light (experience distillation only)",
              "diff (compare vs last snapshot)",
              "rollback (restore previous harness snapshot)",
              "compact (prune & deduplicate harness)",
              "log (recent evolution history)",
              "exp (Experience Library)",
              flavour.config.enabled ? "off (pause evolution)" : "on (enable evolution)",
            ]);
            if (!picked) return;
            if (picked.startsWith("mode: ")) {
              const nextMode = picked.split(" ")[1] as FlavourMode;
              flavour.config.mode = nextMode;
              ctx.ui.setStatus("flavour", `✦ flavour:${nextMode}`);
              ctx.ui.notify(`Flavour mode → ${nextMode}`, "info");
              return;
            }
            sub = picked.split(" ")[0];
          }

          if (!sub || sub === "status") {
            ctx.ui.notify(
              `Flavour: ${flavour.config.enabled ? flavour.config.mode : "off"} · rounds=${flavour.config.rounds} · candidates=${flavour.config.candidates} · model=${flavourModelSpec || "inherit"} · verify=${flavour.config.verifyCommand || "off"}`,
              "info"
            );
          } else if (sub === "on") {
            flavour.config.enabled = true;
            ctx.ui.setStatus("flavour", `✦ flavour:${flavour.config.mode}`);
            ctx.ui.notify("Flavour enabled.", "info");
          } else if (sub === "off") {
            flavour.config.enabled = false;
            ctx.ui.setStatus("flavour", undefined);
            ctx.ui.notify("Flavour paused.", "info");
          } else if (sub === "mode" && (val === "auto" || val === "full" || val === "light")) {
            flavour.config.mode = val;
            ctx.ui.setStatus("flavour", `✦ flavour:${val}`);
            ctx.ui.notify(`Flavour mode → ${val}`, "info");
          } else if (sub === "model") {
            flavourModelSpec = !val || val === "inherit" ? undefined : val;
            ctx.ui.notify(`Flavour model → ${flavourModelSpec || "inherit"}`, "info");
          } else if (sub === "verify") {
            flavour.config.verifyCommand = !val || val === "off" ? undefined : val;
            ctx.ui.notify(`Flavour verify → ${flavour.config.verifyCommand || "off"}`, "info");
          } else if (sub === "diff") {
            const snapRec = await store.getSnapshot(val || undefined);
            if (!snapRec) ctx.ui.notify("No snapshots saved yet.", "info");
            else {
              const cur = await store.load();
              ctx.ui.notify(`Diff vs ${snapRec.id}:\n${diffSnapshots(snapRec.snapshot, cur)}`, "info");
            }
          } else if (sub === "rollback") {
            const restored = await store.rollback(val || undefined);
            if (restored) syncDynamicHarnessTools(restored.snapshot);
            ctx.ui.notify(restored ? `Rolled back to ${restored.id} (${restored.reason}).` : "No snapshot found.", "info");
          } else if (sub === "compact") {
            const provider = makeProviderFromCtx(ctx, true);
            if (!provider) {
              ctx.ui.notify("Select a model first to compact harness.", "warning");
              return;
            }
            const res = await flavour.compactHarnessIfNeeded(provider, store, undefined, true);
            ctx.ui.notify(
              res.compactedComponents.length
                ? `Compacted: ${res.compactedComponents.join(", ")}`
                : "Harness is already compact.",
              "info"
            );
          } else if (sub === "log") {
            const hist = await flavour.loadHistory(8);
            ctx.ui.notify(
              hist.length
                ? hist.map((h) => `${h.id} [${h.mode}] edits=${h.appliedEdits.length}: ${h.lesson}`).join("\n")
                : "No evolution history yet.",
              "info"
            );
          } else if (sub === "exp") {
            const exps = await flavour.loadExperiences();
            ctx.ui.notify(
              exps.length
                ? exps.slice(-8).map((e) => `[${e.scope || "project"}] ${e.lesson}`).join("\n")
                : "Experience Library is empty.",
              "info"
            );
          } else if (sub === "reset") {
            await store.saveSnapshot("pre-reset");
            const def = createDefaultSnapshot();
            await store.save(def);
            syncDynamicHarnessTools(def);
            ctx.ui.notify("Reset Harness² components to defaults (snapshot saved).", "info");
          } else {
            ctx.ui.notify(
              "Usage: /flavour [status|mode <auto|full|light>|model <spec|inherit>|diff|rollback|compact|log|exp|verify|on|off|reset]",
              "info"
            );
          }
        },
      });

      pi.registerCommand("harness", {
        description: "Inspect Harness² 8 isolated components",
        handler: async (args, ctx) => {
          await ensureInit(ctx.cwd);
          if (!store) return;
          const snap = await store.load();
          const comp = args.trim() as HarnessComponent;
          if (!comp) {
            ctx.ui.notify(store.summarize(snap), "info");
          } else if (comp in snap) {
            const val = snap[comp];
            ctx.ui.notify(typeof val === "string" ? val || "(empty)" : JSON.stringify(val, null, 2), "info");
          } else {
            ctx.ui.notify(
              "Valid components: system_prompt, guardrails, memory, tool_guidance, skills, scripts, subagents, plugins",
              "warning"
            );
          }
        },
      });

      pi.registerCommand("ext", {
        description: "Manage extensions from 0xShahriar/hi2-extensions or external sources",
        handler: async (args, ctx) => {
          await ensureInit(ctx.cwd);
          if (!extManager || !store) return;
          const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
          const target = rest.join(" ").trim();
          try {
            if (!action || action === "list") {
              const list = await extManager.listInstalled();
              ctx.ui.notify(
                list.length
                  ? list.map((e) => `${e.name}@${e.version} [${e.source}]`).join("\n")
                  : `No extensions installed (store: ${extManager.storeRepo})`,
                "info"
              );
            } else if (action === "search") {
              const results = await extManager.searchStore(target || undefined);
              ctx.ui.notify(
                results.length
                  ? results.map((e) => `${e.name}@${e.version}: ${e.description}`).join("\n")
                  : `No matches in ${extManager.storeRepo}`,
                "info"
              );
            } else if (action === "install" && target) {
              const rec = await extManager.install(target);
              loadedPlugins = await store.loadPlugins();
              syncDynamicHarnessTools(await store.load());
              ctx.ui.notify(`Installed ${rec.name}@${rec.version} (${rec.components.length} files)`, "info");
            } else if (action === "remove" && target) {
              const ok = await extManager.remove(target);
              loadedPlugins = await store.loadPlugins();
              syncDynamicHarnessTools(await store.load());
              ctx.ui.notify(ok ? `Removed ${target}` : `Not installed: ${target}`, "info");
            } else {
              ctx.ui.notify("Usage: /ext <search|install|list|remove> [arg]", "info");
            }
          } catch (err) {
            ctx.ui.notify(`Extension error: ${(err as Error).message}`, "error");
          }
        },
      });

      // Native Pi TUI /setup command using Pi's dialog primitives (safe inside raw-mode TUI)
      pi.registerCommand("setup", {
        description: "Reconfigure default provider, model, API key, and Flavour mode",
        handler: async (_args, ctx) => {
          if (!ctx.hasUI) {
            ctx.ui.notify("Run `hi2 setup` from your terminal to configure interactively.", "info");
            return;
          }
          const provider = await ctx.ui.select("Select default provider", [
            "anthropic",
            "gemini",
            "openai",
            "openrouter",
            "deepseek",
            "groq",
            "mistral",
            "xai",
            "ollama",
          ]);
          if (!provider) return;
          const model = await ctx.ui.input("Default model ID (leave blank for preset default)", "");
          const apiKey =
            provider === "ollama"
              ? undefined
              : await ctx.ui.input(`API key for ${provider} (leave blank to keep existing / use /login OAuth)`, "");
          const mode = (await ctx.ui.select("Flavour self-evolution mode", ["auto", "full", "light"])) as
            | FlavourMode
            | undefined;
          if (!mode) return;

          const state = await applySetupChoices({
            provider,
            model: model || "",
            apiKey: apiKey || undefined,
            flavourMode: mode,
          });
          if (flavour) {
            flavour.config.mode = state.flavourMode;
            ctx.ui.setStatus("flavour", `✦ flavour:${state.flavourMode}`);
          }
          ctx.ui.notify(
            `Saved setup: ${state.defaultProvider}:${state.defaultModel} · flavour=${state.flavourMode}`,
            "info"
          );
        },
      });
    },
  };
}
