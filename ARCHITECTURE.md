# 🏗️ Architecture

> Technical design of **hi2** (`0xShahriar/hi2`): combining **Pi's minimalist core** with **Google Harness²'s recursive self-evolving Flavour engine** using **zero external runtime dependencies**.

---

## 1. Design Principles

1. **Zero Bloatware**: Pure TypeScript running natively on Node.js 22.19+ (`erasableSyntaxOnly` + `verbatimModuleSyntax`), using only Node stdlib (`node:fs`, `node:child_process`, `node:readline`, `node:crypto`, `node:os`, `node:test`, native `fetch` + `ReadableStream`).
2. **Minimal Default Surface**: Out of the box, the model sees only Pi's **4 core tools** (`read`, `write`, `edit`, `bash`) and a ~2-line system prompt. `run_script` and `delegate_subagent` are only exposed when Harness² actually defines scripts or subagents.
3. **Structured Self-Improvement**: Instead of endlessly appending text to a monolithic system prompt, **Flavour** edits 8 cleanly isolated components and prunes redundant rules automatically.

---

## 2. Module Map

| File | Responsibility |
| :--- | :--- |
| `bin/hi2.ts` | Executable CLI entrypoint (`#!/usr/bin/env node`) |
| `src/types.ts` | Shared TypeScript interfaces for providers, Harness² 8 components, Flavour, sessions, and extensions |
| `src/config.ts` | Persistent `~/.hi2/config.json` + `.hi2/config.json`, `~/.hi2/auth.json` (`0600`), and 10 built-in provider presets |
| `src/pi-flavour-core.ts` | Native built-in integration (`createHi2Builtin` + `PiModelAdapter`) compiling Harness² Flavour & `/flavour` / `/harness` / `/ext` directly into `@earendil-works/pi-coding-agent`'s real runtime & TUI |
| `src/setup.ts` | Pi-style interactive first-run setup wizard (`hi2 setup` & `postinstall`) writing directly to Pi's `~/.pi/agent/{settings,auth}.json` + `~/.hi2/setup.json` |
| `src/context.ts` | Hierarchical `AGENTS.md` / `HI2.md` / `SYSTEM.md` auto-loader, `@file` prompt expander, and `.hi2/templates/*.md` prompt templates |
| `src/index.ts` | Programmatic TypeScript SDK (`createAgentSession()` and all core exports) |
| `src/providers.ts` | Multi-provider native `fetch` client (`openai`, `gemini`, `anthropic`, `ollama`, `mock` + presets) with SSE streaming, `429`/`5xx` exponential backoff, and `AbortSignal` |
| `src/tools.ts` | Pi's 4 core tools (`read`, `write`, `edit`, `bash`) with truncation and `AbortSignal` cancellation |
| `src/session.ts` | Append-only JSONL tree sessions (`.hi2/sessions/*.jsonl`) with `/tree`, `/branch`, `/sessions`, and branch-preserving `/compact` |
| `src/harness.ts` | 8-component Harness² disk store (`.hi2/harness/`), `node --check` plugin syntax validator, hot-reload TS middleware loader, and hash-addressed rollback snapshots |
| `src/agent.ts` | Minimalist agentic turn loop with plugin middleware hooks, script execution, subagent delegation, token usage tracking, and streaming |
| `src/flavour.ts` | Harness² two-level recursion engine: Global + Project Experience Library, Adaptive Modes (`auto`/`full`/`light`), Git worktree sandboxing, live plugin probing, `--verify` objective scoring, auto-rollback, and anti-bloat compaction |
| `src/extensions.ts` | Extension Store client (default `0xShahriar/hi2-extensions`) + external installer (GitHub repos, HTTPS URLs, local dirs/files) |
| `src/cli.ts` | Interactive REPL, `Ctrl+C` turn cancellation, ANSI chrome + 1-line turn footer, print/JSON/RPC modes, and `ext` subcommands |
| `src/ui.ts` | Zero-dependency ANSI formatting, duration formatting, and token estimation |

---

## 3. On-Disk Layout

```text
<workspace>/
└── .hi2/
    ├── extensions.json             # Installed extension registry & owned components
    ├── sessions/
    │   └── s_<id>.jsonl            # Tree-structured conversation history
    ├── harness/                    # Harness² 8 isolated components
    │   ├── system_prompt.md
    │   ├── guardrails.md
    │   ├── memory.md
    │   ├── tool_guidance.md
    │   ├── skills/*.md
    │   ├── scripts/*
    │   ├── subagents/*.json
    │   └── plugins/*.ts
    └── flavour/
        ├── experience.jsonl        # Project-scoped Experience Library
        ├── history.jsonl           # Full Flavour evolution & rollback audit log
        └── snapshots/
            └── snap_<id>.json      # Pre-commit rollback snapshots

~/.hi2/                             # Global cross-project state (override via HI2_HOME)
└── flavour/
    └── experience.jsonl            # Global Experience Library shared across repos
```

---

## 4. Flavour Two-Level Recursion

```text
                  ┌──────────────────────────────────────────┐
                  │  Level 2: Harnessing-Level Recursion     │
                  │  Global (~/.hi2) + Project Experience    │
                  └───────────────────┬──────────────────────┘
                                      │ retrieve top-k lessons
                                      ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Level 1: Task-Level Recursion (Propose → Probe → Compose)           │
│                                                                      │
│  1. Propose  ──► Generate N candidate edits across 8 components      │
│  2. Validate ──► `node --check` rejects any invalid plugin syntax    │
│  3. Probe    ──► Run baseline + candidates in isolated git worktrees │
│                  with live candidate plugins + git diff + --verify   │
│  4. Compose  ──► Contrastively select & merge non-conflicting edits  │
│  5. Commit   ──► Save snapshot ─► apply edits ─► compact if bloated  │
│  6. Guard    ──► Auto-rollback if live turn regresses vs baseline    │
└─────────────────────────────────────┬────────────────────────────────┘
                                      │ distill transferable lesson
                                      ▼
                       Experience Library (.jsonl)
```

---

## 5. Safety Guarantees

- **Zero live mutation during probing**: Probes execute inside detached `git worktree` checkouts (or shallow temp copies) that are forcibly cleaned up in `finally`.
- **Plugin syntax gate**: Every proposed or installed `.ts`/`.js`/`.mjs` plugin is verified with `node --check` before probing or committing.
- **Snapshot before every mutation**: Every Flavour commit, extension install/remove, and `/reset` saves a restorable snapshot.
- **Automatic regression rollback**: If a live turn immediately following a Flavour commit fails when baseline succeeded (or incurs strictly worse tool errors), `hi2` restores the pre-commit snapshot automatically.
