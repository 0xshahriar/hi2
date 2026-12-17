import fs from "node:fs/promises";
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
    flavourEnabled: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--json") args.json = true;
    else if (a === "--rpc") args.rpc = true;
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
    else if (a === "ext" && !args.printPrompt) {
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
  const providers = Object.keys(PROVIDER_PRESETS).join(", ");
  return `${ansi.bold("hi2")} — Minimalist Pi-inspired CLI agent with Harness² "Flavour" always-evolve engine

Usage:
  hi2 [options]                       Start interactive REPL
  hi2 -p "<prompt>" [options]         Run single-shot print mode
  hi2 --rpc [options]                 Run NDJSON stdio RPC mode
  hi2 bench <tasks.json> [options]    Run Harness² task-stream benchmark (Baseline vs Flavour)
  hi2 ext <search|install|list|remove> [arg]

Options:
  -m, --model <provider:model>        Primary model (${providers})
  --flavour-model <provider:model>    Dedicated model for Flavour probing/composing
  --flavour-mode <auto|full|light>    Adaptive Flavour mode (default: auto)
  --flavour-rounds <n>                Flavour recursion rounds per task (default: 1)
  --flavour-candidates <n>            Candidate flavours per round (default: 2)
  --verify "<cmd>"                    Objective verifier command run inside probes
  --no-flavour                        Disable Flavour evolution for this run
  --store <owner/repo|dir>            Extension store (default: ${DEFAULT_EXTENSION_STORE})
  -p, --print <prompt>                Non-interactive single-shot prompt
  --json                              Output structured JSON (with -p, bench, or ext)
  --rpc                               NDJSON stdin/stdout RPC server
  --session <id>                      Resume an existing tree session
  --cwd <dir>                         Workspace directory (default: cwd)
  -h, --help                          Show this help

Interactive Features & Slash Commands:
  @path/to/file                       Attach file contents inline in any prompt
  !<shell command>                    Run a shell command directly from the REPL
  /model <provider:model>             Switch primary model mid-session
  /login <provider> <apiKey>          Save provider API key to ~/.hi2/auth.json
  /logout <provider> | /auth          Manage saved provider credentials
  /config [key value]                 View or update .hi2/config.json
  /templates | /template <name> [in]  List or run prompt templates (.hi2/templates/*.md)
  /tree                               Show Pi-style conversation tree
  /branch <nodeId|root>               Branch/rewind to any tree node
  /sessions [id]                      List saved sessions or switch to one
  /compact                            Compact active branch into a summary checkpoint
  /harness [component]                Inspect the 8 Harness² components
  /flavour [status|mode|model|verify|diff|rollback|compact|log|exp|rounds|candidates|on|off]
  /ext [search|install|list|remove]   Optional extensions (${DEFAULT_EXTENSION_STORE} or external)
  /reset                              Reset harness to clean defaults
  /help, /exit`;
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.help) {
    console.log(formatCliHelp());
    return 0;
  }

  const userCfg = await loadMergedConfig(args.workspaceDir);
  const store = new HarnessStore(args.workspaceDir);
  await store.ensureInitialized();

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

  // Subcommand: `hi2 bench <tasks.json>` (Native Harness² task-stream benchmark)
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
        `Benchmark complete (${benchRes.results.length} tasks): baseline=${(benchRes.baselinePassRate * 100).toFixed(1)}% | flavour=${(benchRes.flavourPassRate * 100).toFixed(1)}% | delta=${benchRes.delta >= 0 ? "+" : ""}${(benchRes.delta * 100).toFixed(1)}%`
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

    try {
      // Expand @file references and load hierarchical AGENTS.md / HI2.md / SYSTEM.md
      const { prompt, attachedFiles } = await expandFileReferences(args.workspaceDir, rawPrompt);
      const ctxFiles = await loadContextFiles(args.workspaceDir);
      if (!opts.quiet && attachedFiles.length > 0) {
        process.stderr.write(ansi.dim(`[context] attached: ${attachedFiles.join(", ")}\n`));
      }

      if (session.estimateActiveTokens() > 24_000) {
        if (!opts.quiet) process.stderr.write(ansi.dim("[session] auto-compacting long context...\n"));
        await session.compact(flavourProvider, signal);
      }

      const { snapshot, reports, retrievedExperiences } = await flavour.evolveForTask({
        provider: flavourProvider,
        workspaceDir: args.workspaceDir,
        store,
        task: prompt,
        signal,
        onStatus: opts.quiet ? undefined : (msg) => process.stderr.write(ansi.dim(`${msg}\n`)),
      });

      const lastReport = reports[reports.length - 1];
      if (!opts.quiet && lastReport && lastReport.effectiveMode === "full") {
        const editsDesc =
          lastReport.appliedEdits.length > 0
            ? lastReport.appliedEdits.map((e) => `${e.component}${e.name ? `/${e.name}` : ""}`).join(", ")
            : "no-op (baseline held)";
        const wtTag = lastReport.usedGitWorktree ? " · worktree" : "";
        process.stderr.write(
          ansi.cyan(
            `[flavour] winner=${lastReport.winnerCandidateId} | applied=[${editsDesc}]${wtTag} | ${formatDuration(lastReport.durationMs)}\n`
          )
        );
        if (lastReport.rejectedPluginEdits.length > 0) {
          process.stderr.write(
            ansi.yellow(`[flavour] rejected invalid plugin(s): ${lastReport.rejectedPluginEdits.join("; ")}\n`)
          );
        }
        if (lastReport.compactedComponents && lastReport.compactedComponents.length > 0) {
          process.stderr.write(
            ansi.dim(`[flavour] anti-bloat compacted: ${lastReport.compactedComponents.join(", ")}\n`)
          );
        }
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
              streamedAny = true;
              process.stdout.write(chunk);
            }
          : undefined,
        onEvent: opts.quiet
          ? undefined
          : (ev) => {
              if (ev.type === "tool_call") {
                if (streamedAny) {
                  process.stdout.write("\n");
                  streamedAny = false;
                }
                process.stderr.write(ansi.dim(`  > ${ev.name}(${JSON.stringify(ev.args).slice(0, 120)})\n`));
              } else if (ev.type === "tool_result" && ev.isError) {
                process.stderr.write(ansi.red(`  ! ${ev.name} error: ${ev.output.slice(0, 140)}\n`));
              }
            },
      });

      if (opts.stream && streamedAny) process.stdout.write("\n");
      else if (opts.stream && result.output) console.log(result.output);

      for (const msg of result.newMessages) {
        await session.append(msg);
      }

      const rollback = await flavour.checkAutoRollback(store, reports, result);
      if (rollback.rolledBack && !opts.quiet) {
        process.stderr.write(ansi.yellow(`[flavour] ${rollback.reason}\n`));
      } else if (lastReport?.effectiveMode === "light" && !result.aborted) {
        await flavour.distillAfterLightTurn({
          provider: flavourProvider,
          task: prompt,
          liveResult: result,
          signal,
        });
      }

      return { result, reports, rollback, attachedFiles, contextFiles: ctxFiles.loadedPaths };
    } finally {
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

  // Mode 3: Interactive minimalist Pi-style REPL with Ctrl+C turn cancellation
  const onSigInt = () => {
    if (activeAbort) {
      activeAbort.abort();
      process.stderr.write(ansi.yellow("\n[hi2] Cancelling active turn...\n"));
    }
  };
  process.on("SIGINT", onSigInt);

  console.log(
    `${ansi.bold("hi2")} v0.1.0 | ${ansi.cyan(`${modelConfig.provider}:${modelConfig.model}`)} | flavour=${flavour.config.enabled ? `${flavour.config.mode}(r=${flavour.config.rounds},c=${flavour.config.candidates})` : "off"} | session=${session.sessionId}`
  );
  console.log(ansi.dim("Type a prompt (@file to attach, !cmd for shell) or /help. Ctrl+C cancels active turn.\n"));

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question(`${ansi.bold("hi2")}${ansi.cyan(">")} `);
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Pi-style inline bash execution: `!ls -la`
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

        if (cmd === "/model") {
          if (!arg) {
            console.log(`Current model: ${modelConfig.provider}:${modelConfig.model}`);
          } else {
            const alias = arg.includes(":") ? arg.split(":")[0] : undefined;
            modelConfig = await hydrateModelAuth(parseModelSpec(arg, modelConfig), alias);
            provider = createProvider(modelConfig);
            if (!flavourModelConfig) flavourProvider = provider;
            console.log(`Switched model to ${modelConfig.provider}:${modelConfig.model}`);
          }
          continue;
        }

        if (cmd === "/login") {
          const [prov, key] = rest;
          if (!prov || !key) {
            console.log("Usage: /login <provider> <apiKey>");
          } else {
            await saveAuthKey(prov, key);
            console.log(`Saved API key for "${prov.toLowerCase()}" in ~/.hi2/auth.json (0600).`);
          }
          continue;
        }

        if (cmd === "/logout") {
          if (!arg) console.log("Usage: /logout <provider>");
          else {
            const removed = await removeAuthKey(arg);
            console.log(removed ? `Removed saved key for "${arg}".` : `No saved key for "${arg}".`);
          }
          continue;
        }

        if (cmd === "/auth") {
          const auth = await loadAuthStore();
          const keys = Object.keys(auth);
          console.log(keys.length ? `Saved providers: ${keys.join(", ")}` : "(no saved keys in ~/.hi2/auth.json)");
          continue;
        }

        if (cmd === "/config") {
          const [k, ...vParts] = rest;
          const v = vParts.join(" ").trim();
          if (!k) {
            console.log(JSON.stringify(await loadMergedConfig(args.workspaceDir), null, 2));
          } else if (v) {
            const updated = await saveProjectConfig(args.workspaceDir, { [k]: v });
            console.log(`Saved .hi2/config.json: ${JSON.stringify(updated)}`);
          } else {
            console.log("Usage: /config [key value]");
          }
          continue;
        }

        if (cmd === "/templates") {
          const tpls = await loadPromptTemplates(args.workspaceDir);
          const names = Object.keys(tpls);
          console.log(names.length ? `Templates: ${names.join(", ")}` : "(no templates in .hi2/templates/*.md)");
          continue;
        }

        if (cmd === "/template") {
          const [tplName, ...tplInputParts] = rest;
          const tpls = await loadPromptTemplates(args.workspaceDir);
          if (!tplName || !tpls[tplName]) {
            console.log(`Template not found. Available: ${Object.keys(tpls).join(", ") || "(none)"}`);
            continue;
          }
          const rendered = renderPromptTemplate(tpls[tplName], tplInputParts.join(" ").trim());
          const { result, reports } = await executeTask(rendered, { quiet: false, stream: true });
          printTurnFooter(modelConfig, result, reports);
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
          console.log(ok ? `Branched to ${session.getHeadId() ?? "root"}` : `Node not found: ${arg}`);
          continue;
        }

        if (cmd === "/sessions") {
          if (!arg) {
            const list = await SessionTree.listSessions(sessionsDir);
            if (list.length === 0) console.log("(no saved sessions yet)");
            else {
              for (const s of list) {
                const mark = s.sessionId === session.sessionId ? ansi.green(" *ACTIVE*") : "";
                console.log(`- ${s.sessionId}${mark} (${s.nodes} nodes, ${s.updatedAt}): ${s.preview}`);
              }
            }
          } else {
            session = new SessionTree(sessionsDir, arg);
            await session.load();
            console.log(`Switched to session ${session.sessionId} (${session.listNodes().length} nodes)`);
          }
          continue;
        }

        if (cmd === "/compact") {
          const { summary, beforeMessages } = await session.compact(flavourProvider);
          console.log(`Compacted ${beforeMessages} messages:\n${summary}`);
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
              `Flavour config: ${JSON.stringify(flavour.config)} | flavourModel=${flavourModelConfig ? `${flavourModelConfig.provider}:${flavourModelConfig.model}` : "inherit"}`
            );
          } else if (sub === "on") {
            flavour.config.enabled = true;
            console.log("Flavour evolution enabled.");
          } else if (sub === "off") {
            flavour.config.enabled = false;
            console.log("Flavour evolution paused.");
          } else if (sub === "mode" && (val === "auto" || val === "full" || val === "light")) {
            flavour.config.mode = val;
            console.log(`Flavour mode set to ${val}.`);
          } else if (sub === "model") {
            if (!val || val === "inherit") {
              flavourModelConfig = null;
              flavourProvider = provider;
              console.log("Flavour model set to inherit primary model.");
            } else {
              const alias = val.includes(":") ? val.split(":")[0] : undefined;
              flavourModelConfig = await hydrateModelAuth(parseModelSpec(val), alias);
              flavourProvider = createProvider(flavourModelConfig);
              console.log(`Flavour model set to ${flavourModelConfig.provider}:${flavourModelConfig.model}`);
            }
          } else if (sub === "verify") {
            if (!val || val === "off") {
              flavour.config.verifyCommand = undefined;
              console.log("Flavour verifier command cleared.");
            } else {
              flavour.config.verifyCommand = val;
              console.log(`Flavour verifier set to: ${val}`);
            }
          } else if (sub === "rounds" && val) {
            flavour.config.rounds = Math.max(1, Number(val) || 1);
            console.log(`Flavour rounds set to ${flavour.config.rounds}`);
          } else if (sub === "candidates" && val) {
            flavour.config.candidates = Math.max(1, Number(val) || 2);
            console.log(`Flavour candidates set to ${flavour.config.candidates}`);
          } else if (sub === "diff") {
            const snapRec = await store.getSnapshot(val || undefined);
            if (!snapRec) console.log("(no snapshots saved yet)");
            else {
              const cur = await store.load();
              console.log(`Diff vs ${snapRec.id} (${snapRec.reason}):\n${diffSnapshots(snapRec.snapshot, cur)}`);
            }
          } else if (sub === "rollback") {
            const restored = await store.rollback(val || undefined);
            console.log(restored ? `Rolled back harness to ${restored.id} (${restored.reason}).` : "No snapshot found.");
          } else if (sub === "compact") {
            const res = await flavour.compactHarnessIfNeeded(flavourProvider, store, undefined, true);
            console.log(
              res.compactedComponents.length > 0
                ? `Compacted components: ${res.compactedComponents.join(", ")}`
                : "Harness components are already compact."
            );
          } else if (sub === "log") {
            const hist = await flavour.loadHistory(10);
            if (hist.length === 0) console.log("(no flavour evolution history yet)");
            else {
              for (const h of hist) {
                console.log(
                  `- ${h.id} [${h.mode}] winner=${h.winnerCandidateId} edits=${h.appliedEdits.length} delta=${h.scoreDelta}${h.rolledBack ? " ROLLED_BACK" : ""}: ${h.lesson}`
                );
              }
            }
          } else if (sub === "exp") {
            const exps = await flavour.loadExperiences();
            if (exps.length === 0) console.log("(experience library is empty)");
            else {
              for (const e of exps.slice(-10)) {
                console.log(`- [${e.scope || "project"}:${e.tags.join(",")}] (delta=${e.scoreDelta}) ${e.lesson}`);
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
          console.log("Reset Harness² components to minimalist defaults (pre-reset snapshot saved).");
          continue;
        }

        console.log(`Unknown command: ${cmd}. Type /help for commands.`);
        continue;
      }

      const { result, reports } = await executeTask(trimmed, { quiet: false, stream: true });
      printTurnFooter(modelConfig, result, reports);
    }
  } finally {
    process.off("SIGINT", onSigInt);
    rl.close();
  }

  return 0;
}

