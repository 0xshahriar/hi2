import path from "node:path";
import { runAgentTurn } from "./agent.ts";
import type { AgentEvent, AgentRunResult } from "./agent.ts";
import {
  getGlobalHi2Dir,
  loadAuthStore,
  loadMergedConfig,
  PROVIDER_PRESETS,
  removeAuthKey,
  saveAuthKey,
  saveProjectConfig,
} from "./config.ts";
import { expandFileReferences, loadContextFiles, loadPromptTemplates, renderPromptTemplate } from "./context.ts";
import { DEFAULT_EXTENSION_STORE, ExtensionManager } from "./extensions.ts";
import { classifyFlavourMode, DEFAULT_FLAVOUR_CONFIG, FlavourEngine } from "./flavour.ts";
import type { FlavourRunReport } from "./flavour.ts";
import {
  applyEditsToSnapshot,
  compileSystemPrompt,
  createDefaultSnapshot,
  diffSnapshots,
  HarnessStore,
  validatePluginSyntax,
} from "./harness.ts";
import {
  createProvider,
  hydrateModelAuth,
  MockProvider,
  parseModelSpec,
  resolveDefaultModelConfig,
} from "./providers.ts";
import { createHi2Builtin, PiModelAdapter } from "./pi-flavour-core.ts";
import { SessionTree } from "./session.ts";
import { applySetupChoices, isSetupCompleted, runSetupWizard } from "./setup.ts";
import type { FlavourConfig, LLMProvider, ModelConfig } from "./types.ts";

export {
  applyEditsToSnapshot,
  applySetupChoices,
  classifyFlavourMode,
  compileSystemPrompt,
  createDefaultSnapshot,
  createHi2Builtin,
  createProvider,
  DEFAULT_EXTENSION_STORE,
  DEFAULT_FLAVOUR_CONFIG,
  diffSnapshots,
  expandFileReferences,
  ExtensionManager,
  FlavourEngine,
  getGlobalHi2Dir,
  HarnessStore,
  hydrateModelAuth,
  isSetupCompleted,
  loadAuthStore,
  loadContextFiles,
  loadMergedConfig,
  loadPromptTemplates,
  MockProvider,
  parseModelSpec,
  PiModelAdapter,
  PROVIDER_PRESETS,
  removeAuthKey,
  renderPromptTemplate,
  resolveDefaultModelConfig,
  runAgentTurn,
  runSetupWizard,
  saveAuthKey,
  saveProjectConfig,
  SessionTree,
  validatePluginSyntax,
};
export type * from "./types.ts";
export type { AgentEvent, AgentRunResult, FlavourRunReport };

export interface CreateAgentSessionOptions {
  workspaceDir?: string;
  model?: string | ModelConfig;
  flavourModel?: string | ModelConfig;
  flavour?: Partial<FlavourConfig>;
  sessionId?: string;
  extensionStore?: string;
}

/**
 * Pi-style programmatic SDK entrypoint: creates a complete, self-evolving hi2 agent session
 * with Harness² 8-component store, Flavour recursion, tree session, context files, and plugins.
 */
export async function createAgentSession(opts: CreateAgentSessionOptions = {}) {
  const workspaceDir = path.resolve(opts.workspaceDir || process.cwd());
  const store = new HarnessStore(workspaceDir);
  await store.ensureInitialized();

  const rawModelCfg =
    typeof opts.model === "string"
      ? parseModelSpec(opts.model)
      : opts.model ?? resolveDefaultModelConfig();
  const modelConfig = await hydrateModelAuth(rawModelCfg);
  const provider: LLMProvider = createProvider(modelConfig);

  const flavourModelConfig =
    typeof opts.flavourModel === "string"
      ? await hydrateModelAuth(parseModelSpec(opts.flavourModel))
      : opts.flavourModel
        ? await hydrateModelAuth(opts.flavourModel)
        : null;
  const flavourProvider: LLMProvider = flavourModelConfig ? createProvider(flavourModelConfig) : provider;

  const flavour = new FlavourEngine(workspaceDir, opts.flavour);
  const session = new SessionTree(path.join(workspaceDir, ".hi2", "sessions"), opts.sessionId);
  await session.load();
  const extensions = new ExtensionManager({ workspaceDir, store, storeRepo: opts.extensionStore });

  return {
    workspaceDir,
    store,
    flavour,
    session,
    extensions,
    provider,
    flavourProvider,

    async prompt(
      input: string,
      runOpts?: { signal?: AbortSignal; onToken?: (chunk: string) => void; onEvent?: (ev: AgentEvent) => void }
    ): Promise<{ result: AgentRunResult; reports: FlavourRunReport[] }> {
      const ctxFiles = await loadContextFiles(workspaceDir);
      const { prompt: expanded } = await expandFileReferences(workspaceDir, input);

      const { snapshot, reports, retrievedExperiences } = await flavour.evolveForTask({
        provider: flavourProvider,
        workspaceDir,
        store,
        task: expanded,
        signal: runOpts?.signal,
      });

      const lastReport = reports[reports.length - 1];
      const enriched = {
        ...snapshot,
        system_prompt: [snapshot.system_prompt, ...ctxFiles.systemOverrides].filter(Boolean).join("\n\n"),
        memory: [
          snapshot.memory.trim(),
          ctxFiles.agentsInstructions.length > 0 ? ctxFiles.agentsInstructions.join("\n\n") : "",
          lastReport?.effectiveMode === "light" && retrievedExperiences.length > 0
            ? "Relevant past lessons:\n" + retrievedExperiences.map((e) => `- ${e.lesson}`).join("\n")
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      };

      const plugins = await store.loadPlugins();
      const result = await runAgentTurn({
        provider,
        workspaceDir,
        harnessDir: store.harnessDir,
        snapshot: enriched,
        plugins,
        history: session.getActiveMessages(),
        userInput: expanded,
        signal: runOpts?.signal,
        onToken: runOpts?.onToken,
        onEvent: runOpts?.onEvent,
      });

      for (const msg of result.newMessages) {
        await session.append(msg);
      }

      const rb = await flavour.checkAutoRollback(store, reports, result);
      if (!rb.rolledBack && lastReport?.effectiveMode === "light" && !result.aborted) {
        await flavour.distillAfterLightTurn({
          provider: flavourProvider,
          task: expanded,
          liveResult: result,
          signal: runOpts?.signal,
        });
      }

      return { result, reports };
    },
  };
}
