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

`npm run check` runs Biome lint, Python dependency-pin consistency (`lint:deps`), model & contract sync checks (`models:check`, `contract:check`), offline test suites (`test:contract`, `test:client`, `test:host`, `test:worker`), and `build:web`.

- For fast iteration during development, run `npm run check:fast` (Biome lint + sync checks + contract tests) or the targeted suite (`test:client`, `test:host`, `test:worker`).
- For Python changes under `worker/` or `tools/*.py`, also run `npm run lint:py` (Ruff) and `npm run typecheck:py` (Astral `ty`).
- For changes touching `shared/contract.js`, `web/api/`, `web/logic/`, or `server/jobs/`, also run `npm run typecheck`.
- Follow the repository's formatting rules in `biome.json` (2-space indent, LF, single quotes in JS, double quotes in JSX, no semicolons) and `pyproject.toml` (Python 3.11, 4-space indent, double quotes).

## CI parity rules (do not regress these)

- **Never hardcode Python package versions in workflows.** Test deps live in `test/requirements-test.txt`, lint tools in `test/requirements-lint.txt`; workflows install them with `-r`. `python tools/check-test-deps.py` (wired into `npm run check` and both workflows) fails on any drift.
- **Never add an unpinned install or a new third-party import to a Worker test without updating its `skipUnless`.** A test that imports `torch`/`numpy`/`PIL`/`trimesh` must gate on *all* of them, otherwise "dependency missing" becomes an `ERROR` instead of a `SKIP` — the single biggest source of green-local/red-CI.
- **Electron-dependent tests must skip, not crash, when the binary is absent.** Resolve it through `test/helpers/electron-binary.mjs`; `ci.yml` sets `ELECTRON_SKIP_BINARY_DOWNLOAD=1` on purpose.
- **Node version comes from `.nvmrc`** (`node-version-file` in workflows). Update `.nvmrc`, not individual workflow files.
- **Timing waits in Electron smoke tests must be bounded and retried**, not a single fixed window; see `electron/smoke-runner.mjs`.

## Verification scripts

- For ad-hoc multi-step Node or Playwright checks, write the script to a temporary `.cjs` or `.mjs` file (under `.tmp/`), run `node --check` on it, then execute it.
- Read DOM selectors from the current source before using them in browser checks. Do not reuse selectors from older page versions.
- Treat an assertion failure as a product defect to investigate or fix. Treat syntax, path, and missing-selector failures as harness defects and fix the check before drawing conclusions.
- Reuse the installed `playwright-core` from `tools/promo/package.json`; do not install a duplicate browser stack.

## Frontend data & state (web/)

Three places own state. Pick the one that matches the lifetime of the value, and do not mirror one into another.

- **Server state → `web/query/`**. Every read, write, pagination step and poll goes through `queryOptions` + `useQuery` / `useInfiniteQuery` / `useMutation`. Components and business hooks must not call `web/api/*` directly to hand-roll `loading` / `error` / `cancelled` / `setTimeout`.
- **Client state shared across components → `web/stores/`** (Zustand). `useUiStore` owns view, panel mode, drawers, toasts and errors; `useFormStore` owns the creation form and its session snapshot; `web/studio/editor/attributionStore.ts` owns attribution. Do not create a second source by copying store state into a hook with `useState`, and never re-mirror it from `Studio.tsx` with `useEffect`.
- **State local to one component → `useState` / `useReducer`.** Keep it there; do not promote it to a store that nothing else subscribes to.

### Query layer

- Cache keys live only in `web/query/keys.ts`, under the `['studio', …]` namespace. Name a key after the endpoint it reads: `history/tree?root=` is `studioQueryKeys.historyTree(root)`, not a synthetic `lineage` key with no subscriber. Domain-wide invalidation uses the parent key (`historyTrees()`), and removes the old one.
- `queryFn` / `mutationFn` unwrap the result object with `unwrapApi(await …)` from `web/api.ts`. `request()` keeps returning `ApiResult` for legacy callers; only the Query boundary throws `ApiError` (`status`, `code`, `message`) so `retry`, `isError` and `placeholderData` work natively.
- An endpoint that returns HTTP 200 with a business-level `{ ok: false, error }` must throw from the mutation. Do not let it resolve as success.
- Per-row / per-entity races are serialised with mutation `scope` (`{ scope: { id } }`). Do not rebuild `favSeqRef` / `pendingMap` style sequence counters.
- Pagination uses `useInfiniteQuery` and puts cursor/limit in `pageParam`, never in the cache key. Workspace switches clear the domain with `removeQueries`; in-flight responses are discarded by Query's own cancellation.
- Polling declares `enabled`, `refetchInterval` and `refetchIntervalInBackground: false`. Visibility-specific behaviour (skip while `document.hidden`) belongs in the `queryFn`, not in a hand-written `setTimeout` loop.
- SSE (`web/query/useStudioEventSync.ts`) is a cache bridge: patch with `setQueryData` for high-frequency progress, invalidate the precise domain key for stage changes, and support every event it subscribes to with a real query. No subscriber-less keys.