function printTurnFooter(
  modelConfig: ModelConfig,
  result: { steps: number; durationMs: number; usage: { inputTokens: number; outputTokens: number } },
  reports: Array<{ effectiveMode: string; appliedEdits: unknown[] }>
) {
  const totalTokens = (result.usage.inputTokens || 0) + (result.usage.outputTokens || 0);
  const last = reports[reports.length - 1];
  const flavourTag = last
    ? `flavour:${last.effectiveMode}${last.appliedEdits.length ? `(+${last.appliedEdits.length})` : ""}`
    : "flavour:off";
  console.log(
    ansi.dim(
      `${modelConfig.provider}:${modelConfig.model} · ${result.steps} step(s) · ${totalTokens} tok · ${flavourTag} · ${formatDuration(result.durationMs)}\n`
    )
  );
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
        console.log(`No extensions installed. Search the default store (${manager.storeRepo}) with: hi2 ext search`);
      } else {
        console.log(`Installed extensions (store: ${manager.storeRepo}):`);
        for (const ext of installed) {
          console.log(
            `- ${ext.name}@${ext.version} [${ext.source}] (${ext.components.length} component(s)): ${ext.description}`
          );
        }
      }
      return 0;
    }

    if (action === "search") {
      const results = await manager.searchStore(target || undefined);
      if (json) {
        console.log(JSON.stringify({ store: manager.storeRepo, results }, null, 2));
      } else if (results.length === 0) {
        console.log(`No extensions matched "${target}" in ${manager.storeRepo}.`);
      } else {
        console.log(`Extensions in ${manager.storeRepo}:`);
        for (const e of results) {
          const tags = e.tags?.length ? ` [${e.tags.join(", ")}]` : "";
          console.log(`- ${e.name}@${e.version}${tags}: ${e.description}`);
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
        console.log(
          ansi.green(
            `Installed ${record.name}@${record.version} (${record.components.length} component(s)) from ${record.source}`
          )
        );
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
        console.log(ok ? `Removed extension "${target}".` : `Extension "${target}" is not installed.`);
      }
      return ok ? 0 : 1;
    }

    console.error("Usage: hi2 ext <search|install|list|remove> [arg]");
    return 1;
  } catch (err) {
    if (json) console.log(JSON.stringify({ error: (err as Error).message }, null, 2));
    else console.error(ansi.red(`Extension error: ${(err as Error).message}`));
    return 1;
  }
}
