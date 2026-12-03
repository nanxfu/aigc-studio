---
version: 1
slug: "web-studio-work-motion"
primary_target: "web/studio/Stage.jsx"
related_targets: ["web/studio/stage/Lightbox.jsx", "web/studio/Filmstrip.jsx", "web/studio/gallery/GalleryCard.jsx", "web/studio/workMotion.js", "web/studio/workshop/WorkshopStage.jsx", "web/studio/workshop/Workshop.jsx", "web/studio/hooks/useLatestPreview.js", "web/styles/stage.css", "web/styles/workshop.css"]
---

# 作品连续体验

Mode: Operate. Preserve the monochrome print room, green completion marks and #e6613e warnings.

THESIS: Keep one recognizable work continuous through viewing, enlargement, processing and arrival in the local collection.

USER DIRECTION: “ABC可以一起做” confirms image expansion/return, direct light/focus interaction and completed-work continuity together.

FORM: Code-led progressive enhancement. Native modal dialog and existing zoom/pan retain their behavior. Short image-position handoffs use cancellable WAAPI transforms. The filmstrip animates only visible new/moved cards. GPU preview remains separate from saving and passes canvases directly. Pointer updates coalesce by frame; one render runs at a time with the newest input next.

FINISH: Build and relevant client checks; Electron lightbox fit/zoom/pan/resize/Escape/focus regression; real Playwright interactions at 1440×900 and 1024×720, light/dark, reduced motion, rapid close, light dragging, focus selection, background completion and first-load-only development. Preview GPU fallback is tested without paid inference. No new shipping raster assets.

GENERATION PREVIEW (2026-12-02): Active generation uses the submitted aspect ratio with a separate caption below the full image aperture. SDXL Worker sends approximate latent JPEG thumbnails at most once a second without VAE decoding; unsupported runtimes retain a neutral blurry waiting surface. Real thumbnails arrive with 320ms opacity feedback; blur follows reported sampling steps. A loaded preview remains under the final image until decoding completes, then resolves detail with a 320ms crossfade. No-preview completions retain the existing first-load development. Waiting loops stop offscreen, hidden, or cancelling; reduced motion uses a static preview. Background generation does not replace a selected work.

LOCAL GENERATION FIX (2026-12-02): stable-diffusion.cpp requests `preview: proj` every sampling step. The local bridge validates and forwards its bounded native PNG thumbnails, retains the latest during final decoding, and removes them at terminal state. Worker JPEG and local PNG share the same UI. Real Radeon 880M/RealVisXL Q8 acceptance: Lightning native API produced five distinct previews before final output; Base Q8 quality mode (20 steps, 512², count 2) rendered 38 distinct thumbnails in the real Studio while the batch was running. Evidence: `bench-results/generation-preview/2026-12-02T12-56-51.531Z/report.json`. Local Host restarts are required to load the bridge change; reloading the frontend alone is insufficient.

DESKTOP OVERDRIVE (2026-12-03): User lowered spatial-filter priority and authorized the other desktop directions. Stage view/editor transitions share the actual artwork geometry; masks move with the editing plane. Version rows and gallery actions capture their image origin. Gallery caption and quick preview use explicit origin/focus targets. Keyed gallery cards and selection thumbnails move immediately with filters and selection, with visible-item limits and cancellation. Model sample grid/detail transitions preserve the selected image, decoded metadata, keyboard focus and reduced-motion fallback. No inference/model behavior was changed. Browser captures, delayed-load/rapid-operation checks and the before-change test comparison live in ignored `tools/.preview/desktop-overdrive/`. Client group currently has 10 failing files; their failure names/counts match the independently built pre-change workspace. Delight 5/5, workshop 56/56 and lineage 20/20 pass. No new shipping raster assets.
