import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { getGlobalHi2Dir, loadAuthStore, PROVIDER_PRESETS, saveAuthKey } from "./config.ts";
import { DEFAULT_EXTENSION_STORE } from "./extensions.ts";
import type { FlavourMode } from "./types.ts";
import { ansi } from "./ui.ts";

export interface SetupState {
  completedAt: string;
  version: string;
  defaultProvider: string;
  defaultModel: string;
  flavourMode: FlavourMode;
}

export function getSetupStatePath(): string {
  return path.join(getGlobalHi2Dir(), "setup.json");
}

export async function isSetupCompleted(): Promise<boolean> {
  try {
    await fs.access(getSetupStatePath());
    return true;
  } catch {
    return false;
  }
}

export async function saveGlobalConfig(patch: Record<string, unknown>): Promise<void> {
  const cfgPath = path.join(getGlobalHi2Dir(), "config.json");
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, unknown>;
  } catch {
    // fresh config
  }
  const next = { ...cur, ...patch };
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  await fs.writeFile(cfgPath, JSON.stringify(next, null, 2), "utf8");
}

/**
 * Syncs provider/model & API key directly into Pi's native `~/.pi/agent/settings.json`
 * and `~/.pi/agent/auth.json` so Pi launches immediately with your setup choices.
 */
export async function syncToPiNativeConfig(opts: {
  provider: string;
  model: string;
  apiKey?: string;
  agentDir?: string;
}): Promise<void> {
  const agentDir =
    opts.agentDir ||
    (process.env.HI2_HOME ? path.join(process.env.HI2_HOME, "pi-agent") : path.join(os.homedir(), ".pi", "agent"));
  await fs.mkdir(agentDir, { recursive: true });

  // 1. Write Pi's native settings.json defaultProvider & defaultModel
  if (opts.provider !== "mock") {
    const piProvider = opts.provider === "gemini" ? "google" : opts.provider;
    const settingsPath = path.join(agentDir, "settings.json");
    let cur: Record<string, unknown> = {};
    try {
      cur = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, unknown>;
    } catch {
      // fresh
    }
    cur.defaultProvider = piProvider;
    cur.defaultModel = opts.model;
    await fs.writeFile(settingsPath, JSON.stringify(cur, null, 2), "utf8");

    // 2. Write Pi's native auth.json credential (0600)
    if (opts.apiKey && opts.apiKey.trim()) {
      const authPath = path.join(agentDir, "auth.json");
      let authData: Record<string, unknown> = {};
      try {
        authData = JSON.parse(await fs.readFile(authPath, "utf8")) as Record<string, unknown>;
      } catch {
        // fresh
      }
      authData[piProvider] = { type: "api_key", key: opts.apiKey.trim() };
      await fs.writeFile(authPath, JSON.stringify(authData, null, 2), { encoding: "utf8", mode: 0o600 });
    }
  }
}

export async function markSetupCompleted(state: SetupState): Promise<void> {
  const setupPath = getSetupStatePath();
  await fs.mkdir(path.dirname(setupPath), { recursive: true });
  await fs.writeFile(setupPath, JSON.stringify(state, null, 2), "utf8");
}

/**
 * Applies setup choices to both hi2 config and Pi's native `~/.pi/agent/` config.
 */
export async function applySetupChoices(choices: {
  provider: string;
  model: string;
  apiKey?: string;
  flavourMode?: FlavourMode;
  extensionStore?: string;
}): Promise<SetupState> {
  const provider = choices.provider.trim().toLowerCase();
  const preset = PROVIDER_PRESETS[provider];
  if (!preset) {
    throw new Error(`Unknown provider "${provider}". Valid: ${Object.keys(PROVIDER_PRESETS).join(", ")}`);
  }
  const model = choices.model.trim() || preset.defaultModel;
  const flavourMode: FlavourMode = choices.flavourMode || "auto";

  if (choices.apiKey && choices.apiKey.trim()) {
    await saveAuthKey(provider, choices.apiKey.trim());
  }

  await saveGlobalConfig({
    model: `${provider}:${model}`,
    flavourMode,
    extensionStore: choices.extensionStore?.trim() || DEFAULT_EXTENSION_STORE,
  });

  await syncToPiNativeConfig({ provider, model, apiKey: choices.apiKey });

  const state: SetupState = {
    completedAt: new Date().toISOString(),
    version: "0.1.0",
    defaultProvider: provider,
    defaultModel: model,
    flavourMode,
  };
  await markSetupCompleted(state);
  return state;
}

const PROVIDER_ORDER = [
  "anthropic",
  "gemini",
  "openai",
  "openrouter",
  "deepseek",
  "groq",
  "mistral",
  "xai",
  "ollama",
  "mock",
];

/**
 * Minimalist Pi-style interactive first-run setup wizard.
 * Works cleanly in both interactive TTYs and piped stdin.
 */
