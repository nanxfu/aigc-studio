---
version: 1
slug: "web-studio-mesh3d"
primary_target: "web/studio/stage/Mesh3DViewer.jsx"
related_targets: ["web/studio/stage/mesh3d-renderer.js", "web/studio/workshop/Mesh3DAction.jsx", "web/styles/mesh3d.css"]
---

# 云端 3D 白模闭环

Mode: Operate. Narrow extension of the existing monochrome studio. Source: docs/ROADMAP.md M4.4 and docs/M4_4_CLOUD_3D_PLAN.md. The roadmap settles model, entry and cloud-only generation; preserve the existing design system and concurrent UI changes.

THESIS: A saved cutout becomes a local GLB asset in the same version tree. Generate on a cloud GPU; inspect and export on the desktop.

FIRST VIEWPORT: The stage gives the mesh the main canvas with material, wireframe, normals, reset and GLB export directly below. The workshop puts Convert to 3D at the end of Games & 3D, with source transparency, target triangles and model license visible before submission. Reuse the existing primary action style.

STORY: Cutout → queued geometry task → saved GLB → interactive stage. Preserve alpha, input lineage and background focus. Thumbnail lists use only a saved 320px PNG or cube fallback. One interactive renderer; dispose on exit. Loading, failure, WebGL loss/retry, keyboard rotation and zoom, cloud restrictions and opaque/empty input are explicit states.

FINISH: Contract, Worker, Host and client regressions; real browser rendering and controls at 1440×900 and 1024×720, light/dark and narrow workshop layout. GPU performance and three consecutive generations require a separate live report. Synthetic torus geometry in preview tooling is labeled test content and is not an inference sample. No new shipping raster assets.
