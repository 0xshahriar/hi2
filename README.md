<div align="center">

# ⚡ hi2

**Minimalist like Pi. Recursively self-evolving like Google Harness².**

*A zero-dependency TypeScript CLI coding agent with an always-evolving **Flavour** engine, tree-structured sessions, hot-loaded TS plugins, and a built-in Extension Store.*

[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-00c853?style=flat-square)](package.json)
[![TypeScript Native](https://img.shields.io/badge/TypeScript-native%20strip-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
[![Extensions Store](https://img.shields.io/badge/extensions-0xShahriar%2Fhi2--extensions-8b5cf6?style=flat-square&logo=github)](https://github.com/0xShahriar/hi2-extensions)

[Quick Start](#-quick-start) · [How Flavour Works](#-flavour-always-evolve-harness²) · [Extensions](#-extensions-store--external-installs) · [Architecture](ARCHITECTURE.md) · [Authoring Extensions](EXTENSIONS.md)

</div>

---

## ✨ Why `hi2`?

Most CLI coding agents either ship **bloated static harnesses** (thousands of lines of hardcoded prompts and heavy frameworks) or stay **too bare** to learn from mistakes across tasks.

**`hi2`** fuses two ideas into a single zero-dependency codebase:

| Layer | Inspired By | What `hi2` Gives You |
| :--- | :--- | :--- |
| **Minimal Core** | **Pi Agent** | 4 core tools (`read`, `write`, `edit`, `bash`), tiny system prompt, tree-structured JSONL sessions (`/tree`, `/branch`, `/compact`), native SSE streaming, `Ctrl+C` turn cancellation, and REPL / Print / JSON / RPC modes. |
| **Self-Evolving Harness** | **Google Harness²** | 8 cleanly isolated editable components + **Flavour** — an always-evolving `Propose → Probe → Compose` recursion loop with git worktree sandboxing, live plugin validation, auto-rollback, anti-bloat pruning, and a Global + Project Experience Library. |
| **Extensible Ecosystem** | **Pi + Harness²** | Default store at [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions) plus one-command installs from any GitHub repo, HTTPS URL, or local directory/file. |

---

## 🧠 Architecture at a Glance

```text
User Prompt ──► Flavour Engine (Adaptive: auto | full | light)
                   ├─ 1. Retrieve   Global (~/.hi2) + Project (.hi2) Experience Library
                   ├─ 2. Propose    Targeted edits across 8 isolated Harness² components
                   ├─ 3. Probe      Parallel Git worktree / temp sandbox + live TS plugins + --verify
                   ├─ 4. Compose    Contrastive selection (no answer key needed) + syntax validation
                   └─ 5. Commit     Save rollback snapshot ─► prune bloat ─► distill Experience
                         │
                         ▼
                Pi Minimalist Loop (Native SSE + 429/5xx Retry + Ctrl+C Abort)
                   ├─ Core Tools : read · write · edit · bash (+ run_script / delegate_subagent)
                   ├─ Middleware : Hot-loaded .hi2/harness/plugins/*.ts
                   ├─ History    : Tree-structured .hi2/sessions/*.jsonl (/tree, /branch, /compact)
                   └─ Guard      : Auto-rollback if live run regresses vs baseline probe
```

> See [ARCHITECTURE.md](ARCHITECTURE.md) for the complete technical deep-dive.

---

## 🔥 Flavour: Always-Evolve Harness²

Instead of stuffing rules into one giant system prompt, `hi2` isolates **8 editable components** in `.hi2/harness/`:

1. `system_prompt.md` — Core minimalist behavior
2. `guardrails.md` — Safety & mistake-prevention rules
3. `memory.md` — Compact persistent context
4. `tool_guidance.md` — When and how to invoke tools
5. `skills/*.md` — Reusable step-by-step procedures
6. `scripts/*` — Executable helper scripts (`run_script`)
7. `subagents/*.json` — Specialized delegated helpers (`delegate_subagent`)
8. `plugins/*.ts` — Hot-loaded TypeScript middleware (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onError`)

### Key Flavour Capabilities
- **Adaptive Modes (`--flavour-mode auto|full|light`)**: `auto` keeps simple queries fast (*light* experience seeding + post-turn distillation) and automatically runs *full* `Propose → Probe → Compose` on coding, debugging, and multi-step tasks.
- **Dual-Model Routing (`--flavour-model`)**: Use a fast/cheap model for Flavour probing and your strongest model for live execution.
- **Git Worktree Probing + `--verify`**: Probes run in detached git worktrees (falling back to shallow temp copies) with `git diff --stat` and optional `--verify "npm test"` pass/fail signals.
- **Snapshots, Diff & Auto-Rollback**: Every commit saves a snapshot; `/flavour diff` and `/flavour rollback` work like `git revert` for your harness, and regressions auto-rollback.
- **Anti-Bloat Compaction**: Automatically merges duplicates and prunes stale rules when components pass their line budget (or run `/flavour compact`).

---

## 🧩 Extensions (Store + External Installs)

`hi2` ships with an Extension Manager connected by default to **[`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions)** — and supports installing external extensions from anywhere:

```bash
# Search the default extension store (0xShahriar/hi2-extensions)
hi2 ext search
hi2 ext search security

# Install from the default store by name
hi2 ext install tdd-guard

# Install from ANY external GitHub repo or subpath
hi2 ext install owner/my-hi2-extension
hi2 ext install owner/repo/extensions/reviewer

# Install from a direct HTTPS URL (manifest, .ts plugin, or .md skill)
hi2 ext install https://example.com/my-plugin.ts

# Install from a local directory or single file
hi2 ext install ./my-local-ext

# List or remove installed extensions
hi2 ext list
hi2 ext remove tdd-guard
```

> Override the default store anytime with `--store owner/repo` or `HI2_EXTENSION_STORE`.
> Want to publish your own extension? Read [EXTENSIONS.md](EXTENSIONS.md).

---

## 🚀 Quick Start

Requires **Node.js 22.19+** (or Node 26+) — **zero `npm install` needed**.

```bash
git clone https://github.com/0xShahriar/hi2.git
cd hi2

# Optional: link globally
npm link

# Start interactive REPL (auto-detects GEMINI_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / Ollama)
node ./bin/hi2.ts
```

### Usage Examples

```bash
# Specify provider & model explicitly
node ./bin/hi2.ts -m gemini:gemini-2.5-flash

# Dual-model routing + objective verifier command
node ./bin/hi2.ts -m anthropic:claude-sonnet-4-20250514 --flavour-model gemini:gemini-2.5-flash --verify "npm test"

# Single-shot print mode (streams live tokens)
node ./bin/hi2.ts -m openai:gpt-4o-mini -p "Add unit tests for src/utils.ts"

# Machine-readable JSON mode (great for CI/CD)
node ./bin/hi2.ts -m mock:v1 -p "Inspect the workspace" --json

# NDJSON stdio RPC server (for editor / pipeline integrations)
node ./bin/hi2.ts --rpc
```

---

## ⌨️ Interactive Slash Commands

| Command | Description |
| :--- | :--- |
| `/model <provider:model>` | Hot-switch primary model mid-session (`gemini`, `openai`, `anthropic`, `ollama`, `mock`) |
| `/tree` | Render Pi-style ASCII conversation tree |
| `/branch <nodeId\|root>` | Jump/rewind to any previous node and branch from there |
| `/sessions [id]` | List saved tree sessions or switch to another session |
| `/compact` | Compact the active branch into a branch-preserving summary checkpoint |
| `/harness [component]` | Inspect all 8 Harness² components (or print one component) |
| `/flavour [subcommand]` | `status`, `mode <auto\|full\|light>`, `model <spec\|inherit>`, `verify <cmd\|off>`, `diff [id]`, `rollback [id]`, `compact`, `log`, `exp`, `rounds <n>`, `candidates <n>`, `on`, `off` |
| `/ext [subcommand]` | `search [query]`, `install <source>`, `list`, `remove <name>` |
| `/reset` | Save snapshot and reset `.hi2/harness/` to clean Pi-minimalist defaults |
| `/help`, `/exit` | Show help or exit (`Ctrl+C` cancels an active turn without quitting) |

---

## 🧪 Testing

```bash
npm test
```

Runs the built-in `node:test` suite covering core tools, tree sessions & compaction, 8-component store, live plugin syntax validation & middleware, SSE streaming & retries, Flavour adaptive modes + worktrees + auto-rollback + pruning, Extension Store & external installs, and end-to-end CLI modes.

---

## 🤝 Contributing & License

- Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md).
- Released under the [MIT License](LICENSE) © 0xShahriar.
