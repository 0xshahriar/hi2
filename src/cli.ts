import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { runAgentTurn } from "./agent.ts";
import { loadMergedConfig } from "./config.ts";
import { expandFileReferences, loadContextFiles } from "./context.ts";
import { DEFAULT_EXTENSION_STORE, ExtensionManager } from "./extensions.ts";
import { FlavourEngine } from "./flavour.ts";
import { HarnessStore } from "./harness.ts";
import { createProvider, hydrateModelAuth, parseModelSpec, resolveDefaultModelConfig } from "./providers.ts";
import { SessionTree } from "./session.ts";
import { isSetupCompleted, runSetupWizard } from "./setup.ts";
import type { BenchTask, FlavourMode } from "./types.ts";
import { ansi } from "./ui.ts";

function getFlagValue(argv: string[], names: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (names.includes(argv[i]) && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

function hasFlag(argv: string[], names: string[]): boolean {
  return argv.some((a) => names.includes(a));
}

function findSubcommand(argv: string[]): { cmd: "setup" | "ext" | "bench"; rest: string[] } | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "setup" || a === "ext" || a === "bench") {
      return { cmd: a, rest: argv.slice(i + 1) };
    }
    if (a.startsWith("-")) {
      // Skip value for known value flags
      if (["-m", "--model", "--flavour-model", "--flavour-mode", "--verify", "--store", "--cwd", "--session", "-p", "--print"].includes(a)) {
        i++;
      }
      continue;
    }
    break;
  }
  return null;
}