### Types and imports

- New or rewritten frontend files under `web/` are `.ts` / `.tsx`. Legacy `.js` / `.jsx` files stay as-is until they are rewritten; do not rename a file just to satisfy a lint rule.
- `web/` is Strict TS (`tsconfig.json`, `allowJs` + `checkJs: false`). New `.ts` code must type-check without `any` at module boundaries; use `unknown` plus a narrowing helper.
- Cross-domain boundaries (`StudioContextValue`, `HostState`, event payloads) declare their core shape. `Record<string, any>` is limited to genuinely open host payloads — add a named interface first, and let the index signature cover the tail.
- In new or rewritten `.ts` / `.tsx` files, the import specifier is the real file of the target (`../api.ts`, `./HostStateContext.tsx`). Legacy `.js` / `.jsx` files keep their existing `.js` specifiers until the file itself is rewritten — do not churn imports across the tree, and never use two different specifiers for the same target inside one file.

## Remote GPU experiments (Vast.ai & cloud hosts)

- **Use `tools/vast-exp.mjs` as the single entry point** for Vast.ai GPU experiments (`balance`, `provision`, `submit`, `status`, `pull`, `kill`, `destroy`, `run`, `report`). Do not hand-roll ad-hoc SSH polling/retry/upload scripts under `.tmp/`.
- **Choose reuse vs. ephemeral by cold-start break-even (HARD RULE)**:
  - **NEVER use `vast-exp.mjs run` for a brand-new or unverified remote script**: `run` destroys the instance on any error, forcing repeated 6–10 min cold-starts and 10–45 GB weight redownloads. **ALWAYS `provision` once → `submit` iteratively** (using a sentinel file for apt/pip and `/workspace/hf-cache` for weights) until the script succeeds end-to-end, then `pull` & `destroy`.
  - **Only use `run` for already-verified batch scripts** that have passed at least one real GPU run.
  - **Known `pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime` container traps** (pre-check before first `submit`):
    - Triton JIT requires `gcc` (`apt-get install -y gcc`);
    - `cv2` requires `libxcb1 libgl1 libglib2.0-0` or `opencv-python-headless`;
    - `mmgp` / `WanGP` CUDA Graph capture fails under PyTorch 2.6 old C++ ABI containers — bypass CUDA Graphs (`cuda_graphs.call()` eager passthrough) and never hand-write a partial `wgp_config.json`;
    - `MMAudio` installs via GitHub zip archive (`https://github.com/hkchengrex/MMAudio/archive/refs/heads/main.zip`) + `imageio-ffmpeg` (avoids `apt-get` `tzdata` interactive hangs); pin `torch==2.6.0+cu124` and `numpy<2` (and disable cuDNN if a newer `nvidia-cudnn-cu12` wheel mismatches an older host CUDA driver).
  - **Shift checks offline first**: pass local syntax/lint/unit checks (and `--verify-pypi` for image deps) before renting a GPU; never use a paid GPU as a syntax or dependency debugger.
- **Prevent GPU idle burn and multi-instance leaks**: `tools/vast-exp.mjs` enforces single-instance concurrency by default (`--max-active-instances 1`), GPU idle watchdog (`--max-idle-gpu-min`), OOM loop circuit-breaking (`--max-oom-hits`), and local cost ledger logging (`report`). Always run with explicit `--max-budget` / `--max-minutes` and pull artifacts *before* destroying the instance (`destroy` / `run` enforce this).
- **Never concatenate shell quotes over SSH**; upload the script and JSON args file via `submit`, and always launch background jobs with `setsid ... </dev/null >/dev/null 2>&1 &` plus `flock` GPU locking (handled automatically by `tools/vast-exp.mjs`).
- **Keep remote asset/metadata probes remote**: operations like Hugging Face safetensors Range-header reads must run on the remote host rather than locally.
- **Unify remote model cache paths** to `/workspace/hf-cache` (`HF_HOME`, `HF_HUB_CACHE`, `AIGC_VIDEO_CACHE_DIR`) so weights are never downloaded twice on the same instance.
- **Never build Docker images inside Vast containers** (no `unshare`/DinD). Build and smoke-test worker images via GitHub Actions (`.github/workflows/worker-*-image.yml`) and pre-check pinned wheel availability with `python tools/check-worker-image.py --verify-pypi`.

