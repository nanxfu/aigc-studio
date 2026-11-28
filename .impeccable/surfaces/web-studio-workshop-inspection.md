---
version: 1
slug: "web-studio-workshop-inspection"
primary_target: "web/studio/workshop/SpritePlayer.jsx"
related_targets: ["web/studio/workshop/MaterialPreview.jsx", "web/studio/workshop/WorkshopStage.jsx", "web/studio/workshop/workshopState.js", "web/styles/workshop.css"]
---

# 工坊逐帧与材质查看

Mode: Operate. Narrow refinement of the existing monochrome print room.

THESIS: Inspect a saved asset continuously: a full sheet and its paused frame stay connected, and material lighting can be compared with the same asset's base color.

USER DIRECTION: “阅读一下 @ROADMAP 我们继续迭代工坊体验深化”. Use the existing workshop and its in-progress frame/material previews as the incumbent implementation.

FORM: Keep playback and frame stepping together in the timeline. Reuse the sliding segmented control for sheet/frame modes. Keep the same paused frame across these modes; pause when switching to the sheet. Reset to the first frame when the image/grid changes. Reveal the current thumbnail only within the strip. Material preview uses the same-version four maps, immediate light markers and coalesced rendering; add base-color comparison and light reset. Channel selection, source changes and tool changes close the material view. No new shipping raster assets.

FINISH: Client regression; real Chromium pointer/keyboard and pixel checks; 1440×900, 1024×720, 900×560 and 390×844 in light/dark and Chinese/English; reduced motion; CPU fallback, failed-map recovery and 64-frame strip checks. New mobile action targets are at least 44px. Record the result in ROADMAP and DESIGN.md.

## Verification and delivery

The implementation and its ROADMAP / DESIGN.md entries were committed in `394bde1` (`feat(studio): add delight across creation and asset review`). The committed workshop suite passed 50/50 checks and the client group passed 33/33 steps; production build passed. The integrated workspace also passed 51/51 workshop checks, including the separate in-progress 3D entry.

Real Chromium inspection passed sheet/frame round trips, paused-frame pixel preservation, grid reset, pointer and keyboard light movement, base-color pixel comparison, CPU fallback, failed-map recovery, and automatic reveal of the first/last thumbnail in a 64-frame strip. Layout checks covered the four viewport sizes above with Chinese/English, light/dark themes and reduced motion. Browser scripts and captures remain in the ignored `tools/.preview/` directory. No new remote inference was required for these inspection interactions.

Design rules: `docs/DESIGN.md`, “工坊逐帧与材质查看（2026-11-28）”. Delivery record: `docs/ROADMAP.md`, “工坊体验深化：逐帧与材质查看（2026-11-28）”.
