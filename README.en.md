<div align="right">English · <a href="README.md">中文</a></div>

<div align="center">

# AIGC Studio

<img src="docs/assets/banner.png" alt="AIGC Studio banner" width="100%">

**A local-first personal AIGC desktop workbench—your library and post-processing stay on disk, your compute plugs in per task.**<br/>
No Python, PyTorch, or ComfyUI setup required. Run everyday generation offline on your own GPU, borrow per-second cloud GPUs or APIs when heavier video and 3D jobs need more VRAM, and keep every image, video, model, and parameter file on your own drive.

[![Version](https://img.shields.io/badge/Version-0.25.0-blue?style=flat-square)](https://github.com/nanxfu/aigc-studio/releases)
[![Website](https://img.shields.io/badge/Website-aigc--studio--8rj.pages.dev%2Fen-e6613e?style=flat-square)](https://aigc-studio-8rj.pages.dev/en)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square)](https://www.electronjs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-black?style=flat-square)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/nanxfu/aigc-studio?style=flat-square)](https://github.com/nanxfu/aigc-studio)
<a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-555?style=flat-square" alt="LINUX DO" /></a>

[End-to-end workflow](#end-to-end-workflow) · [Pluggable compute](#pluggable-compute) · [Showcase](#showcase) · [Supported models](#supported-models) · [Installation](#installation) · [Help Center](https://aigc-studio-8rj.pages.dev/en/docs) · [FAQ](#faq)

</div>

> AIGC Studio is under active development. Some newer models and cloud lanes depend on external GPU environments; see the prerequisites below.

## Why build this

Using open-source models for visual work—from getting the first image out to finishing a usable asset—usually means clearing several hurdles along the way:

- Running open-source models locally often means configuring Python, CUDA versions, and node graphs before generating a single image.
- Borrowing cloud GPUs when your laptop lacks VRAM means copying scripts across platforms and worrying about forgetting to shut down a billing instance.
- Once an image is generated, turning it into something usable—fixing a region, animating a shot, converting to 3D, cleaning up pixel grids, cutting sprite sheets, vectorizing to SVG, or extracting PBR maps—usually forces you across three or four separate apps while prompts and parameters get lost.

AIGC Studio puts the whole workbench on your machine. The UI, gallery, version tree, asset workshop, and MCP server all run locally; compute switches freely per task—your own GPU or free cloud quotas for everyday images, per-second cloud GPUs for native video, 3D, or custom LoRAs, automatically shut down when idle. Every generated file and `meta.json` stays on your hard drive and remains browsable offline.

<div align="center">
  <img src="docs/assets/workbench.png" alt="AIGC Studio desktop workbench" width="96%" />
  <p><sub>Main workbench: local GPU ready offline, top-bar switch across Image / Video / 3D, Gallery, and Asset Workshop</sub></p>
</div>

## End-to-end workflow

### 1. Start from the Inspiration Wall, iterate with full control

An empty canvas opens directly onto the **Inspiration Wall**: a multi-column masonry feed of public generations with sorting (trending, collected, newest), tag include/exclude filtering with autocomplete (match all or any, prioritizing the selected time window with all-time backfill), SFW/NSFW toggle, and local bookmarks. Click any image for a split view of artwork and full prompt metadata; one click on **Remix** copies the prompt, aspect ratio, matching model, and associated LoRAs straight into the form (with local cache fallback when offline).

When writing prompts yourself, a built-in **30,199-entry bilingual tag lexicon** and real-time autocomplete work without any external LLM. Or describe what you want in plain language and let the **Creative Assistant** assemble an editable proposal card (model, references, LoRAs, steps) for your approval before anything runs. The assistant supports 12 providers including DeepSeek, Kimi, Qwen, SiliconFlow, OpenRouter, Gemini, OpenAI, Anthropic, and local Ollama.

When a result isn't quite right, you don't have to guess blindly:

- **Whitebox prompt attribution**: computes causal heatmaps directly from the diffusion model's internal steps to show which phrases actually drove the image and which were ignored (works on both cloud and local inference, no commercial VLM required).
- **In-place editing and control**: brush-mask Inpaint, Outpaint, 1–2 image references, depth-guided pose library (ControlNet), 2× local upscaling, and local `.safetensors` LoRA import (automatically reads headers to verify base architecture, rank, and trigger words).
- **Version trees and gallery**: every redraw, outpaint, or upscale attaches to its parent in a version tree; gallery deletions offer a 5-second inline undo.

<div align="center">
  <img src="docs/assets/inspiration-wall.png" alt="AIGC Studio Inspiration Wall" width="96%" />
  <p><sub>Inspiration Wall: filter public generations by popularity, time, and tags, inspect prompts, and remix into the form in one click</sub></p>
</div>

### 2. Carry a still frame straight into video and 3D

Switch the top bar to **Video** or **3D** to keep working on the current image without leaving the studio:

- **Shot Studio (Video)**: use a generated image as the first frame or first/last keyframes with Wan 2.2 I2V A14B (dual-expert LoRA slots and an 8+4 balanced tier), Wan 2.2 Rapid AIO, LTX-2.5 (native 48 kHz stereo audio-video), or commercial APIs. Expand the bottom **shot relay bar** to extend from the last frame, stitch multiple clips losslessly with FFmpeg, and add offline foley/ambient audio via MMAudio.
- **Image-to-3D**: run local background removal with a checkerboard preview before sending to Hunyuan3D 2mini / 2.1 or TRELLIS.2 4B. Re-bake PBR textures onto an existing `.glb` untextured mesh from a reference image, then run pure-CPU game-asset cleanup (non-manifold repair, 5K / 15K / 30K decimation, Y-up floor alignment) and export GLB / OBJ / STL—or capture depth/normal views from the 3D viewport back into 2D.

### 3. Finish raw generations into production assets locally

Raw generations are rarely ready to drop into a game engine or design file. The built-in **Asset Workshop** handles 8 post-processing tasks in one place, and you can batch-run workshop pipelines across multiple gallery selections with ZIP export:

| Tool | What it does | Output | Where it runs |
| :--- | :--- | :--- | :--- |
| **Pixel align** | Detects pixel grids, cleans palettes, removes edge artifacts | Crisp pixel art | Local offline |
| **Sprite slicer** | Slices character sheets by rows/columns with animation preview | `spritesheet`, `atlas.json` | Local offline |
| **Seamless tile** | Removes edge seams for repeating textures | Tileable texture | Local offline |
| **SVG vectorize** | Converts flat illustrations into editable vector paths | `.svg` | Local offline |
| **Background removal** | On-device `RMBG-1.4` or cloud `BiRefNet` / `RMBG-2.0` cutout | Transparent PNG | Local / Cloud |
| **PBR extraction** | Extracts albedo, normal, roughness, and metallic maps from one image | 4 PBR maps | Local CUDA / Cloud |
| **Spatial filter** | Real-time depth fog, atmospheric perspective, DoF, and 2.5D parallax | Composite + depth/normal | Local offline |
| **Dynamic relight** | Interactive 3D physical relighting or cloud `IC-Light` relighting | Relit image | Local offline / Cloud |

<details>
<summary>Optional local vision assistant in Workshop</summary>

Workshop recommends tools using local rules by default. Enabling the optional vision helper downloads ~22.9 MB of MobileCLIP-S0 FP16 weights to inspect local 256×256 thumbnails without uploading images. That component is governed by the Apple ML-MobileCLIP License (not declared for commercial use). Setting `AIGC_STUDIO_WORKSHOP_VISION=0` or skipping download falls back cleanly to rules.

</details>

<div align="center">
  <img src="docs/assets/workshop-pbr.png" alt="Asset Workshop: PBR extraction" width="96%" />
  <p><sub>Asset Workshop: extract albedo, normal, roughness, and metallic channels alongside offline pixel alignment, sprite slicing, and SVG vectorization</sub></p>
</div>

### 4. Plug into Cursor / Claude via MCP

When coding or building a game, you can call the local studio directly from your editor through the built-in **MCP Server** ([`mcp/server.mjs`](mcp/server.mjs)), sharing the active compute session and gallery:

- Exposes **14 tools** (image, batch, upscale, video, 3D mesh/paint, workshop ops & multi-step pipelines, LoRA/pose lookup, job status & cancel), **4 workflow Prompts** (game assets, character sheet, ecommerce graphic, short video), and **3 read-only workspace Resources**.
- Supports asynchronous MCP Tasks (up to 30 minutes) and an MCP-only `exportTo` parameter that writes finished PNG / SVG / GLB / MP4 outputs straight into your external project directory.
- Open **Settings → MCP Integration** in the desktop app to merge config into Cursor, Claude Code, Claude Desktop, or Windsurf in one click, or run `npm run mcp:config` (see [MCP guide](mcp/README.md)).

## Pluggable compute

The workbench stays the same regardless of where inference runs:

| Compute source | Best for | Cost | Notes |
| :--- | :--- | :--- | :--- |
| **Local GPU** | Everyday offline images, inpainting, and workshop tools | Free | AMD / Intel / Nvidia (Vulkan / CUDA); first-run wizard checks GPU & disk and recommends starter models |
| **Kaggle / Colab** | Zero-cost cloud trial without a dedicated GPU | Free / Pro | Kaggle weekly 2×T4 quota; Colab connects via a local loopback bridge without third-party tunnels |
| **Vast.ai / SaladCloud** | Native video (Wan 2.2 / LTX-2.5), 3D, custom LoRAs, and batches | Per second | RTX 3090 / 4090 / 5090 on demand with egress-cost-aware host selection |
| **Private Worker** | Your own Linux / GPU box or long-running cloud host | Self-hosted | Protocol v2 zero-disk transfer with X25519 + AES-256-GCM end-to-end encryption (E2EE) |
| **Commercial APIs** | Zero cold start, instant results | Pay-per-use | SiliconFlow, ModelScope, fal.ai, OpenAI, and compatible endpoints |

**Built-in safeguards for cost and privacy**:

- **Preflight cost check**: before spinning up a Vast.ai / SaladCloud instance, a modal shows candidate GPUs, live hourly rate, estimated cold-start wait, and per-output cost so you confirm before billing starts.
- **No forgotten billing instances**: idle queues trigger automatic shutdown; a cloud inventory check runs on full exit and blocks closing until active managed instances are verified destroyed.
- **Local-first storage**: images, videos, and `meta.json` live in your local `outputs/` directory; API keys and tokens are encrypted via OS secure storage; the local server binds to `127.0.0.1` with a per-launch random bearer token.
- **Everyday ergonomics**: 4 visual skins (light & dark), `Cmd/Ctrl + K` command palette, automatic blank-canvas draft recovery, and one-click redacted diagnostics ZIP export.

<div align="center">
  <img src="docs/assets/model-picker-dark.png" alt="Dark theme model picker" width="96%" />
  <p><sub>Cross-compute model picker (dark theme): grouped by capability with benchmark references</sub></p>
</div>

## Showcase

All samples below were generated with built-in open-source models. For the full 9-dimension side-by-side comparison, visit the [Models showcase](https://aigc-studio-8rj.pages.dev/en/models) ([benchmark prompts](docs/plans/MODEL_BENCHMARK_PROMPTS.md)).

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-4b-kyoto-poster.webp" alt="FLUX.2 Klein 4B Kyoto travel poster" width="100%" />
  <p><sub>FLUX.2 Klein 4B · Kyoto travel poster</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/z-image-turbo-alley-bookstore.webp" alt="Z-Image Turbo rainy alley bookstore" width="100%" />
  <p><sub>Z-Image Turbo · Rainy alley bookstore</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/qwen-image-2.1-botanica-poster.webp" alt="Qwen-Image 2.1 greenhouse botanical poster" width="100%" />
  <p><sub>Qwen-Image 2.1 · Botanical poster</sub></p>
</div>
</td>
</tr>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/sana-sprint-1.6b-crane-pond.webp" alt="SANA-Sprint 1.6B red-crowned crane pond" width="100%" />
  <p><sub>SANA-Sprint 1.6B · Crane & lotus pond</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-9b-clockmaker-bench.webp" alt="FLUX.2 Klein 9B clockmaker workbench" width="100%" />
  <p><sub>FLUX.2 Klein 9B · Clockmaker bench</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/anima-turbo-v1.1-seaside-station.webp" alt="Anima Turbo v1.1 seaside station" width="100%" />
  <p><sub>Anima Turbo v1.1 · Seaside station</sub></p>
</div>
</td>
</tr>
</table>

### Editing workflows (Inpaint / Outpaint / Multi-reference / Upscale)

<table>
<tr>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/inpaint-lantern-2026-11-21.webp" alt="Inpaint" width="100%" />
  <p><sub>Inpaint</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/outpaint-lora-2026-11-21.webp" alt="Outpaint" width="100%" />
  <p><sub>Outpaint</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/reference-2refs-2026-11-21.webp" alt="Multi-reference" width="100%" />
  <p><sub>Multi-reference (2 Refs)</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/upscale-2x-2026-11-21.webp" alt="2x Upscale" width="100%" />
  <p><sub>2× Upscale</sub></p>
</div>
</td>
</tr>
</table>

## Supported models

Model specs live in [`models/`](models/). Common open-source presets include:

### Image models

| Model | Highlights | Compute | License |
| :--- | :--- | :--- | :--- |
| `SDXL Lightning` | 4-step generation, img2img, inpaint, Hires Fix, ControlNet | Kaggle / Colab / Salad / Private Worker | OpenRAIL++ |
| `RealVisXL V5 Lightning` | 4-step photorealistic starter for local GPUs | Kaggle / Colab / Salad / Private Worker / Local GPU | CreativeML OpenRAIL++-M |
| `SANA-Sprint 1.6B` | 2-step fast drafts for quick composition checks | Kaggle / Colab / Salad / Private Worker | Apache-2.0 |
| `FLUX.2 Klein 4B` | 4-step, bilingual prompts, multi-ref, outpaint; local Q4/Q8 | Kaggle / Colab / Salad / Private Worker / Local GPU | Apache-2.0 |
| `FLUX.2 Klein 9B` | Detailed materials and lighting for fine edits | Colab / Salad / Private Worker (HF access required) | FLUX Non-Commercial |
| `Z-Image Turbo` | 6B photorealism, accurate bilingual signage, inpaint | Colab / Salad / Private Worker / Local GPU | Apache-2.0 |
| `Qwen-Image 2.1` | Chinese/English poster typography, alpha multi-ref | Colab / Salad / Private Worker | Qwen Research (Non-Commercial) |
| `Anima Turbo v1.1` | 2B anime model supporting natural language & Danbooru tags | Kaggle / Colab / Salad / Private Worker | CircleStone Labs Non-Commercial |
| `MOSS-Image` | Long-text & layout generation; 4-step distill & SFT tiers | Colab / Vast / Private Worker / Local GPU | Apache-2.0 |
| `Krea 2 Turbo` | 12B text-to-image (requires license acceptance & HF token) | Colab / Private Worker | Krea 2 Community License |

### Video & 3D models

| Domain | Models | Notes |
| :--- | :--- | :--- |
| **Native video** | `Wan 2.2 I2V A14B` / `Wan 2.2 Rapid AIO` | Image-to-video, first/last keyframes, dual-expert LoRA slots, 8+4 balanced tier (Vast.ai / Private Worker) |
| **Audio-video** | `LTX-2.5` | Native 48 kHz stereo audio-video with RTX 5090 FP8 tier (Vast.ai / Private Worker) |
| **Video audio** | `MMAudio` | Offline foley and ambient soundtrack synthesis |
| **Image-to-3D** | `Hunyuan3D 2mini` / `2.1`, `TRELLIS.2 4B` | Auto cutout, mesh generation, standalone PBR painting, pure-CPU decimation |

Commercial API connectors also support SiliconFlow (`Qwen-Image`, `Kolors`, `FLUX.1`, `MiniMax H3` video), ModelScope, fal.ai (`FLUX 1.1 Pro`), and OpenAI (`GPT Image 1`, `DALL·E 3`).

## Installation

### Option A: Windows x64 installer

Download from [GitHub Releases](https://github.com/nanxfu/aigc-studio/releases/latest):

- `aigc-studio-<version>-x64.exe`: standard installer with desktop shortcut and in-app updates.
- `aigc-studio-<version>-portable.exe`: standalone portable executable.

On macOS and Linux, run from source below.

### Option B: Run from source (Windows / macOS / Linux)

Requires **Node.js ≥ 24**. Python 3.10+ is only needed if you run a self-hosted GPU worker or Python unit tests.

```bash
git clone https://github.com/nanxfu/aigc-studio.git
cd aigc-studio

npm install
cp .env.example .env

# Start the desktop app
npm run dev
```

To run the backend and Vite frontend separately:

```bash
npm run dev:server   # Local server (default 127.0.0.1:5130)
npm run dev:web      # Vite frontend (default http://127.0.0.1:5173)
```

Build desktop packages:

```bash
npm run pack         # Unpacked directory (release/win-unpacked/)
npm run dist         # Windows installer & portable exe (release/)
```

### Updates & prerequisites

- **Dual-track hot & cold updates**: app-layer updates (UI, local server, model catalog, etc. across installed, portable, and unsigned macOS builds) ship through a separate signed hot-bundle channel without reinstalling; Electron/native-layer changes use full installers. Starting with the next cold release (`SHELL_ABI=2`), compatible hot updates pre-download quietly in the background and apply on next quit by default (with a top-bar **Apply** pill and a toggle in **Settings → Version & Updates**), while full installers still ask before downloading or installing. Immediate restarts are blocked while cloud jobs are active.
- **Windows SmartScreen**: open-source builds are not code-signed yet, so an "Unknown publisher" prompt is expected; click **More info → Run anyway** after verifying the release source.
- **Checksum verification**: releases include `SHA256SUMS.txt` (`certutil -hashfile <exe> SHA256` on Windows, `shasum -a 256 <exe>` on macOS/Linux).

## FAQ

<details>
<summary>Q1: Does AIGC Studio cost money?</summary>

The app is MIT-licensed and free. Local GPU generation and offline workshop tools cost nothing; if you don't have a dedicated GPU, Kaggle's free weekly 2×T4 quota lets you try open-source models at zero cost. You only pay third-party providers if you choose Vast.ai, SaladCloud, or commercial APIs.
</details>

<details>
<summary>Q2: Do I need a dedicated GPU?</summary>

No. Inference can run on Kaggle, Colab, per-second cloud GPUs, a private worker, or commercial APIs while your machine runs the UI, gallery, and offline workshop. If you do have an integrated or dedicated GPU, the first-run wizard detects available hardware and recommends local starter models (CUDA on Nvidia, bundled Vulkan on AMD/Intel); speed depends on VRAM and memory bandwidth.
</details>

<details>
<summary>Q3: Why does the first cloud startup take a few minutes?</summary>

Cold-starting a cloud GPU involves allocating a machine, checking the runtime, and pulling model weights—typically 3–10 minutes. Once ready, each generation takes seconds. Switch to Local GPU or Commercial APIs when you want zero cold start.
</details>

<details>
<summary>Q4: Are my images or API keys sent to third-party image hosts?</summary>

No. Remote outputs stream back over an authenticated per-session channel (with zero-disk transfer and optional E2EE on private/cloud workers) and save directly to your local `outputs/` folder. API keys and tokens are encrypted in OS secure storage.
</details>

## Guides & development

- Website & documentation: [aigc-studio-8rj.pages.dev/en](https://aigc-studio-8rj.pages.dev/en) ([Docs](https://aigc-studio-8rj.pages.dev/en/docs) · [Models](https://aigc-studio-8rj.pages.dev/en/models) · [Workshop](https://aigc-studio-8rj.pages.dev/en/workshop) · [Guides](https://aigc-studio-8rj.pages.dev/en/guides))

| Command | Purpose |
| :--- | :--- |
| `npm run check` | Full offline verification gate (Biome lint, dep pins, contract/model checks, tests, web build) |
| `npm run check:fast` | Fast loop (lint + sync checks + contract tests) |
| `npm test` | Full offline test suite including Electron smoke tests |
| `python test/worker/run.py` | Python GPU worker offline tests |
| `npm run kaggle:probe` | Read-only check for Kaggle credentials and remaining quota |
| `node test/gpu-live.mjs` | Live cloud GPU end-to-end acceptance (consumes quota) |

## Community

- Douyin: **Lumen流明** (`42906749348`)
- **QQ Group**: `1129644492`

<div align="center">
  <img src="docs/assets/social/douyin-lumen.webp" alt="Douyin QR code" width="260" />
  <img src="docs/assets/social/qq-group.jpg" alt="QQ group QR code" width="260" />
</div>

## License & acknowledgments

- Released under the **MIT License** (see [`package.json`](package.json)).
- Thanks to Kaggle and Google Colab for free cloud GPU quotas.
- Thanks to Hugging Face `diffusers`, `stable-diffusion.cpp`, `@visioncortex/vtracer`, [`pi-ai` / `pi-agent-core`](https://github.com/badlogic/pi-mono), and the open-source model communities.
