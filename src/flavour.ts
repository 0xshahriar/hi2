import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runAgentTurn } from "./agent.ts";
import type { AgentRunResult } from "./agent.ts";
import {
  applyEditsToSnapshot,
  HarnessStore,
  loadPluginsFromDir,
  validatePluginSyntax,
} from "./harness.ts";
import type {
  BenchTask,
  BenchTaskResult,
  ExperienceEntry,
  FlavourCandidate,
  FlavourConfig,
  FlavourMode,
  HarnessEdit,
  HarnessSnapshot,
  LLMProvider,
  ProbeTrace,
  TrajectoryStep,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_FLAVOUR_CONFIG: FlavourConfig = {
  enabled: true,
  mode: "auto",
  rounds: 1,
  candidates: 2,
  probeMaxSteps: 5,
  parallel: true,
  distillExperience: true,
  useGlobalExperience: true,
  maxComponentLines: 24,
  autoRollback: true,
};

export interface FlavourRunReport {
  round: number;
  effectiveMode: "full" | "light";
  retrievedExperiences: number;
  candidatesProposed: number;
  probes: ProbeTrace[];
  winnerCandidateId: string;
  appliedEdits: HarnessEdit[];
  rejectedPluginEdits: string[];
  lesson: string;
  scoreDelta: number;
  durationMs: number;
  preCommitSnapshotId?: string;
  baselineToolErrors?: number;
  baselineSucceeded?: boolean;
  compactedComponents?: string[];
  usedGitWorktree?: boolean;
}

export interface FlavourHistoryRecord {
  id: string;
  timestamp: string;
  task: string;
  mode: "full" | "light";
  winnerCandidateId: string;
  appliedEdits: HarnessEdit[];
  lesson: string;
  scoreDelta: number;
  snapshotId?: string;
  rolledBack?: boolean;
}

const CODING_TASK_RE =
  /\b(build|create|implement|fix|debug|refactor|edit|write|test|upgrade|add|remove|delete|migrate|optimize|patch|deploy|install|script|plugin|skill|bug|error|fail|ci|git|pr|commit|function|class|module|api|cli|endpoint)\b/i;

export function classifyFlavourMode(task: string, configuredMode: FlavourMode): "full" | "light" {
  if (configuredMode === "full") return "full";
  if (configuredMode === "light") return "light";
  const trimmed = task.trim();
  if (trimmed.length >= 60 || CODING_TASK_RE.test(trimmed)) return "full";
  return "light";
}

export function resolveGlobalHi2Dir(): string {
  return process.env.HI2_HOME || path.join(os.homedir(), ".hi2");
}

/**
 * Flavour: Harness²-inspired always-evolving recursive self-improvement engine.
 */
export class FlavourEngine {
  readonly flavourDir: string;
  readonly experiencePath: string;
  readonly globalExperiencePath: string;
  readonly historyPath: string;
  config: FlavourConfig;

  constructor(workspaceDir: string, config?: Partial<FlavourConfig>) {
    this.flavourDir = path.join(workspaceDir, ".hi2", "flavour");
    this.experiencePath = path.join(this.flavourDir, "experience.jsonl");
    this.globalExperiencePath = path.join(resolveGlobalHi2Dir(), "flavour", "experience.jsonl");
    this.historyPath = path.join(this.flavourDir, "history.jsonl");
    this.config = { ...DEFAULT_FLAVOUR_CONFIG, ...config };
  }

  private async readJsonl<T>(filePath: string): Promise<T[]> {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T);
    } catch {
      return [];
    }
  }

  async loadExperiences(includeGlobal = this.config.useGlobalExperience): Promise<ExperienceEntry[]> {
    const project = (await this.readJsonl<ExperienceEntry>(this.experiencePath)).map((e) => ({
      ...e,
      scope: "project" as const,
    }));
    if (!includeGlobal) return project;
    const global = (await this.readJsonl<ExperienceEntry>(this.globalExperiencePath)).map((e) => ({
      ...e,
      scope: "global" as const,
    }));
    const seen = new Set(project.map((p) => p.id));
    return [...global.filter((g) => !seen.has(g.id)), ...project];
  }

  async loadHistory(limit = 10): Promise<FlavourHistoryRecord[]> {
    const all = await this.readJsonl<FlavourHistoryRecord>(this.historyPath);
    return all.slice(-limit);
  }

  async retrieveExperience(task: string, limit = 5): Promise<ExperienceEntry[]> {
    const entries = await this.loadExperiences();
    if (entries.length === 0) return [];
    const tokens = new Set(
      task
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 2)
    );

    const scored = entries.map((e, idx) => {
      const hay = `${e.taskSummary} ${e.lesson} ${e.tags.join(" ")}`.toLowerCase();
      let overlap = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) overlap++;
      }
      const scopeBonus = e.scope === "project" ? 0.3 : 0;
      const recencyBonus = (idx / Math.max(1, entries.length)) * 0.25;
      const score = overlap + (e.scoreDelta || 0) + scopeBonus + recencyBonus;
      return { entry: e, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.entry);
  }

  private async appendExperience(entry: ExperienceEntry): Promise<void> {
    await fs.mkdir(this.flavourDir, { recursive: true });
    await fs.appendFile(this.experiencePath, `${JSON.stringify({ ...entry, scope: "project" })}\n`, "utf8");
    if (this.config.useGlobalExperience) {
      try {
        await fs.mkdir(path.dirname(this.globalExperiencePath), { recursive: true });
        await fs.appendFile(
          this.globalExperiencePath,
          `${JSON.stringify({ ...entry, scope: "global" })}\n`,
          "utf8"
        );
      } catch {
        // Non-fatal if home dir is read-only
      }
    }
  }

  /**
   * Filters out any plugin edits with invalid TypeScript/JS syntax before probing or committing.
   */
  private async filterValidEdits(
    edits: HarnessEdit[]
  ): Promise<{ valid: HarnessEdit[]; rejectedPlugins: string[] }> {
    const valid: HarnessEdit[] = [];
    const rejectedPlugins: string[] = [];

    for (const edit of edits) {
      if (edit.component === "plugins" && edit.action !== "delete") {
        const check = await validatePluginSyntax(edit.content ?? "", edit.name || "plugin.ts");
        if (!check.valid) {
          rejectedPlugins.push(`${edit.name || "plugin.ts"}: ${check.error || "invalid syntax"}`);
          continue;
        }
      }
      valid.push(edit);
    }

    return { valid, rejectedPlugins };
  }

  /**
   * Runs Flavour evolution for a task.
   * - In `full` mode (or `auto` on coding/multi-step tasks): Propose -> Probe (isolated worktree/sandbox with live plugins & objective signals) -> Contrastive Compose -> Commit + Snapshot + Anti-Bloat Compaction.
   * - In `light` mode (or `auto` on simple read/chat tasks): retrieves Experience Library context without sandbox probing (call `distillAfterLightTurn` after execution).
   */
  async evolveForTask(opts: {
    provider: LLMProvider;
    workspaceDir: string;
    store: HarnessStore;
    task: string;
    signal?: AbortSignal;
    onStatus?: (msg: string) => void;
  }): Promise<{ snapshot: HarnessSnapshot; reports: FlavourRunReport[]; retrievedExperiences: ExperienceEntry[] }> {
    let currentSnapshot = await opts.store.load();
    const reports: FlavourRunReport[] = [];

    if (!this.config.enabled || this.config.rounds <= 0) {
      return { snapshot: currentSnapshot, reports, retrievedExperiences: [] };
    }

    const experiences = await this.retrieveExperience(opts.task, 5);
    const effectiveMode = classifyFlavourMode(opts.task, this.config.mode);

    if (effectiveMode === "light") {
      opts.onStatus?.(
        `[flavour:light] seeded ${experiences.length} experience(s) (skipping sandbox probes for fast turn)`
      );
      reports.push({
        round: 1,
        effectiveMode: "light",
        retrievedExperiences: experiences.length,
        candidatesProposed: 0,
        probes: [],
        winnerCandidateId: "baseline",
        appliedEdits: [],
        rejectedPluginEdits: [],
        lesson: "",
        scoreDelta: 0,
        durationMs: 0,
      });
      return { snapshot: currentSnapshot, reports, retrievedExperiences: experiences };
    }

    for (let round = 1; round <= this.config.rounds; round++) {
      if (opts.signal?.aborted) break;
      const roundStart = Date.now();
      opts.onStatus?.(
        `[flavour:full] round ${round}/${this.config.rounds}: proposing ${this.config.candidates} candidate flavours...`
      );

      // 1. PROPOSE
      const rawCandidates = await this.proposeCandidates(
        opts.provider,
        currentSnapshot,
        opts.task,
        experiences,
        opts.signal
      );

      // Validate candidate plugin edits before probing
      const candidates: FlavourCandidate[] = [];
      const rejectedPluginEdits: string[] = [];
      for (const cand of rawCandidates) {
        const { valid, rejectedPlugins } = await this.filterValidEdits(cand.edits);
        rejectedPluginEdits.push(...rejectedPlugins);
        candidates.push({ ...cand, edits: valid });
      }

      // 2. PROBE (isolated git worktree or temp sandbox with live candidate plugins + objective signals)
      opts.onStatus?.(
        `[flavour:full] probing ${candidates.length} candidates + baseline in isolated sandbox...`
      );
      const { traces: probes, usedGitWorktree } = await this.probeCandidates(
        opts.provider,
        opts.workspaceDir,
        currentSnapshot,
        opts.task,
        candidates,
        opts.signal
      );

      const baselineProbe = probes.find((p) => p.candidateId === "baseline");

      // 3. COMPOSE (contrastive evaluation)
      opts.onStatus?.(`[flavour:full] composing winning structural edits...`);
      const composed = await this.composeEdits(
        opts.provider,
        currentSnapshot,
        opts.task,
        candidates,
        probes,
        opts.signal
      );

      const { valid: validComposedEdits, rejectedPlugins: rejectedComposed } = await this.filterValidEdits(
        composed.composedEdits
      );
      rejectedPluginEdits.push(...rejectedComposed);

      let preCommitSnapshotId: string | undefined;
      let compactedComponents: string[] = [];

      if (validComposedEdits.length > 0) {
        const snapRec = await opts.store.saveSnapshot(`pre-flavour:${composed.winnerCandidateId}`, currentSnapshot);
        preCommitSnapshotId = snapRec.id;
        currentSnapshot = applyEditsToSnapshot(currentSnapshot, validComposedEdits);
        await opts.store.save(currentSnapshot);

        // 4. ANTI-BLOAT COMPACTION if any single-file component grew past budget
        const compactRes = await this.compactHarnessIfNeeded(opts.provider, opts.store, currentSnapshot, false, opts.signal);
        currentSnapshot = compactRes.snapshot;
        compactedComponents = compactRes.compactedComponents;
      }

      // 5. DISTILL into Experience Library + Audit Log
      await fs.mkdir(this.flavourDir, { recursive: true });
      const historyRec: FlavourHistoryRecord = {
        id: `flv_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
        timestamp: new Date().toISOString(),
        task: opts.task.slice(0, 200),
        mode: "full",
        winnerCandidateId: composed.winnerCandidateId,
        appliedEdits: validComposedEdits,
        lesson: composed.lesson,
        scoreDelta: composed.scoreDelta,
        snapshotId: preCommitSnapshotId,
      };
      await fs.appendFile(this.historyPath, `${JSON.stringify(historyRec)}\n`, "utf8");

      if (this.config.distillExperience && composed.lesson.trim()) {
        await this.appendExperience({
          id: historyRec.id,
          timestamp: historyRec.timestamp,
          taskSummary: opts.task.slice(0, 160),
          tags: composed.tags,
          lesson: composed.lesson,
          winningEdits: validComposedEdits,
          scoreDelta: composed.scoreDelta,
        });
      }

      reports.push({
        round,
        effectiveMode: "full",
        retrievedExperiences: experiences.length,
        candidatesProposed: candidates.length,
        probes,
        winnerCandidateId: composed.winnerCandidateId,
        appliedEdits: validComposedEdits,
        rejectedPluginEdits,
        lesson: composed.lesson,
        scoreDelta: composed.scoreDelta,
        durationMs: Date.now() - roundStart,
        preCommitSnapshotId,
        baselineToolErrors: baselineProbe?.toolErrors,
        baselineSucceeded: baselineProbe?.succeeded,
        compactedComponents,
        usedGitWorktree,
      });
    }

    return { snapshot: currentSnapshot, reports, retrievedExperiences: experiences };
  }

  /**
   * Lightweight post-turn distillation for `light` mode so even fast turns evolve the Experience Library.
   */
  async distillAfterLightTurn(opts: {
    provider: LLMProvider;
    task: string;
    liveResult: AgentRunResult;
    signal?: AbortSignal;
  }): Promise<ExperienceEntry | null> {
    if (!this.config.enabled || !this.config.distillExperience || opts.liveResult.aborted) return null;
    try {
      const res = await opts.provider.chat(
        [
          {
            role: "system",
            content:
              "You are FLAVOUR_LIGHT_DISTILL. Extract a 1-sentence reusable lesson from this completed turn. Return ONLY JSON: {\"lesson\":\"...\",\"tags\":[\"...\"],\"scoreDelta\":0.1}.",
          },
          {
            role: "user",
            content: `Task: ${opts.task.slice(0, 300)}\nOutcome: succeeded=${opts.liveResult.succeeded}, steps=${opts.liveResult.steps}, toolErrors=${opts.liveResult.toolErrors}\nOutput preview: ${opts.liveResult.output.slice(0, 400)}`,
          },
        ],
        [],
        { signal: opts.signal }
      );
      const parsed = extractJson<{ lesson?: string; tags?: string[]; scoreDelta?: number }>(res.content);
      if (!parsed?.lesson?.trim()) return null;
      const entry: ExperienceEntry = {
        id: `flv_l_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
        timestamp: new Date().toISOString(),
        taskSummary: opts.task.slice(0, 160),
        tags: Array.isArray(parsed.tags) ? parsed.tags : ["light"],
        lesson: parsed.lesson.trim(),
        winningEdits: [],
        scoreDelta: typeof parsed.scoreDelta === "number" ? parsed.scoreDelta : 0.05,
      };
      await this.appendExperience(entry);
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Auto-rollback guard: if a Flavour commit led to strictly worse live execution errors
   * than the baseline probe, automatically roll back the harness to the pre-commit snapshot.
   */
  async checkAutoRollback(
    store: HarnessStore,
    reports: FlavourRunReport[],
    liveResult: AgentRunResult
  ): Promise<{ rolledBack: boolean; snapshotId?: string; reason?: string }> {
    if (!this.config.autoRollback || liveResult.aborted || reports.length === 0) {
      return { rolledBack: false };
    }
    const last = reports[reports.length - 1];
    if (!last.preCommitSnapshotId || last.appliedEdits.length === 0) {
      return { rolledBack: false };
    }
    const baseErrs = last.baselineToolErrors ?? 0;
    const baseOk = last.baselineSucceeded ?? true;

    const regressed = (!liveResult.succeeded && baseOk) || liveResult.toolErrors > baseErrs + 1;
    if (!regressed) return { rolledBack: false };

    const restored = await store.rollback(last.preCommitSnapshotId);
    if (!restored) return { rolledBack: false };

    const reason = `Auto-rolled back to ${restored.id} (live toolErrors=${liveResult.toolErrors}, succeeded=${liveResult.succeeded} vs baseline toolErrors=${baseErrs}, succeeded=${baseOk})`;
    await fs.mkdir(this.flavourDir, { recursive: true });
    await fs.appendFile(
      this.historyPath,
      `${JSON.stringify({
        id: `rb_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        task: "auto-rollback",
        mode: "full",
        winnerCandidateId: "baseline",
        appliedEdits: [],
        lesson: reason,
        scoreDelta: -0.1,
        snapshotId: restored.id,
        rolledBack: true,
      } satisfies FlavourHistoryRecord)}\n`,
      "utf8"
    );
    return { rolledBack: true, snapshotId: restored.id, reason };
  }

  /**
   * Anti-bloat harness compaction: deduplicates and tightens single-file components
   * when they exceed `maxComponentLines` (or always when `force = true`).
   */
  async compactHarnessIfNeeded(
    provider: LLMProvider,
    store: HarnessStore,
    snapshot?: HarnessSnapshot,
    force = false,
    signal?: AbortSignal
  ): Promise<{ snapshot: HarnessSnapshot; compactedComponents: string[] }> {
    const current = snapshot ? { ...snapshot } : await store.load();
    const compactedComponents: string[] = [];

    for (const key of ["guardrails", "memory", "tool_guidance"] as const) {
      const lines = current[key].split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (!force && lines.length <= this.config.maxComponentLines) continue;
      if (lines.length <= 2) continue;

      try {
        const res = await provider.chat(
          [
            {
              role: "system",
              content:
                "You are FLAVOUR_COMPACTOR. Merge duplicates, remove stale or redundant rules, and tighten this Harness² component into concise, high-signal bullet points. Return ONLY JSON: {\"compacted\":\"...\"}.",
            },
            {
              role: "user",
              content: `Component: ${key}\nMax target bullets: ${Math.min(12, this.config.maxComponentLines)}\nCurrent content:\n${current[key]}`,
            },
          ],
          [],
          { signal }
        );
        const parsed = extractJson<{ compacted?: string }>(res.content);
        if (parsed?.compacted?.trim()) {
          current[key] = parsed.compacted.trim();
          compactedComponents.push(key);
        }
      } catch {
        // Fallback deterministic deduplication
        const unique = [...new Set(lines.map((l) => l.trim()))].slice(-this.config.maxComponentLines);
        current[key] = unique.join("\n");
        compactedComponents.push(key);
      }
    }

    if (compactedComponents.length > 0) {
      await store.save(current);
    }
    return { snapshot: current, compactedComponents };
  }

  private async proposeCandidates(
    provider: LLMProvider,
    snapshot: HarnessSnapshot,
    task: string,
    experiences: ExperienceEntry[],
    signal?: AbortSignal
  ): Promise<FlavourCandidate[]> {
    const expText =
      experiences.length > 0
        ? experiences.map((e, i) => `${i + 1}. [${e.scope || "project"}:${e.tags.join(",")}] ${e.lesson}`).join("\n")
        : "(none yet)";

    const prompt = `Task:\n${task}

Current Harness² Components Summary:
- system_prompt (${snapshot.system_prompt.length} chars): ${snapshot.system_prompt.slice(0, 240)}
- guardrails:\n${snapshot.guardrails || "(empty)"}
- tool_guidance:\n${snapshot.tool_guidance || "(empty)"}
- memory:\n${snapshot.memory || "(empty)"}
- skills: ${Object.keys(snapshot.skills).join(", ") || "(none)"}
- scripts: ${Object.keys(snapshot.scripts).join(", ") || "(none)"}
- subagents: ${Object.keys(snapshot.subagents).join(", ") || "(none)"}
- plugins: ${Object.keys(snapshot.plugins).join(", ") || "(none)"}

Relevant Experience Library Lessons:
${expText}

Propose ${this.config.candidates} distinct, minimal candidate flavours across the 8 isolated components (system_prompt, guardrails, memory, skills, tool_guidance, scripts, subagents, plugins) without bloating system_prompt.
Return ONLY valid JSON:
{
  "candidates": [
    {
      "id": "cand_1",
      "title": "Short title",
      "hypothesis": "Why this structural edit helps",
      "edits": [
        {
          "component": "guardrails | tool_guidance | memory | skills | scripts | subagents | plugins | system_prompt",
          "name": "optional name for skills/scripts/subagents/plugins",
          "action": "append | replace | delete",
          "content": "concise content",
          "rationale": "why"
        }
      ]
    }
  ]
}`;

    try {
      const res = await provider.chat(
        [
          {
            role: "system",
            content:
              "You are FLAVOUR_PROPOSER, the Harness² self-improvement proposer. Output strictly valid JSON with targeted, minimal edits to isolated harness components.",
          },
          { role: "user", content: prompt },
        ],
        [],
        { signal }
      );
      const parsed = extractJson<{ candidates?: FlavourCandidate[] }>(res.content);
      const list = Array.isArray(parsed?.candidates) ? parsed.candidates : [];
      return list.slice(0, this.config.candidates).map((c, idx) => ({
        id: c.id || `cand_${idx + 1}`,
        title: c.title || `Candidate ${idx + 1}`,
        hypothesis: c.hypothesis || "",
        edits: Array.isArray(c.edits) ? c.edits : [],
      }));
    } catch {
      return [];
    }
  }

  private async probeCandidates(
    provider: LLMProvider,
    workspaceDir: string,
    baseSnapshot: HarnessSnapshot,
    task: string,
    candidates: FlavourCandidate[],
    signal?: AbortSignal
  ): Promise<{ traces: ProbeTrace[]; usedGitWorktree: boolean }> {
    let anyWorktree = false;

    const runSingleProbe = async (
      candidateId: string,
      title: string,
      snapshot: HarnessSnapshot,
      editsApplied: number
    ): Promise<ProbeTrace> => {
      const isolated = await createIsolatedProbeWorkspace(workspaceDir);
      if (isolated.usedWorktree) anyWorktree = true;
      const probeHarnessDir = path.join(isolated.dir, ".hi2", "harness");

      try {
        // Materialize candidate plugins into probe harness dir so they are genuinely exercised!
        const probePluginsDir = path.join(probeHarnessDir, "plugins");
        const pluginEntries = Object.entries(snapshot.plugins);
        if (pluginEntries.length > 0) {
          await fs.mkdir(probePluginsDir, { recursive: true });
          for (const [name, code] of pluginEntries) {
            const fname = /\.(ts|js|mjs)$/.test(name) ? name : `${name}.ts`;
            await fs.writeFile(path.join(probePluginsDir, fname), code, "utf8");
          }
        }
        const plugins = await loadPluginsFromDir(probePluginsDir);

        const trajectory: TrajectoryStep[] = [];
        let curStep = 0;
        const pendingCalls: Array<{ step: number; tool: string; argsPreview: string }> = [];

        const res = await runAgentTurn({
          provider,
          workspaceDir: isolated.dir,
          harnessDir: probeHarnessDir,
          snapshot,
          plugins,
          userInput: `[PROBE TRIAL — analyze and execute concisely]\n${task}`,
          maxSteps: this.config.probeMaxSteps,
          signal,
          onEvent: (ev) => {
            if (ev.type === "step") curStep = ev.step;
            else if (ev.type === "tool_call") {
              pendingCalls.push({
                step: curStep,
                tool: ev.name,
                argsPreview: JSON.stringify(ev.args).slice(0, 120),
              });
            } else if (ev.type === "tool_result") {
              const call = pendingCalls.shift();
              trajectory.push({
                step: call?.step ?? curStep,
                tool: ev.name,
                argsPreview: call?.argsPreview ?? "",
                isError: ev.isError,
                resultPreview: ev.output.slice(0, 160),
              });
            }
          },
        });

        // Objective signal 1: git diff --stat (when inside a git worktree)
        let gitDiffStat: string | undefined;
        if (isolated.usedWorktree) {
          try {
            const { stdout } = await execFileAsync("git", ["diff", "--stat"], {
              cwd: isolated.dir,
              timeout: 5000,
            });
            gitDiffStat = stdout.trim() || "(no tracked diff)";
          } catch {
            // ignore
          }
        }

        // Objective signal 2: optional --verify command
        let verifyPassed: boolean | undefined;
        let verifyOutput: string | undefined;
        if (this.config.verifyCommand) {
          const shell = process.env.SHELL || "/bin/sh";
          try {
            const { stdout, stderr } = await execFileAsync(shell, ["-c", this.config.verifyCommand], {
              cwd: isolated.dir,
              timeout: 20_000,
              signal,
            });
            verifyPassed = true;
            verifyOutput = [stdout, stderr].filter(Boolean).join("\n").slice(0, 400);
          } catch (err) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            verifyPassed = false;
            verifyOutput = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").slice(0, 400);
          }
        }

        const verifyTag = verifyPassed === undefined ? "" : ` | verify=${verifyPassed ? "PASS" : "FAIL"}`;
        return {
          candidateId,
          title,
          output: res.output.slice(0, 1200),
          steps: res.steps,
          toolErrors: res.toolErrors,
          succeeded: res.succeeded && (verifyPassed ?? true),
          durationMs: res.durationMs,
          editsApplied,
          gitDiffStat,
          verifyPassed,
          verifyOutput,
          pluginsLoaded: plugins.length,
          trajectory,
          summary: `${res.succeeded ? "OK" : "FAIL"} | steps=${res.steps} | toolErrors=${res.toolErrors} | plugins=${plugins.length}${verifyTag} | ${res.durationMs}ms`,
        };
      } finally {
        await isolated.cleanup();
      }
    };

    const jobs: Array<() => Promise<ProbeTrace>> = [
      () => runSingleProbe("baseline", "Baseline Harness", baseSnapshot, 0),
      ...candidates.map((cand) => {
        const mutated = applyEditsToSnapshot(baseSnapshot, cand.edits);
        return () => runSingleProbe(cand.id, cand.title, mutated, cand.edits.length);
      }),
    ];

    const traces = this.config.parallel
      ? await Promise.all(jobs.map((fn) => fn()))
      : await (async () => {
          const out: ProbeTrace[] = [];
          for (const fn of jobs) out.push(await fn());
          return out;
        })();

    return { traces, usedGitWorktree: anyWorktree };
  }

  private async composeEdits(
    provider: LLMProvider,
    _baseSnapshot: HarnessSnapshot,
    task: string,
    candidates: FlavourCandidate[],
    probes: ProbeTrace[],
    signal?: AbortSignal
  ): Promise<{
    winnerCandidateId: string;
    composedEdits: HarnessEdit[];
    lesson: string;
    tags: string[];
    scoreDelta: number;
  }> {
    if (candidates.length === 0) {
      return { winnerCandidateId: "baseline", composedEdits: [], lesson: "", tags: [], scoreDelta: 0 };
    }

    const prompt = `Task:\n${task}

Candidate Proposals:
${JSON.stringify(candidates, null, 2)}

Contrastive Probe Traces (Baseline vs Candidates, including gitDiffStat, pluginsLoaded, and verifyPassed when present):
${JSON.stringify(probes, null, 2)}

Contrastively evaluate the probe traces without needing a ground-truth answer key.
Prefer candidates that passed verification (if present), succeeded with fewer toolErrors, cleaner diffs, and lower step waste.
Synthesize ONLY high-signal, non-conflicting structural edits worth committing permanently into the harness.
If baseline clearly beat all candidates, return an empty composedEdits array.

Return ONLY valid JSON:
{
  "winnerCandidateId": "baseline or candidate id",
  "lesson": "1-sentence transferable lesson for the Experience Library",
  "tags": ["short", "tags"],
  "scoreDelta": 0.2,
  "composedEdits": [
    {
      "component": "guardrails | tool_guidance | memory | skills | scripts | subagents | plugins | system_prompt",
      "name": "optional name",
      "action": "append | replace | delete",
      "content": "concise content",
      "rationale": "why it won"
    }
  ]
}`;

    try {
      const res = await provider.chat(
        [
          {
            role: "system",
            content:
              "You are FLAVOUR_COMPOSER, the Harness² contrastive evaluator and composer. Output strictly valid JSON.",
          },
          { role: "user", content: prompt },
        ],
        [],
        { signal }
      );
      const parsed = extractJson<{
        winnerCandidateId?: string;
        composedEdits?: HarnessEdit[];
        lesson?: string;
        tags?: string[];
        scoreDelta?: number;
      }>(res.content);
      return {
        winnerCandidateId: parsed?.winnerCandidateId || "baseline",
        composedEdits: Array.isArray(parsed?.composedEdits) ? parsed.composedEdits : [],
        lesson: parsed?.lesson || "",
        tags: Array.isArray(parsed?.tags) ? parsed.tags : [],
        scoreDelta: typeof parsed?.scoreDelta === "number" ? parsed.scoreDelta : 0,
      };
    } catch {
      return { winnerCandidateId: "baseline", composedEdits: [], lesson: "", tags: [], scoreDelta: 0 };
    }
  }

  /**
   * Native Harness² Task-Stream Benchmark Runner:
   * Runs a stream of tasks sequentially with Harnessing-Level Recursion (accumulating
   * Experience Library & evolved harness across tasks) and compares Baseline vs Flavour.
   */
  async runBenchmarkStream(opts: {
    provider: LLMProvider;
    workspaceDir: string;
    store: HarnessStore;
    tasks: BenchTask[];
    signal?: AbortSignal;
    onProgress?: (msg: string) => void;
  }): Promise<{
    results: BenchTaskResult[];
    baselinePassRate: number;
    flavourPassRate: number;
    delta: number;
  }> {
    const results: BenchTaskResult[] = [];
    const prevMode = this.config.mode;
    const prevVerify = this.config.verifyCommand;
    this.config.mode = "full";

    try {
      for (let i = 0; i < opts.tasks.length; i++) {
        if (opts.signal?.aborted) break;
        const t = opts.tasks[i];
        this.config.verifyCommand = t.verifyCommand ?? prevVerify;
        opts.onProgress?.(`[bench] (${i + 1}/${opts.tasks.length}) ${t.id}: ${t.prompt.slice(0, 70)}`);

        const { reports } = await this.evolveForTask({
          provider: opts.provider,
          workspaceDir: opts.workspaceDir,
          store: opts.store,
          task: t.prompt,
          signal: opts.signal,
        });

        const last = reports[reports.length - 1];
        const base = last?.probes.find((p) => p.candidateId === "baseline");
        const winner = last?.probes.find((p) => p.candidateId === last.winnerCandidateId) ?? base;

        results.push({
          taskId: t.id,
          baselineSucceeded: base?.succeeded ?? false,
          flavourSucceeded: winner?.succeeded ?? false,
          baselineErrors: base?.toolErrors ?? 0,
          flavourErrors: winner?.toolErrors ?? 0,
          appliedEdits: last?.appliedEdits.length ?? 0,
          lesson: last?.lesson ?? "",
        });
      }
    } finally {
      this.config.mode = prevMode;
      this.config.verifyCommand = prevVerify;
    }

    const n = Math.max(1, results.length);
    const baselinePassRate = results.filter((r) => r.baselineSucceeded).length / n;
    const flavourPassRate = results.filter((r) => r.flavourSucceeded).length / n;
    return {
      results,
      baselinePassRate,
      flavourPassRate,
      delta: Number((flavourPassRate - baselinePassRate).toFixed(4)),
    };
  }
}

/**
 * Creates an isolated probe workspace:
 * - Uses `git worktree add --detach` when `workspaceDir` is a git repo with a valid HEAD.
 * - Falls back cleanly to a shallow temp copy (excluding `.git`, `node_modules`, `.hi2`).
 */
export async function createIsolatedProbeWorkspace(
  workspaceDir: string
): Promise<{ dir: string; usedWorktree: boolean; cleanup: () => Promise<void> }> {
  const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), "hi2-flavour-probe-"));

  // Try git worktree first for speed & full git diff/status visibility
  try {
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    const { stdout: topOut } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workspaceDir,
      timeout: 3000,
      env: gitEnv,
    });
    const repoRoot = topOut.trim();
    await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: repoRoot,
      timeout: 3000,
      env: gitEnv,
    });
    // Remove empty mkdtemp dir so `git worktree add` creates it cleanly
    await fs.rm(probeDir, { recursive: true, force: true });
    await execFileAsync("git", ["worktree", "add", "--detach", probeDir, "HEAD"], {
      cwd: repoRoot,
      timeout: 10_000,
      env: gitEnv,
    });

    // Overlay any uncommitted working-tree changes so probes see the user's current edits, not stale HEAD
    try {
      const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: repoRoot,
        timeout: 5000,
        env: gitEnv,
      });
      for (const line of statusOut.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const code = line.slice(0, 2);
        const rel = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
        if (!rel || rel.startsWith(".hi2/") || rel.startsWith("node_modules/")) continue;
        const src = path.join(repoRoot, rel);
        const dst = path.join(probeDir, rel);
        if (code.includes("D")) {
          await fs.rm(dst, { recursive: true, force: true }).catch(() => {});
        } else {
          await fs.mkdir(path.dirname(dst), { recursive: true }).catch(() => {});
          await fs.cp(src, dst, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      // Non-fatal; HEAD worktree is still valid
    }

    return {
      dir: probeDir,
      usedWorktree: true,
      cleanup: async () => {
        await execFileAsync("git", ["worktree", "remove", "--force", probeDir], {
          cwd: repoRoot,
          timeout: 10_000,
          env: gitEnv,
        }).catch(() => {});
        await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch {
    // Not a git repo (or no HEAD commit yet) -> fallback to clean temp copy
    await fs.mkdir(probeDir, { recursive: true });
  }

  const skip = new Set([".git", "node_modules", ".hi2", "dist", "build", ".next"]);
  try {
    const entries = await fs.readdir(workspaceDir, { withFileTypes: true });
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const src = path.join(workspaceDir, entry.name);
      const dst = path.join(probeDir, entry.name);
      await fs.cp(src, dst, { recursive: true, errorOnExist: false }).catch(() => {});
    }
  } catch {
    // Empty workspace
  }

  return {
    dir: probeDir,
    usedWorktree: false,
    cleanup: async () => {
      await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export function extractJson<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}