export async function runCli(argv: string[]): Promise<number> {
  // 1. npm postinstall onboarding notice
  if (hasFlag(argv, ["--postinstall"])) {
    console.log(
      `\n${ansi.bold("hi2")} installed. Run ${ansi.cyan("hi2 setup")} (or ${ansi.cyan("hi2")}) to complete first-time setup.\n`
    );
    return 0;
  }

  const workspaceDir = path.resolve(getFlagValue(argv, ["--cwd"]) || process.cwd());
  const jsonOutput = hasFlag(argv, ["--json"]);
  const sub = findSubcommand(argv);

  // 2. Explicit `hi2 setup`
  if (sub?.cmd === "setup") {
    await runSetupWizard({ isFirstRun: !(await isSetupCompleted()) });
    return 0;
  }

  // 3. `hi2 ext <search|install|list|remove>`
  if (sub?.cmd === "ext") {
    const userCfg = await loadMergedConfig(workspaceDir);
    const store = new HarnessStore(workspaceDir);
    await store.ensureInitialized();
    const extManager = new ExtensionManager({
      workspaceDir,
      store,
      storeRepo: getFlagValue(argv, ["--store"]) || userCfg.extensionStore,
    });
    return runExtSubcommand(extManager, sub.rest, jsonOutput);
  }

  // 4. `hi2 bench <tasks.json>` (Native Harness² task-stream benchmark)
  if (sub?.cmd === "bench") {
    const benchFile = sub.rest.find((a) => !a.startsWith("-"));
    if (!benchFile) {
      console.error("Usage: hi2 bench <tasks.json> [-m <provider:model>] [--json]");
      return 1;
    }
    const store = new HarnessStore(workspaceDir);
    await store.ensureInitialized();
    const modelSpec = getFlagValue(argv, ["-m", "--model"]);
    const alias = modelSpec?.includes(":") ? modelSpec.split(":")[0] : undefined;
    const modelConfig = await hydrateModelAuth(
      modelSpec ? parseModelSpec(modelSpec) : resolveDefaultModelConfig(),
      alias
    );
    const provider = createProvider(modelConfig);
    const flavour = new FlavourEngine(workspaceDir, {
      enabled: true,
      mode: "full",
      verifyCommand: getFlagValue(argv, ["--verify", "--flavour-verify"]),
    });
    const fullBenchPath = path.isAbsolute(benchFile) ? benchFile : path.resolve(workspaceDir, benchFile);
    const raw = await fs.readFile(fullBenchPath, "utf8");
    const parsed = JSON.parse(raw) as BenchTask[] | { tasks: BenchTask[] };
    const tasks = Array.isArray(parsed) ? parsed : parsed.tasks || [];
    const benchRes = await flavour.runBenchmarkStream({
      provider,
      workspaceDir,
      store,
      tasks,
      onProgress: jsonOutput ? undefined : (m) => process.stderr.write(ansi.dim(`${m}\n`)),
    });
    if (jsonOutput) {
      console.log(JSON.stringify(benchRes, null, 2));
    } else {
      console.log(
        `Benchmark (${benchRes.results.length} tasks): baseline=${(benchRes.baselinePassRate * 100).toFixed(1)}% · flavour=${(benchRes.flavourPassRate * 100).toFixed(1)}% · delta=${benchRes.delta >= 0 ? "+" : ""}${(benchRes.delta * 100).toFixed(1)}%`
      );
    }
    return 0;
  }

  // 5. Offline mock runner (`-m mock:...` or `mock:...` in config) for deterministic offline testing & CI
  const userCfg = await loadMergedConfig(workspaceDir);
  const modelSpec = getFlagValue(argv, ["-m", "--model"]) ?? userCfg.model;
  const printPrompt = getFlagValue(argv, ["-p", "--print"]);
  const isRpc = hasFlag(argv, ["--rpc"]);

  if (modelSpec?.toLowerCase().startsWith("mock:") && (printPrompt || isRpc)) {
    return runOfflineMockMode(argv, workspaceDir, modelSpec, printPrompt, isRpc, jsonOutput);
  }

  // 6. First-run interactive setup gate before launching real Pi TUI
  const isHelpOrVersion = hasFlag(argv, ["-h", "--help", "-v", "--version"]);
  const isNonInteractive = Boolean(printPrompt) || isRpc || hasFlag(argv, ["--mode"]);
  if (!isHelpOrVersion && !isNonInteractive && process.stdin.isTTY && !(await isSetupCompleted())) {
    await runSetupWizard({ isFirstRun: true });
  }

  // 7. Launch the REAL Pi Coding Agent (`@earendil-works/pi-coding-agent`)
  //    with Harness² Flavour + 8-Component Store + Extension Store natively compiled in!
  const [{ main: piMain }, { createHi2Builtin }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("./pi-flavour-core.ts"),
  ]);
  const hi2Builtin = createHi2Builtin({
    defaultFlavourMode: (getFlagValue(argv, ["--flavour-mode"]) as FlavourMode | undefined) ?? userCfg.flavourMode ?? "auto",
    extensionStore: getFlagValue(argv, ["--store"]) ?? userCfg.extensionStore ?? DEFAULT_EXTENSION_STORE,
  });

  // Strip hi2-only `--cwd` if passed, honoring it via process.chdir for Pi
  const piArgs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--cwd" && argv[i + 1]) {
      process.chdir(path.resolve(argv[++i]));
      continue;
    }
    if (argv[i] === "--store" && argv[i + 1]) {
      i++;
      continue;
    }
    piArgs.push(argv[i]);
  }

  await piMain(piArgs, {
    extensionFactories: [hi2Builtin],
  });
  return 0;
}

/**
 * Deterministic offline mock execution mode for `-m mock:...` print / JSON / RPC tests.
 */
