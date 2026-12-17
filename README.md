<div align="center">

<img src="assets/banner.jpg" alt="hi2 — Minimalist CLI Agent · Self-Evolving Harness²" width="100%" />

<br />

[![Version 0.1.0](https://img.shields.io/badge/version-0.1.0-0ea5e9?style=flat-square)](https://github.com/0xShahriar/hi2/releases/tag/v0.1.0)
[![Powered by Pi](https://img.shields.io/badge/core-pi--coding--agent%201.10-22d3ee?style=flat-square)](https://pi.dev)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript Native](https://img.shields.io/badge/TypeScript-native%20strip-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**The real Pi coding agent — with Google Harness² ("Flavour") natively integrated inside.**

[Quick Start](#quick-start) · [What Is Built In](#what-is-built-in) · [Flavour Engine](#flavour-engine) · [Programmatic SDK](#programmatic-sdk) · [Extensions](#extensions) · [Architecture](ARCHITECTURE.md)

</div>

---

## What Is Built In

`hi2` runs directly on top of the real **`@earendil-works/pi-coding-agent`** (`pi-tui`, `pi-ai`, `pi-agent-core`, `pi-mcp`, `pi-codemode`) and compiles **Google Harness² ("Flavour")** directly into Pi's core startup lifecycle — so you get 100% authentic Pi UI/UX with recursive self-improvement running silently under the hood:

| Layer | Built-In Capabilities |
| :--- | :--- |
| **Real Pi Core & TUI** | Full Pi interactive TUI (`pi-tui`), 4 core tools (`read`, `bash`, `edit`, `write`), 25+ providers & OAuth `/login` (`pi-ai`), `/model`, `/tree`, `/compact`, `/theme`, `/settings`, `/fork`, `Ctrl+P` model cycling, `@file` autocomplete, `!bash`, `AGENTS.md`, skills, prompt templates, MCP, Codemode, Print / JSON / RPC modes. |
| **Google Harness² ("Flavour")** | Natively compiled into Pi's runtime (`src/pi-flavour-core.ts`) across all 8 isolated components (`system_prompt`, `guardrails`, `memory`, `tool_guidance`, `skills`, `scripts`, `subagents`, `plugins`). Runs adaptive `Propose → Probe → Compose` recursion (`auto` / `full` / `light`), step-by-step trajectory contrast, detached Git worktree sandboxing, live candidate plugin probing + `node --check` syntax gate, `--flavour-verify`, pre-commit snapshots + `/flavour diff` + `/flavour rollback` + **auto-rollback**, anti-bloat compaction, Global + Project Experience Library, and `hi2 bench`. |
| **First-Run Setup** | Automatic Pi-style interactive setup wizard on first launch (`hi2 setup`) that configures Pi's real `~/.pi/agent/settings.json` & `~/.pi/agent/auth.json` alongside Flavour preferences. |
| **Extension Store** | Built-in `/ext` and `hi2 ext` manager defaulting to [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions), plus external installs from any GitHub repo, HTTPS URL, or local directory/file. |

---

## Architecture at a Glance

```text
hi2 CLI (bin/hi2.ts)
  ├─ First-Run Setup (src/setup.ts) ──► writes ~/.pi/agent/{settings,auth}.json + ~/.hi2/setup.json
  └─ Real Pi Engine (@earendil-works/pi-coding-agent main())
       ├─ Real Pi TUI (pi-tui), 25+ Providers & OAuth (pi-ai), MCP, Codemode, Tree Sessions
       └─ Native Built-in Harness² Core (src/pi-flavour-core.ts)
            ├─ session_start      ──► load .hi2/harness/ (8 components) + status `✦ flavour`
            ├─ before_agent_start ──► Flavour (Retrieve ─► Propose ─► Probe ─► Compose ─► Commit)
            │                         injects compiled Harness² components into Pi systemPrompt
            ├─ tool_call/result   ──► runs hot-loaded .hi2/harness/plugins/*.ts middleware
            ├─ agent_end          ──► auto-rollback regression guard + Experience distillation
            └─ Native TUI Cmds    ──► /flavour (interactive picker) · /harness · /ext
```

> Full technical deep-dive: [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Flavour Engine

Instead of bloating a single system prompt, `hi2` isolates **8 editable Harness² components** inside `.hi2/harness/`:

1. `system_prompt.md` — Core instructions
2. `guardrails.md` — Safety & mistake-prevention rules
3. `memory.md` — Compact persistent context
4. `tool_guidance.md` — When and how to invoke tools
5. `skills/*.md` — Reusable step-by-step procedures
6. `scripts/*` — Executable helper scripts
7. `subagents/*.json` — Specialized delegated helpers
8. `plugins/*.ts` — Hot-loaded TypeScript middleware (`beforeTool`, `afterTool`, `beforeModel`, `afterModel`, `onError`)

Inside Pi's TUI, **Flavour** stays quiet and unobtrusive — showing only `✦ flavour` in the footer status bar and `"evolving harness…"` in Pi's native working indicator when probing. Use `/flavour` anytime to open the interactive Pi TUI selector (`mode`, `diff`, `rollback`, `compact`, `log`, `exp`, `on`/`off`).

### Built-In Benchmark Runner (`hi2 bench`)

Evaluate Harnessing-Level Recursion across a stream of tasks (Baseline vs. Flavour-evolved):

```bash
node ./bin/hi2.ts bench ./tasks.json -m mock:v1 --json
```

---

## Quick Start

Requires **Node.js 22.19+** (or Node 26+).

```bash
git clone https://github.com/0xShahriar/hi2.git
cd hi2
npm install --ignore-scripts

# First-time setup (runs automatically on first `hi2` launch, or explicitly anytime)
node ./bin/hi2.ts setup

# Launch the real Pi TUI with Harness² Flavour built in
node ./bin/hi2.ts
```

### Usage Examples

```bash
# All real Pi CLI flags work natively
node ./bin/hi2.ts --model anthropic/claude-sonnet-4-20250514
node ./bin/hi2.ts --continue
node ./bin/hi2.ts -p "Review @src/cli.ts" --flavour-mode full --flavour-verify "npm test"
node ./bin/hi2.ts --mode json -p "Summarize this repo"
node ./bin/hi2.ts --mode rpc
```

---

## Programmatic SDK

Embed `hi2` directly inside any Node.js / TypeScript app:

```ts
import { createAgentSession, createHi2Builtin } from "hi2";

const agent = await createAgentSession({
  workspaceDir: process.cwd(),
  model: "gemini:gemini-2.5-flash",
  flavour: { mode: "auto", rounds: 1, candidates: 2 },
});

const { result, reports } = await agent.prompt("Add unit tests for @src/utils.ts");
```

---

## Extensions

Core Pi + Harness² capabilities are 100% built in. For optional community add-ons, `hi2` connects by default to [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions) and supports any external source:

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
