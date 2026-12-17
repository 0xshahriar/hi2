import fs from "node:fs/promises";
import path from "node:path";
import { applyEditsToSnapshot, HarnessStore, validatePluginSyntax } from "./harness.ts";
import { fetchWithRetry } from "./providers.ts";
import type {
  ExtensionManifest,
  HarnessComponent,
  HarnessEdit,
  InstalledExtensionRecord,
  RegistryEntry,
} from "./types.ts";

export const DEFAULT_EXTENSION_STORE = "0xShahriar/hi2-extensions";

export interface ExtensionManagerOptions {
  workspaceDir: string;
  store?: HarnessStore;
  /** Default store repo (`owner/repo`) or local directory path for offline/custom registries. */
  storeRepo?: string;
}

interface ResolvedBundle {
  manifest: ExtensionManifest;
  sourceLabel: string;
  edits: HarnessEdit[];
}

export class ExtensionManager {
  readonly workspaceDir: string;
  readonly harnessStore: HarnessStore;
  readonly storeRepo: string;
  readonly installedPath: string;

  constructor(opts: ExtensionManagerOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.harnessStore = opts.store ?? new HarnessStore(opts.workspaceDir);
    this.storeRepo = opts.storeRepo || process.env.HI2_EXTENSION_STORE || DEFAULT_EXTENSION_STORE;
    this.installedPath = path.join(opts.workspaceDir, ".hi2", "extensions.json");
  }

  async listInstalled(): Promise<InstalledExtensionRecord[]> {
    try {
      const raw = await fs.readFile(this.installedPath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as InstalledExtensionRecord[]) : [];
    } catch {
      return [];
    }
  }

  private async saveInstalled(records: InstalledExtensionRecord[]): Promise<void> {
    await fs.mkdir(path.dirname(this.installedPath), { recursive: true });
    await fs.writeFile(this.installedPath, JSON.stringify(records, null, 2), "utf8");
  }

  /**
   * Fetches the extension registry from `0xShahriar/hi2-extensions` (or configured custom store).
   */
  async fetchRegistry(signal?: AbortSignal): Promise<RegistryEntry[]> {
    // Support local directory store (great for offline dev & tests)
    if (await isLocalPath(this.storeRepo)) {
      const regFile = path.join(path.resolve(this.storeRepo), "registry.json");
      try {
        const raw = await fs.readFile(regFile, "utf8");
        const data = JSON.parse(raw) as { extensions?: RegistryEntry[] } | RegistryEntry[];
        return Array.isArray(data) ? data : data.extensions || [];
      } catch {
        return [];
      }
    }

    const rawJson = await fetchGithubRawText(this.storeRepo, "registry.json", signal);
    const data = JSON.parse(rawJson) as { extensions?: RegistryEntry[] } | RegistryEntry[];
    return Array.isArray(data) ? data : data.extensions || [];
  }

