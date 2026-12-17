import fs from "node:fs/promises";
import path from "node:path";
import { getGlobalHi2Dir } from "./config.ts";
import { truncateOutput } from "./tools.ts";

export interface LoadedContext {
  agentsInstructions: string[];
  systemOverrides: string[];
  loadedPaths: string[];
}

/**
 * Pi-style hierarchical context file auto-loader:
 * Reads AGENTS.md, HI2.md, and SYSTEM.md from ~/.hi2/, workspace root, and .hi2/.
 */
export async function loadContextFiles(workspaceDir: string): Promise<LoadedContext> {
  const globalDir = getGlobalHi2Dir();
  const searchDirs = [globalDir, workspaceDir, path.join(workspaceDir, ".hi2")];

  const agentsInstructions: string[] = [];
  const systemOverrides: string[] = [];
  const loadedPaths: string[] = [];

  for (const dir of searchDirs) {
    for (const fname of ["AGENTS.md", "HI2.md"]) {
      const full = path.join(dir, fname);
      const content = await readTextSafe(full);
      if (content) {
        agentsInstructions.push(`<!-- ${full} -->\n${content}`);
        loadedPaths.push(full);
      }
    }
    const sysPath = path.join(dir, "SYSTEM.md");
    const sysContent = await readTextSafe(sysPath);
    if (sysContent) {
      systemOverrides.push(sysContent);
      loadedPaths.push(sysPath);
    }
  }

  return { agentsInstructions, systemOverrides, loadedPaths };
}

/**
 * Expands `@path/to/file` references in a user prompt (Pi-style inline file attachment).
 */
export async function expandFileReferences(
  workspaceDir: string,
  prompt: string
): Promise<{ prompt: string; attachedFiles: string[] }> {
  const regex = /(?:^|\s)@([a-zA-Z0-9._/\-]+)/g;
  const attachedFiles: string[] = [];
  const attachments: string[] = [];
  const seen = new Set<string>();

  for (const match of prompt.matchAll(regex)) {
    const rel = match[1];
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const full = path.resolve(workspaceDir, rel);
    try {
      const stat = await fs.stat(full);
      if (!stat.isFile()) continue;
      const raw = await fs.readFile(full, "utf8");
      attachedFiles.push(rel);
      attachments.push(`--- @${rel} ---\n${truncateOutput(raw, 8000)}`);
    } catch {
      // Leave unresolved @mentions untouched (e.g. emails or decorators)
    }
  }

  if (attachments.length === 0) return { prompt, attachedFiles };
  return {
    prompt: `${prompt}\n\n<attached_files>\n${attachments.join("\n\n")}\n</attached_files>`,
    attachedFiles,
  };
}

/**
 * Loads Pi-style prompt templates from ~/.hi2/templates/*.md and .hi2/templates/*.md.
 */
export async function loadPromptTemplates(workspaceDir: string): Promise<Record<string, string>> {
  const dirs = [path.join(getGlobalHi2Dir(), "templates"), path.join(workspaceDir, ".hi2", "templates")];
  const templates: Record<string, string> = {};

  for (const dir of dirs) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const name = entry.name.slice(0, -3);
        const content = await readTextSafe(path.join(dir, entry.name));
        if (content) templates[name] = content;
      }
    } catch {
      // No templates dir yet
    }
  }
  return templates;
}

export function renderPromptTemplate(template: string, input: string): string {
  if (template.includes("{{input}}")) {
    return template.replaceAll("{{input}}", input);
  }
  return input ? `${template.trim()}\n\n${input}` : template.trim();
}

async function readTextSafe(filePath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}
