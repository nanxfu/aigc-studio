<div align="right">English · <a href="README.md">中文</a></div>

<div align="center">

# AIGC Studio

<img src="docs/assets/banner.png" alt="AIGC Studio banner" width="100%">

**A local-first personal AIGC desktop workbench—your data stays local, your compute plugs in on demand.**<br/>
An open-source desktop studio built with Electron, React, and Node.js.<br/>
No Python, PyTorch, or ComfyUI setup required. Run quantized models offline on your own Vulkan / CUDA GPU, or mount private GPU workers, per-second cloud GPUs (Vast.ai / SaladCloud), commercial APIs, and free Kaggle / Colab quotas whenever heavier models need more VRAM.<br/>
Image generation, native video, image-to-3D, inpainting, upscaling, and 8 offline post-processing tools (pixel alignment, cutout, SVG vectorization, PBR texture extraction, and more) all live in one local workspace.

[![Version](https://img.shields.io/badge/Version-0.23.0-blue?style=flat-square)](https://github.com/nanxfu/aigc-studio/releases)
[![Website](https://img.shields.io/badge/Website-aigc--studio--8rj.pages.dev%2Fen-e6613e?style=flat-square)](https://aigc-studio-8rj.pages.dev/en)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square)](https://www.electronjs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-black?style=flat-square)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/nanxfu/aigc-studio?style=flat-square)](https://github.com/nanxfu/aigc-studio)
<a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-555?style=flat-square" alt="LINUX DO" /></a>

[Showcase](#showcase) · [Overview](#overview) · [Compute providers](#compute-providers) · [Built-in models](#built-in-models) · [Installation](#installation) · [Help Center](https://aigc-studio-8rj.pages.dev/en/docs) · [FAQ](#faq)

</div>

---

> AIGC Studio is still in testing. The interaction model and feature set are being refined continuously.

## Overview

AIGC Studio started as a practical way to run open-source image models without a complicated Python/ComfyUI setup, and has grown into a **local-first personal AIGC workbench** with pluggable compute.

The interface, gallery, version tree, prompt lexicon, asset workshop, and MCP server all run 100% locally on your machine, while inference compute switches freely per task:

- **Local GPU (Vulkan / CUDA)**: run GGUF models and offline workshop tools directly on AMD, Intel, or Nvidia GPUs with zero cloud cost and complete local privacy.
- **Private workers**: connect your own Linux, RunPod, or Vast.ai long-running GPU host with v2 binary streaming and application-layer E2EE.
- **Vast.ai / SaladCloud**: rent 16GB–48GB cloud GPUs by the second for custom LoRAs, native video (Wan 2.2 / LTX-2.5), 3D PBR, and batch runs (Vast.ai includes 4-dimension egress cost-guard selection).
- **Commercial APIs**: call SiliconFlow, ModelScope, fal.ai, OpenAI, or custom compatible endpoints with zero cold start.
- **Kaggle / Google Colab**: optional zero-cost cloud entry paths using free platform GPU quotas for lightweight generation.

The workflow continues after generation. Game artists can clean up pixel grids, organize colors, cut sprite sheets, and preview animation frames. Illustrators can remove backgrounds, convert flat artwork to editable SVG paths, and extract PBR maps. These tools are included so a generated asset can be prepared for production without opening several additional applications.

The workbench also includes a creative assistant. It can turn a natural-language idea into an English prompt, recommend a model, and run multi-round comparisons. Generated images, videos, and `meta.json` parameters are stored locally in `outputs/`, so your history remains available offline.

<div align="center">
  <img src="docs/assets/workbench.png" alt="AIGC Studio desktop workbench" width="92%" />
  <p><sub>Main workbench: parameters, preview, inpainting, and version history</sub></p>
</div>

---

## Showcase

The images below were generated with the open-source models included in AIGC Studio. The benchmark uses the same prompts for every model so that style, detail, and text rendering can be compared under the same conditions.

[Nine-dimension benchmark prompts](docs/plans/MODEL_BENCHMARK_PROMPTS.md) · [Online A/B comparison](https://aigc-studio-8rj.pages.dev/en/models) · [MOSS / Krea samples and posters](docs/archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)

On December 3, 2026, MOSS-Image and Krea 2 Turbo each completed nine fixed-prompt, fixed-seed samples. Model posters, workbench previews, and website galleries are included. These RTX A6000 runs use each model's default sampling settings and are recorded separately from earlier T4 / L4 results. One sample per dimension is not a statistical blind evaluation or a performance ranking.

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/sdxl-lightning-cyberpunk-street.webp" alt="Rainy neon street generated with SDXL Lightning" width="100%" />
  <p><sub>SDXL Lightning · rainy neon street · Kaggle 2×T4 · about 9.8 s</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-4b-kyoto-poster.webp" alt="Minimal Kyoto travel poster generated with FLUX.2 Klein 4B" width="100%" />
  <p><sub>FLUX.2 Klein 4B · minimal Kyoto travel poster · Kaggle 2×T4 · about 6.8 s</sub></p>
</div>
</td>
</tr>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-9b-clockmaker-bench.webp" alt="Golden-hour clockmaker workbench generated with FLUX.2 Klein 9B" width="100%" />
  <p><sub>FLUX.2 Klein 9B · golden-hour clockmaker workbench · Colab L4 · 113.1 s</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/sana-sprint-1.6b-crane-pond.webp" alt="Red-crowned crane beside a morning lotus pond generated with SANA-Sprint 1.6B" width="100%" />
  <p><sub>SANA-Sprint 1.6B · red-crowned crane and lotus pond · Colab L4 · 4.07 s</sub></p>
</div>
</td>
</tr>
</table>

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/z-image-turbo-alley-bookstore.webp" alt="Rainy alley bookshop generated with Z-Image Turbo" width="100%" />
  <p><sub>Z-Image Turbo · old bookshop in a rainy alley · Colab L4 · 29.19 s</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/qwen-image-2.1-botanica-poster.webp" alt="Greenhouse botany poster generated with Qwen-Image 2.1" width="100%" />
  <p><sub>Qwen-Image 2.1 · greenhouse botany poster · Colab L4 · 39.25 s</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/anima-turbo-v1.1-seaside-station.webp" alt="Girl at a seaside station at dusk generated with Anima Turbo v1.1" width="100%" />
  <p><sub>Anima Turbo v1.1 · girl at a seaside station at dusk · Colab L4 · 9.81 s</sub></p>
</div>
</td>
</tr>
</table>

### Different creative domains

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/photo-portrait.webp" alt="Realistic portrait photography" width="100%" />
  <p><sub>Portrait photography · light and skin texture</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/graphic-poster.webp" alt="Graphic poster and typography" width="100%" />
  <p><sub>Graphic poster · Chinese and English typography</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/game-anime.webp" alt="Anime game character art" width="100%" />
  <p><sub>Game art · anime character illustration</sub></p>
</div>
</td>
</tr>
<tr>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/game-scifi.webp" alt="Science-fiction concept art" width="100%" />
  <p><sub>Concept design · large-scale science-fiction scene</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/3d-diorama.webp" alt="Isometric miniature diorama" width="100%" />
  <p><sub>3D miniature · isometric diorama</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/3d-crystal.webp" alt="Transparent glass and crystal refraction" width="100%" />
  <p><sub>Material rendering · glass and crystal refraction</sub></p>
</div>
</td>
</tr>
</table>

### Same-prompt benchmark: Chinese aesthetics

<table>
<tr>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/qwen-image-2.1/06-chinese-aesthetics.webp" alt="Chinese aesthetics generated with Qwen-Image 2.1" width="100%" />
  <p><sub>Qwen-Image 2.1</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/z-image-turbo/06-chinese-aesthetics.webp" alt="Chinese aesthetics generated with Z-Image Turbo" width="100%" />
  <p><sub>Z-Image Turbo</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/flux2-klein-4b/06-chinese-aesthetics.webp" alt="Chinese aesthetics generated with FLUX.2 Klein 4B" width="100%" />
  <p><sub>FLUX.2 Klein 4B</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/sdxl-lightning/06-chinese-aesthetics.webp" alt="Chinese aesthetics generated with SDXL Lightning" width="100%" />
  <p><sub>SDXL Lightning</sub></p>
</div>
</td>
</tr>
</table>

### Editing workflow: inpaint, outpaint, references, and upscale

<table>
<tr>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/inpaint-lantern-2026-11-21.webp" alt="Masked local inpainting" width="100%" />
  <p><sub>Inpainting</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/outpaint-lora-2026-11-21.webp" alt="Outpainting with a LoRA" width="100%" />
  <p><sub>Outpainting (LoRA)</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/reference-2refs-2026-11-21.webp" alt="Generation with two reference images" width="100%" />
  <p><sub>Multiple references (2 refs)</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/upscale-2x-2026-11-21.webp" alt="Two-times image upscale" width="100%" />
  <p><sub>2× upscale</sub></p>
</div>
</td>
</tr>
</table>

---

## Compute providers

The studio runs locally on your PC for everyday generation and offline post-processing; when heavier models, video, or 3D jobs need more VRAM, mount a cloud or private GPU on demand.

Switching changes the provider you are viewing and will use for new submissions. Existing tasks keep the provider selected when they were queued, and tasks for another provider run in queue order. Before connecting elsewhere manually, wait for current tasks to finish and close the old session. Switching to Local GPU preserves your model and parameters; missing models or precision variants show a **Download model** action. Switching alone does not start the engine or download files.

| Provider | Typical hardware | Cost | Best for |
| :--- | :--- | :--- | :--- |
| **Local Vulkan / CUDA** | AMD / Intel / Nvidia | No extra compute fee | Offline GGUF generation & local workshop tools with full privacy |
| **Private worker** | Linux / RunPod / self-hosted GPU | Your own cost | Existing server or dedicated GPU without cold starts |
| **Vast.ai** | RTX 4090 / 3090 / 48GB GPUs | Per second | Custom LoRAs, native video (Wan 2.2 / LTX-2.5), 3D, and batch runs with cost-guard selection |
| **SaladCloud** | RTX 3060–A6000 | Per second | Renting a GPU only when you need it |
| **Commercial APIs** | SiliconFlow / ModelScope / fal.ai / OpenAI | Usage based | Zero-cold-start image or video generation |
| **Kaggle** | 2× Tesla T4 | Free quota | Zero-cost cloud trial for lightweight open-source models |
| **Google Colab** | T4 / L4 / A100 | Free / Pro | Extra free or subscription cloud VRAM |

> Full guides (Vast.ai host selection, LoRA card library & recipes, Pose Library, Shot Studio video & 3D, troubleshooting) are available in the [Help Center](https://aigc-studio-8rj.pages.dev/en/docs).

All cloud GPU sessions include idle auto-shutdown and teardown guardrails. When the window is closed while a task is running, the application stays in the system tray; choosing **Quit completely** cleans up active cloud instances or containers so forgotten sessions do not keep consuming quota or balance.

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/compute-popover.png" alt="Compute provider switcher" width="100%" />
  <p><sub>Switch between free, per-second, commercial, and local compute from the top bar</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/model-picker-dark.png" alt="Unified model picker grouped by provider" width="100%" />
  <p><sub>Dark model picker grouped by compute provider with measured references</sub></p>
</div>
</td>
</tr>
</table>

---

## Features

### 1. Image and video generation

- **Image editing & control**: one left-panel Reference / base-image slot adapts to model capability: 1–2 native references for FLUX.2 / Qwen, or a single SDXL redraw base with strength, sharing the prompt, pose, LoRA, seed, count, and Generate flow. The stage keeps inpainting, outpainting, and one-click 2× upscale. The studio also includes Pose Library depth control (ControlNet) and Style LoRA cards. Upscale prefers tiled local Real-ESRGAN ONNX; native-reference models retain alpha-channel multi-image input.
- **Prompt intelligence**: built-in 30,199-tag bilingual lexicon, semantic retrieval, model vocabulary affinity hints, and SDXL CLIP 75-token budget checks that work without an external LLM.
- **Video & 3D creation**: Shot Studio supports commercial APIs (SiliconFlow MiniMax H3) and native Vast.ai video (Wan 2.2 I2V A14B with dual-expert LoRA slots, first/last frame control, and lossless FFmpeg shot-strip splicing); image-to-3D (auto background removal + Hunyuan3D / TRELLIS.2) lives directly in the main creation flow.
- **Batch jobs & idle watchdog**: submit multiple jobs at once, follow inference steps in real time, reorder or cancel queued jobs, and auto-stop idle cloud GPUs after 4 minutes.
- **Version history**: repeated edits, outpaints, and upscales are organized as a version tree (backed by `node:sqlite` WAL storage) so earlier results can be revisited or reused.

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/studio-light.png" alt="Light-theme workbench" width="100%" />
  <p><sub>Light theme: parameter rail, live canvas, and version filmstrip</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/studio-inpaint.png" alt="Inpainting with a brush mask" width="100%" />
  <p><sub>Inpainting: brush mask and local regeneration workflow</sub></p>
</div>
</td>
</tr>
</table>

<div align="center">
  <img src="docs/assets/studio-queue.png" alt="Batch queue with real-time inference progress" width="92%" />
  <p><sub>Batch queue and real-time inference step reporting</sub></p>
</div>

### 2. Creative assistant

Describe an idea in natural language and the assistant can organize a prompt, recommend a model, and propose an image-generation plan.

- **Generation proposals**: turns a Chinese or English request into an English prompt, recommends a model, and shows an editable proposal card before submitting a job.
- **Image analysis**: reads an existing generated image and suggests prompt changes for the next round.
- **Multi-round tests**: set the number of images and a budget, then run several comparisons automatically before continuing with a selected result.
- **Model services**: supports 12 LLM providers, including DeepSeek, Kimi, Qwen, SiliconFlow, ModelScope, OpenRouter, Gemini, OpenAI, Anthropic, and local Ollama. Configure an API key to load the provider's model list.

Without an LLM API key, the assistant falls back to local rules for prompt organization and completion.

<div align="center">
  <img src="docs/assets/chat-tool.png" alt="Creative assistant and proposal card" width="92%" />
  <p><sub>Organize prompts and generation plans through a conversation</sub></p>
</div>

### 3. Asset Workshop

Generated images often need production cleanup, especially when they are used as game assets. The Asset Workshop handles common post-processing tasks in the same application.

| Tool | What it does | Output |
| :--- | :--- | :--- |
| **Pixel alignment** | Detects the pixel grid, organizes colors, and cleans stray edge pixels | Clean pixel art |
| **Sprite-sheet slicing** | Splits a character sheet by rows and columns and previews the animation | `spritesheet`, `atlas.json` |
| **Seamless tiling** | Repairs texture edges to reduce visible seams when tiled | Seamless texture |
| **SVG vectorization** | Converts flat artwork into editable vector paths | `.svg` |
| **Background removal** | Removes backgrounds with built-in `RMBG-1.4` or cloud `BiRefNet` / `RMBG-2.0` | Transparent PNG |
| **PBR material decomposition** | Extracts albedo, normal, roughness, and metallic channels from one image | Four material maps |
| **Spatial FX (`depth-fx`)** | Real-time depth fog, aerial perspective, click-to-focus DoF, and 2.5D parallax | Lit image + `depth` / `normal` channels |
| **Dynamic relighting** | Draggable 3D light orb (WebGL/CPU) or `IC-Light` AI relighting | Relit image + reusable lighting channels |

Pixel alignment, sprite-sheet slicing, seamless tiling, SVG vectorization, spatial FX, and physical relighting run locally without a cloud GPU (`depth-fx` defaults to the ~37 MB `DA3-Small` ONNX model). Background removal runs on-device via `RMBG-1.4` (WebGPU/WASM) with optional cloud `BiRefNet` / `RMBG-2.0`; PBR decomposition supports local CUDA (8 GB+ NVIDIA GPU) or cloud GPUs, and `IC-Light` relighting runs on cloud GPUs.

<details>
<summary>Optional local vision component</summary>

The Workshop uses local rules to recommend a tool by default. If visual assistance is enabled, the first use downloads approximately 22.9 MB of MobileCLIP-S0 FP16 weights. It analyzes local 256×256 thumbnails and does not upload images.

This component is covered by the Apple ML-MobileCLIP License and is currently not declared for commercial use. If the download fails, or if `AIGC_STUDIO_WORKSHOP_VISION=0` is set, the application uses the basic rule-based path without affecting other tools.

</details>

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/workshop-pbr.png" alt="Asset Workshop PBR material decomposition" width="100%" />
  <p><sub>PBR decomposition: albedo, normal, roughness, and metallic channels</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/workshop-vectorize.png" alt="Asset Workshop SVG vectorization" width="100%" />
  <p><sub>SVG vectorization with path statistics and before/after comparison</sub></p>
</div>
</td>
</tr>
</table>

### 4. MCP for Claude Desktop and Cursor

The repository includes an MCP server ([`mcp/server.mjs`](mcp/server.mjs)). MCP-compatible clients such as Claude Desktop and Cursor can use it to call local image generation, batch generation, and upscaling.

The MCP server connects to the running desktop application and shares its current compute session and `outputs/` directory.

Generate a client configuration with:

```powershell
npm run mcp:config
```

See the [MCP guide](mcp/README.md) for client-specific configuration.

### 5. Local archive and security

- **Local files**: images, videos, and `meta.json` generation parameters are saved under `outputs/<YYYYMMDD-HHmmss>-<jobId>/`. The gallery can filter by time and favorites and reuse parameters from an earlier image.
- **Local service**: the service listens on `127.0.0.1` by default and creates a random authentication token on every launch.
- **Key storage**: API keys are encrypted with Electron `safeStorage` and AES-256-GCM. They are not written to configuration files in plain text.

<div align="center">
  <img src="docs/assets/gallery.png" alt="Local gallery of generated work" width="92%" />
  <p><sub>Local gallery: review images, models, and generation parameters</sub></p>
</div>

---

## Built-in models

Model definitions live in [`models/`](models/). The table lists commonly used models and the new experimental integrations; consult the definitions for the complete catalog and execution capabilities. Unreleased source changes may not be included in the current installer.

| Model | Highlights | Available compute | License |
| :--- | :--- | :--- | :--- |
| `SDXL Lightning` | Default model; four-step generation with image-to-image and inpainting | Kaggle / Colab / Salad / private worker | OpenRAIL++ |
| `RealVisXL V5 Lightning` | Four-step generation at 1024² in about 44–49 s, including locally | Kaggle / Colab / Salad / private worker / local GPU | CreativeML OpenRAIL++-M |
| `SANA-Sprint 1.6B` | Two-step generation; about 4 s at 1024 px for fast composition tests | Kaggle / Colab / Salad / private worker | Apache-2.0 |
| `FLUX.2 Klein 4B` | Four-step generation with Chinese prompts, multiple references, and outpainting | Kaggle / Colab / Salad / private worker / local GPU | Apache-2.0 |
| `Anima Turbo v1.1` | 2B anime model supporting natural language and Danbooru tags | Kaggle / Colab / Salad / private worker | CircleStone Labs non-commercial |
| `Z-Image Turbo` | 6B photorealistic model with strong Chinese and English sign text and inpainting | Colab / Salad / private worker / local GPU | Apache-2.0 |
| `Qwen-Image 2.1` | Chinese typography and poster design, with transparent multiple references | Colab / Salad / private worker | Qwen Research (non-commercial) |
| `FLUX.2 Klein 9B` | Strong still-life materials and lighting for detailed edits | Colab / Salad / private worker (HF authorization required) | FLUX Non-Commercial |
| `MOSS-Image` (experimental) | Bilingual long text and JSON layout generation; 4-step distilled fast tier (CFG 1) & SFT quality tier (30 steps / CFG 3) | Colab / Vast / private worker / local GPU (Q4 / Q8 GGUF) | Apache-2.0 |
| `Krea 2 Turbo` (experimental) | 12B text-to-image; eight steps / CFG 0 by default | Colab / private worker (HF authorization required) | Krea 2 Community License |

Both new models remain `registered / autoRecommend:false` and support text-to-image only. Local GPU, the Salad product route, references, and image editing are not enabled. MOSS accepts up to 16,000 characters, with an actual encoding limit of 4,096 tokens including the template. Krea requires license acceptance and an authorized token; companies with under US$1M total revenue in the past 12 months may use it commercially for free, while higher revenue or externally hosted APIs require enterprise permission. See the [integration record](docs/archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) for pinned weights, A6000 results, and remaining acceptance work.

Commercial APIs provide additional models:

- **SiliconFlow**: `Qwen-Image`, `Kolors`, `FLUX.1`, and MiniMax H3 video.
- **ModelScope**: `API-Inference` image generation plus ModelScope Hub mirror support for weight downloads.
- **fal.ai**: `FLUX 1.1 Pro`.
- **OpenAI**: `GPT Image 1` and `DALL·E 3`.

---

## More guides and comparisons

- Project site: [aigc-studio-8rj.pages.dev/en](https://aigc-studio-8rj.pages.dev/en) ([model benchmarks](https://aigc-studio-8rj.pages.dev/en/models) · [Asset Workshop](https://aigc-studio-8rj.pages.dev/en/workshop) · [all guides](https://aigc-studio-8rj.pages.dev/en/guides))
- Guides:
  - [Run open-source image models with a free GPU and no ComfyUI](https://aigc-studio-8rj.pages.dev/en/guides/free-gpu-no-comfyui)
  - [When should you use AIGC Studio or ComfyUI?](https://aigc-studio-8rj.pages.dev/en/guides/aigc-studio-vs-comfyui)
  - [Turn AI pixel art into a game-ready sprite atlas](https://aigc-studio-8rj.pages.dev/en/guides/ai-pixel-art-sprite)
  - [Convert an AI illustration to an editable SVG without local VRAM](https://aigc-studio-8rj.pages.dev/en/guides/ai-image-to-svg)
  - [Generate images from Claude Desktop or Cursor through MCP](https://aigc-studio-8rj.pages.dev/en/guides/mcp-claude-cursor-image)

---

## Installation

### Option A: download a Windows x64 release

Download the latest build from [GitHub Releases](https://github.com/nanxfu/aigc-studio/releases/latest):

- `aigc-studio-<version>-x64.exe`: standard installer with a desktop shortcut and in-app update checks.
- `aigc-studio-<version>-portable.exe`: portable build; download and run it without installation.

macOS and Linux users can start the application from source.

### Option B: run from source (Windows / macOS / Linux)

Node.js 24 or newer is required; Node.js 26 or newer is recommended. Python 3.10+ is only needed when running your own GPU worker or Python unit tests.

```powershell
git clone https://github.com/nanxfu/aigc-studio.git
cd aigc-studio

npm install
Copy-Item .env.example .env

# Start the complete desktop client
npm run dev
```

For isolated frontend hot-reload debugging, use two terminals:

```powershell
npm run dev:server          # Terminal 1: local service (127.0.0.1:5130)
npm run dev:web             # Terminal 2: Vite frontend (http://127.0.0.1:5173)
```

### Build a desktop package yourself

```powershell
# Build an unpacked directory (release/win-unpacked/)
npm run pack

# Build the Windows installer and portable executable (release/)
npm run dist
```

### In-app updates and manual checks

For NSIS installations, enabling **Automatic checks** checks for an update 10 seconds after launch and then every six hours. The application only checks; downloading and installing still require confirmation. Portable, unpacked, and development builds show a notification and open the release page. You can disable checks or set a self-hosted `https://` update mirror under **Settings → Version and updates**.

| Situation | Details |
| :--- | :--- |
| SmartScreen says “Unknown publisher” | The open-source builds do not currently use a code-signing certificate. If the installer came from this repository's Releases page, choose **More info → Run anyway**. |
| Verify an installer manually | Releases include `SHA256SUMS.txt`. On Windows run `certutil -hashfile <exe> SHA256`; on macOS / Linux run `shasum -a 256 <exe>` and compare the digest. |
| Install while a cloud job is running | **Restart and install now** is blocked while a cloud session or queued job is active, preventing Kaggle / Colab quota from being consumed unexpectedly. Wait for the task or choose **Install on exit**. |
| GitHub is slow or unreachable | Set a custom `https://` mirror in **Version and updates**, or enable your system proxy. |

---

## FAQ

<details>
<summary>Q1: Does AIGC Studio cost money? Is 30 free GPU hours per week enough?</summary>

The application is open source under the MIT License. The default compute source is Kaggle's free weekly quota for accounts with a verified phone number (2×T4 with 30 GB of VRAM). This is enough for personal exploration and everyday creation. Switch to a usage-based provider such as SiliconFlow when you need immediate generation or video.
</details>

<details>
<summary>Q2: Do I need a discrete GPU?</summary>

No. The default models run on Kaggle, Colab, a private worker, or a commercial API. Your computer handles the interface, LLM routing, local archive, and zero-VRAM Workshop operations. For a fully offline workflow, prepare the local inference engine in Settings, then download a supported text-to-image model from the top bar picker. NVIDIA GPUs prepare CUDA on demand; AMD and integrated GPUs use the bundled Vulkan engine. Speed depends on GPU bandwidth and available VRAM or system memory.
</details>

<details>
<summary>Q3: Why does the first launch take several minutes?</summary>

Kaggle and Colab cold starts allocate an instance, check the environment, and download model weights. This usually takes 3–10 minutes. Once the session is ready, subsequent images take seconds. Sessions shut down after 30 minutes of inactivity and can also be stopped manually. Choose **Commercial API** when you need to avoid cold-start time.
</details>

<details>
<summary>Q4: Are images and API keys uploaded to a third-party image host?</summary>

No. Images generated remotely are sent back through an encrypted temporary Bearer Token tunnel for that session (or downloaded directly from the commercial API) and then saved to your local `outputs/` directory. API keys and worker tokens are encrypted in the local system keychain.
</details>

---

## Development and testing

| Operation | Command | Description |
| :--- | :--- | :--- |
| Run all offline tests | `npm test` | Contract, client, host, and Electron smoke tests |
| Worker unit tests | `python test/worker/run.py` | Offline tests for the Python GPU execution layer |
| Contract / model / icon checks | `npm run contract:check` / `npm run models:check` / `npm run icons:check` | Validate API contracts, model assets, and icon completeness |
| Packaged smoke tests | `npm run test:packaged` / `npm run test:installer` | Check `win-unpacked` and NSIS silent install / uninstall (run `npm run dist` first) |
| Release checks | `node tools/check-release-version.mjs` / `npm run release:verify` | Check tag, `package.json`, contract versions, and `latest.yml` digests |
| Read-only Kaggle probe | `npm run kaggle:probe` | Check local Kaggle credentials and remaining quota without consuming it |
| Live GPU acceptance | `node test/gpu-live.mjs` | Full cloud-GPU acceptance test (uses quota) |

---

## Community

- Author: **Lumen** (`Lumen流明` on Douyin, account `42906749348`)
- **AIGC Studio QQ group**: `1129644492`

<div align="center">
  <img src="docs/assets/social/douyin-lumen.webp" alt="Douyin QR code for Lumen" width="260" />
  <img src="docs/assets/social/qq-group.jpg" alt="AIGC Studio QQ group QR code" width="260" />
</div>

---

## License and acknowledgements

- AIGC Studio is released under the **MIT License** (see [`package.json`](package.json)).
- Thanks to Kaggle and Google Colab for providing cloud GPU access for developers.
- Thanks to the Hugging Face `diffusers` ecosystem, `@visioncortex/vtracer`, [`pi-ai` / `pi-agent-core`](https://github.com/badlogic/pi-mono), and the teams behind the open-source models used by this project.