  async searchStore(query?: string, signal?: AbortSignal): Promise<RegistryEntry[]> {
    const all = await this.fetchRegistry(signal);
    if (!query?.trim()) return all;
    const q = query.trim().toLowerCase();
    return all.filter((e) => {
      const hay = `${e.name} ${e.description} ${(e.tags || []).join(" ")} ${e.author || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  /**
   * Installs an extension from:
   *  1. Default store shorthand (e.g. `tdd-guard` from `0xShahriar/hi2-extensions`)
   *  2. External GitHub repo/path (e.g. `owner/repo` or `owner/repo/extensions/foo` or GitHub URL)
   *  3. Direct HTTPS URL (`.../extension.json`, `.../plugin.ts`, or `.../skill.md`)
   *  4. Local directory or single `.ts`/`.md` file
   */
  async install(source: string, signal?: AbortSignal): Promise<InstalledExtensionRecord> {
    const trimmed = source.trim();
    if (!trimmed) throw new Error("Extension source cannot be empty.");

    const bundle = await this.resolveBundle(trimmed, signal);

    // Validate all plugin files before mutating the live harness
    for (const edit of bundle.edits) {
      if (edit.component === "plugins" && edit.action !== "delete") {
        const check = await validatePluginSyntax(edit.content ?? "", edit.name || "plugin.ts");
        if (!check.valid) {
          throw new Error(`Extension "${bundle.manifest.name}" plugin "${edit.name}" failed syntax check: ${check.error}`);
        }
      }
    }

    await this.harnessStore.ensureInitialized();
    const current = await this.harnessStore.load();
    await this.harnessStore.saveSnapshot(`pre-ext-install:${bundle.manifest.name}`, current);

    const updated = applyEditsToSnapshot(current, bundle.edits);
    await this.harnessStore.save(updated);

    const record: InstalledExtensionRecord = {
      name: bundle.manifest.name,
      version: bundle.manifest.version || "0.1.0",
      description: bundle.manifest.description || "",
      source: bundle.sourceLabel,
      installedAt: new Date().toISOString(),
      components: bundle.edits.map((e) => ({ component: e.component, ...(e.name ? { name: e.name } : {}) })),
    };

    const existing = (await this.listInstalled()).filter((r) => r.name !== record.name);
    existing.push(record);
    await this.saveInstalled(existing);
    return record;
  }

  async remove(name: string): Promise<boolean> {
    const installed = await this.listInstalled();
    const target = installed.find((r) => r.name === name);
    if (!target) return false;

    const current = await this.harnessStore.load();
    await this.harnessStore.saveSnapshot(`pre-ext-remove:${name}`, current);

    const deleteEdits: HarnessEdit[] = target.components
      .filter((c) => ["skills", "scripts", "subagents", "plugins"].includes(c.component) && c.name)
      .map((c) => ({
        component: c.component,
        name: c.name,
        action: "delete",
        rationale: `Removed extension ${name}`,
      }));

    if (deleteEdits.length > 0) {
      const updated = applyEditsToSnapshot(current, deleteEdits);
      await this.harnessStore.save(updated);
    }

    await this.saveInstalled(installed.filter((r) => r.name !== name));
    return true;
  }

  private async resolveBundle(source: string, signal?: AbortSignal): Promise<ResolvedBundle> {
    // 1. Local file or directory
    const resolvedLocal = path.isAbsolute(source) ? source : path.resolve(this.workspaceDir, source);
    if (await pathExists(resolvedLocal)) {
      return this.loadLocalBundle(resolvedLocal);
    }

    // 2. Direct HTTPS URL
    if (/^https?:\/\//i.test(source)) {
      // Convert GitHub repo URL to owner/repo shorthand
      const ghMatch = source.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/[^/]+\/(.+))?\/?$/i);
      if (ghMatch) {
        const repoPath = ghMatch[2] ? `${ghMatch[1]}/${ghMatch[2]}` : ghMatch[1];
        return this.loadGithubBundle(repoPath, signal);
      }
      return this.loadUrlBundle(source, signal);
    }

    // 3. External GitHub `owner/repo` or `owner/repo/subpath`
    if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(\/.+)?$/.test(source)) {
      return this.loadGithubBundle(source, signal);
    }

    // 4. Default store shorthand (`<name>` from `0xShahriar/hi2-extensions` or local store dir)
    return this.loadFromStore(source, signal);
  }

  private async loadFromStore(name: string, signal?: AbortSignal): Promise<ResolvedBundle> {
    // Local directory store support
    if (await isLocalPath(this.storeRepo)) {
      const storeRoot = path.resolve(this.storeRepo);
      const registry = await this.fetchRegistry(signal);
      const entry = registry.find((r) => r.name === name);
      const candidatePath = entry?.path
        ? path.join(storeRoot, entry.path)
        : path.join(storeRoot, "extensions", name);
      if (await pathExists(candidatePath)) {
        const bundle = await this.loadLocalBundle(candidatePath);
        return { ...bundle, sourceLabel: `store:${this.storeRepo}/${name}` };
      }
      throw new Error(`Extension "${name}" not found in local store ${this.storeRepo}.`);
    }

    // Remote GitHub store (`0xShahriar/hi2-extensions`)
    let subPath = `extensions/${name}`;
    try {
      const registry = await this.fetchRegistry(signal);
      const entry = registry.find((r) => r.name === name);
      if (entry?.url) return this.loadUrlBundle(entry.url, signal);
      if (entry?.path) subPath = entry.path.replace(/^\/+/, "");
    } catch {
      // Registry fetch failed; still try direct `extensions/<name>/extension.json`
    }

    const bundle = await this.loadGithubBundle(`${this.storeRepo}/${subPath}`, signal);
    return { ...bundle, sourceLabel: `store:${this.storeRepo}/${name}` };
  }

  private async loadLocalBundle(targetPath: string): Promise<ResolvedBundle> {
    const stat = await fs.stat(targetPath);
    if (stat.isFile()) {
      const content = await fs.readFile(targetPath, "utf8");
      const base = path.basename(targetPath);
      return buildSingleFileBundle(base, content, targetPath);
    }

    const manifestPath = path.join(targetPath, "extension.json");
    let manifest: ExtensionManifest;
    const edits: HarnessEdit[] = [];

    if (await pathExists(manifestPath)) {
      manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as ExtensionManifest;
      await this.collectManifestEdits(
        manifest,
        async (relPath) => fs.readFile(path.join(targetPath, relPath), "utf8"),
        edits
      );
    } else {
      manifest = {
        name: path.basename(targetPath),
        version: "0.1.0",
        description: `Local extension from ${path.basename(targetPath)}`,
      };
      // Auto-discover Harness² subdirectories
      for (const comp of ["skills", "scripts", "subagents", "plugins"] as const) {
        const subDir = path.join(targetPath, comp);
        if (!(await pathExists(subDir))) continue;
        const entries = await fs.readdir(subDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const content = await fs.readFile(path.join(subDir, entry.name), "utf8");
          const key = comp === "skills" && entry.name.endsWith(".md")
            ? entry.name.slice(0, -3)
            : comp === "subagents" && entry.name.endsWith(".json")
              ? entry.name.slice(0, -5)
              : entry.name;
          edits.push({
            component: comp,
            name: key,
            action: "replace",
            content,
            rationale: `Installed from local extension ${manifest.name}`,
          });
        }
      }
      for (const [file, comp] of [
        ["guardrails.md", "guardrails"],
        ["tool_guidance.md", "tool_guidance"],
      ] as Array<[string, HarnessComponent]>) {
        const full = path.join(targetPath, file);
        if (await pathExists(full)) {
          edits.push({
            component: comp,
            action: "append",
            content: await fs.readFile(full, "utf8"),
            rationale: `Installed from local extension ${manifest.name}`,
          });
        }
      }
    }

    if (edits.length === 0) {
      throw new Error(`No installable Harness² files found in ${targetPath}.`);
    }
    return { manifest, sourceLabel: `local:${targetPath}`, edits };
  }

  private async loadUrlBundle(url: string, signal?: AbortSignal): Promise<ResolvedBundle> {
    const res = await fetchWithRetry(url, { method: "GET" }, { signal, retries: 2 });
    if (!res.ok) throw new Error(`Failed to fetch extension from ${url} (HTTP ${res.status})`);
    const text = await res.text();
    const pathname = new URL(url).pathname;
    const base = path.basename(pathname) || "extension";

    if (!pathname.endsWith(".json")) {
      return buildSingleFileBundle(base, text, url);
    }

    const manifest = JSON.parse(text) as ExtensionManifest;
    const baseUrl = url.slice(0, url.lastIndexOf("/") + 1);
    const edits: HarnessEdit[] = [];

    await this.collectManifestEdits(
      manifest,
      async (relPath) => {
        const fileUrl = /^https?:\/\//i.test(relPath) ? relPath : new URL(relPath, baseUrl).href;
        const r = await fetchWithRetry(fileUrl, { method: "GET" }, { signal, retries: 2 });
        if (!r.ok) throw new Error(`Failed to fetch ${fileUrl} (HTTP ${r.status})`);
        return r.text();
      },
      edits
    );

    if (edits.length === 0) throw new Error(`Manifest at ${url} defines no files.`);
    return { manifest, sourceLabel: url, edits };
  }

  private async loadGithubBundle(repoAndPath: string, signal?: AbortSignal): Promise<ResolvedBundle> {
    const parts = repoAndPath.split("/").filter(Boolean);
    const repo = `${parts[0]}/${parts[1]}`;
    const subDir = parts.slice(2).join("/");
    const manifestRel = subDir ? `${subDir}/extension.json` : "extension.json";

    const rawManifest = await fetchGithubRawText(repo, manifestRel, signal);
    const manifest = JSON.parse(rawManifest) as ExtensionManifest;
    const edits: HarnessEdit[] = [];

    await this.collectManifestEdits(
      manifest,
      async (relPath) => {
        const joined = subDir ? `${subDir}/${relPath.replace(/^\/+/, "")}` : relPath.replace(/^\/+/, "");
        return fetchGithubRawText(repo, joined, signal);
      },
      edits
    );

    if (edits.length === 0) throw new Error(`Extension manifest in ${repoAndPath} defines no files.`);
    return { manifest, sourceLabel: `github:${repoAndPath}`, edits };
  }

  private async collectManifestEdits(
    manifest: ExtensionManifest,
    readFileFn: (relPath: string) => Promise<string>,
    edits: HarnessEdit[]
  ): Promise<void> {
    const files = manifest.files || {};
    for (const comp of ["skills", "scripts", "subagents", "plugins"] as const) {
      const map = files[comp];
      if (!map) continue;
      for (const [name, relPath] of Object.entries(map)) {
        const content = await readFileFn(relPath);
        edits.push({
          component: comp,
          name,
          action: "replace",
          content,
          rationale: `Installed from extension ${manifest.name}`,
        });
      }
    }
    if (files.guardrails) {
      edits.push({
        component: "guardrails",
        action: "append",
        content: await readFileFn(files.guardrails),
        rationale: `Installed from extension ${manifest.name}`,
      });
    }
    if (files.tool_guidance) {
      edits.push({
        component: "tool_guidance",
        action: "append",
        content: await readFileFn(files.tool_guidance),
        rationale: `Installed from extension ${manifest.name}`,
      });
    }
  }
}

function buildSingleFileBundle(filename: string, content: string, sourceLabel: string): ResolvedBundle {
  const ext = path.extname(filename).toLowerCase();
  const baseName = filename.slice(0, ext ? -ext.length : undefined) || "extension";

  if (ext === ".ts" || ext === ".js" || ext === ".mjs") {
    return {
      manifest: { name: baseName, version: "0.1.0", description: `Plugin ${filename}` },
      sourceLabel,
      edits: [
        {
          component: "plugins",
          name: filename,
          action: "replace",
          content,
          rationale: `Installed single-file plugin ${filename}`,
        },
      ],
    };
  }
  if (ext === ".md") {
    return {
      manifest: { name: baseName, version: "0.1.0", description: `Skill ${filename}` },
      sourceLabel,
      edits: [
        {
          component: "skills",
          name: baseName,
          action: "replace",
          content,
          rationale: `Installed single-file skill ${filename}`,
        },
      ],
    };
  }
  throw new Error(`Unsupported single-file extension "${filename}". Expected extension.json, .ts/.js/.mjs, or .md.`);
}

async function fetchGithubRawText(repo: string, filePath: string, signal?: AbortSignal): Promise<string> {
  const cleanPath = filePath.replace(/^\/+/, "");
  const branches = ["main", "master"];
  let lastStatus = 0;

  for (const branch of branches) {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/${cleanPath}`;
    const res = await fetchWithRetry(url, { method: "GET" }, { signal, retries: 1 });
    if (res.ok) return res.text();
    lastStatus = res.status;
  }
  throw new Error(`Could not fetch ${repo}/${cleanPath} from GitHub (HTTP ${lastStatus})`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isLocalPath(spec: string): Promise<boolean> {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("~")) {
    return pathExists(path.resolve(spec));
  }
  return false;
}
