# 🧩 Extensions Guide

`hi2` uses **[`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions)** as its default Extension Store, while also supporting external extensions from any GitHub repository, direct HTTPS URL, or local directory/file.

---

## 1. Installing Extensions

| Source Type | Example Command |
| :--- | :--- |
| **Default Store (`0xShahriar/hi2-extensions`)** | `hi2 ext install tdd-guard` |
| **External GitHub Repo** | `hi2 ext install alice/hi2-rust-kit` |
| **External GitHub Subpath** | `hi2 ext install alice/monorepo/extensions/rust-kit` |
| **GitHub URL** | `hi2 ext install https://github.com/alice/hi2-rust-kit` |
| **Direct Manifest URL** | `hi2 ext install https://example.com/ext/extension.json` |
| **Single-File Plugin URL** | `hi2 ext install https://example.com/guard-rm.ts` |
| **Single-File Skill URL** | `hi2 ext install https://example.com/refactor.md` |
| **Local Directory or File** | `hi2 ext install ./my-extension` |

Inside the interactive REPL, use `/ext search`, `/ext install <source>`, `/ext list`, and `/ext remove <name>`.

To point `hi2` at a custom store (GitHub `owner/repo` or local folder):

```bash
export HI2_EXTENSION_STORE="your-org/custom-hi2-extensions"
# or per command:
hi2 --store ./local-store ext search
```

---

## 2. Authoring an Extension

An extension is a lightweight directory with an `extension.json` manifest (or even a manifest-free directory with `skills/`, `scripts/`, `subagents/`, `plugins/`, `guardrails.md`, `tool_guidance.md`):

```text
my-extension/
├── extension.json
├── guardrails.md
├── skills/
│   └── tdd.md
├── scripts/
│   └── lint.sh
├── subagents/
│   └── reviewer.json
└── plugins/
    └── guard-rm.ts
```

### `extension.json` Schema

```json
{
  "name": "tdd-guard",
  "version": "1.0.0",
  "description": "Enforces test-first edits and blocks destructive shell commands.",
  "author": "0xShahriar",
  "tags": ["testing", "safety", "tdd"],
  "files": {
    "skills": {
      "tdd": "skills/tdd.md"
    },
    "scripts": {
      "lint.sh": "scripts/lint.sh"
    },
    "subagents": {
      "reviewer": "subagents/reviewer.json"
    },
    "plugins": {
      "guard-rm.ts": "plugins/guard-rm.ts"
    },
    "guardrails": "guardrails.md"
  }
}
```

### Plugin Middleware API (`plugins/*.ts`)

Plugins run natively in Node.js (zero build step) and can intercept every stage of the agent loop:

```ts
export default {
  name: "guard-rm",

  async beforeModel(ctx) {
    // Inspect or annotate ctx.messages before each LLM call
  },

  async beforeTool(ctx, call) {
    if (call.name === "bash" && String(call.arguments.command || "").includes("rm -rf")) {
      return { block: true, reason: "Blocked destructive rm -rf command" };
    }
  },

  async afterTool(ctx, call, result, isError) {
    // Optionally transform or annotate tool output
    return result;
  },

  async onError(ctx, error) {
    // Handle or log execution errors
  },
};
```

> All installed `.ts`/`.js`/`.mjs` plugins are automatically checked with `node --check` before installation, and a Harness² rollback snapshot is saved before every install or removal.

---

## 3. Publishing to `0xShahriar/hi2-extensions`

The default store repository uses a simple root `registry.json`:

```json
{
  "extensions": [
    {
      "name": "tdd-guard",
      "version": "1.0.0",
      "description": "Enforces test-first edits and blocks destructive shell commands.",
      "author": "0xShahriar",
      "tags": ["testing", "safety"],
      "path": "extensions/tdd-guard"
    }
  ]
}
```

1. Fork [`0xShahriar/hi2-extensions`](https://github.com/0xShahriar/hi2-extensions).
2. Add your extension under `extensions/<name>/`.
3. Add an entry to `registry.json`.
4. Open a Pull Request!
