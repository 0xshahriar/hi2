import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { runAgentTurn } from "./agent.ts";
import {
  loadAuthStore,
  loadMergedConfig,
  PROVIDER_PRESETS,
  removeAuthKey,
  saveAuthKey,
  saveProjectConfig,
} from "./config.ts";
import { expandFileReferences, loadContextFiles, loadPromptTemplates, renderPromptTemplate } from "./context.ts";
import { DEFAULT_EXTENSION_STORE, ExtensionManager } from "./extensions.ts";
import { FlavourEngine } from "./flavour.ts";
import { createDefaultSnapshot, diffSnapshots, HarnessStore } from "./harness.ts";
import { createProvider, hydrateModelAuth, parseModelSpec, resolveDefaultModelConfig } from "./providers.ts";
import { SessionTree } from "./session.ts";
import { isSetupCompleted, runSetupWizard } from "./setup.ts";
import { executeCoreTool } from "./tools.ts";
import type { BenchTask, FlavourMode, HarnessComponent, LLMProvider, ModelConfig } from "./types.ts";
import { ansi, formatDuration } from "./ui.ts";

export interface CliArgs {
  workspaceDir: string;
  modelSpec?: string;
  flavourModelSpec?: string;
  printPrompt?: string;
  json: boolean;
  rpc: boolean;
  verbose: boolean;
  setup: boolean;
  postinstall: boolean;
  sessionId?: string;
  flavourEnabled: boolean;
  flavourMode?: FlavourMode;
  flavourRounds?: number;
  flavourCandidates?: number;
  verifyCommand?: string;
  storeRepo?: string;
  extCommand?: string[];
  benchFile?: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    workspaceDir: process.cwd(),
    json: false,
    rpc: false,
    verbose: false,
    setup: false,
    postinstall: false,
    flavourEnabled: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--rpc") args.rpc = true;
    else if (a === "-v" || a === "--verbose") args.verbose = true;
    else if (a === "--postinstall") args.postinstall = true;
    else if (a === "--no-flavour") args.flavourEnabled = false;
    else if ((a === "-m" || a === "--model") && argv[i + 1]) args.modelSpec = argv[++i];
    else if (a === "--flavour-model" && argv[i + 1]) args.flavourModelSpec = argv[++i];
    else if (a === "--flavour-mode" && argv[i + 1]) {
      const m = argv[++i] as FlavourMode;
      if (m === "auto" || m === "full" || m === "light") args.flavourMode = m;
    } else if (a === "--verify" && argv[i + 1]) args.verifyCommand = argv[++i];
    else if (a === "--store" && argv[i + 1]) args.storeRepo = argv[++i];
    else if ((a === "-p" || a === "--print") && argv[i + 1]) args.printPrompt = argv[++i];
    else if (a === "--session" && argv[i + 1]) args.sessionId = argv[++i];
    else if (a === "--cwd" && argv[i + 1]) args.workspaceDir = path.resolve(argv[++i]);
    else if (a === "--flavour-rounds" && argv[i + 1]) args.flavourRounds = Math.max(0, Number(argv[++i]) || 1);
    else if (a === "--flavour-candidates" && argv[i + 1])
      args.flavourCandidates = Math.max(1, Number(argv[++i]) || 2);
    else if (a === "setup" && !args.printPrompt) {
      args.setup = true;
      break;
    } else if (a === "ext" && !args.printPrompt) {
      args.extCommand = argv.slice(i + 1);
      break;
    } else if (a === "bench" && !args.printPrompt && argv[i + 1]) {
      args.benchFile = argv[++i];
      break;
    } else if (!a.startsWith("-") && !args.printPrompt) {
      args.printPrompt = argv.slice(i).join(" ");
      break;
    }
  }

  return args;
}

