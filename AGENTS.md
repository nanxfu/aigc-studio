# Repository conventions for coding agents

This file defines repository-wide engineering guardrails for all contributors and AI coding agents.
Machine-specific shell, path, or tool-manager overrides (e.g., Windows PowerShell, `fnm`, local proxies) belong in a gitignored `AGENTS.local.md` at the repo root and must not be committed.

## Workspace & paths

- Keep paths and working directories explicit in tool calls; do not infer the current directory from a previous command.
- Treat `site/` as an independent package: when the working directory is already `site`, run `npm run ...` directly instead of prefixing paths with `site/`.
- Do not hand-edit generated files (`*.generated.js`, `worker/contract.json`). Regenerate them via `npm run models:build` or `npm run contract:gen` and verify with the `--check` scripts.

## Mandatory verification gate (`npm run check`)

Before opening or updating a PR, run the standard verification gate from the repository root:

```bash
npm run check
```

`npm run check` runs Biome lint, model & contract sync checks (`models:check`, `contract:check`), offline test suites (`test:contract`, `test:client`, `test:host`, `test:worker`), and `build:web`.

- For fast iteration during development, run `npm run check:fast` (Biome lint + sync checks + contract tests) or the targeted suite (`test:client`, `test:host`, `test:worker`).
- For Python changes under `worker/` or `tools/*.py`, also run `npm run lint:py` (Ruff) and `npm run typecheck:py` (Astral `ty`).
- For changes touching `shared/contract.js`, `web/api/`, `web/logic/`, or `server/jobs/`, also run `npm run typecheck`.
- Follow the repository's formatting rules in `biome.json` (2-space indent, LF, single quotes in JS, double quotes in JSX, no semicolons) and `pyproject.toml` (Python 3.11, 4-space indent, double quotes).

## Verification scripts

- For ad-hoc multi-step Node or Playwright checks, write the script to a temporary `.cjs` or `.mjs` file (under `.tmp/`), run `node --check` on it, then execute it.
- Read DOM selectors from the current source before using them in browser checks. Do not reuse selectors from older page versions.
- Treat an assertion failure as a product defect to investigate or fix. Treat syntax, path, and missing-selector failures as harness defects and fix the check before drawing conclusions.
- Reuse the installed `playwright-core` from `tools/promo/package.json`; do not install a duplicate browser stack.

## Change safety

- Preserve unrelated dirty work and concurrent edits. Inspect the relevant source before applying a patch.
- Build from `site/` with `npm run build` after changing the website.
- Never commit `.env`, `.credentials/`, `.tmp/`, `bench-results/`, or `AGENTS.local.md`.
