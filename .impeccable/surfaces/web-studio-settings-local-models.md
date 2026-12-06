---
version: 1
slug: "web-studio-settings-local-models"
primary_target: "web/studio/settings/SettingsLocalModelsSection.jsx"
related_targets: ["web/studio/settings/LocalGpuModelGroup.jsx", "web/studio/settings/LocalModelStorageField.jsx", "web/styles/drawers.css", "web/dict/zh.js", "web/dict/en.js"]
---

# 本机模型管理

Mode: Operate. Distill the existing model management page; preserve the monochrome settings shell and existing APIs.

THESIS: Find downloaded models, see downloads or failures, and add or clear an exact model version without reading a file inventory.

FIRST VIEWPORT: Show a shelf summary — one sentence of state plus two readouts (installed versions, bytes on disk) — above the directory and its explicit Change action. Added models contain downloaded, downloading, failed or disabled assets. A single Add models control reveals the remaining catalog, and a single refresh updates both model types. Empty installations explain the add path.

GROUPS: Group diffusion assets by presetId, and lead each group with its model poster so the shelf is scannable by picture before name. Collapsed groups summarize downloaded versions (mode written once, e.g. `极速 Q4_0 · Q8_0`) or minimum download size, and carry a version rail whose segments are weighted by size and filled by readiness or live progress. Expanding reveals per-group disk usage, then per-version size, VRAM needs, shared-file incremental downloads, exact status and actions. Automatically open the active or failed group, including downloads initiated elsewhere.

DETAILS: Keep full filenames and auxiliary repository/runtime details behind disclosure controls. License names remain visible before download. Built-in capabilities become a final disclosure rather than a list competing with managed downloads.

STATE: Preserve download progress, unknown totals, speed, cancellation, failure, retry, disabled-by-environment state, clear confirmation and shared-file protection. Clearing one version never clears another. Existing directory autosave and close protection remain. Keep explicit preferences and ongoing operation state through tab changes.

VERIFY: Real browser desktop and narrow layouts, Chinese and English, light and dark. Exercise add/close catalog, per-version download/cancel/retry/clear, group auto-open, auxiliary enable/disable, directory edits and failures, built-in disclosure, keyboard and touch, model readiness transitions and shared disk totals. No new raster assets.
