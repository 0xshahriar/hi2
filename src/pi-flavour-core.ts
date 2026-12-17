import type {
  ExtensionAPI,
  ExtensionContext,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Api, Context, Model } from "@earendil-works/pi-ai/compat";
import { ExtensionManager } from "./extensions.ts";
import { FlavourEngine } from "./flavour.ts";
import type { FlavourRunReport } from "./flavour.ts";
import {
  compileSystemPrompt,
  createDefaultSnapshot,
  diffSnapshots,
  HarnessStore,
} from "./harness.ts";
import { loadMergedConfig } from "./config.ts";
import type {
  ChatMessage,
  ChatOptions,
  FlavourMode,
  HarnessComponent,
  HarnessPlugin,
  LLMProvider,
  LLMResponse,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

/**
 * Adapts Pi's active model + ModelRegistry credentials into hi2's LLMProvider interface
 * so Flavour automatically works with all 25+ Pi providers and OAuth logins.
 */
export class PiModelAdapter implements LLMProvider {
  readonly config;
  private readonly model: Model<Api>;
  private readonly getAuth: () => Promise<{ apiKey?: string; headers?: Record<string, string> }>;

  constructor(
    model: Model<Api>,
    getAuth: () => Promise<{ apiKey?: string; headers?: Record<string, string> }>
  ) {
    this.model = model;
    this.getAuth = getAuth;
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
    const auth = await this.getAuth();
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

    const res = await completeSimple(this.model, context, {
      apiKey: auth.apiKey,
      headers: auth.headers,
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
      pi.registerFlag("no-flavour", {
        description: "Disable Harness² Flavour self-evolution for this run",
        type: "boolean",
        default: false,
      });
      pi.registerFlag("flavour-verify", {
        description: "Objective verifier command run inside Flavour probes",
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

      const ensureInit = async (cwd: string) => {
        if (store && flavour && extManager && store.workspaceDir === cwd) return;
        const userCfg = await loadMergedConfig(cwd);
        store = new HarnessStore(cwd);
        await store.ensureInitialized();
        loadedPlugins = await store.loadPlugins();

        const flagMode = pi.getFlag("flavour-mode") as FlavourMode | undefined;
        const flagNoFlavour = Boolean(pi.getFlag("no-flavour"));
        const flagVerify = pi.getFlag("flavour-verify") as string | undefined;
        const flagRounds = Number(pi.getFlag("flavour-rounds")) || userCfg.flavourRounds || 1;
        const flagCandidates = Number(pi.getFlag("flavour-candidates")) || userCfg.flavourCandidates || 2;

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

      const makeProviderFromCtx = (ctx: ExtensionContext): LLMProvider | null => {
        if (!ctx.model) return null;
        const model = ctx.model;
        return new PiModelAdapter(model, async () => {
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
          if (!auth.ok) return {};
          return { apiKey: auth.apiKey, headers: auth.headers };
        });
      };

      // 1. Session Start: initialize Harness² store & subtle Pi status bar indicator
      pi.on("session_start", async (_event, ctx) => {
        await ensureInit(ctx.cwd);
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

        const provider = makeProviderFromCtx(ctx);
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

        // Compile Harness² components (excluding default boilerplate system_prompt so Pi's prompt stays intact)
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
        const call: ToolCall = {
          id: event.toolCallId,
          name: event.toolName,
          arguments: (event.input as Record<string, unknown>) || {},
        };
        for (const plugin of loadedPlugins) {
          const decision = await plugin.beforeTool?.(pluginCtx, call);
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
          ctx.ui.notify(rb.reason || "Flavour auto-rolled back harness.", "warning");
          ctx.ui.setStatus("flavour", `✦ flavour:${flavour.config.mode}`);
          return;
        }

        const lastReport = lastReports[lastReports.length - 1];
        if (lastReport?.effectiveMode === "light" && lastPromptText.trim()) {
          const provider = makeProviderFromCtx(ctx);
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

      // 5. Native Pi TUI Slash Commands: /flavour, /harness, /ext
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
              `Flavour: ${flavour.config.enabled ? flavour.config.mode : "off"} · rounds=${flavour.config.rounds} · candidates=${flavour.config.candidates} · verify=${flavour.config.verifyCommand || "off"}`,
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
            ctx.ui.notify(restored ? `Rolled back to ${restored.id} (${restored.reason}).` : "No snapshot found.", "info");
          } else if (sub === "compact") {
            const provider = makeProviderFromCtx(ctx);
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
            await store.save(createDefaultSnapshot());
            ctx.ui.notify("Reset Harness² components to defaults (snapshot saved).", "info");
          } else {
            ctx.ui.notify("Usage: /flavour [status|mode <auto|full|light>|diff|rollback|compact|log|exp|verify|on|off|reset]", "info");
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
              ctx.ui.notify(`Installed ${rec.name}@${rec.version} (${rec.components.length} files)`, "info");
            } else if (action === "remove" && target) {
              const ok = await extManager.remove(target);
              loadedPlugins = await store.loadPlugins();
              ctx.ui.notify(ok ? `Removed ${target}` : `Not installed: ${target}`, "info");
            } else {
              ctx.ui.notify("Usage: /ext <search|install|list|remove> [arg]", "info");
            }
          } catch (err) {
            ctx.ui.notify(`Extension error: ${(err as Error).message}`, "error");
          }
        },
      });
    },
  };
}
