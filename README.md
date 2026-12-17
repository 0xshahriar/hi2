<div align="center">

<img src="assets/banner.jpg" alt="hi2 — Minimalist CLI Agent · Self-Evolving Harness²" width="100%" />

<br />

[![Version 0.1.0](https://img.shields.io/badge/version-0.1.0-0ea5e9?style=flat-square)](https://github.com/0xShahriar/hi2/releases/tag/v0.1.0)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-00c853?style=flat-square)](package.json)
[![TypeScript Native](https://img.shields.io/badge/TypeScript-native%20strip-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**Minimalist like Pi. Recursively self-evolving like Google Harness².**  
*Everything natively integrated — zero runtime dependencies, zero bloatware.*

[Quick Start](#quick-start) · [What Is Built In](#what-is-built-in) · [Flavour Engine](#flavour-engine) · [Programmatic SDK](#programmatic-sdk) · [Extensions](#extensions) · [Architecture](ARCHITECTURE.md)

</div>

---

## What Is Built In

`hi2` does **not** outsource core intelligence to extensions. Both **Pi's full developer toolkit** and **Google Harness²'s full two-level recursive engine** are natively integrated into the zero-dependency TypeScript core:

| Layer | Built-In Capabilities |
| :--- | :--- |
| **Pi Minimalist Core** | 4 core tools (`read`, `write`, `edit`, `bash`), tiny system prompt, hierarchical `AGENTS.md` / `HI2.md` / `SYSTEM.md` auto-loading, `@path/to/file` inline file attachments, `!cmd` inline shell execution, prompt templates (`.hi2/templates/*.md`), persistent `/login` (`~/.hi2/auth.json`) & `/config`, 10 built-in provider presets (`gemini`, `openai`, `anthropic`, `openrouter`, `deepseek`, `groq`, `mistral`, `xai`, `ollama`, `mock`), tree-structured JSONL sessions (`/tree`, `/branch`, `/sessions`, `/compact`), native SSE streaming, `Ctrl+C` turn cancellation, and REPL / Print / JSON / RPC / SDK modes. |
| **Google Harness² ("Flavour")** | All 8 isolated editable components (`system_prompt`, `guardrails`, `memory`, `tool_guidance`, `skills`, `scripts`, `subagents`, `plugins`), adaptive **always-evolve** `Propose → Probe → Compose` recursion (`auto` / `full` / `light`), full step-by-step **trajectory capture** for contrastive evaluation without a ground-truth answer key, detached **Git worktree** sandboxing, live candidate plugin probing + `node --check` syntax gate, `--verify` objective scoring, pre-commit snapshots + `/flavour diff` + `/flavour rollback` + **auto-rollback**, anti-bloat compaction, Global + Project Experience Library, and a built-in task-stream benchmark runner (`hi2 bench`). |
| **Optional Extensions** | Clean optional extension manager defaulting to [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions), plus external installs from any GitHub repo, HTTPS URL, or local directory/file. |

---

## Architecture at a Glance

```text
User Prompt (@file expanded + AGENTS.md/SYSTEM.md loaded)
   │
   ▼
Flavour Engine (Adaptive: auto | full | light)
   ├─ 1. Retrieve   Global (~/.hi2) + Project (.hi2) Experience Library
   ├─ 2. Propose    Targeted edits across 8 isolated Harness² components
   ├─ 3. Probe      Parallel Git worktree / temp sandbox + live TS plugins
   │                + step-by-step tool trajectory + git diff + --verify
   ├─ 4. Compose    Contrastive trajectory evaluation (no answer key needed)
   └─ 5. Commit     Save rollback snapshot ─► prune bloat ─► distill Experience
         │
         ▼
Pi Minimalist Loop (Native SSE + 429/5xx Retry + Ctrl+C Abort)
   ├─ Core Tools : read · write · edit · bash (+ run_script / delegate_subagent)
   ├─ Middleware : Hot-loaded .hi2/harness/plugins/*.ts
   ├─ History    : Tree-structured .hi2/sessions/*.jsonl (/tree, /branch, /compact)
   └─ Guard      : Auto-rollback if live run regresses vs baseline probe
```

> Full technical deep-dive: [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Flavour Engine

Instead of bloating a single system prompt, `hi2` isolates **8 editable Harness² components** inside `.hi2/harness/`:

1. `system_prompt.md` — Core minimalist behavior
2. `guardrails.md` — Safety & mistake-prevention rules
3. `memory.md` — Compact persistent context
4. `tool_guidance.md` — When and how to invoke tools
5. `skills/*.md` — Reusable step-by-step procedures
6. `scripts/*` — Executable helper scripts (`run_script`)
7. `subagents/*.json` — Specialized delegated helpers (`delegate_subagent`)
8. `plugins/*.ts` — Hot-loaded TypeScript middleware (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onError`)

### Built-In Benchmark Runner (`hi2 bench`)

Evaluate Harnessing-Level Recursion across a stream of tasks (comparing Baseline vs. Flavour-evolved):

```bash
node ./bin/hi2.ts bench ./tasks.json -m gemini:gemini-2.5-flash --json
```

---

## Quick Start

Requires **Node.js 22.19+** (or Node 26+) — **zero `npm install` needed**.

```bash
git clone https://github.com/0xShahriar/hi2.git
cd hi2

# Optional: link globally (runs postinstall onboarding notice)
npm link

# First-time setup (runs automatically on first `hi2` launch, or explicitly anytime)
node ./bin/hi2.ts setup

# Launch clean Pi-style interactive session
node ./bin/hi2.ts
```

> **Pi-Minimalist UX:** On first launch, `hi2` walks you through a fast interactive setup (provider, model, API key stored in `~/.hi2/auth.json`, and background Flavour mode). Inside sessions, **Flavour** evolves silently in the background — showing only a clean `›` prompt, understated `· read` / `· edit` / `· bash` tool lines, and a subtle `✦` in the footer when the harness improved. Pass `--verbose` or run `/flavour log` whenever you want to inspect the evolution trace.

### Usage Examples

```bash
# Pick any of the 10 built-in provider presets
node ./bin/hi2.ts -m gemini:gemini-2.5-flash
node ./bin/hi2.ts -m deepseek:deepseek-chat
node ./bin/hi2.ts -m openrouter:anthropic/claude-sonnet-4

# Dual-model routing + objective verifier command
node ./bin/hi2.ts -m anthropic:claude-sonnet-4-20250514 \
  --flavour-model gemini:gemini-2.5-flash \
  --verify "npm test"

# Single-shot print mode with @file attachment (streams live tokens)
node ./bin/hi2.ts -m openai:gpt-4o-mini -p "Review @src/cli.ts and suggest improvements"

# Machine-readable JSON mode (great for CI/CD)
node ./bin/hi2.ts -m mock:v1 -p "Inspect the workspace" --json

# NDJSON stdio RPC server
node ./bin/hi2.ts --rpc
```

---

## Programmatic SDK

Embed `hi2` directly inside any Node.js / TypeScript app:

```ts
import { createAgentSession } from "hi2";

const agent = await createAgentSession({
  workspaceDir: process.cwd(),
  model: "gemini:gemini-2.5-flash",
  flavour: { mode: "auto", rounds: 1, candidates: 2 },
});

const { result, reports } = await agent.prompt("Add unit tests for @src/utils.ts", {
  onToken: (chunk) => process.stdout.write(chunk),
});
```

---

## Interactive Commands

| Input / Command | Description |
| :--- | :--- |
| `@path/to/file` | Inline file attachment in any prompt |
| `!<command>` | Run a shell command directly from the REPL |
| `/model <provider:model>` | Hot-switch primary model mid-session |
| `/login <provider> <key>` | Save API key to `~/.hi2/auth.json` (`0600`) |
| `/setup` | Re-run the interactive first-time setup wizard |
| `/logout <provider>` / `/auth` | Remove or inspect saved provider credentials |
| `/config [key value]` | View or update persistent `.hi2/config.json` |
| `/templates` / `/template <name>` | List or run prompt templates (`.hi2/templates/*.md`) |
| `/tree` / `/branch <id\|root>` | Inspect conversation tree or branch/rewind to any node |
| `/sessions [id]` / `/compact` | List/switch sessions or compact active branch |
| `/harness [component]` | Inspect all 8 Harness² components |
| `/flavour [subcommand]` | `status`, `mode`, `model`, `verify`, `diff`, `rollback`, `compact`, `log`, `exp`, `rounds`, `candidates`, `on`, `off` |
| `/ext [subcommand]` | `search`, `install`, `list`, `remove` |
| `/reset` / `/help` / `/exit` | Reset harness (with snapshot), show help, or quit |

---

## Extensions

Core capabilities are 100% built-in. For optional community add-ons, `hi2` connects by default to [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions) and supports any external source:

```bash
hi2 ext search
hi2 ext install tdd-guard                  # Default store (0xShahriar/hi2-extensions)
hi2 ext install owner/my-hi2-ext           # Any external GitHub repo or subpath
hi2 ext install https://example.com/p.ts   # Direct HTTPS manifest, plugin, or skill
hi2 ext install ./local-ext                # Local directory or file
```

> Authoring & publishing guide: [EXTENSIONS.md](EXTENSIONS.md)

---

## Testing & Contributing

```bash
npm test
```

- Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
- Released under the [MIT License](LICENSE) © 0xShahriar.