## Release checklist (cold `v*` vs. hot `hot-v*`)

Regular commits and branch pushes require no special release steps (`lefthook` runs `pre-commit` lint and `pre-push` `npm run check`). Release rules apply when modifying cold-layer files or cutting a tag:

- **Cold-layer boundary & `SHELL_ABI` (during iteration)**: Cold-layer paths are `electron/**`, `build/**`, `licenses/**`, `electron-builder.yml`, `tools/prepare-local-gpu-engine.mjs`, and `package.json` fields `dependencies`, `optionalDependencies`, `main`, `engines`, `overrides`, and `devDependencies.electron` (single source: `electron/updater/shell-abi.mjs`).
  - **Hot-update layering discipline for packages**: Browser-only libraries imported strictly under `web/**` and statically bundled by Vite into `dist/web/**` (never imported at runtime by `electron/**`, `server/**`, or `mcp/**`) belong in `package.json#devDependencies` so new UI/WebGPU features ship cleanly via `hot-v*` without forcing a cold release. Only Node/Electron runtime packages belong in `dependencies` / `optionalDependencies`.
  - Whenever a change touches cold-layer paths, flag in your summary that the next release must use a cold `v*` tag (not `hot-v*`).
  - If the change alters the shell IPC, preload, environment, native dependency, or Electron runtime contract incompatibly relative to the latest `v*` tag, bump `SHELL_ABI` in `electron/updater/shell-abi.mjs` and verify with `node tools/check-shell-abi.mjs --cold-check`. (Note: `.github/workflows/release.yml` does not run `--cold-check` in CI, so check it locally.)
  - Do not modify public keys in `electron/updater/signing-keys.mjs` unless performing an intentional key rotation paired with a cold `v*` release.
- **Before tagging a cold release (`vX.Y.Z`)**:
  - Align `package.json` (`version`) and `shared/contract.js` (`APP_VERSION`), run `npm run contract:gen`, and verify with `node tools/check-release-version.mjs --tag vX.Y.Z`.
  - Write user-facing release notes in `docs/releases/vX.Y.Z.md` (copy from `docs/releases/TEMPLATE.md` or rename `docs/releases/UNRELEASED.md`) and commit it inside the tagged commit. Verify with `node tools/resolve-release-notes.mjs --tag vX.Y.Z --require`.
  - Run `node tools/check-shell-abi.mjs --cold-check` if cold-layer files changed since the previous `v*` tag.
  - Pushing `v*` triggers `.github/workflows/release.yml` (Windows runner, builds NSIS + `.blockmap` + `latest.yml` + Portable + `SHA256SUMS.txt` as a GitHub Draft Release).
- **Before tagging a hot release (`hot-vX.Y.Z`)**:
  - Same version parity (`node tools/check-release-version.mjs --tag hot-vX.Y.Z`) and release notes file — note that `hot-vX.Y.Z` still reads `docs/releases/vX.Y.Z.md` (`node tools/resolve-release-notes.mjs --tag hot-vX.Y.Z --require`).
  - Confirm zero cold-layer changes since the latest `v*` tag with `node tools/check-shell-abi.mjs`. Both local `pre-push` (`tools/prepush-release-tag.mjs` via `lefthook.yml`) and `.github/workflows/hot-release.yml` block `hot-v*` if any cold-layer path changed.
  - `.github/workflows/hot-release.yml` publishes a non-latest GitHub Release (`--latest=false`) and deploys `hot-manifest.json` to Cloudflare Pages project `aigc-studio` (`aigc-studio-8rj.pages.dev/updates/hot-manifest.json`). Formal `hot-v*` pushes require `HOT_UPDATE_SIGNING_PRIVATE_KEY` (matching `electron/updater/signing-keys.mjs`); automatic Pages deployment also requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (otherwise Pages deploy is skipped with a log notice).
- Both `v*` and `hot-v*` release note bodies are surfaced inside the app's updater UI.

## Change safety

- Preserve unrelated dirty work and concurrent edits. Inspect the relevant source before applying a patch.
- Automatic reference frames (the tail frame captured by "extend from last frame") are not works: post them to
  `POST /api/import` with `purpose: 'frame_ref'` so they stay readable by `/api/file`, the first-frame slot and I2V
  `references` while `/history`, the filmstrip and the gallery skip them. Manual 取首帧 / 取尾帧 must not set it.
- Build from `site/` with `npm run build` after changing the website.
- Never commit `.env`, `.credentials/`, `.tmp/`, `bench-results/`, or `AGENTS.local.md`.