export function formatCliHelp(): string {
  return `${ansi.bold("hi2")} ${ansi.dim("v0.1.0")}

${ansi.dim("Usage")}
  hi2                             Start interactive session (runs setup on first use)
  hi2 setup                       Run interactive first-time setup / reconfigure
  hi2 -p "<prompt>"               Single-shot print mode (--json for JSON output)
  hi2 --rpc                       NDJSON stdio RPC mode
  hi2 bench <tasks.json>          Run task-stream benchmark
  hi2 ext <search|install|list|remove> [arg]

${ansi.dim("Options")}
  -m, --model <provider:model>    Model (${Object.keys(PROVIDER_PRESETS).join(", ")})
  --flavour-model <provider:model>Dedicated model for background self-evolution
  --flavour-mode <auto|full|light>Background evolution mode (default: auto)
  --verify "<cmd>"                Optional verifier command for probes
  --no-flavour                    Pause background evolution for this run
  --store <owner/repo|dir>        Extension store (default: ${DEFAULT_EXTENSION_STORE})
  --session <id>                  Resume a tree session
  --cwd <dir>                     Workspace directory
  -v, --verbose                   Show detailed background evolution traces
  -h, --help                      Show help

${ansi.dim("Commands (in session)")}
  @path/to/file                   Attach file inline
  !<command>                      Run shell command directly
  /model [provider:model]         Switch model
  /tree · /branch <id|root>       Navigate conversation tree
  /sessions [id] · /compact       Switch sessions or compact context
  /login · /logout · /auth        Manage saved credentials (~/.hi2/auth.json)
  /setup · /config                Re-run setup or edit config
  /templates · /template <name>   Prompt templates (.hi2/templates/*.md)
  /harness [component]            Inspect internal harness components
  /flavour [status|diff|rollback|compact|log|exp|mode|model|verify|on|off]
  /ext [search|install|list|remove]
  /reset · /help · /exit`;
}

function formatShortCwd(dir: string): string {
  const home = os.homedir();
  return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}

function formatToolLine(name: string, args: Record<string, unknown>): string {
  if (name === "read" || name === "write" || name === "edit") {
    return `${ansi.dim("·")} ${ansi.dim(name)} ${String(args.path || "")}`;
  }
  if (name === "bash") {
    return `${ansi.dim("·")} ${ansi.dim("bash")} ${String(args.command || "").slice(0, 90)}`;
  }
  return `${ansi.dim("·")} ${ansi.dim(name)} ${JSON.stringify(args).slice(0, 80)}`;
}

