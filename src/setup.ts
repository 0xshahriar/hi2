import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import {
  getGlobalHi2Dir,
  loadAuthStore,
  PROVIDER_PRESETS,
  saveAuthKey,
} from "./config.ts";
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

export async function markSetupCompleted(state: SetupState): Promise<void> {
  const setupPath = getSetupStatePath();
  await fs.mkdir(path.dirname(setupPath), { recursive: true });
  await fs.writeFile(setupPath, JSON.stringify(state, null, 2), "utf8");
}

/**
 * Non-interactive setup helper (also used by tests & automated scripts).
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
  "gemini",
  "anthropic",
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
 * Clean, minimalist Pi-style first-run interactive setup wizard.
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
    if (opts?.isFirstRun) {
      write(`${ansi.dim("First-time setup. Configure your default model & credentials.")}\n\n`);
    } else {
      write(`${ansi.dim("Configure default model, credentials, and preferences.")}\n\n`);
    }

    // 1. Provider selection
    write(`${ansi.bold("1. Provider")}\n`);
    PROVIDER_ORDER.forEach((name, idx) => {
      const preset = PROVIDER_PRESETS[name];
      const hasEnv = preset.envVars.some((v) => Boolean(process.env[v]));
      const envTag = hasEnv ? ansi.green(" (env key detected)") : "";
      const localTag = name === "ollama" ? ansi.dim(" (local)") : name === "mock" ? ansi.dim(" (offline demo)") : "";
      write(`   ${ansi.cyan(String(idx + 1).padStart(2, " "))}. ${name.padEnd(11)} ${ansi.dim(preset.defaultModel)}${envTag}${localTag}\n`);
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

    // 2. Model selection
    write(`\n${ansi.bold("2. Model")}\n`);
    const modelAns = (await ask(`   Model name (default ${preset.defaultModel}): `)).trim();
    const model = modelAns || preset.defaultModel;

    // 3. API Key (skip for mock/ollama or if already configured)
    let apiKey: string | undefined;
    if (provider !== "mock" && provider !== "ollama") {
      const existingAuth = await loadAuthStore();
      const hasEnv = preset.envVars.some((v) => Boolean(process.env[v]));
      const hasSaved = Boolean(existingAuth[provider]);

      write(`\n${ansi.bold("3. Authentication")}\n`);
      if (hasEnv) {
        write(`   ${ansi.green("✓")} Using environment variable (${preset.envVars.find((v) => process.env[v])}).\n`);
        const override = (await ask(`   Press Enter to keep, or paste a key to save in ~/.hi2/auth.json: `)).trim();
        if (override) apiKey = override;
      } else if (hasSaved) {
        write(`   ${ansi.green("✓")} Saved key found in ~/.hi2/auth.json.\n`);
        const override = (await ask(`   Press Enter to keep, or paste a new key to replace: `)).trim();
        if (override) apiKey = override;
      } else {
        const entered = (await ask(`   Paste ${provider} API key (saved to ~/.hi2/auth.json, 0600): `)).trim();
        if (entered) apiKey = entered;
      }
    }

    // 4. Flavour background evolution mode
    write(`\n${ansi.bold("4. Background Self-Evolution (Flavour)")}\n`);
    write(`   ${ansi.cyan("1")}. auto  ${ansi.dim("— fast on simple turns, full evolution on coding tasks (recommended)")}\n`);
    write(`   ${ansi.cyan("2")}. full  ${ansi.dim("— always run full Propose-Probe-Compose on every task")}\n`);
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
    write(`${ansi.green("✓")} Ready. Model: ${ansi.cyan(`${provider}:${model}`)} · Flavour: ${flavourMode}\n`);
    write(`${ansi.dim("Run `hi2 setup` or `/setup` anytime to reconfigure.")}\n\n`);
    return state;
  } finally {
    rl.close();
  }
}
