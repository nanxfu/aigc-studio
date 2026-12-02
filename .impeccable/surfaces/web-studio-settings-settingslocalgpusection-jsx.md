---
version: 1
slug: "web-studio-settings-settingslocalgpusection-jsx"
primary_target: "web/studio/settings/SettingsLocalGpuSection.jsx"
related_targets: ["web/studio/settings/SettingsForm.jsx", "web/studio/settings/LocalModelStorageField.jsx", "web/styles/drawers.css", "web/studio/SettingsDrawer.jsx", "web/studio/settings/SettingsRuntimeSection.jsx", "web/studio/settings/SettingsAdvancedSection.jsx", "web/studio/settings/SettingsCloudApiSection.jsx", "web/studio/settings/SettingsSaladSection.jsx", "web/studio/settings/SettingsWorkerSection.jsx", "web/studio/settings/CredentialField.jsx"]
---

# 本机 GPU 设置

Mode: Operate. Scope: distill the existing Local GPU settings surface.

## Direction contract

THESIS: Open settings and immediately understand the engine state, detected GPU, and model storage. Prepare the engine when needed.

OWN-WORLD: Preserve the monochrome studio, existing type, controls, settings dialog, and native folder picker. No new visual identity.

FIRST VIEWPORT: For every compute provider, collapse the six-provider chooser behind “更换算力” and show the selected provider name in the summary. Selecting another provider closes the chooser immediately and reveals its settings, preserving this behavior after saving and reopening. For Local GPU, a single flat panel shows engine status once, GPU name with its memory recommendation and suitability tier, inline detection, and the shared storage disclosure with disk usage.

DISCLOSURE: Changing compute shows only the existing grouped radio choices; provider settings and advanced controls are absent beneath the list. Clicking any provider, including the already-selected one, closes the list and enters its settings. A small green dot marks the saved current provider, with a tooltip and accessible label. The selected card border represents the draft choice; the dot moves only after a successful save. Opening storage reveals the existing directory editor, native folder picker where available, and reset action. The local-models tab keeps its expanded editor. Both continue to use the same API and immediate-save behavior.

STATES: Engine preparation, cancellation, known or unknown download size, retry, unsupported setup, unavailable hardware, and environment overrides remain visible when relevant. The dialog retains its existing save action for compute changes. Engine preparation uses a secondary button to avoid a second solid primary action.

VALIDATION: Inspect real browser renders at 1440×900 and 390×844, Chinese and English, light and dark, ready and preparation states. Exercise compute switching and storage persistence; run the existing client and locale checks and production build.

No shipping raster assets are introduced. Preview fixtures are illustrative and remain outside production.

## 生图算力页收敛（2026-12-02）

Scope expands to all six compute providers. The page configures the selected source and makes the next required action visible. Preserve the existing modal, source switching, saved-source marker, API contracts and unsaved-change protection.

Show the source name once in the summary; provider fields use a flat surface. The source chooser keeps its three groups and per-source decision hints, without group cards or repeated platform descriptions. Local GPU retains its engine, hardware, setup and shared storage controls.

Colab shows a Google account row with the distinct authorization status, reauthorization, and GPU choice. Remove the three-step illustration and the extra saved-credentials paragraph. Pending, failed, cancelled and manual-callback states remain actionable. High-RAM selection lives in Runtime settings; L4 shows that high RAM is included rather than an ineffective checkbox.

Runtime settings contains idle shutdown, HF credentials and model download source. Advanced configuration contains transport, datasets, model path mappings and pip constraints. Mapping errors keep the advanced section open. The gated-model token action opens Runtime settings and focuses the token input.

Saved secrets show status and Replace / Clear actions; replacement opens a password input and focuses it. No saved secret is returned to the browser. Existing explicit-clear and empty-means-unchanged behavior remains. Cloud API capabilities and Worker deployment notes are available in disclosure rows.

Salad connection testing comes immediately after credentials, before tiers and billing. Remove repeated recommendations and selection readouts. Keep a visible summary that running, model download and idle time are billed, model caches are not persistent, and users must stop and confirm container deletion; closing a window does not stop billing. Preserve the full billing boundary, estimate formula, cold-start and cleanup details and official links in the billing disclosure.

Workshop cloud preference moves to a final disclosure. Hide it when automatic reuse is the only meaningful setting. Show it for multiple configured cloud sources or an existing explicit preference; keep that preference selectable even if the source is temporarily unavailable.

Verify desktop first-screen connection controls, Chinese and English, light and dark, narrow and touch layouts, credential replacement/clear/save/failure, all six source transitions, independent runtime/advanced disclosures, billing details and saved Workshop preferences. Watch for users failing to discover runtime credentials or source setup; use direct links from recovery flows rather than restoring explanatory blocks.