export async function runSetupWizard(opts?: {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  isFirstRun?: boolean;
}): Promise<SetupState> {
  const input = opts?.input ?? process.stdin;
  const output = opts?.output ?? process.stdout;
  const write = (s: string) => output.write(s);

  const rl = readline.createInterface({ input, output });
  const lineQueue: string[] = [];
  let lineWaiter: ((line: string) => void) | null = null;
  let closed = false;

  rl.on("line", (line) => {
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = null;
      resolve(line);
    } else {
      lineQueue.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = null;
      resolve("");
    }
  });

  const ask = async (prompt: string): Promise<string> => {
    write(prompt);
    if (lineQueue.length > 0) return lineQueue.shift()!;
    if (closed) return "";
    return new Promise<string>((resolve) => {
      lineWaiter = resolve;
    });
  };

  try {
    write("\n");
    write(`${ansi.bold("hi2")} ${ansi.dim("v0.1.0 · setup")}\n`);
    write(`${ansi.dim("─".repeat(48))}\n`);
    write(
      `${ansi.dim(
        opts?.isFirstRun
          ? "First-time setup. Configures Pi + Harness² Flavour."
          : "Reconfigure Pi + Harness² Flavour defaults."
      )}\n\n`
    );

    write(`${ansi.bold("1. Provider")}\n`);
    PROVIDER_ORDER.forEach((name, idx) => {
      const preset = PROVIDER_PRESETS[name];
      const hasEnv = preset.envVars.some((v) => Boolean(process.env[v]));
      const envTag = hasEnv ? ansi.green(" (env key detected)") : "";
      const localTag = name === "ollama" ? ansi.dim(" (local)") : name === "mock" ? ansi.dim(" (offline demo)") : "";
      write(
        `   ${ansi.cyan(String(idx + 1).padStart(2, " "))}. ${name.padEnd(11)} ${ansi.dim(preset.defaultModel)}${envTag}${localTag}\n`
      );
    });

    const provAns = (await ask(`\n   Select provider [1-${PROVIDER_ORDER.length}] (default 1): `)).trim();
    const provIdx = Number(provAns);
    const provider =
      provIdx >= 1 && provIdx <= PROVIDER_ORDER.length
        ? PROVIDER_ORDER[provIdx - 1]
        : PROVIDER_PRESETS[provAns.toLowerCase()]
          ? provAns.toLowerCase()
          : PROVIDER_ORDER[0];
    const preset = PROVIDER_PRESETS[provider];

    write(`\n${ansi.bold("2. Model")}\n`);
    const modelAns = (await ask(`   Model name (default ${preset.defaultModel}): `)).trim();
    const model = modelAns || preset.defaultModel;

    let apiKey: string | undefined;
    if (provider !== "mock" && provider !== "ollama") {
      const existingAuth = await loadAuthStore();
      const hasEnv = preset.envVars.some((v) => Boolean(process.env[v]));
      const hasSaved = Boolean(existingAuth[provider]);

      write(`\n${ansi.bold("3. Authentication")} ${ansi.dim("(or run /login inside hi2 for OAuth)")}\n`);
      if (hasEnv) {
        write(`   ${ansi.green("✓")} Environment variable detected (${preset.envVars.find((v) => process.env[v])}).\n`);
        const override = (await ask(`   Press Enter to keep, or paste a key to save: `)).trim();
        if (override) apiKey = override;
      } else if (hasSaved) {
        write(`   ${ansi.green("✓")} Saved key found.\n`);
        const override = (await ask(`   Press Enter to keep, or paste a new key: `)).trim();
        if (override) apiKey = override;
      } else {
        const entered = (await ask(`   Paste ${provider} API key (or Enter to use /login OAuth later): `)).trim();
        if (entered) apiKey = entered;
      }
    }

    write(`\n${ansi.bold("4. Background Self-Evolution (Flavour)")}\n`);
    write(`   ${ansi.cyan("1")}. auto  ${ansi.dim("— fast on simple turns, full evolution on coding tasks (recommended)")}\n`);
    write(`   ${ansi.cyan("2")}. full  ${ansi.dim("— always run Propose-Probe-Compose on every task")}\n`);
    write(`   ${ansi.cyan("3")}. light ${ansi.dim("— experience retrieval & distillation only")}\n`);
    const modeAns = (await ask(`   Select mode [1-3] (default 1): `)).trim().toLowerCase();
    const flavourMode: FlavourMode =
      modeAns === "2" || modeAns === "full"
        ? "full"
        : modeAns === "3" || modeAns === "light"
          ? "light"
          : "auto";

    const state = await applySetupChoices({
      provider,
      model,
      apiKey,
      flavourMode,
      extensionStore: DEFAULT_EXTENSION_STORE,
    });

    write(`\n${ansi.dim("─".repeat(48))}\n`);
    write(`${ansi.green("✓")} Ready. Launching Pi (${ansi.cyan(`${provider}:${model}`)}) · Flavour: ${flavourMode}\n\n`);
    return state;
  } finally {
    rl.close();
  }
}
