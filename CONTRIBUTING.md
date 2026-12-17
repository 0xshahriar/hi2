# 🤝 Contributing to hi2

Thank you for contributing to **[`0xShahriar/hi2`](https://github.com/0xShahriar/hi2)**!

---

## Core Standards

- **Zero Runtime Dependencies**: Keep `package.json` free of runtime dependencies. Use Node.js stdlib and native TypeScript (`erasableSyntaxOnly`, `verbatimModuleSyntax`).
- **Keep the Core Minimal**: Do not add heavyweight frameworks, TUI libraries, or extra default tools beyond Pi's 4 core tools (`read`, `write`, `edit`, `bash`). New domain capabilities belong in [extensions](EXTENSIONS.md).
- **Type-Safe Native TS**:
  - Always use `import type { ... }` for type-only imports.
  - Always include `.ts` extensions on relative imports.
  - Avoid `enum` and constructor parameter properties so Node strips types natively without a build step.

---

## Local Development

```bash
git clone https://github.com/0xShahriar/hi2.git
cd hi2

# Run the full test suite
npm test

# Syntax-check all TypeScript files
node --check bin/hi2.ts src/*.ts test/*.ts

# Try interactive mode with the offline mock provider
node ./bin/hi2.ts -m mock:v1
```

---

## Pull Request Checklist

1. Keep changes focused and minimal.
2. Add or update unit/integration tests in `test/hi2.test.ts`.
3. Ensure `npm test` passes with 0 failures.
4. Update `README.md`, `ARCHITECTURE.md`, or `EXTENSIONS.md` if behavior or CLI flags changed.