function startThinkingSpinner(enabled: boolean): { stop: () => void } {
  if (!enabled || !process.stderr.isTTY) return { stop: () => {} };
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let idx = 0;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    process.stderr.write(`\r\x1b[2K${ansi.dim(`${frames[idx++ % frames.length]} thinking…`)}`);
  }, 85);
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      process.stderr.write("\r\x1b[2K");
    },
  };
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);

  if (args.postinstall) {
    console.log(`\n${ansi.bold("hi2")} installed. Run ${ansi.cyan("hi2 setup")} (or just ${ansi.cyan("hi2")}) to complete first-time setup.\n`);
    return 0;
  }

  if (args.help) {
    console.log(formatCliHelp());
    return 0;
  }

  // Explicit `hi2 setup`
  if (args.setup) {
    await runSetupWizard({ isFirstRun: !(await isSetupCompleted()) });
    return 0;
  }

  const store = new HarnessStore(args.workspaceDir);
  await store.ensureInitialized();

  // First-run interactive setup gate: require setup on first interactive use
  const isInteractiveMode = !args.printPrompt && !args.rpc && !args.extCommand && !args.benchFile;
  if (isInteractiveMode && process.stdin.isTTY && !(await isSetupCompleted()) && !args.modelSpec) {
    await runSetupWizard({ isFirstRun: true });
  }

  const userCfg = await loadMergedConfig(args.workspaceDir);

  const extManager = new ExtensionManager({
    workspaceDir: args.workspaceDir,
    store,
    storeRepo: args.storeRepo ?? userCfg.extensionStore,
  });

  if (args.extCommand) {
    return runExtSubcommand(extManager, args.extCommand, args.json);
  }

  const effectiveModelSpec = args.modelSpec ?? userCfg.model;
  const presetAlias = effectiveModelSpec?.includes(":") ? effectiveModelSpec.split(":")[0] : undefined;
  let modelConfig: ModelConfig = await hydrateModelAuth(
    effectiveModelSpec ? parseModelSpec(effectiveModelSpec) : resolveDefaultModelConfig(),
    presetAlias
  );
  let provider: LLMProvider = createProvider(modelConfig);

  const effectiveFlavourSpec = args.flavourModelSpec ?? userCfg.flavourModel;
  const flavourAlias = effectiveFlavourSpec?.includes(":") ? effectiveFlavourSpec.split(":")[0] : undefined;
  let flavourModelConfig: ModelConfig | null = effectiveFlavourSpec
    ? await hydrateModelAuth(parseModelSpec(effectiveFlavourSpec), flavourAlias)
    : null;
  let flavourProvider: LLMProvider = flavourModelConfig ? createProvider(flavourModelConfig) : provider;

  const flavour = new FlavourEngine(args.workspaceDir, {
    enabled: args.flavourEnabled,
    mode: args.flavourMode ?? userCfg.flavourMode ?? "auto",
    rounds: args.flavourRounds ?? userCfg.flavourRounds ?? 1,
    candidates: args.flavourCandidates ?? userCfg.flavourCandidates ?? 2,
    verifyCommand: args.verifyCommand ?? userCfg.verifyCommand,
  });

  if (args.benchFile) {
    const fullBenchPath = path.isAbsolute(args.benchFile)
      ? args.benchFile
      : path.resolve(args.workspaceDir, args.benchFile);
    const raw = await fs.readFile(fullBenchPath, "utf8");
    const parsed = JSON.parse(raw) as BenchTask[] | { tasks: BenchTask[] };
    const tasks = Array.isArray(parsed) ? parsed : parsed.tasks || [];
    const benchRes = await flavour.runBenchmarkStream({
      provider: flavourProvider,
      workspaceDir: args.workspaceDir,
      store,
      tasks,
      onProgress: args.json ? undefined : (m) => process.stderr.write(ansi.dim(`${m}\n`)),
    });
    if (args.json) {
      console.log(JSON.stringify(benchRes, null, 2));
    } else {
      console.log(
        `Benchmark (${benchRes.results.length} tasks): baseline=${(benchRes.baselinePassRate * 100).toFixed(1)}% · evolved=${(benchRes.flavourPassRate * 100).toFixed(1)}% · delta=${benchRes.delta >= 0 ? "+" : ""}${(benchRes.delta * 100).toFixed(1)}%`
      );
    }
    return 0;
  }

  const sessionsDir = path.join(args.workspaceDir, ".hi2", "sessions");
  let session = new SessionTree(sessionsDir, args.sessionId);
  await session.load();

  let activeAbort: AbortController | null = null;

  const executeTask = async (rawPrompt: string, opts: { quiet?: boolean; stream?: boolean }) => {
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const spinner = startThinkingSpinner(!opts.quiet && !args.verbose);

    try {
      const { prompt, attachedFiles } = await expandFileReferences(args.workspaceDir, rawPrompt);
      const ctxFiles = await loadContextFiles(args.workspaceDir);

      if (session.estimateActiveTokens() > 24_000) {
        await session.compact(flavourProvider, signal);
      }

      // Flavour evolves silently in the background (verbose logs only with --verbose)
      const { snapshot, reports, retrievedExperiences } = await flavour.evolveForTask({
        provider: flavourProvider,
        workspaceDir: args.workspaceDir,
        store,
        task: prompt,
        signal,
        onStatus: args.verbose && !opts.quiet ? (msg) => process.stderr.write(ansi.dim(`${msg}\n`)) : undefined,
      });

      const lastReport = reports[reports.length - 1];
      if (args.verbose && !opts.quiet && lastReport && lastReport.effectiveMode === "full") {
        const editsDesc =
          lastReport.appliedEdits.length > 0
            ? lastReport.appliedEdits.map((e) => `${e.component}${e.name ? `/${e.name}` : ""}`).join(", ")
            : "baseline held";
        process.stderr.write(
          ansi.dim(`[flavour] winner=${lastReport.winnerCandidateId} · [${editsDesc}] · ${formatDuration(lastReport.durationMs)}\n`)
        );
      }

      const runSnapshot = {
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
      const history = session.getActiveMessages();

      let streamedAny = false;
      const result = await runAgentTurn({
        provider,
        workspaceDir: args.workspaceDir,
        harnessDir: store.harnessDir,
        snapshot: runSnapshot,
        plugins,
        history,
        userInput: prompt,
        signal,
        onToken: opts.stream
          ? (chunk) => {
              if (!streamedAny) spinner.stop();
              streamedAny = true;
              process.stdout.write(chunk);
            }
          : undefined,
        onEvent: opts.quiet
          ? undefined
          : (ev) => {
              if (ev.type === "tool_call") {
                spinner.stop();
                if (streamedAny) {
                  process.stdout.write("\n");
                  streamedAny = false;
                }
                process.stderr.write(`${formatToolLine(ev.name, ev.args)}\n`);
              } else if (ev.type === "tool_result" && ev.isError) {
                spinner.stop();
                process.stderr.write(ansi.red(`✗ ${ev.name}: ${ev.output.slice(0, 140)}\n`));
              }
            },
      });

      spinner.stop();
      if (opts.stream && streamedAny) process.stdout.write("\n");
      else if (opts.stream && result.output) console.log(result.output);

      for (const msg of result.newMessages) {
        await session.append(msg);
      }

      const rollback = await flavour.checkAutoRollback(store, reports, result);
      if (!rollback.rolledBack && lastReport?.effectiveMode === "light" && !result.aborted) {
        await flavour.distillAfterLightTurn({
          provider: flavourProvider,
          task: prompt,
          liveResult: result,
          signal,
        });
      }

      return { result, reports, rollback, attachedFiles, contextFiles: ctxFiles.loadedPaths };
    } finally {
      spinner.stop();
      activeAbort = null;
    }
  };

  // Mode 1: Single-shot print / JSON mode
  if (args.printPrompt) {
    const { result, reports, rollback, attachedFiles, contextFiles } = await executeTask(args.printPrompt, {
      quiet: args.json,
      stream: !args.json,
    });
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            sessionId: session.sessionId,
            headId: session.getHeadId(),
            model: `${modelConfig.provider}:${modelConfig.model}`,
            flavourModel: flavourModelConfig
              ? `${flavourModelConfig.provider}:${flavourModelConfig.model}`
              : "inherit",
            attachedFiles,
            contextFiles,
            output: result.output,
            steps: result.steps,
            toolCallsCount: result.toolCallsCount,
            toolErrors: result.toolErrors,
            usage: result.usage,
            succeeded: result.succeeded,
            aborted: result.aborted,
            durationMs: result.durationMs,
            flavourReports: reports,
            rollback,
          },
          null,
          2
        )
      );
    }
    return result.succeeded ? 0 : 1;
  }

  // Mode 2: NDJSON stdio RPC mode
  if (args.rpc) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const req = JSON.parse(trimmed) as { id?: string; prompt?: string; model?: string };
        if (req.model) {
          const alias = req.model.includes(":") ? req.model.split(":")[0] : undefined;
          modelConfig = await hydrateModelAuth(parseModelSpec(req.model, modelConfig), alias);
          provider = createProvider(modelConfig);
          if (!flavourModelConfig) flavourProvider = provider;
        }
        if (!req.prompt) {
          console.log(JSON.stringify({ id: req.id ?? null, error: "Missing prompt" }));
          continue;
        }
        const { result, reports, rollback } = await executeTask(req.prompt, { quiet: true, stream: false });
        console.log(
          JSON.stringify({
            id: req.id ?? null,
            sessionId: session.sessionId,
            headId: session.getHeadId(),
            output: result.output,
            succeeded: result.succeeded,
            steps: result.steps,
            usage: result.usage,
            flavourReports: reports,
            rollback,
          })
        );
      } catch (err) {
        console.log(JSON.stringify({ id: null, error: (err as Error).message }));
      }
    }
    return 0;
  }

  // Mode 3: Clean, Minimalist Pi-Style Interactive Session
  const onSigInt = () => {
    if (activeAbort) {
      activeAbort.abort();
      process.stderr.write(`\r\x1b[2K${ansi.dim("cancelled")}\n`);
    }
  };
  process.on("SIGINT", onSigInt);

  console.log(`\n${ansi.bold("hi2")} ${ansi.dim(`v0.1.0  ${formatShortCwd(args.workspaceDir)}`)}`);
  console.log(ansi.dim("─".repeat(48)));
  console.log(ansi.dim(`${modelConfig.provider}:${modelConfig.model} · ${session.sessionId} · /help\n`));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${ansi.cyan("›")} `);
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("!")) {
        const cmd = trimmed.slice(1).trim();
        if (cmd) {
          const res = await executeCoreTool(args.workspaceDir, "bash", { command: cmd });
          console.log(res.isError ? ansi.red(res.output) : res.output);
        }
        continue;
      }

      if (trimmed.startsWith("/")) {
        const [cmd, ...rest] = trimmed.split(/\s+/);
        const arg = rest.join(" ").trim();

        if (cmd === "/exit" || cmd === "/quit") break;
        if (cmd === "/help") {
          console.log(formatCliHelp());
          continue;
        }

        if (cmd === "/setup") {
          rl.pause();
          const state = await runSetupWizard({ isFirstRun: false });
          modelConfig = await hydrateModelAuth(
            parseModelSpec(`${state.defaultProvider}:${state.defaultModel}`),
            state.defaultProvider
          );
          provider = createProvider(modelConfig);
          if (!flavourModelConfig) flavourProvider = provider;
          flavour.config.mode = state.flavourMode;
          rl.resume();
          continue;
        }

        if (cmd === "/model") {
          if (!arg) {
            console.log(ansi.dim(`Current: ${modelConfig.provider}:${modelConfig.model}`));
            console.log(ansi.dim(`Presets: ${Object.keys(PROVIDER_PRESETS).map((p) => `${p}:${PROVIDER_PRESETS[p].defaultModel}`).join(", ")}`));
            console.log(ansi.dim("Usage: /model <provider:model>"));
          } else {
            const alias = arg.includes(":") ? arg.split(":")[0] : undefined;
            modelConfig = await hydrateModelAuth(parseModelSpec(arg, modelConfig), alias);
            provider = createProvider(modelConfig);
            if (!flavourModelConfig) flavourProvider = provider;
            console.log(ansi.dim(`model → ${modelConfig.provider}:${modelConfig.model}`));
          }
          continue;
        }

        if (cmd === "/login") {
          const [prov, key] = rest;
          if (!prov || !key) {
            console.log("Usage: /login <provider> <apiKey>");
          } else {
            await saveAuthKey(prov, key);
            console.log(ansi.dim(`saved key for ${prov.toLowerCase()} (~/.hi2/auth.json)`));
          }
          continue;
        }

        if (cmd === "/logout") {
          if (!arg) console.log("Usage: /logout <provider>");
          else {
            const removed = await removeAuthKey(arg);
            console.log(ansi.dim(removed ? `removed key for ${arg}` : `no saved key for ${arg}`));
          }
          continue;
        }

        if (cmd === "/auth") {
          const auth = await loadAuthStore();
          const keys = Object.keys(auth);
          console.log(ansi.dim(keys.length ? `saved: ${keys.join(", ")}` : "no saved keys in ~/.hi2/auth.json"));
          continue;
        }

        if (cmd === "/config") {
          const [k, ...vParts] = rest;
          const v = vParts.join(" ").trim();
          if (!k) {
            console.log(JSON.stringify(await loadMergedConfig(args.workspaceDir), null, 2));
          } else if (v) {
            const updated = await saveProjectConfig(args.workspaceDir, { [k]: v });
            console.log(ansi.dim(`saved .hi2/config.json: ${JSON.stringify(updated)}`));
          } else {
            console.log("Usage: /config [key value]");
          }
          continue;
        }

        if (cmd === "/templates") {
          const tpls = await loadPromptTemplates(args.workspaceDir);
          const names = Object.keys(tpls);
          console.log(ansi.dim(names.length ? `templates: ${names.join(", ")}` : "no templates in .hi2/templates/*.md"));
          continue;
        }

        if (cmd === "/template") {
          const [tplName, ...tplInputParts] = rest;
          const tpls = await loadPromptTemplates(args.workspaceDir);
          if (!tplName || !tpls[tplName]) {
            console.log(ansi.dim(`template not found. available: ${Object.keys(tpls).join(", ") || "(none)"}`));
            continue;
          }
          const rendered = renderPromptTemplate(tpls[tplName], tplInputParts.join(" ").trim());
          const { result, reports } = await executeTask(rendered, { quiet: false, stream: true });
          printPiFooter(modelConfig, result, reports);
          continue;
        }

        if (cmd === "/tree") {
          console.log(session.renderTree());
          continue;
        }

        if (cmd === "/branch") {
          if (!arg) {
            console.log("Usage: /branch <nodeId|root>");
            continue;
          }
          const ok = arg === "root" ? session.checkout(null) : session.checkout(arg);
          console.log(ansi.dim(ok ? `head → ${session.getHeadId() ?? "root"}` : `node not found: ${arg}`));
          continue;
        }

        if (cmd === "/sessions") {
          if (!arg) {
            const list = await SessionTree.listSessions(sessionsDir);
            if (list.length === 0) console.log(ansi.dim("(no saved sessions)"));
            else {
              for (const s of list) {
                const mark = s.sessionId === session.sessionId ? ansi.cyan(" *") : "";
                console.log(`${s.sessionId}${mark} ${ansi.dim(`(${s.nodes} nodes)`)} ${s.preview}`);
              }
            }
          } else {
            session = new SessionTree(sessionsDir, arg);
            await session.load();
            console.log(ansi.dim(`session → ${session.sessionId} (${session.listNodes().length} nodes)`));
          }
          continue;
        }

        if (cmd === "/compact") {
          const { summary, beforeMessages } = await session.compact(flavourProvider);
          console.log(ansi.dim(`compacted ${beforeMessages} messages:\n`) + summary);
          continue;
        }

        if (cmd === "/harness") {
          const snap = await store.load();
          if (!arg) {
            console.log(store.summarize(snap));
          } else {
            const comp = arg as HarnessComponent;
            if (comp in snap) {
              const val = snap[comp];
              console.log(typeof val === "string" ? val || "(empty)" : JSON.stringify(val, null, 2));
            } else {
              console.log(
                `Unknown component "${arg}". Valid: system_prompt, guardrails, memory, tool_guidance, skills, scripts, subagents, plugins`
              );
            }
          }
          continue;
        }

        if (cmd === "/flavour") {
          const [sub, ...subRest] = rest;
          const val = subRest.join(" ").trim();
          if (!sub || sub === "status") {
            console.log(
              ansi.dim(
                `flavour: ${flavour.config.enabled ? flavour.config.mode : "off"} · rounds=${flavour.config.rounds} · candidates=${flavour.config.candidates} · model=${flavourModelConfig ? `${flavourModelConfig.provider}:${flavourModelConfig.model}` : "inherit"}`
              )
            );
          } else if (sub === "on") {
            flavour.config.enabled = true;
            console.log(ansi.dim("flavour → on"));
          } else if (sub === "off") {
            flavour.config.enabled = false;
            console.log(ansi.dim("flavour → off"));
          } else if (sub === "mode" && (val === "auto" || val === "full" || val === "light")) {
            flavour.config.mode = val;
            console.log(ansi.dim(`flavour mode → ${val}`));
          } else if (sub === "model") {
            if (!val || val === "inherit") {
              flavourModelConfig = null;
              flavourProvider = provider;
              console.log(ansi.dim("flavour model → inherit"));
            } else {
              const alias = val.includes(":") ? val.split(":")[0] : undefined;
              flavourModelConfig = await hydrateModelAuth(parseModelSpec(val), alias);
              flavourProvider = createProvider(flavourModelConfig);
              console.log(ansi.dim(`flavour model → ${flavourModelConfig.provider}:${flavourModelConfig.model}`));
            }
          } else if (sub === "verify") {
            flavour.config.verifyCommand = !val || val === "off" ? undefined : val;
            console.log(ansi.dim(`flavour verify → ${flavour.config.verifyCommand || "off"}`));
          } else if (sub === "rounds" && val) {
            flavour.config.rounds = Math.max(1, Number(val) || 1);
            console.log(ansi.dim(`flavour rounds → ${flavour.config.rounds}`));
          } else if (sub === "candidates" && val) {
            flavour.config.candidates = Math.max(1, Number(val) || 2);
            console.log(ansi.dim(`flavour candidates → ${flavour.config.candidates}`));
          } else if (sub === "diff") {
            const snapRec = await store.getSnapshot(val || undefined);
            if (!snapRec) console.log(ansi.dim("(no snapshots yet)"));
            else {
              const cur = await store.load();
              console.log(`Diff vs ${snapRec.id} (${snapRec.reason}):\n${diffSnapshots(snapRec.snapshot, cur)}`);
            }
          } else if (sub === "rollback") {
            const restored = await store.rollback(val || undefined);
            console.log(ansi.dim(restored ? `rolled back → ${restored.id}` : "no snapshot found"));
          } else if (sub === "compact") {
            const res = await flavour.compactHarnessIfNeeded(flavourProvider, store, undefined, true);
            console.log(
              ansi.dim(
                res.compactedComponents.length > 0
                  ? `compacted: ${res.compactedComponents.join(", ")}`
                  : "already compact"
              )
            );
          } else if (sub === "log") {
            const hist = await flavour.loadHistory(10);
            if (hist.length === 0) console.log(ansi.dim("(no evolution history yet)"));
            else {
              for (const h of hist) {
                console.log(
                  `${h.id} ${ansi.dim(`[${h.mode}]`)} edits=${h.appliedEdits.length}${h.rolledBack ? " ROLLED_BACK" : ""} ${ansi.dim(h.lesson)}`
                );
              }
            }
          } else if (sub === "exp") {
            const exps = await flavour.loadExperiences();
            if (exps.length === 0) console.log(ansi.dim("(experience library is empty)"));
            else {
              for (const e of exps.slice(-10)) {
                console.log(`${ansi.dim(`[${e.scope || "project"}]`)} ${e.lesson}`);
              }
            }
          } else {
            console.log(
              "Usage: /flavour [status|mode <auto|full|light>|model <spec|inherit>|verify <cmd|off>|diff [id]|rollback [id]|compact|log|exp|rounds <n>|candidates <n>|on|off]"
            );
          }
          continue;
        }

        if (cmd === "/ext") {
          await runExtSubcommand(extManager, rest, false);
          continue;
        }

        if (cmd === "/reset") {
          await store.saveSnapshot("pre-reset");
          await store.save(createDefaultSnapshot());
          console.log(ansi.dim("harness reset to defaults (snapshot saved)"));
          continue;
        }

        console.log(ansi.dim(`unknown command: ${cmd} (/help)`));
        continue;
      }

      const { result, reports } = await executeTask(trimmed, { quiet: false, stream: true });
      printPiFooter(modelConfig, result, reports);
    }
  } finally {
    process.off("SIGINT", onSigInt);
    rl.close();
  }

  return 0;
}

/**
 * Understated Pi-style 1-line turn footer.
 * Shows a subtle `✦` only when background Flavour evolved the harness on this turn.
 */
function printPiFooter(
  modelConfig: ModelConfig,
  result: { steps: number; durationMs: number; usage: { inputTokens: number; outputTokens: number } },
  reports: Array<{ appliedEdits: unknown[] }>
) {
  const totalTokens = (result.usage.inputTokens || 0) + (result.usage.outputTokens || 0);
  const evolved = reports.some((r) => r.appliedEdits.length > 0);
  const parts = [
    `${modelConfig.provider}:${modelConfig.model}`,
    formatDuration(result.durationMs),
    ...(totalTokens > 0 ? [`${totalTokens} tok`] : []),
    ...(evolved ? ["✦"] : []),
  ];
  console.log(ansi.dim(`${parts.join(" · ")}\n`));
}

async function runExtSubcommand(manager: ExtensionManager, subArgs: string[], json: boolean): Promise<number> {
  const [action, ...rest] = subArgs;
  const target = rest.join(" ").trim();

  try {
    if (!action || action === "list") {
      const installed = await manager.listInstalled();
      if (json) {
        console.log(JSON.stringify({ store: manager.storeRepo, installed }, null, 2));
      } else if (installed.length === 0) {
        console.log(ansi.dim(`no extensions installed (store: ${manager.storeRepo})`));
      } else {
        for (const ext of installed) {
          console.log(`${ext.name}@${ext.version} ${ansi.dim(`[${ext.source}]`)} ${ext.description}`);
        }
      }
      return 0;
    }

    if (action === "search") {
      const results = await manager.searchStore(target || undefined);
      if (json) {
        console.log(JSON.stringify({ store: manager.storeRepo, results }, null, 2));
      } else if (results.length === 0) {
        console.log(ansi.dim(`no extensions matched "${target}" in ${manager.storeRepo}`));
      } else {
        for (const e of results) {
          const tags = e.tags?.length ? ansi.dim(` [${e.tags.join(", ")}]`) : "";
          console.log(`${e.name}@${e.version}${tags} ${e.description}`);
        }
      }
      return 0;
    }

    if (action === "install") {
      if (!target) {
        console.error("Usage: hi2 ext install <name | owner/repo | https://... | ./local-path>");
        return 1;
      }
      const record = await manager.install(target);
      if (json) {
        console.log(JSON.stringify(record, null, 2));
      } else {
        console.log(ansi.green(`✓ installed ${record.name}@${record.version} (${record.components.length} files)`));
      }
      return 0;
    }

    if (action === "remove" || action === "uninstall") {
      if (!target) {
        console.error("Usage: hi2 ext remove <name>");
        return 1;
      }
      const ok = await manager.remove(target);
      if (json) {
        console.log(JSON.stringify({ removed: ok, name: target }, null, 2));
      } else {
        console.log(ansi.dim(ok ? `removed ${target}` : `not installed: ${target}`));
      }
      return ok ? 0 : 1;
    }

    console.error("Usage: hi2 ext <search|install|list|remove> [arg]");
    return 1;
  } catch (err) {
    if (json) console.log(JSON.stringify({ error: (err as Error).message }, null, 2));
    else console.error(ansi.red(`✗ ${(err as Error).message}`));
    return 1;
  }
}
