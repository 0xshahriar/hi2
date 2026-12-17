import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FlavourMode } from "./types.ts";

export interface Hi2UserConfig {
  model?: string;
  flavourModel?: string;
  flavourMode?: FlavourMode;
  flavourRounds?: number;
  flavourCandidates?: number;
  verifyCommand?: string;
  extensionStore?: string;
}

export type AuthStore = Record<string, string>;

export interface ProviderPreset {
  kind: "openai" | "gemini" | "anthropic" | "ollama" | "mock";
  baseUrl?: string;
  envVars: string[];
  defaultModel: string;
}

/**
 * Built-in multi-provider presets (Pi-style, zero external SDKs).
 */
export const PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  gemini: {
    kind: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    defaultModel: "gemini-2.5-flash",
  },
  openai: {
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    envVars: ["OPENAI_API_KEY"],
    defaultModel: "gpt-4o-mini",
  },
  anthropic: {
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    envVars: ["ANTHROPIC_API_KEY"],
    defaultModel: "claude-sonnet-4-20250514",
  },
  openrouter: {
    kind: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    envVars: ["OPENROUTER_API_KEY"],
    defaultModel: "openai/gpt-4o-mini",
  },
  deepseek: {
    kind: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    envVars: ["DEEPSEEK_API_KEY"],
    defaultModel: "deepseek-chat",
  },
  groq: {
    kind: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    envVars: ["GROQ_API_KEY"],
    defaultModel: "llama-3.3-70b-versatile",
  },
  mistral: {
    kind: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    envVars: ["MISTRAL_API_KEY"],
    defaultModel: "codestral-latest",
  },
  xai: {
    kind: "openai",
    baseUrl: "https://api.x.ai/v1",
    envVars: ["XAI_API_KEY"],
    defaultModel: "grok-3-mini",
  },
  ollama: {
    kind: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    envVars: ["OLLAMA_API_KEY"],
    defaultModel: "qwen2.5-coder:7b",
  },
  mock: {
    kind: "mock",
    envVars: [],
    defaultModel: "mock-v1",
  },
};

export function getGlobalHi2Dir(): string {
  return process.env.HI2_HOME || path.join(os.homedir(), ".hi2");
}

export function getAuthPath(): string {
  return path.join(getGlobalHi2Dir(), "auth.json");
}

export async function loadAuthStore(): Promise<AuthStore> {
  try {
    const raw = await fs.readFile(getAuthPath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as AuthStore) : {};
  } catch {
    return {};
  }
}

export async function saveAuthKey(providerName: string, apiKey: string): Promise<void> {
  const key = providerName.trim().toLowerCase();
  const store = await loadAuthStore();
  store[key] = apiKey.trim();
  const authPath = getAuthPath();
  await fs.mkdir(path.dirname(authPath), { recursive: true });
  await fs.writeFile(authPath, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
}

export async function removeAuthKey(providerName: string): Promise<boolean> {
  const key = providerName.trim().toLowerCase();
  const store = await loadAuthStore();
  if (!(key in store)) return false;
  delete store[key];
  await fs.writeFile(getAuthPath(), JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
  return true;
}

export async function loadMergedConfig(workspaceDir: string): Promise<Hi2UserConfig> {
  const globalCfg = await readJsonSafe<Hi2UserConfig>(path.join(getGlobalHi2Dir(), "config.json"));
  const projectCfg = await readJsonSafe<Hi2UserConfig>(path.join(workspaceDir, ".hi2", "config.json"));
  return { ...globalCfg, ...projectCfg };
}

export async function saveProjectConfig(workspaceDir: string, patch: Partial<Hi2UserConfig>): Promise<Hi2UserConfig> {
  const cfgPath = path.join(workspaceDir, ".hi2", "config.json");
  const cur = await readJsonSafe<Hi2UserConfig>(cfgPath);
  const next = { ...cur, ...patch };
  await fs.mkdir(path.dirname(cfgPath), { recursive: true });
  await fs.writeFile(cfgPath, JSON.stringify(next, null, 2), "utf8");
  return next;
}

async function readJsonSafe<T extends object>(filePath: string): Promise<Partial<T>> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}
