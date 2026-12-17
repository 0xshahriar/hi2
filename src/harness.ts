import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type {
  HarnessEdit,
  HarnessPlugin,
  HarnessSnapshot,
  HarnessSnapshotRecord,
  SubagentSpec,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_SYSTEM_PROMPT = `You are hi2, a minimalist, highly capable coding agent.
You operate directly on the workspace using your tools. Be concise, accurate, and verify changes before concluding.`;

export const DEFAULT_GUARDRAILS = `- Read existing files before editing them.
- Keep edits minimal and focused on the user's request.
- Never claim a command or test succeeded without running it.`;

export const DEFAULT_TOOL_GUIDANCE = `- read: inspect files with line ranges when large.
- edit: prefer targeted replacements for existing files.
- write: create new files or full rewrites.
- bash: run tests, git, and build commands.`;

export function createDefaultSnapshot(): HarnessSnapshot {
  return {
    system_prompt: DEFAULT_SYSTEM_PROMPT,
    guardrails: DEFAULT_GUARDRAILS,
    memory: "",
    tool_guidance: DEFAULT_TOOL_GUIDANCE,
    skills: {},
    scripts: {},
    subagents: {},
    plugins: {},
  };
}

export function cloneSnapshot(s: HarnessSnapshot): HarnessSnapshot {
  return {
    system_prompt: s.system_prompt,
    guardrails: s.guardrails,
    memory: s.memory,
    tool_guidance: s.tool_guidance,
    skills: { ...s.skills },
    scripts: { ...s.scripts },
    subagents: Object.fromEntries(Object.entries(s.subagents).map(([k, v]) => [k, { ...v }])),
    plugins: { ...s.plugins },
  };
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "item";
}

/**
 * Validates TypeScript/JavaScript plugin source syntax using `node --check`.
 */
export async function validatePluginSyntax(
  code: string,
  filename = "plugin.ts"
): Promise<{ valid: boolean; error?: string }> {
  const ext = /\.(ts|js|mjs)$/.test(filename) ? path.extname(filename) : ".ts";
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hi2-plugcheck-"));
  const tmpFile = path.join(tmpDir, `check${ext}`);
  try {
    await fs.writeFile(tmpFile, code, "utf8");
    await execFileAsync(process.execPath, ["--check", tmpFile], { timeout: 5000 });
    return { valid: true };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { valid: false, error: (e.stderr || e.message || "Syntax error").trim().slice(0, 300) };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Purely applies a list of Harness² component edits to a snapshot, returning a new snapshot.
 */
export function applyEditsToSnapshot(base: HarnessSnapshot, edits: HarnessEdit[]): HarnessSnapshot {
  const next = cloneSnapshot(base);

  for (const edit of edits) {
    const content = edit.content ?? "";
    switch (edit.component) {
      case "system_prompt":
      case "guardrails":
      case "memory":
      case "tool_guidance": {
        if (edit.action === "delete") {
          next[edit.component] = "";
        } else if (edit.action === "append") {
          const cur = next[edit.component].trim();
          if (content.trim() && !cur.includes(content.trim())) {
            next[edit.component] = cur ? `${cur}\n${content.trim()}` : content.trim();
          }
        } else {
          next[edit.component] = content;
        }
        break;
      }

      case "skills":
      case "scripts":
      case "plugins": {
        let key = sanitizeName(edit.name || "default");
        if (edit.component === "skills" && key.endsWith(".md")) key = key.slice(0, -3);
        if (edit.action === "delete") {
          delete next[edit.component][key];
        } else if (edit.action === "append") {
          const cur = (next[edit.component][key] || "").trim();
          next[edit.component][key] = cur ? `${cur}\n${content}` : content;
        } else {
          next[edit.component][key] = content;
        }
        break;
      }

      case "subagents": {
        let key = sanitizeName(edit.name || "helper");
        if (key.endsWith(".json")) key = key.slice(0, -5);
        if (edit.action === "delete") {
          delete next.subagents[key];
        } else {
          try {
            const parsed = JSON.parse(content) as Partial<SubagentSpec>;
            next.subagents[key] = {
              name: parsed.name || key,
              description: parsed.description || `Specialized subagent ${key}`,
              systemPrompt: parsed.systemPrompt || content,
              tools: parsed.tools,
              maxSteps: parsed.maxSteps ?? 6,
            };
          } catch {
            next.subagents[key] = {
              name: key,
              description: `Specialized subagent ${key}`,
              systemPrompt: content,
              maxSteps: 6,
            };
          }
        }
        break;
      }
    }
  }

  return next;
}

/**
 * Produces a concise human-readable diff between two HarnessSnapshots.
 */
export function diffSnapshots(before: HarnessSnapshot, after: HarnessSnapshot): string {
  const lines: string[] = [];

  for (const key of ["system_prompt", "guardrails", "memory", "tool_guidance"] as const) {
    if (before[key] !== after[key]) {
      const bLines = before[key].split(/\r?\n/).filter(Boolean);
      const aLines = after[key].split(/\r?\n/).filter(Boolean);
      const removed = bLines.filter((l) => !aLines.includes(l));
      const added = aLines.filter((l) => !bLines.includes(l));
      lines.push(`[${key}]`);
      for (const r of removed) lines.push(`  - ${r}`);
      for (const a of added) lines.push(`  + ${a}`);
    }
  }

  for (const key of ["skills", "scripts", "plugins"] as const) {
    const keys = new Set([...Object.keys(before[key]), ...Object.keys(after[key])]);
    for (const name of keys) {
      const bVal = before[key][name];
      const aVal = after[key][name];
      if (bVal === aVal) continue;
      if (bVal === undefined) lines.push(`[${key}/${name}] + added (${aVal.length} chars)`);
      else if (aVal === undefined) lines.push(`[${key}/${name}] - removed`);
      else lines.push(`[${key}/${name}] ~ modified (${bVal.length} -> ${aVal.length} chars)`);
    }
  }

  const subKeys = new Set([...Object.keys(before.subagents), ...Object.keys(after.subagents)]);
  for (const name of subKeys) {
    const bVal = JSON.stringify(before.subagents[name] ?? null);
    const aVal = JSON.stringify(after.subagents[name] ?? null);
    if (bVal !== aVal) {
      lines.push(`[subagents/${name}] ${before.subagents[name] ? (after.subagents[name] ? "~ modified" : "- removed") : "+ added"}`);
    }
  }

  return lines.length > 0 ? lines.join("\n") : "(no differences)";
}

/**
 * Compiles the 8 isolated Harness² components into a clean, compact system prompt.
 */
export function compileSystemPrompt(snapshot: HarnessSnapshot): string {
  const sections: string[] = [snapshot.system_prompt.trim()];

  if (snapshot.guardrails.trim()) {
    sections.push(`## Guardrails\n${snapshot.guardrails.trim()}`);
  }
  if (snapshot.tool_guidance.trim()) {
    sections.push(`## Tool Guidance\n${snapshot.tool_guidance.trim()}`);
  }
  if (snapshot.memory.trim()) {
    sections.push(`## Memory\n${snapshot.memory.trim()}`);
  }

  const skillEntries = Object.entries(snapshot.skills);
  if (skillEntries.length > 0) {
    const rendered = skillEntries.map(([name, body]) => `### Skill: ${name}\n${body.trim()}`).join("\n\n");
    sections.push(`## Skills\n${rendered}`);
  }

  const scriptNames = Object.keys(snapshot.scripts);
  if (scriptNames.length > 0) {
    sections.push(`## Helper Scripts (invoke via run_script)\n${scriptNames.map((n) => `- ${n}`).join("\n")}`);
  }

  const subagentEntries = Object.values(snapshot.subagents);
  if (subagentEntries.length > 0) {
    sections.push(
      `## Subagents (invoke via delegate_subagent)\n${subagentEntries
        .map((s) => `- ${s.name}: ${s.description}`)
        .join("\n")}`
    );
  }

  return sections.filter(Boolean).join("\n\n");
}

/**
 * Hot-loads TypeScript/JS middleware plugins from any plugins directory.
 */
export async function loadPluginsFromDir(pluginsDir: string): Promise<HarnessPlugin[]> {
  const loaded: HarnessPlugin[] = [];
  try {
    const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(ts|js|mjs)$/.test(entry.name)) continue;
      const fullPath = path.join(pluginsDir, entry.name);
      try {
        const mod = await import(`${pathToFileURL(fullPath).href}?t=${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
        const plugin: HarnessPlugin | undefined = mod.default || mod.plugin;
        if (plugin && typeof plugin === "object") {
          loaded.push({ name: plugin.name || entry.name, ...plugin });
        }
      } catch {
        // Skip broken plugin cleanly so harness never crashes
      }
    }
  } catch {
    // No plugins yet
  }
  return loaded;
}

/**
 * Disk-backed store for Harness²'s 8 editable components inside `.hi2/harness/`
 * plus hash-addressed rollback snapshots under `.hi2/flavour/snapshots/`.
 */
export class HarnessStore {
  readonly workspaceDir: string;
  readonly harnessDir: string;
  readonly snapshotsDir: string;

  constructor(workspaceDir: string, harnessDir?: string) {
    this.workspaceDir = workspaceDir;
    this.harnessDir = harnessDir || path.join(workspaceDir, ".hi2", "harness");
    this.snapshotsDir = path.join(workspaceDir, ".hi2", "flavour", "snapshots");
  }

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(this.harnessDir, { recursive: true });
    for (const sub of ["skills", "scripts", "subagents", "plugins"]) {
      await fs.mkdir(path.join(this.harnessDir, sub), { recursive: true });
    }
    const defaults: Array<[string, string]> = [
      ["system_prompt.md", DEFAULT_SYSTEM_PROMPT],
      ["guardrails.md", DEFAULT_GUARDRAILS],
      ["memory.md", ""],
      ["tool_guidance.md", DEFAULT_TOOL_GUIDANCE],
    ];
    for (const [file, content] of defaults) {
      const full = path.join(this.harnessDir, file);
      try {
        await fs.access(full);
      } catch {
        await fs.writeFile(full, content, "utf8");
      }
    }
  }

  async load(): Promise<HarnessSnapshot> {
    await this.ensureInitialized();
    const readText = async (file: string, fallback = "") => {
      try {
        return await fs.readFile(path.join(this.harnessDir, file), "utf8");
      } catch {
        return fallback;
      }
    };

    const readDirMap = async (sub: string, stripExt?: string): Promise<Record<string, string>> => {
      const dir = path.join(this.harnessDir, sub);
      const out: Record<string, string> = {};
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const key = stripExt && entry.name.endsWith(stripExt) ? entry.name.slice(0, -stripExt.length) : entry.name;
          out[key] = await fs.readFile(path.join(dir, entry.name), "utf8");
        }
      } catch {
        // empty
      }
      return out;
    };

    const rawSubagents = await readDirMap("subagents", ".json");
    const subagents: Record<string, SubagentSpec> = {};
    for (const [k, raw] of Object.entries(rawSubagents)) {
      try {
        subagents[k] = JSON.parse(raw) as SubagentSpec;
      } catch {
        // skip invalid
      }
    }

    return {
      system_prompt: await readText("system_prompt.md", DEFAULT_SYSTEM_PROMPT),
      guardrails: await readText("guardrails.md", DEFAULT_GUARDRAILS),
      memory: await readText("memory.md", ""),
      tool_guidance: await readText("tool_guidance.md", DEFAULT_TOOL_GUIDANCE),
      skills: await readDirMap("skills", ".md"),
      scripts: await readDirMap("scripts"),
      subagents,
      plugins: await readDirMap("plugins"),
    };
  }

  async save(snapshot: HarnessSnapshot): Promise<void> {
    await this.ensureInitialized();
    await fs.writeFile(path.join(this.harnessDir, "system_prompt.md"), snapshot.system_prompt, "utf8");
    await fs.writeFile(path.join(this.harnessDir, "guardrails.md"), snapshot.guardrails, "utf8");
    await fs.writeFile(path.join(this.harnessDir, "memory.md"), snapshot.memory, "utf8");
    await fs.writeFile(path.join(this.harnessDir, "tool_guidance.md"), snapshot.tool_guidance, "utf8");

    await this.syncDir("skills", snapshot.skills, ".md");
    await this.syncDir("scripts", snapshot.scripts, "");
    await this.syncDir("plugins", snapshot.plugins, "");

    const subagentJsonMap: Record<string, string> = {};
    for (const [k, spec] of Object.entries(snapshot.subagents)) {
      subagentJsonMap[k] = JSON.stringify(spec, null, 2);
    }
    await this.syncDir("subagents", subagentJsonMap, ".json");
  }

  async saveSnapshot(reason: string, snapshot?: HarnessSnapshot): Promise<HarnessSnapshotRecord> {
    const snap = snapshot ?? (await this.load());
    const id = `snap_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const record: HarnessSnapshotRecord = {
      id,
      timestamp: new Date().toISOString(),
      reason,
      snapshot: snap,
    };
    await fs.mkdir(this.snapshotsDir, { recursive: true });
    await fs.writeFile(path.join(this.snapshotsDir, `${id}.json`), JSON.stringify(record, null, 2), "utf8");
    return record;
  }

  async listSnapshots(limit = 15): Promise<HarnessSnapshotRecord[]> {
    try {
      const entries = await fs.readdir(this.snapshotsDir, { withFileTypes: true });
      const records: HarnessSnapshotRecord[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const raw = await fs.readFile(path.join(this.snapshotsDir, entry.name), "utf8");
          records.push(JSON.parse(raw) as HarnessSnapshotRecord);
        } catch {
          // ignore corrupted snapshot
        }
      }
      return records.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, limit);
    } catch {
      return [];
    }
  }

  async getSnapshot(idPrefix?: string): Promise<HarnessSnapshotRecord | null> {
    const all = await this.listSnapshots(50);
    if (all.length === 0) return null;
    if (!idPrefix) return all[0];
    return all.find((r) => r.id === idPrefix || r.id.startsWith(idPrefix)) ?? null;
  }

  async rollback(idPrefix?: string): Promise<HarnessSnapshotRecord | null> {
    const target = await this.getSnapshot(idPrefix);
    if (!target) return null;
    await this.save(target.snapshot);
    return target;
  }

  private async syncDir(sub: string, items: Record<string, string>, ext: string): Promise<void> {
    const dir = path.join(this.harnessDir, sub);
    await fs.mkdir(dir, { recursive: true });
    const expectedFiles = new Set<string>();

    for (const [key, content] of Object.entries(items)) {
      const filename = ext && !key.endsWith(ext) ? `${key}${ext}` : key;
      expectedFiles.add(filename);
      await fs.writeFile(path.join(dir, filename), content, "utf8");
    }

    const existing = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of existing) {
      if (entry.isFile() && !expectedFiles.has(entry.name)) {
        await fs.unlink(path.join(dir, entry.name));
      }
    }
  }

  async loadPlugins(): Promise<HarnessPlugin[]> {
    return loadPluginsFromDir(path.join(this.harnessDir, "plugins"));
  }

  summarize(snapshot: HarnessSnapshot): string {
    return [
      `Harness² 8-Component State (${this.harnessDir}):`,
      `  1. system_prompt : ${snapshot.system_prompt.length} chars`,
      `  2. guardrails    : ${snapshot.guardrails.split(/\r?\n/).filter(Boolean).length} lines`,
      `  3. memory        : ${snapshot.memory.split(/\r?\n/).filter(Boolean).length} lines`,
      `  4. tool_guidance : ${snapshot.tool_guidance.split(/\r?\n/).filter(Boolean).length} lines`,
      `  5. skills        : ${Object.keys(snapshot.skills).join(", ") || "(none)"}`,
      `  6. scripts       : ${Object.keys(snapshot.scripts).join(", ") || "(none)"}`,
      `  7. subagents     : ${Object.keys(snapshot.subagents).join(", ") || "(none)"}`,
      `  8. plugins       : ${Object.keys(snapshot.plugins).join(", ") || "(none)"}`,
    ].join("\n");
  }
}