async function runOfflineMockMode(
  argv: string[],
  workspaceDir: string,
  modelSpec: string,
  printPrompt: string | undefined,
  isRpc: boolean,
  jsonOutput: boolean
): Promise<number> {
  const store = new HarnessStore(workspaceDir);
  await store.ensureInitialized();
  const modelConfig = parseModelSpec(modelSpec);
  const provider = createProvider(modelConfig);
  const flavourModelSpec = getFlagValue(argv, ["--flavour-model"]);
  const flavourProvider = flavourModelSpec ? createProvider(parseModelSpec(flavourModelSpec)) : provider;
  const flavourMode = (getFlagValue(argv, ["--flavour-mode"]) as FlavourMode | undefined) ?? "auto";
  const flavour = new FlavourEngine(workspaceDir, {
    enabled: !hasFlag(argv, ["--no-flavour"]),
    mode: flavourMode,
    rounds: Number(getFlagValue(argv, ["--flavour-rounds"])) || 1,
    candidates: Number(getFlagValue(argv, ["--flavour-candidates"])) || 2,
    verifyCommand: getFlagValue(argv, ["--verify", "--flavour-verify"]),
  });
  const session = new SessionTree(path.join(workspaceDir, ".hi2", "sessions"), getFlagValue(argv, ["--session"]));
  await session.load();

  const runOnce = async (rawPrompt: string) => {
    const { prompt, attachedFiles } = await expandFileReferences(workspaceDir, rawPrompt);
    const ctxFiles = await loadContextFiles(workspaceDir);
    const { snapshot, reports } = await flavour.evolveForTask({
      provider: flavourProvider,
      workspaceDir,
      store,
      task: prompt,
    });
    const plugins = await store.loadPlugins();
    const result = await runAgentTurn({
      provider,
      workspaceDir,
      harnessDir: store.harnessDir,
      snapshot,
      plugins,
      history: session.getActiveMessages(),
      userInput: prompt,
    });
    for (const m of result.newMessages) await session.append(m);
    const rollback = await flavour.checkAutoRollback(store, reports, result);
    return { result, reports, rollback, attachedFiles, contextFiles: ctxFiles.loadedPaths };
  };

  if (printPrompt) {
    const { result, reports, rollback, attachedFiles, contextFiles } = await runOnce(printPrompt);
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            sessionId: session.sessionId,
            headId: session.getHeadId(),
            model: `${modelConfig.provider}:${modelConfig.model}`,
            flavourModel: flavourModelSpec || "inherit",
            attachedFiles,
            contextFiles,
            output: result.output,
            steps: result.steps,
            toolCallsCount: result.toolCallsCount,
            toolErrors: result.toolErrors,
            usage: result.usage,
            succeeded: result.succeeded,
            durationMs: result.durationMs,
            flavourReports: reports,
            rollback,
          },
          null,
          2
        )
      );
    } else {
      console.log(result.output);
    }
    return result.succeeded ? 0 : 1;
  }

  if (isRpc) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const req = JSON.parse(trimmed) as { id?: string; prompt?: string };
      if (!req.prompt) {
        console.log(JSON.stringify({ id: req.id ?? null, error: "Missing prompt" }));
        continue;
      }
      const { result, reports, rollback } = await runOnce(req.prompt);
      console.log(
        JSON.stringify({
          id: req.id ?? null,
          sessionId: session.sessionId,
          headId: session.getHeadId(),
          output: result.output,
          succeeded: result.succeeded,
          steps: result.steps,
          flavourReports: reports,
          rollback,
        })
      );
    }
    return 0;
  }
  return 0;
}

async function runExtSubcommand(manager: ExtensionManager, subArgs: string[], json: boolean): Promise<number> {
  const [action, ...rest] = subArgs;
  const target = rest.join(" ").trim();

  try {
    if (!action || action === "list") {
      const installed = await manager.listInstalled();
      if (json) console.log(JSON.stringify({ store: manager.storeRepo, installed }, null, 2));
      else if (installed.length === 0) console.log(ansi.dim(`no extensions installed (store: ${manager.storeRepo})`));
      else {
        for (const ext of installed) {
          console.log(`${ext.name}@${ext.version} ${ansi.dim(`[${ext.source}]`)} ${ext.description}`);
        }
      }
      return 0;
    }

    if (action === "search") {
      const results = await manager.searchStore(target || undefined);
      if (json) console.log(JSON.stringify({ store: manager.storeRepo, results }, null, 2));
      else if (results.length === 0) console.log(ansi.dim(`no extensions matched "${target}" in ${manager.storeRepo}`));
      else {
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
      if (json) console.log(JSON.stringify(record, null, 2));
      else console.log(ansi.green(`✓ installed ${record.name}@${record.version} (${record.components.length} files)`));
      return 0;
    }

    if (action === "remove" || action === "uninstall") {
      if (!target) {
        console.error("Usage: hi2 ext remove <name>");
        return 1;
      }
      const ok = await manager.remove(target);
      if (json) console.log(JSON.stringify({ removed: ok, name: target }, null, 2));
      else console.log(ansi.dim(ok ? `removed ${target}` : `not installed: ${target}`));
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
