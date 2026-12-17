import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runAgentTurn } from "../src/agent.ts";
import { DEFAULT_EXTENSION_STORE, ExtensionManager } from "../src/extensions.ts";
import { classifyFlavourMode, FlavourEngine } from "../src/flavour.ts";
import {
  applyEditsToSnapshot,
  compileSystemPrompt,
  diffSnapshots,
  HarnessStore,
  validatePluginSyntax,
} from "../src/harness.ts";
import { MockProvider, parseSseStream } from "../src/providers.ts";
import { SessionTree } from "../src/session.ts";
import { executeCoreTool } from "../src/tools.ts";
import type { ChatMessage, LLMProvider, LLMResponse, ToolDefinition } from "../src/types.ts";

const execFileAsync = promisify(execFile);
const BIN_PATH = path.resolve("/storage/emulated/0/antigravity/hi2/bin/hi2.ts");

async function makeTempDir(prefix = "hi2-test-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("1. Pi 4 core tools + AbortSignal cancellation", async () => {
  const dir = await makeTempDir();
  try {
    const w = await executeCoreTool(dir, "write", { path: "hello.txt", content: "line1\nhello world\nline3" });
    assert.equal(w.isError, false);

    const r = await executeCoreTool(dir, "read", { path: "hello.txt", startLine: 1, endLine: 2 });
    assert.equal(r.isError, false);
    assert.match(r.output, /1: line1/);
    assert.match(r.output, /2: hello world/);

    const e = await executeCoreTool(dir, "edit", { path: "hello.txt", oldText: "hello world", newText: "hello hi2" });
    assert.equal(e.isError, false);
    assert.match(e.output, /-1\/\+1 lines/);

    const b = await executeCoreTool(dir, "bash", { command: "cat hello.txt" });
    assert.equal(b.isError, false);
    assert.match(b.output, /hello hi2/);

    const ac = new AbortController();
    ac.abort();
    const aborted = await executeCoreTool(dir, "bash", { command: "echo hi" }, ac.signal);
    assert.equal(aborted.isError, true);
    assert.match(aborted.output, /Aborted/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("2. Pi tree sessions: branch, reload, /compact, and listSessions", async () => {
  const dir = await makeTempDir();
  try {
    const sessionsDir = path.join(dir, ".hi2", "sessions");
    const tree = new SessionTree(sessionsDir, "test_tree");
    const n1 = await tree.append({ role: "user", content: "first prompt" });
    const n2 = await tree.append({ role: "assistant", content: "first answer" });
    assert.equal(tree.getActiveMessages().length, 2);

    assert.equal(tree.checkout(n1.id), true);
    await tree.append({ role: "assistant", content: "alternative answer" }, "alt");
    assert.equal(tree.getActiveMessages()[1].content, "alternative answer");

    // Compact active branch while preserving tree history
    const provider = new MockProvider({ provider: "mock", model: "v1" });
    const comp = await tree.compact(provider);
    assert.equal(comp.beforeMessages, 2);
    assert.equal(tree.getActiveMessages().length, 1);
    assert.match(tree.getActiveMessages()[0].content, /\[Compacted Context\]/);

    // Original branch still intact on checkout!
    assert.equal(tree.checkout(n2.id), true);
    assert.equal(tree.getActiveMessages().length, 2);

    const sessions = await SessionTree.listSessions(sessionsDir);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, "test_tree");
    assert.equal(sessions[0].nodes, 4);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("3. Harness² 8-component store, plugin syntax check, snapshots, diff, and rollback", async () => {
  const dir = await makeTempDir();
  try {
    const validCheck = await validatePluginSyntax("export default { name: 'ok' };", "ok.ts");
    assert.equal(validCheck.valid, true);
    const badCheck = await validatePluginSyntax("export default { name: (", "bad.ts");
    assert.equal(badCheck.valid, false);

    const store = new HarnessStore(dir);
    const initial = await store.load();
    const snapRec = await store.saveSnapshot("initial-state", initial);

    const updated = applyEditsToSnapshot(initial, [
      { component: "guardrails", action: "append", content: "- Always run tests.", rationale: "safety" },
      {
        component: "plugins",
        name: "guard-rm.ts",
        action: "replace",
        content: `export default {
  name: "guard-rm",
  beforeTool(_ctx, call) {
    if (call.name === "bash" && String(call.arguments.command || "").includes("rm -rf")) {
      return { block: true, reason: "Destructive rm -rf blocked by plugin" };
    }
  },
  afterTool(_ctx, _call, result) {
    return result + " [checked-by-plugin]";
  }
};`,
        rationale: "Block destructive commands",
      },
    ]);
    await store.save(updated);

    const diff = diffSnapshots(snapRec.snapshot, updated);
    assert.match(diff, /\+ - Always run tests\./);
    assert.match(diff, /\[plugins\/guard-rm\.ts\] \+ added/);

    const plugins = await store.loadPlugins();
    assert.equal(plugins.length, 1);

    let turn = 0;
    const scriptedProvider: LLMProvider = {
      config: { provider: "mock", model: "scripted" },
      async chat(_msgs: ChatMessage[], _tools: ToolDefinition[]): Promise<LLMResponse> {
        turn++;
        if (turn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc1", name: "bash", arguments: { command: "rm -rf /tmp/fake" } }],
          };
        }
        return { content: "Handled blocked tool cleanly.", toolCalls: [] };
      },
    };

    const res = await runAgentTurn({
      provider: scriptedProvider,
      workspaceDir: dir,
      harnessDir: store.harnessDir,
      snapshot: updated,
      plugins,
      userInput: "test plugin",
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.toolErrors, 1);
    const toolMsg = res.newMessages.find((m) => m.role === "tool");
    assert.ok(toolMsg);
    assert.match(toolMsg.content, /Destructive rm -rf blocked by plugin/);
    assert.match(toolMsg.content, /\[checked-by-plugin\]/);

    // Rollback restores initial state cleanly
    const rolled = await store.rollback(snapRec.id);
    assert.ok(rolled);
    const afterRollback = await store.load();
    assert.equal(Object.keys(afterRollback.plugins).length, 0);
    assert.ok(!compileSystemPrompt(afterRollback).includes("Always run tests."));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("4. Native SSE stream parser + token streaming + AbortSignal", async () => {
  const sseText = 'data: {"chunk":"hel"}\n\nevent: token\ndata: {"chunk":"lo"}\n\ndata: [DONE]\n\n';
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseText));
      controller.close();
    },
  });

  const events: Array<{ event?: string; data: string }> = [];
  for await (const ev of parseSseStream(stream)) {
    events.push(ev);
  }
  assert.equal(events.length, 3);
  assert.equal(events[1].event, "token");
  assert.equal(events[2].data, "[DONE]");

  const mock = new MockProvider({ provider: "mock", model: "stream-v1" });
  const chunks: string[] = [];
  const res = await mock.chat([{ role: "user", content: "stream test" }], [], {
    onToken: (c) => chunks.push(c),
  });
  assert.equal(chunks.join(""), res.content);
  assert.ok(chunks.length > 1);
});

test("5. Flavour adaptive modes + Global & Project Experience Library", async () => {
  const dir = await makeTempDir();
  const fakeHome = await makeTempDir("hi2-home-");
  const prevHome = process.env.HI2_HOME;
  process.env.HI2_HOME = fakeHome;

  try {
    assert.equal(classifyFlavourMode("hi", "auto"), "light");
    assert.equal(classifyFlavourMode("refactor src/cli.ts and fix tests", "auto"), "full");
    assert.equal(classifyFlavourMode("hi", "full"), "full");

    const store = new HarnessStore(dir);
    const flavour = new FlavourEngine(dir, { enabled: true, mode: "auto", useGlobalExperience: true });
    const provider = new MockProvider({ provider: "mock", model: "v1" });

    // Light turn skips sandbox probes and distills into both project & global Experience Library
    const lightRes = await flavour.evolveForTask({
      provider,
      workspaceDir: dir,
      store,
      task: "hello",
    });
    assert.equal(lightRes.reports[0].effectiveMode, "light");
    assert.equal(lightRes.reports[0].probes.length, 0);

    const distilled = await flavour.distillAfterLightTurn({
      provider,
      task: "hello",
      liveResult: {
        output: "hi there",
        newMessages: [],
        steps: 1,
        toolCallsCount: 0,
        toolErrors: 0,
        durationMs: 10,
        succeeded: true,
        aborted: false,
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    });
    assert.ok(distilled);

    // A brand new project should retrieve the global experience!
    const dir2 = await makeTempDir();
    try {
      const flavour2 = new FlavourEngine(dir2, { useGlobalExperience: true });
      const retrieved = await flavour2.retrieveExperience("quick inspection", 5);
      assert.equal(retrieved.length, 1);
      assert.equal(retrieved[0].scope, "global");
    } finally {
      await fs.rm(dir2, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.HI2_HOME;
    else process.env.HI2_HOME = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("6. Flavour full loop: git worktree probing, live plugin probing, --verify, auto-rollback & anti-bloat compaction", async () => {
  const dir = await makeTempDir("hi2-git-");
  const fakeHome = await makeTempDir("hi2-home-");
  const prevHome = process.env.HI2_HOME;
  process.env.HI2_HOME = fakeHome;

  try {
    // Initialize a git repo if `git` is installed so Flavour uses `git worktree add --detach`;
    // otherwise verify the shallow-copy isolated sandbox fallback.
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    let hasGit = false;
    try {
      await execFileAsync("git", ["--version"], { env: gitEnv });
      hasGit = true;
    } catch {
      hasGit = false;
    }

    await fs.writeFile(path.join(dir, "index.ts"), "export const ok = true;\n", "utf8");
    if (hasGit) {
      await execFileAsync("git", ["init"], { cwd: dir, env: gitEnv });
      await execFileAsync("git", ["config", "user.email", "test@hi2.local"], { cwd: dir, env: gitEnv });
      await execFileAsync("git", ["config", "user.name", "hi2"], { cwd: dir, env: gitEnv });
      await execFileAsync("git", ["add", "."], { cwd: dir, env: gitEnv });
      await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir, env: gitEnv });
    }

    const store = new HarnessStore(dir);
    await store.ensureInitialized();

    // Custom provider that proposes one valid plugin + one invalid plugin (to test live plugin probing + rejection)
    const provider: LLMProvider = {
      config: { provider: "mock", model: "flavour-tester" },
      async chat(messages: ChatMessage[]): Promise<LLMResponse> {
        const sys = messages[0]?.content || "";
        if (sys.includes("FLAVOUR_PROPOSER")) {
          return {
            content: JSON.stringify({
              candidates: [
                {
                  id: "cand_plug",
                  title: "Plugin Candidate",
                  hypothesis: "Test live plugin loading and invalid plugin rejection",
                  edits: [
                    {
                      component: "plugins",
                      name: "good.ts",
                      action: "replace",
                      content: "export default { name: 'good', beforeModel() {} };",
                      rationale: "valid plugin",
                    },
                    {
                      component: "plugins",
                      name: "broken.ts",
                      action: "replace",
                      content: "export default { name: (broken syntax",
                      rationale: "invalid plugin should be rejected",
                    },
                  ],
                },
              ],
            }),
            toolCalls: [],
          };
        }
        if (sys.includes("FLAVOUR_COMPOSER")) {
          return {
            content: JSON.stringify({
              winnerCandidateId: "cand_plug",
              lesson: "Validated plugins load cleanly in worktree probes.",
              tags: ["plugins", "worktree"],
              scoreDelta: 0.3,
              composedEdits: [
                {
                  component: "guardrails",
                  action: "append",
                  content: "- Check git diff before finishing.",
                  rationale: "winner edit",
                },
              ],
            }),
            toolCalls: [],
          };
        }
        if (sys.includes("FLAVOUR_COMPACTOR")) {
          return {
            content: JSON.stringify({ compacted: "- Compacted guardrail rule." }),
            toolCalls: [],
          };
        }
        return { content: "Probe complete.", toolCalls: [] };
      },
    };

    const flavour = new FlavourEngine(dir, {
      enabled: true,
      mode: "full",
      candidates: 1,
      verifyCommand: "node -e 'process.exit(0)'",
      autoRollback: true,
      maxComponentLines: 3,
    });

    const { reports } = await flavour.evolveForTask({
      provider,
      workspaceDir: dir,
      store,
      task: "Refactor index.ts and verify tests",
    });

    assert.equal(reports.length, 1);
    const r = reports[0];
    assert.equal(r.usedGitWorktree, hasGit);
    assert.equal(r.rejectedPluginEdits.length, 1);
    assert.match(r.rejectedPluginEdits[0], /broken\.ts/);
    const candProbe = r.probes.find((p) => p.candidateId === "cand_plug");
    assert.ok(candProbe);
    assert.equal(candProbe.pluginsLoaded, 1);
    assert.equal(candProbe.verifyPassed, true);
    assert.ok(r.preCommitSnapshotId);
    // Anti-bloat compaction triggered because guardrails > 3 lines
    assert.ok(r.compactedComponents?.includes("guardrails"));

    // Test auto-rollback when live turn fails despite baseline succeeding
    const rb = await flavour.checkAutoRollback(store, reports, {
      output: "Live error",
      newMessages: [],
      steps: 2,
      toolCallsCount: 2,
      toolErrors: 3,
      durationMs: 20,
      succeeded: false,
      aborted: false,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    assert.equal(rb.rolledBack, true);
    assert.equal(rb.snapshotId, r.preCommitSnapshotId);
  } finally {
    if (prevHome === undefined) delete process.env.HI2_HOME;
    else process.env.HI2_HOME = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("7. Extension Store (0xShahriar/hi2-extensions default) + external local & single-file installs", async () => {
  const workspace = await makeTempDir("hi2-ext-ws-");
  const mockStoreDir = await makeTempDir("hi2-ext-store-");
  try {
    // Verify default store constant
    const defaultMgr = new ExtensionManager({ workspaceDir: workspace });
    assert.equal(defaultMgr.storeRepo, "0xShahriar/hi2-extensions");
    assert.equal(DEFAULT_EXTENSION_STORE, "0xShahriar/hi2-extensions");

    // Seed a local mirror of hi2-extensions store with registry.json + extensions/tdd-guard
    const extDir = path.join(mockStoreDir, "extensions", "tdd-guard");
    await fs.mkdir(path.join(extDir, "skills"), { recursive: true });
    await fs.mkdir(path.join(extDir, "plugins"), { recursive: true });
    await fs.writeFile(
      path.join(mockStoreDir, "registry.json"),
      JSON.stringify({
        extensions: [
          {
            name: "tdd-guard",
            version: "1.0.0",
            description: "TDD skill and safety plugin",
            tags: ["testing", "safety"],
            path: "extensions/tdd-guard",
          },
        ],
      }),
      "utf8"
    );
    await fs.writeFile(
      path.join(extDir, "extension.json"),
      JSON.stringify({
        name: "tdd-guard",
        version: "1.0.0",
        description: "TDD skill and safety plugin",
        files: {
          skills: { tdd: "skills/tdd.md" },
          plugins: { "tdd-hook.ts": "plugins/tdd-hook.ts" },
        },
      }),
      "utf8"
    );
    await fs.writeFile(path.join(extDir, "skills", "tdd.md"), "# TDD\nWrite tests first.", "utf8");
    await fs.writeFile(
      path.join(extDir, "plugins", "tdd-hook.ts"),
      "export default { name: 'tdd-hook', beforeModel() {} };",
      "utf8"
    );

    const mgr = new ExtensionManager({ workspaceDir: workspace, storeRepo: mockStoreDir });
    const found = await mgr.searchStore("testing");
    assert.equal(found.length, 1);
    assert.equal(found[0].name, "tdd-guard");

    const installed = await mgr.install("tdd-guard");
    assert.equal(installed.name, "tdd-guard");
    assert.equal(installed.components.length, 2);

    const snap = await mgr.harnessStore.load();
    assert.match(snap.skills.tdd, /Write tests first/);
    assert.ok(snap.plugins["tdd-hook.ts"]);

    // Install external single-file plugin
    const extPluginFile = path.join(workspace, "custom-audit.ts");
    await fs.writeFile(extPluginFile, "export default { name: 'custom-audit', afterModel() {} };", "utf8");
    const extRec = await mgr.install(extPluginFile);
    assert.equal(extRec.name, "custom-audit");

    assert.equal((await mgr.listInstalled()).length, 2);

    // Remove store extension cleanly
    assert.equal(await mgr.remove("tdd-guard"), true);
    const snapAfter = await mgr.harnessStore.load();
    assert.equal(snapAfter.skills.tdd, undefined);
    assert.equal(snapAfter.plugins["tdd-hook.ts"], undefined);
    assert.ok(snapAfter.plugins["custom-audit.ts"]);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(mockStoreDir, { recursive: true, force: true });
  }
});

test("8. CLI end-to-end: print --json with dual-model + --verify, ext CLI, and --rpc", async () => {
  const dir = await makeTempDir("hi2-cli-");
  const fakeHome = await makeTempDir("hi2-home-");
  try {
    const env = { ...process.env, HI2_HOME: fakeHome };
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        BIN_PATH,
        "--cwd",
        dir,
        "-m",
        "mock:primary-v1",
        "--flavour-model",
        "mock:fast-v1",
        "--flavour-mode",
        "full",
        "--verify",
        "node -e 'process.exit(0)'",
        "-p",
        "Build a utility module and verify tests",
        "--json",
      ],
      { timeout: 15_000, env }
    );
    const parsed = JSON.parse(stdout) as {
      succeeded: boolean;
      model: string;
      flavourModel: string;
      output: string;
      flavourReports: Array<{ winnerCandidateId: string; probes: Array<{ verifyPassed?: boolean }> }>;
    };
    assert.equal(parsed.succeeded, true);
    assert.equal(parsed.model, "mock:primary-v1");
    assert.equal(parsed.flavourModel, "mock:fast-v1");
    assert.equal(parsed.flavourReports.length, 1);
    assert.equal(parsed.flavourReports[0].winnerCandidateId, "cand_precision");
    assert.equal(parsed.flavourReports[0].probes[0].verifyPassed, true);

    // Verify `hi2 ext list --json`
    const { stdout: extOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, "--cwd", dir, "--json", "ext", "list"],
      { timeout: 10_000, env }
    );
    const extParsed = JSON.parse(extOut) as { store: string; installed: unknown[] };
    assert.equal(extParsed.store, "0xShahriar/hi2-extensions");
    assert.deepEqual(extParsed.installed, []);

    // Verify `hi2 --rpc` NDJSON stdio server
    const { spawn } = await import("node:child_process");
    const rpcOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, "--cwd", dir, "-m", "mock:rpc-v1", "--rpc"], { env });
      let buf = "";
      child.stdout.on("data", (d) => (buf += d.toString()));
      child.on("error", reject);
      child.on("close", () => resolve(buf));
      child.stdin.write(`${JSON.stringify({ id: "req_1", prompt: "hello" })}\n`);
      child.stdin.end();
    });
    const rpcParsed = JSON.parse(rpcOut.trim()) as { id: string; succeeded: boolean; output: string };
    assert.equal(rpcParsed.id, "req_1");
    assert.equal(rpcParsed.succeeded, true);
    assert.match(rpcParsed.output, /mock:rpc-v1/);

    // Verify `hi2 bench <tasks.json> --json`
    const benchFile = path.join(dir, "tasks.json");
    await fs.writeFile(
      benchFile,
      JSON.stringify([
        { id: "t1", prompt: "Refactor utility function and run verification", verifyCommand: "node -e 'process.exit(0)'" },
      ]),
      "utf8"
    );
    const { stdout: benchOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, "--cwd", dir, "-m", "mock:bench-v1", "--json", "bench", benchFile],
      { timeout: 15_000, env }
    );
    const benchParsed = JSON.parse(benchOut) as { results: Array<{ taskId: string; flavourSucceeded: boolean }>; flavourPassRate: number };
    assert.equal(benchParsed.results.length, 1);
    assert.equal(benchParsed.results[0].taskId, "t1");
    assert.equal(benchParsed.flavourPassRate, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("9. Native Pi core: SDK createAgentSession, AGENTS.md, @file refs, templates, auth & config", async () => {
  const dir = await makeTempDir("hi2-sdk-");
  const fakeHome = await makeTempDir("hi2-home-");
  const prevHome = process.env.HI2_HOME;
  process.env.HI2_HOME = fakeHome;

  try {
    const sdk = await import("../src/index.ts");

    // Auth store & provider presets
    await sdk.saveAuthKey("deepseek", "sk-test-123");
    const auth = await sdk.loadAuthStore();
    assert.equal(auth.deepseek, "sk-test-123");
    const dsCfg = await sdk.hydrateModelAuth(sdk.parseModelSpec("deepseek:deepseek-chat"), "deepseek");
    assert.equal(dsCfg.apiKey, "sk-test-123");
    assert.equal(dsCfg.baseUrl, "https://api.deepseek.com/v1");
    assert.equal(await sdk.removeAuthKey("deepseek"), true);

    // Project config
    await sdk.saveProjectConfig(dir, { flavourMode: "light" });
    const mergedCfg = await sdk.loadMergedConfig(dir);
    assert.equal(mergedCfg.flavourMode, "light");

    // AGENTS.md + @file + prompt templates
    await fs.writeFile(path.join(dir, "AGENTS.md"), "Always prefer pure functions.", "utf8");
    await fs.writeFile(path.join(dir, "sample.txt"), "hello from attached file", "utf8");
    await fs.mkdir(path.join(dir, ".hi2", "templates"), { recursive: true });
    await fs.writeFile(path.join(dir, ".hi2", "templates", "review.md"), "Review carefully:\n{{input}}", "utf8");

    const ctxFiles = await sdk.loadContextFiles(dir);
    assert.equal(ctxFiles.agentsInstructions.length, 1);
    const expanded = await sdk.expandFileReferences(dir, "Check @sample.txt please");
    assert.deepEqual(expanded.attachedFiles, ["sample.txt"]);
    assert.match(expanded.prompt, /hello from attached file/);

    const tpls = await sdk.loadPromptTemplates(dir);
    assert.equal(sdk.renderPromptTemplate(tpls.review, "src/a.ts"), "Review carefully:\nsrc/a.ts");

    // Programmatic SDK session
    const agent = await sdk.createAgentSession({ workspaceDir: dir, model: "mock:sdk-v1", flavour: { mode: "light" } });
    const { result } = await agent.prompt("Inspect @sample.txt");
    assert.equal(result.succeeded, true);
    assert.match(result.output, /mock:sdk-v1/);
  } finally {
    if (prevHome === undefined) delete process.env.HI2_HOME;
    else process.env.HI2_HOME = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("10. Markdown docs, banner asset, and internal links/anchors integrity", async () => {
  const repoDir = "/storage/emulated/0/antigravity/hi2";
  const mdFiles = ["README.md", "ARCHITECTURE.md", "EXTENSIONS.md", "CONTRIBUTING.md"];

  for (const file of mdFiles) {
    const content = await fs.readFile(path.join(repoDir, file), "utf8");

    // Extract heading slugs (GitHub-style)
    const slugs = new Set<string>();
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^#{1,6}\s+(.+)$/);
      if (!m) continue;
      const slug = m[1]
        .trim()
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, "-");
      slugs.add(slug);
    }

    // Check markdown links `[text](target)`
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1].trim();
      if (/^https?:\/\//i.test(target) || target.startsWith("mailto:")) continue;
      if (target.startsWith("#")) {
        const anchor = target.slice(1);
        assert.ok(slugs.has(anchor), `Broken anchor "${target}" in ${file}`);
      } else {
        const [relFile] = target.split("#");
        const full = path.resolve(repoDir, relFile);
        await assert.doesNotReject(() => fs.access(full), `Broken relative link "${target}" in ${file}`);
      }
    }

    // Check HTML <img src="...">
    for (const match of content.matchAll(/<img[^>]+src="([^"]+)"/g)) {
      const src = match[1].trim();
      if (/^https?:\/\//i.test(src)) continue;
      const full = path.resolve(repoDir, src);
      await assert.doesNotReject(() => fs.access(full), `Missing image "${src}" in ${file}`);
    }
  }
});

test("11. Pi-style first-run setup wizard, --postinstall, and silent background Flavour UX", async () => {
  const dir = await makeTempDir("hi2-setup-ws-");
  const fakeHome = await makeTempDir("hi2-setup-home-");
  const prevHome = process.env.HI2_HOME;
  process.env.HI2_HOME = fakeHome;

  try {
    const { isSetupCompleted, runSetupWizard, loadAuthStore, loadMergedConfig } = await import("../src/index.ts");
    const { PassThrough } = await import("node:stream");

    assert.equal(await isSetupCompleted(), false);

    // Simulate interactive user answering setup wizard (provider 10=mock, default model, mode 1=auto)
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuf = "";
    output.on("data", (d) => (outBuf += d.toString()));

    const wizardPromise = runSetupWizard({ input, output, isFirstRun: true });
    input.write("10\n"); // mock
    input.write("\n"); // default mock-v1
    input.write("1\n"); // auto
    input.end();

    const state = await wizardPromise;
    assert.equal(state.defaultProvider, "mock");
    assert.equal(state.defaultModel, "mock-v1");
    assert.equal(state.flavourMode, "auto");
    assert.equal(await isSetupCompleted(), true);
    assert.match(outBuf, /First-time setup/);

    const cfg = await loadMergedConfig(dir);
    assert.equal(cfg.model, "mock:mock-v1");
    assert.equal(cfg.flavourMode, "auto");
    assert.ok(await loadAuthStore());

    // Verify --postinstall prints clean onboarding notice
    const { stdout: postOut } = await execFileAsync(process.execPath, [BIN_PATH, "--postinstall"], {
      timeout: 5000,
      env: { ...process.env, HI2_HOME: fakeHome },
    });
    assert.match(postOut, /hi2 setup/);

    // Verify Pi-style silent background Flavour (stderr has zero [flavour] spam without --verbose)
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [BIN_PATH, "--cwd", dir, "--flavour-mode", "full", "-p", "Refactor utility file"],
      { timeout: 15_000, env: { ...process.env, HI2_HOME: fakeHome } }
    );
    assert.match(stdout, /Completed task/);
    assert.ok(!stderr.includes("[flavour:full]"), `Expected silent Flavour UX, got stderr: ${stderr}`);
  } finally {
    if (prevHome === undefined) delete process.env.HI2_HOME;
    else process.env.HI2_HOME = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("12. Real Pi Coding Agent runtime boots cleanly with native Harness² Flavour built-in", async () => {
  const { createHi2Builtin } = await import("../src/index.ts");
  const builtin = createHi2Builtin({ defaultFlavourMode: "auto" });
  assert.equal(typeof builtin, "object");
  assert.equal((builtin as { name: string }).name, "hi2-flavour");
  assert.equal((builtin as { builtin?: boolean }).builtin, true);

  const { stdout } = await execFileAsync(process.execPath, [BIN_PATH, "--help"], {
    timeout: 20_000,
  });
  assert.match(stdout, /AI coding assistant with read, bash, edit, write tools/);
});

test("13. Regression checks: skill/subagent key normalization + Pi builtin tools/commands/flags + PiModelAdapter", async () => {
  // 1. Skill .md and subagent .json key normalization
  const base = applyEditsToSnapshot(
    {
      system_prompt: "",
      guardrails: "",
      memory: "",
      tool_guidance: "",
      skills: {},
      scripts: {},
      subagents: {},
      plugins: {},
    },
    [
      { component: "skills", name: "tdd.md", action: "replace", content: "Write tests first.", rationale: "add" },
      {
        component: "subagents",
        name: "reviewer.json",
        action: "replace",
        content: JSON.stringify({ name: "reviewer", description: "Reviews code", systemPrompt: "Review." }),
        rationale: "add",
      },
    ]
  );
  assert.equal(base.skills.tdd, "Write tests first.");
  assert.equal(base.subagents.reviewer.description, "Reviews code");

  const deleted = applyEditsToSnapshot(base, [
    { component: "skills", name: "tdd", action: "delete", rationale: "remove" },
    { component: "subagents", name: "reviewer", action: "delete", rationale: "remove" },
  ]);
  assert.equal(deleted.skills.tdd, undefined);
  assert.equal(deleted.subagents.reviewer, undefined);

  // 2. Verify createHi2Builtin registers all expected Pi flags, tools, and slash commands
  const { createHi2Builtin, PiModelAdapter } = await import("../src/index.ts");
  const builtin = createHi2Builtin() as { factory: (pi: unknown) => Promise<void> };
  const flags: string[] = [];
  const tools: Array<{ name: string; defaultActive?: boolean }> = [];
  const commands: string[] = [];
  const events: string[] = [];

  await builtin.factory({
    registerFlag: (name: string) => flags.push(name),
    registerTool: (def: { name: string; defaultActive?: boolean }) => tools.push(def),
    registerCommand: (name: string) => commands.push(name),
    on: (ev: string) => events.push(ev),
    getFlag: () => undefined,
    getActiveTools: () => ["read", "bash", "edit", "write"],
    setActiveTools: () => {},
  });

  assert.deepEqual(flags.sort(), [
    "flavour-candidates",
    "flavour-mode",
    "flavour-model",
    "flavour-rounds",
    "flavour-verify",
    "no-flavour",
    "verify",
  ]);
  assert.deepEqual(commands.sort(), ["ext", "flavour", "harness", "setup"]);
  assert.deepEqual(
    tools.map((t) => `${t.name}:${t.defaultActive}`).sort(),
    ["delegate_subagent:false", "run_script:false"]
  );
  assert.deepEqual(events.sort(), ["agent_end", "before_agent_start", "session_start", "tool_call", "tool_result"]);

  // 3. Verify PiModelAdapter delegates to modelRegistry.complete()
  let completeCalled = false;
  const fakeModel = { id: "test-model", provider: "google", api: "google-generative-ai" } as never;
  const fakeRegistry = {
    complete: async () => {
      completeCalled = true;
      return {
        content: [{ type: "text", text: "ok from registry" }],
        usage: { input: 12, output: 8 },
      };
    },
  } as never;
  const adapter = new PiModelAdapter(fakeModel, fakeRegistry);
  const res = await adapter.chat([{ role: "user", content: "hi" }], []);
  assert.equal(completeCalled, true);
  assert.equal(res.content, "ok from registry");
  assert.equal(res.usage?.inputTokens, 12);
});
