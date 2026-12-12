/**
 * 本文件由 tools/build-assets.mjs 从 models/<id>/{spec,backends/diffusers}.json（仅产品字段） 生成，请勿手改。
 * 修改模型请编辑 models/<id>/ 下的源文件，然后运行 npm run models:build。
 */

export const PUBLIC_PRESETS = [
  {
    "id": "sdxl-lightning",
    "label": "SDXL Lightning",
    "family": "SDXL",
    "short": "Lightning",
    "description": {
      "zh": "4 步极速出图，平衡画质与耗时",
      "en": "4-step fast generation, balanced quality"
    },
    "repo": "stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning",
    "params": "3.5B + LoRA",
    "license": "OpenRAIL++",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 6.78,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "hiresFixMaxPixels": 4194304,
    "steps": 4,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 0,
    "peakVramMb": 10347,
    "loadSeconds": 7.7,
    "steadySeconds": 6.2,
    "tier": "fast",
    "negativeHint": "blurry, low quality, deformed, extra limbs",
    "promptStyle": "concise",
    "qualityPrefix": "",
    "promptGuide": "SDXL 4 步极速模型（CFG=0 不消费负向词）：用 25~35 词以内凝练英文短语，先主体与动作，再场景、主光源与画风；忌长从句、空泛质量词与 no xxx，用正面视觉词表达干净构图。",
    "promptMaxChars": 2000,
    "loraLoader": "sdxl-lora",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": true,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "realvisxl-lightning",
    "label": "RealVisXL V5 Lightning",
    "family": "SDXL",
    "short": "RealVisXL",
    "description": {
      "zh": "SDXL 写实模型：极速 4 步 Lightning，质量档支持 V5.0 原版（云端 FP16 / 本机 GGUF）",
      "en": "SDXL realism model: 4-step Lightning fast tier and full V5.0 quality tier (cloud FP16 / local GGUF)"
    },
    "repo": "SG161222/RealVisXL_V5.0_Lightning",
    "params": "3.5B (GGUF Q4_K)",
    "license": "CreativeML OpenRAIL++-M",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 2.61,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "hiresFixMaxPixels": 4194304,
    "steps": 5,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1.5,
    "cfgRange": {
      "min": 1,
      "max": 2
    },
    "peakVramMb": null,
    "loadSeconds": 9.1,
    "steadySeconds": 43.76,
    "tier": "fast",
    "negativeHint": "blurry, low quality, plastic skin, airbrushed, deformed, extra limbs",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "SDXL 写实人像/摄影模型（CLIP 77-token 窗口）：英文控制在 45~65 词以内，核心主体、光影、镜头与肤质放前 30 词；善用实拍镜头与真实纹理词（如 50mm lens, natural skin texture, pores, raking light），避免冗长散文；禁用正向否定词（勿写 no plastic look），排除项写进 negative（CFG>1 生效）。极速档（5 步）聚焦单主体与主光源，质量原版（30 步）可展开复杂材质与环境层次。",
    "promptMaxChars": 2000,
    "loraLoader": "sdxl-gguf",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": true,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": true,
    "controlNetModes": [
      "lineart",
      "scribble",
      "canny",
      "depth"
    ],
    "controlDefaults": {
      "strength": 0.55,
      "end": 0.75
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "local-gpu",
      "colab",
      "private-worker",
      "salad",
      "vast"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 2.61,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "full",
        "providers": [
          "local-gpu",
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量 V5.0 原版 (FP16)",
          "en": "Quality V5.0 Base (FP16)"
        },
        "precision": "FP16",
        "downloadGb": 6.47,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 30,
        "cfg": 5.5,
        "cfgRange": {
          "min": 4,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 30,
          "fine": 45
        },
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "quality-q4",
        "label": {
          "zh": "质量 V5.0 原版 (Q4_K)",
          "en": "Quality V5.0 Base (Q4_K)"
        },
        "precision": "GGUF Q4_K",
        "downloadGb": 2.92,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "tier": "usable",
        "steps": 30,
        "cfg": 5.5,
        "cfgRange": {
          "min": 4,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 30,
          "fine": 45
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q8",
        "label": {
          "zh": "质量 V5.0 原版 (Q8_0)",
          "en": "Quality V5.0 Base (Q8_0)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 4.2,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 30,
        "cfg": 5.5,
        "cfgRange": {
          "min": 4,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 30,
          "fine": 45
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 4.2,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      512,
      768,
      1024
    ]
  },
  {
    "id": "biglust-v16",
    "label": "BigLust v1.6",
    "family": "SDXL",
    "short": "BigLust",
    "description": {
      "zh": "SDXL 写实无审查标杆，擅长真实肤质、人体光影与局部重绘（云端 BF16 / 本机全精度）",
      "en": "Uncensored SDXL photorealism benchmark with natural skin, lighting & inpainting (cloud BF16 / local FP16)"
    },
    "repo": "John6666/big-lust-v16-sdxl",
    "params": "3.5B SDXL",
    "license": "CreativeML OpenRAIL++-M",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 6.9,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "hiresFixMaxPixels": 4194304,
    "steps": 25,
    "stepRange": {
      "min": 18,
      "max": 40,
      "step": 1,
      "fast": 20,
      "balanced": 25,
      "fine": 35
    },
    "stepsRange": {
      "min": 18,
      "max": 40
    },
    "cfg": 5,
    "cfgRange": {
      "min": 3,
      "max": 9
    },
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "usable",
    "negativeHint": "plastic skin, airbrushed, CGI, 3d render, bad anatomy, bad hands, deformed, extra limbs, blurry, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "triggerWords": [
      "score_9",
      "score_8_up",
      "score_7_up"
    ],
    "promptGuide": "BigLust v1.6（SDXL 写实无审查底座，CLIP 77-token 窗口，CFG 4.5~6.5）：提示词开头必须先写一个评分标签（score_7_up / score_9，来自合并父模型 bigASP 与 LUSTIFY 的约定，作者强调必须在最前），再写主体、姿势、真实肤质、光线与镜头（如 candid photography, natural skin pores, 50mm lens）；排除项放 negativePrompt。",
    "promptMaxChars": 2000,
    "loraLoader": "sdxl",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": true,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": true,
    "controlNetModes": [
      "lineart",
      "scribble",
      "canny",
      "depth"
    ],
    "controlDefaults": {
      "strength": 0.75,
      "end": 0.85
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "lustify-endgame-dmd2",
    "label": "Lustify Endgame DMD2",
    "family": "SDXL",
    "short": "Lustify DMD2",
    "description": {
      "zh": "SDXL 写实无审查双档：极速 6 步 DMD2（Q8 / FP16）与质量 Endgame 原版（FP16 / Q8 / Q4）",
      "en": "Uncensored SDXL photorealism: 6-step DMD2 fast tier (Q8 / FP16) & Endgame full quality tier (FP16 / Q8 / Q4)"
    },
    "repo": "John6666/lustify-sdxl-nsfwsfw-endgame-sdxl",
    "params": "3.5B SDXL (DMD2)",
    "license": "CreativeML OpenRAIL++-M",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 6.9,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "hiresFixMaxPixels": 4194304,
    "steps": 25,
    "stepRange": {
      "min": 4,
      "max": 40,
      "step": 1,
      "fast": 6,
      "balanced": 25,
      "fine": 32
    },
    "stepsRange": {
      "min": 4,
      "max": 40
    },
    "cfg": 5,
    "cfgRange": {
      "min": 1,
      "max": 8
    },
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "fast",
    "negativeHint": "plastic skin, airbrushed, CGI, 3d render, bad anatomy, bad hands, deformed, extra limbs, blurry, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "triggerWords": [
      "score_9"
    ],
    "promptGuide": "Lustify Endgame（SDXL 写实无审查底座，云端 25 步 CFG 5.0 + DPM++ 2M SDE Karras；本机默认 3.05 GB DMD2 Q8 6 步极速出图）：作者要求把 score_9 放在提示词开头（score_8 / score_7 会明显更业余），之后用精炼英文写主体、真实肤质、光线与镜头（如 candid photo, natural skin texture, 50mm lens）。",
    "promptMaxChars": 2000,
    "loraLoader": "sdxl",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": true,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": true,
    "controlNetModes": [
      "lineart",
      "scribble",
      "canny",
      "depth"
    ],
    "controlDefaults": {
      "strength": 0.55,
      "end": 0.75
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 6.9,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "full",
        "providers": [
          "salad",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "dmd2",
        "label": {
          "zh": "Endgame DMD2 极速 (FP16 · 6.94 GB)",
          "en": "Endgame DMD2 Fast (FP16 · 6.94 GB)"
        },
        "precision": "FP16",
        "downloadGb": 6.94,
        "peakVramMb": 8500,
        "mode": "fast",
        "precisionTier": "full",
        "tier": "fast",
        "steps": 6,
        "cfg": 1.5,
        "cfgRange": {
          "min": 1,
          "max": 2.5
        },
        "stepRange": {
          "min": 4,
          "max": 12,
          "step": 1,
          "fast": 6,
          "balanced": 6,
          "fine": 8
        },
        "providers": [
          "salad",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "Lustify Endgame 原版 (BF16 · 6.9 GB)",
          "en": "Lustify Endgame Full (BF16 · 6.9 GB)"
        },
        "precision": "BF16",
        "downloadGb": 6.9,
        "peakVramMb": 8500,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 25,
        "cfg": 5,
        "cfgRange": {
          "min": 3,
          "max": 8
        },
        "stepRange": {
          "min": 18,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 25,
          "fine": 35
        },
        "providers": [
          "salad",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "local-fp16",
        "label": {
          "zh": "Endgame DMD2 无损 (FP16 · 6.94 GB)",
          "en": "Endgame DMD2 Full (FP16 · 6.94 GB)"
        },
        "precision": "FP16",
        "downloadGb": 7.27,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "full",
        "tier": "fast",
        "steps": 6,
        "cfg": 1.5,
        "cfgRange": {
          "min": 1,
          "max": 2.5
        },
        "stepRange": {
          "min": 4,
          "max": 12,
          "step": 1,
          "fast": 6,
          "balanced": 6,
          "fine": 8
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-fp16",
        "label": {
          "zh": "Lustify Endgame 原版 (FP16 · 6.94 GB)",
          "en": "Lustify Endgame Full (FP16 · 6.94 GB)"
        },
        "precision": "FP16",
        "downloadGb": 7.27,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 25,
        "cfg": 5,
        "cfgRange": {
          "min": 3,
          "max": 8
        },
        "stepRange": {
          "min": 18,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 25,
          "fine": 35
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q8",
        "label": {
          "zh": "Lustify Endgame 原版 (Q8_0 · 4.18 GB)",
          "en": "Lustify Endgame Full (Q8_0 · 4.18 GB)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 4.51,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 25,
        "cfg": 5,
        "cfgRange": {
          "min": 3,
          "max": 8
        },
        "stepRange": {
          "min": 18,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 25,
          "fine": 35
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q4",
        "label": {
          "zh": "Lustify Endgame 原版 (Q4_K · 2.8 GB)",
          "en": "Lustify Endgame Full (Q4_K · 2.8 GB)"
        },
        "precision": "GGUF Q4_K",
        "downloadGb": 3.13,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "tier": "usable",
        "steps": 25,
        "cfg": 5,
        "cfgRange": {
          "min": 3,
          "max": 8
        },
        "stepRange": {
          "min": 18,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 25,
          "fine": 35
        },
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "sana-sprint-1.6b",
    "label": "SANA-Sprint 1.6B",
    "family": "SANA",
    "short": "SANA-Sprint",
    "description": {
      "zh": "1.6B 线性 DiT，2 步超快 1024px 生成，轻量灵感探索",
      "en": "1.6B Linear DiT, 2-step ultra-fast 1024px generation"
    },
    "repo": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers",
    "params": "1.6B + Gemma-2-2B",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1024,
      "maxPixels": 1048576,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1024,
      "maxPixels": 1048576,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "steps": 2,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 4.5,
    "cfgRange": {
      "min": 3.5,
      "max": 5.5
    },
    "peakVramMb": 10329,
    "loadSeconds": 35.2,
    "steadySeconds": 4.07,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "2 步轻量 DiT（Gemma-2 编码器，不支持负向词）：用 30~60 词清晰自然英文短句描述主体、场景、色调与风格；适合快速构图与氛围探索，避免塞入过多复杂多人交互或细小文字。",
    "promptMaxChars": 2000,
    "loraLoader": "sana-sprint",
    "supportsChinese": false,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "z-image-turbo",
    "label": "Z-Image Turbo",
    "family": "Z-Image",
    "short": "Z-Image",
    "description": {
      "zh": "6B S3-DiT，8 步写实摄影、中英双语文字与局部重绘",
      "en": "6B S3-DiT, 8-step photorealism, bilingual text and inpainting"
    },
    "repo": "Tongyi-MAI/Z-Image-Turbo",
    "params": "6B S3-DiT + Qwen3-4B",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 9,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 0,
    "peakVramMb": 12232,
    "loadSeconds": 131.7,
    "steadySeconds": 30.66,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "6B S3-DiT + Qwen3-4B（支持中英双语与画面文字渲染，不支持负向词）：用 40~100 词自然段落写清主体、环境、光线与镜头；渲染文字时用双引号精确写出文字内容与位置；用正面细节替代否定词。",
    "promptMaxChars": 2000,
    "loraLoader": "zimage",
    "supportsChinese": true,
    "supportsImg2Img": true,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "colab",
      "private-worker",
      "salad",
      "vast",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 30.64,
        "peakVramMb": 12232,
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast",
          "local-gpu"
        ]
      },
      {
        "id": "compact-q4",
        "label": {
          "zh": "轻量 Q4",
          "en": "Compact Q4"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 11.23,
        "peakVramMb": 14100,
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 8.61,
        "peakVramMb": null,
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "qwen-image-2.1",
    "label": "Qwen-Image 2.1",
    "family": "Qwen",
    "short": "Qwen 2.1",
    "description": {
      "zh": "7B DiT + Qwen3-VL-8B（8 步 Turbo），强排版/多图编辑/透明背景（非商用）",
      "en": "7B DiT + Qwen3-VL-8B (8-step Turbo), strong typography, editing & RGBA (non-commercial)"
    },
    "repo": "Qwen/Qwen-Image-2.1-Turbo",
    "params": "7B DiT + Qwen3-VL-8B",
    "license": "Qwen Research License",
    "licenseKind": "restricted",
    "gated": false,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2752,
      "maxPixels": 4227072,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 2752,
      "maxPixels": 4227072,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 8,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "cfgRange": {
      "min": 1,
      "max": 3
    },
    "peakVramMb": 16764,
    "loadSeconds": 95.9,
    "steadySeconds": 43.68,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "7B DiT + Qwen3-VL-8B（强自然语言、中英排版与多图参考）：支持 50~150 词结构化中英文段落；海报/文字场景用双引号写清文案、字号层级与版面位置；参考编辑时写明保留与修改区域；支持负向词（CFG>1 生效）。",
    "promptMaxChars": 2000,
    "loraLoader": "qwen-image-2.1",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "colab",
      "private-worker",
      "salad",
      "vast",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 30.26,
        "peakVramMb": 16764,
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast",
          "local-gpu"
        ]
      },
      {
        "id": "q4-k-m",
        "label": {
          "zh": "轻量 Q4_K_M",
          "en": "Compact Q4_K_M"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 22.4,
        "peakVramMb": null,
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "q8-0",
        "label": {
          "zh": "高清 Q8_0",
          "en": "High Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 25.9,
        "peakVramMb": null,
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 13.51,
        "peakVramMb": null,
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "moss-image",
    "label": "MOSS-Image",
    "family": "MOSS-Image",
    "short": "MOSS",
    "description": {
      "zh": "5B DiT + Qwen3.5-9B，支持 4 步蒸馏极速档与 SFT 质量档，中英长文本与 JSON 布局文生图",
      "en": "5B DiT + Qwen3.5-9B with 4-step distilled fast tier & SFT quality tier; bilingual long text and JSON layouts"
    },
    "repo": "OpenMOSS-Team/MOSS-Image-SFT",
    "params": "5B DiT + Qwen3.5-9B",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2736,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2359296,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 30,
    "stepRange": {
      "min": 25,
      "max": 50,
      "step": 1,
      "fast": 25,
      "balanced": 30,
      "fine": 50
    },
    "stepsRange": {
      "min": 25,
      "max": 50
    },
    "cfg": 3,
    "cfgRange": {
      "min": 2.5,
      "max": 6
    },
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "usable",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "MOSS-Image SFT：支持中英文长描述与 JSON 布局，文本内容用双引号准确引用；用自然语言写明主体、位置、文字层级与光线，也可直接粘贴完整布局 JSON。最多 4096 token（含模板），工作台输入上限 16000 字符；不要擅自改写或压缩布局 JSON。质量档默认 30 步 CFG 3（负向分支跳过第 22 层）；4 步蒸馏加速档默认 4 步（可选 4/6/8 步）CFG 1，不走负向分支与 SLG。",
    "promptMaxChars": 16000,
    "requiresRuntimePlan": true,
    "loraLoader": "moss_image",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "colab",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 25.35,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "providers": [
          "colab",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "distill-4step",
        "label": {
          "zh": "4 步蒸馏加速 (BF16 + LoRA)",
          "en": "4-Step Distill Fast (BF16 + LoRA)"
        },
        "precision": "BF16 + LoRA",
        "downloadGb": 25.9,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "full",
        "tier": "fast",
        "steps": 4,
        "cfg": 1,
        "cfgRange": {
          "min": 1,
          "max": 2
        },
        "stepRange": {
          "min": 4,
          "max": 8,
          "step": 2,
          "fast": 4,
          "balanced": 4,
          "fine": 8
        },
        "providers": [
          "colab",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 10.94,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "distill-4step-local-q4",
        "label": {
          "zh": "Q4_K + LoRA",
          "en": "Q4_K + LoRA"
        },
        "precision": "GGUF Q4_K + LoRA",
        "downloadGb": 9.27,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "distill-4step-local-q8",
        "label": {
          "zh": "Q8_0 + LoRA",
          "en": "Q8_0 + LoRA"
        },
        "precision": "GGUF Q8_0 + LoRA",
        "downloadGb": 11.49,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024,
      1280
    ]
  },
  {
    "id": "krea-2",
    "label": "Krea 2",
    "family": "Krea",
    "short": "Krea 2",
    "description": {
      "zh": "12B 高审美文生图，8 步 Turbo（需接受许可，托管 API 需企业授权）",
      "en": "12B aesthetic text-to-image, 8-step Turbo (license acceptance; hosted API requires enterprise permission)"
    },
    "repo": "krea/Krea-2-Turbo",
    "params": "12B DiT + Qwen3-VL-4B",
    "license": "Krea 2 Community License",
    "licenseKind": "restricted",
    "licenseNotice": {
      "zh": "过去 12 个月公司总营收低于 100 万美元可免费商用；超限或对外提供托管 API 需企业授权。请先在 Hugging Face 接受许可并配置有访问权限的 Token。",
      "en": "Free commercial use for companies with under US$1M total revenue in the past 12 months. Higher revenue or externally hosted APIs require enterprise permission. Accept the license on Hugging Face and configure an authorized token."
    },
    "gated": true,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1280,
      "maxPixels": 1638400,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 8,
    "stepRange": {
      "min": 6,
      "max": 12,
      "step": 1,
      "fast": 6,
      "balanced": 8,
      "fine": 12
    },
    "stepsRange": {
      "min": 6,
      "max": 12
    },
    "cfg": 0,
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "Krea 2 Turbo：用具体自然语言描写主体、构图、材质、光线与风格，首轮使用 1024 输出、8 步与 guidance_scale=0（此管线的 0 表示关闭 CFG）。不使用负向词，不支持首轮参考图与重绘。",
    "promptMaxChars": 2000,
    "requiresRuntimePlan": true,
    "loraLoader": "krea2",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "colab",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 33.23,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "q4-k-m",
        "label": {
          "zh": "轻量 Q4_K_M",
          "en": "Compact Q4_K_M"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 16.9,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "q8-0",
        "label": {
          "zh": "高清 Q8_0",
          "en": "High Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 23.1,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 15.33,
        "peakVramMb": null,
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "flux3-klein",
    "label": "FLUX.3 Image Klein",
    "family": "FLUX",
    "short": "FLUX.3 Klein",
    "description": {
      "zh": "5.6B DiT + Qwen3-VL-4B，16 步蒸馏文生图（实验接入，需接受许可）",
      "en": "5.6B DiT + Qwen3-VL-4B, 16-step distilled text-to-image (experimental, license acceptance)"
    },
    "repo": "black-forest-labs/flux-3-image-klein",
    "params": "5.6B DiT + Qwen3-VL-4B",
    "license": "FLUX Kommunity License",
    "licenseKind": "restricted",
    "licenseNotice": {
      "zh": "年总营收低于 500 万美元的个人与企业可免费商用与自托管，超限需商业授权；请先在 Hugging Face 接受 FLUX Kommunity License 并配置有访问权限的 Token，并遵守内容安全与 AI 标识要求。",
      "en": "Free commercial use and self-hosting for individuals and businesses under US$5M gross annual revenue; higher revenue requires a commercial license. Accept the FLUX Kommunity License on Hugging Face and configure an authorized token."
    },
    "gated": true,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1280,
      "maxPixels": 1638400,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 16,
    "stepRange": {
      "min": 4,
      "max": 20,
      "step": 1,
      "fast": 8,
      "balanced": 16,
      "fine": 20
    },
    "stepsRange": {
      "min": 4,
      "max": 20
    },
    "cfg": 0,
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "FLUX.3 Image Klein（5.6B 蒸馏，16 步免 CFG）：用自然连贯的长句具体描写主体神态、构图、空间位置、材质与光线；避免堆砌 hyper-realistic、8k 等易触发过锐的标签词和否定词；首轮开放 768/1024 纯文生图，短提示词建议配合工作台提示词增强扩写细节。",
    "promptMaxChars": 2000,
    "requiresRuntimePlan": true,
    "loraLoader": "flux3",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "colab",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 18.93,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "q4-k",
        "label": {
          "zh": "轻量 Q4_K",
          "en": "Compact Q4_K"
        },
        "precision": "GGUF Q4_K",
        "downloadGb": 12.7,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "q8-0",
        "label": {
          "zh": "高清 Q8_0",
          "en": "High Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 15.4,
        "peakVramMb": null,
        "providers": [
          "colab",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 8.37,
        "peakVramMb": null,
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "flux2-klein-4b",
    "label": "FLUX.2 Klein 4B",
    "family": "FLUX",
    "short": "Klein 4B",
    "description": {
      "zh": "下一代前沿架构，商业级质感与光影",
      "en": "Next-gen architecture, commercial grade"
    },
    "repo": "black-forest-labs/FLUX.2-klein-4B",
    "params": "3.88B",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 2,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 4,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 7929,
    "loadSeconds": 28.2,
    "steadySeconds": 10.24,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "FLUX.2 4B（原生支持中文与多图参考，不支持负向词）：用 40~110 词具体自然语言描写主体、空间关系、材质与摄影光线，忌堆砌 masterpiece/8k 等 SD 标签；挂参考图时写清要保留的主体、服饰或风格；绝不写 no xxx；极速 4 步档聚焦核心构图，质量 Base 档（50 步）可写细腻材质与复杂光影。",
    "promptMaxChars": 2000,
    "loraLoader": "flux2",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "kaggle",
      "colab",
      "private-worker",
      "salad",
      "vast",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 FP16",
          "en": "Full FP16"
        },
        "precision": "FP16",
        "downloadGb": 16,
        "peakVramMb": 7929,
        "mode": "fast",
        "precisionTier": "full",
        "providers": [
          "kaggle",
          "colab",
          "private-worker",
          "salad",
          "vast",
          "local-gpu"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量 Base (BF16)",
          "en": "Quality Base (BF16)"
        },
        "precision": "BF16",
        "downloadGb": 16,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "kaggle",
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "local-q4",
        "label": {
          "zh": "极速 GGUF Q4_0",
          "en": "Fast GGUF Q4_0"
        },
        "precision": "GGUF Q4_0",
        "downloadGb": 4.77,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q4",
        "tier": "fast",
        "steps": 4,
        "cfg": 1,
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "极速 GGUF Q8_0",
          "en": "Fast GGUF Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 6.49,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q8",
        "tier": "fast",
        "steps": 4,
        "cfg": 1,
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q4",
        "label": {
          "zh": "质量 Base GGUF Q4_0",
          "en": "Quality Base GGUF Q4_0"
        },
        "precision": "GGUF Q4_0",
        "downloadGb": 4.77,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q8",
        "label": {
          "zh": "质量 Base GGUF Q8_0",
          "en": "Quality Base GGUF Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 6.49,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "flux2-klein-9b",
    "label": "FLUX.2 Klein 9B",
    "family": "FLUX",
    "short": "Klein 9B",
    "description": {
      "zh": "9B 模型：极速 4 步蒸馏，质量档支持 Base 原版（20–50 步），非商用许可",
      "en": "9B model: 4-step distilled fast tier and full Base quality tier (20–50 steps), non-commercial license"
    },
    "repo": "black-forest-labs/FLUX.2-klein-9B",
    "params": "9.08B",
    "license": "FLUX Non-Commercial License",
    "licenseKind": "restricted",
    "gated": true,
    "gpus": 1,
    "downloadGb": null,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "steps": 4,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 18107,
    "loadSeconds": 98.9,
    "steadySeconds": 130.87,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "FLUX.2 9B（高质感商业摄影/美术与多图参考，不支持负向词）：用 50~130 词精确自然语言交代主体神态、景别焦段、主辅光方向、材质反光与色彩分级，忌堆砌空泛质量词与否定词；多图参考时清晰指代各参考元素；质量 Base 档（50 步）适合高要求精细材质与复杂场景。",
    "promptMaxChars": 2000,
    "loraLoader": "flux2",
    "supportsChinese": false,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "colab",
      "private-worker",
      "salad",
      "vast",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 34.7,
        "peakVramMb": 18107,
        "mode": "fast",
        "precisionTier": "full",
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast",
          "local-gpu"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量 Base (BF16)",
          "en": "Quality Base (BF16)"
        },
        "precision": "BF16",
        "downloadGb": 34.7,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "quality-q4",
        "label": {
          "zh": "质量 Base (Q4_K_M)",
          "en": "Quality Base (Q4_K_M)"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 10.5,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q8",
        "label": {
          "zh": "质量 Base (Q8_0)",
          "en": "Quality Base (Q8_0)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 14.3,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 32,
        "cfg": 4,
        "cfgRange": {
          "min": 3,
          "max": 5
        },
        "stepRange": {
          "min": 20,
          "max": 50,
          "step": 1,
          "fast": 25,
          "balanced": 32,
          "fine": 50
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "q4-k-m",
        "label": {
          "zh": "轻量 Q4_K_M",
          "en": "Compact Q4_K_M"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 21.8,
        "peakVramMb": 12800,
        "mode": "fast",
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "q6-k",
        "label": {
          "zh": "均衡 Q6_K",
          "en": "Balanced Q6_K"
        },
        "precision": "GGUF Q6_K",
        "downloadGb": 24,
        "peakVramMb": 14800,
        "mode": "fast",
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "q8-0",
        "label": {
          "zh": "高清 Q8_0",
          "en": "High Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 26.4,
        "peakVramMb": 16800,
        "mode": "fast",
        "providers": [
          "colab",
          "private-worker",
          "salad",
          "vast"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "Q8_0",
          "en": "Q8_0"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 14.54,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q8",
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024
    ]
  },
  {
    "id": "chroma1-hd",
    "label": "Chroma1-HD",
    "family": "Chroma",
    "short": "Chroma1-HD",
    "description": {
      "zh": "8.9B 去蒸馏原生无审查 DiT：支持 Flash 8 步极速档与原版 30 步质量档（云端 Q6_K / 本机 Q4 & Q8）",
      "en": "8.9B de-distilled uncensored DiT with 8-step Flash fast tier & 30-step full quality tier (cloud Q6_K / local Q4 & Q8)"
    },
    "repo": "lodestones/Chroma1-HD",
    "params": "8.9B DiT + T5-XXL",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 16.5,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "recommendedMaxPixels": 1572864,
    "steps": 8,
    "stepRange": {
      "min": 8,
      "max": 45,
      "step": 1,
      "fast": 8,
      "balanced": 8,
      "fine": 12
    },
    "stepsRange": {
      "min": 8,
      "max": 45
    },
    "cfg": 1,
    "cfgRange": {
      "min": 1,
      "max": 7
    },
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "fast",
    "negativeHint": "lowres, bad anatomy, bad hands, plastic skin, airbrushed, CGI, 3d render, deformed, blurry, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "Chroma1-HD（8.9B Apache-2.0 原生无审查 DiT，T5-XXL 编码器）：支持详细自然语言段落描写人物外貌、体态、服装与肌肤细节、光线和镜头；极速 Flash 档 8 步（Heun · CFG 1.0），质量原版 30 步（CFG 3.5~5.0）；完整消费负向词，避免在正向词写 no xxx。",
    "promptMaxChars": 2000,
    "loraLoader": "chroma",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 16.5,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "full",
        "providers": [
          "salad",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "quality-cloud-q6",
        "label": {
          "zh": "云端原版 (Q6_K · 30步)",
          "en": "Cloud Full (Q6_K · 30 steps)"
        },
        "precision": "GGUF Q6_K",
        "downloadGb": 16.5,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 30,
        "cfg": 3.5,
        "cfgRange": {
          "min": 2,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 45,
          "step": 1,
          "fast": 24,
          "balanced": 30,
          "fine": 40
        },
        "providers": [
          "salad",
          "vast",
          "private-worker"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "极速 Flash (Q8_0)",
          "en": "Fast Flash (Q8_0)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 12.8,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q8",
        "tier": "fast",
        "steps": 8,
        "cfg": 1,
        "cfgRange": {
          "min": 1,
          "max": 3
        },
        "stepRange": {
          "min": 8,
          "max": 16,
          "step": 1,
          "fast": 8,
          "balanced": 8,
          "fine": 12
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q4",
        "label": {
          "zh": "质量原版 (Q4_K_M)",
          "en": "Quality Full (Q4_K_M)"
        },
        "precision": "GGUF Q4_K_M",
        "downloadGb": 8.63,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q4",
        "tier": "usable",
        "steps": 30,
        "cfg": 3.5,
        "cfgRange": {
          "min": 2,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 45,
          "step": 1,
          "fast": 24,
          "balanced": 30,
          "fine": 40
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-q8",
        "label": {
          "zh": "质量原版 (Q8_0)",
          "en": "Quality Full (Q8_0)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 12.8,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 30,
        "cfg": 3.5,
        "cfgRange": {
          "min": 2,
          "max": 7
        },
        "stepRange": {
          "min": 20,
          "max": 45,
          "step": 1,
          "fast": 24,
          "balanced": 30,
          "fine": 40
        },
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "anima-turbo-v1.1",
    "label": "Anima Turbo v1.1",
    "family": "Anima",
    "short": "Anima Turbo",
    "description": {
      "zh": "8~12 步新一代二次元 DiT，支持自然语言与 Danbooru 标签",
      "en": "8–12 step next-gen anime DiT supporting natural language and tags"
    },
    "repo": "circlestone-labs/Anima",
    "params": "2B DiT + Qwen3-0.6B",
    "license": "CircleStone Labs Non-Commercial",
    "licenseKind": "restricted",
    "gated": false,
    "gpus": 1,
    "downloadGb": 5.25,
    "size": 1024,
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "recommendedMaxPixels": 1572864,
    "steps": 10,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "cfgRange": {
      "min": 1,
      "max": 2
    },
    "peakVramMb": 8469,
    "loadSeconds": 102.7,
    "steadySeconds": 21.56,
    "tier": "fast",
    "negativeHint": "",
    "promptStyle": "danbooru",
    "qualityPrefix": "masterpiece, best quality",
    "promptGuide": "二次元专用 DiT（10 步，支持负向词）：以「masterpiece, best quality」开头，按 Danbooru 英文逗号标签顺序书写（人数主体 → 发型瞳色服饰 → 动作神态 → 场景背景 → 构图光影 → 画风），可辅以简短动作短语；避免长篇散文，需要时在 negative 写 worst quality, low quality, bad anatomy。",
    "promptMaxChars": 2000,
    "loraLoader": "anima",
    "supportsChinese": false,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": false,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "sceneTags": [
      "illustration_or_photo"
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "wai-nsfw-illustrious",
    "label": "WAI-NSFW-Illustrious v14",
    "family": "SDXL",
    "short": "WAI-Illustrious",
    "description": {
      "zh": "Illustrious 生态二次元无审查标杆，Danbooru 标签直出（本机提供 Q4 轻量 / Q8 高清 / FP16 原版三档）",
      "en": "Illustrious-based uncensored anime benchmark with Danbooru tags (local Q4 / Q8 / FP16 tiers)"
    },
    "repo": "votepurchase/waiNSFWIllustrious_v140",
    "params": "3.5B SDXL",
    "license": "Fair AI Public License 1.0-SD",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 6.9,
    "size": 1024,
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "executionSizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "hiresFixMaxPixels": 4194304,
    "steps": 26,
    "stepRange": {
      "min": 6,
      "max": 40,
      "step": 1,
      "fast": 20,
      "balanced": 26,
      "fine": 34
    },
    "stepsRange": {
      "min": 6,
      "max": 40
    },
    "cfg": 6,
    "cfgRange": {
      "min": 1,
      "max": 9
    },
    "peakVramMb": null,
    "loadSeconds": null,
    "steadySeconds": null,
    "tier": "usable",
    "negativeHint": "bad quality, worst quality, worst detail, low quality, lowres, sketch, unfinished, monochrome, greyscale, censor, bad anatomy, bad hands, extra digits, deformed, blurry, watermark, signature, text",
    "promptStyle": "danbooru",
    "qualityPrefix": "masterpiece, best quality, amazing quality",
    "promptGuide": "WAI-NSFW-Illustrious v14（SDXL Illustrious 二次元无审查底座，CFG 5~7，Euler a）：使用英文 Danbooru 逗号标签组织，按「质量前缀 → 人数/角色 → 外貌/服装 → 动作/互动 → 场景/光线/视角」排列，不要写完整长句；可叠加 DMD2 4-step 加速 LoRA 将步数降至 6~8 步。",
    "promptMaxChars": 2000,
    "loraLoader": "sdxl",
    "supportsChinese": false,
    "supportsImg2Img": true,
    "supportsHiresFix": true,
    "supportsReference": false,
    "supportsInpaint": true,
    "supportsControlNet": true,
    "controlNetModes": [
      "lineart",
      "scribble",
      "canny",
      "depth"
    ],
    "controlDefaults": {
      "strength": 0.75,
      "end": 0.85
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
      "vast",
      "private-worker",
      "local-gpu"
    ],
    "precisionOptions": [
      {
        "id": "full",
        "label": {
          "zh": "满血 BF16",
          "en": "Full BF16"
        },
        "precision": "BF16",
        "downloadGb": 6.9,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "providers": [
          "salad",
          "vast",
          "private-worker",
          "local-gpu"
        ]
      },
      {
        "id": "local-q8",
        "label": {
          "zh": "高清 Q8 (3.88 GB)",
          "en": "High Q8 (3.88 GB)"
        },
        "precision": "GGUF Q8_0",
        "downloadGb": 3.88,
        "peakVramMb": null,
        "mode": "fast",
        "precisionTier": "q8",
        "tier": "usable",
        "steps": 26,
        "cfg": 6,
        "cfgRange": {
          "min": 1,
          "max": 9
        },
        "stepRange": {
          "min": 6,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 26,
          "fine": 34
        },
        "providers": [
          "local-gpu"
        ]
      },
      {
        "id": "quality-fp16",
        "label": {
          "zh": "原版 FP16 (6.94 GB)",
          "en": "Full FP16 (6.94 GB)"
        },
        "precision": "FP16",
        "downloadGb": 7.27,
        "peakVramMb": null,
        "mode": "quality",
        "precisionTier": "full",
        "tier": "usable",
        "steps": 26,
        "cfg": 6,
        "cfgRange": {
          "min": 1,
          "max": 9
        },
        "stepRange": {
          "min": 6,
          "max": 40,
          "step": 1,
          "fast": 20,
          "balanced": 26,
          "fine": 34
        },
        "providers": [
          "local-gpu"
        ]
      }
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ]
  },
  {
    "id": "wan22-i2v-a14b",
    "label": "Wan 2.2 I2V A14B",
    "family": "Wan",
    "short": "Wan 2.2",
    "description": {
      "zh": "开源 MoE 双专家图生视频主力，默认分段 8+4 混挂兼顾动作与速度，支持动作/质感双槽自定义 LoRA 与离线批量预编码",
      "en": "Open-source MoE dual-expert I2V powerhouse with piecewise 8+4 split-phase defaults, dual-expert custom LoRA slots, and batch pre-encoding"
    },
    "repo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
    "params": "14B×2 MoE",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 42.913,
    "size": 832,
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "executionSizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "recommendedMaxPixels": 399360,
    "steps": 12,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 3.5,
    "peakVramMb": 21436,
    "loadSeconds": 25.4,
    "steadySeconds": 308.6,
    "tier": "usable",
    "negativeHint": "blurry, static, jitter, distorted limbs, low quality, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "Wan 2.2 I2V A14B（原生支持中英文自然语言与负向词）：重点描述镜头运动、主体动作轨迹、材质光影变化与节奏，避免堆砌静态画质标签；High-Noise LoRA 负责大动作与构图，Low-Noise LoRA 负责质感与细节。",
    "promptMaxChars": 2000,
    "loraLoader": "video-wan22",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-wan22",
    "video": {
      "kind": "native",
      "backend": "wan22",
      "supportsFirstFrame": true,
      "supportsLastFrame": true,
      "maxReferences": 2,
      "supportsDualExpertLora": true,
      "supportsDuration": true,
      "modes": [
        "fast",
        "balanced",
        "quality"
      ],
      "defaultMode": "balanced",
      "fps": 16,
      "duration": {
        "min": 3,
        "max": 8,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "720p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      480,
      720,
      832
    ]
  },
  {
    "id": "wan22-rapid-aio-nsfw",
    "label": "Wan 2.2 Rapid AIO (NSFW v10)",
    "family": "Wan",
    "short": "Wan Rapid",
    "description": {
      "zh": "社区预调优 NSFW 单主干 4 步极速图生视频，按显存自动选档（16GB 用 Q4_K_S 9.95 GB，22GB+ 用 Q6_K 13.7 GB），内置 4 步蒸馏与 NSFW 动作微调，支持首尾帧与 Wan 2.1 / Wan 2.2 Low-Noise LoRA",
      "en": "Community pre-tuned NSFW single-transformer 4-step rapid I2V model with VRAM-aware quantization (9.95 GB Q4_K_S on 16GB, 13.7 GB Q6_K on 22GB+), baked-in distillation, first-last frame support, and Wan 2.1 / Wan 2.2 low-noise LoRA compatibility"
    },
    "repo": "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10",
    "params": "14B Rapid 4-step",
    "license": "Apache-2.0",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 17.2,
    "size": 832,
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "executionSizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "recommendedMaxPixels": 399360,
    "steps": 4,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 12054,
    "loadSeconds": 137.43,
    "steadySeconds": 95.25,
    "tier": "usable",
    "negativeHint": "blurry, static, jitter, distorted limbs, low quality, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "Wan 2.2 Rapid AIO (NSFW v10，单主干 4 步蒸馏 CFG=1.0)：直接用自然语言描述主体动作、镜头运镜与光影；内置社区 NSFW 微调与加速，无需额外挂 High-Noise LoRA，可按需叠加 Wan 2.1 或 Wan 2.2 Low-Noise LoRA。",
    "promptMaxChars": 2000,
    "loraLoader": "video-wan22",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-wan22-rapid",
    "video": {
      "kind": "native",
      "backend": "wan22",
      "supportsFirstFrame": true,
      "supportsLastFrame": true,
      "maxReferences": 2,
      "supportsDualExpertLora": false,
      "supportsDuration": true,
      "modes": [
        "fast",
        "balanced",
        "quality"
      ],
      "defaultMode": "fast",
      "fps": 16,
      "duration": {
        "min": 3,
        "max": 8,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "720p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      480,
      720,
      832
    ]
  },
  {
    "id": "ltx-2.5",
    "label": "LTX-2.5 (音画一体)",
    "family": "LTX",
    "short": "LTX-2.5",
    "description": {
      "zh": "极速开源音画一体视频主力，自动按显卡显存适配精度（24GB 走 Q4 / 32GB+ 走 Q8），兼容社区 LTX-2.3/2.5 LoRA 与自定义底模，支持文生与首帧图生视频、隐私离线编码",
      "en": "Fast open-weight audio-video generator that adapts precision to your GPU (Q4 on 24GB, Q8 on 32GB+), supports community LTX-2.3/2.5 LoRAs, custom checkpoints, first-frame I2V, and privacy offline encoding"
    },
    "repo": "Lightricks/LTX-2.5-Diffusers",
    "params": "22B DiT",
    "license": "LTX-2.x Community License",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 28.7,
    "size": 768,
    "sizeStep": 32,
    "sizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "executionSizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "recommendedMaxPixels": 399360,
    "steps": 8,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 3,
    "peakVramMb": 13894,
    "loadSeconds": 18,
    "steadySeconds": 21,
    "tier": "usable",
    "negativeHint": "blurry, jitter, distorted limbs, low quality, watermark, artifacts",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "LTX-2.5（自然语言长句、原生音画同步）：用连贯的镜头语言描述画面主体、运镜轨迹、光影与环境声音；支持首帧图生视频（如需首尾帧过渡请切换 Wan 2.2 / MiniMax H3）、社区 LTX-2.3/2.5 LoRA 与自定义底模，隐私或 NSFW 任务自动切离线编码。",
    "promptMaxChars": 2000,
    "loraLoader": "video-ltx25",
    "supportsChinese": false,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-ltx25",
    "video": {
      "kind": "native",
      "backend": "ltx25",
      "supportsFirstFrame": true,
      "supportsLastFrame": false,
      "maxReferences": 1,
      "supportsDualExpertLora": false,
      "supportsDuration": true,
      "modes": [
        "fast",
        "balanced",
        "quality"
      ],
      "defaultMode": "balanced",
      "fps": 24,
      "duration": {
        "min": 3,
        "max": 10,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "720p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      512,
      768,
      1280
    ]
  },
  {
    "id": "ltx-2.5-nsfw",
    "label": "LTX-2.5 NSFW (音画一体)",
    "family": "LTX",
    "short": "LTX NSFW",
    "description": {
      "zh": "开箱即用的 LTX-2.5 NSFW 音画一体专用卡：预融合 DMD 4 步一体化 FP8 底模，RTX 4090 / 5090 上 4–8 步极速出片（含原生立体声音频），强制本地离线编码，Prompt 不出机器；如需自由挂载社区 LoRA 请使用标准 LTX-2.5 卡片",
      "en": "Out-of-the-box NSFW audio-video card for LTX-2.5: fused DMD 4-step all-in-one FP8 checkpoint delivering 4-8 step video with native stereo audio on RTX 4090/5090, with mandatory local offline text encoding; use standard LTX-2.5 to stack custom community LoRAs"
    },
    "repo": "ChrisColeTech/LTX-2.5-uncensored-v1.1-FP8",
    "params": "22B DiT FP8",
    "license": "LTX-2.x Community License",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 35.6,
    "size": 768,
    "sizeStep": 32,
    "sizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "executionSizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "recommendedMaxPixels": 399360,
    "steps": 8,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 21361,
    "loadSeconds": 18,
    "steadySeconds": 10,
    "tier": "usable",
    "negativeHint": "blurry, jitter, distorted limbs, low quality, watermark, artifacts",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "LTX-2.5 NSFW（自然语言长句、原生音画同步、强制本地离线编码）：用连贯镜头语言描述人物、动作、细节、运镜与环境音。底模已内嵌 DMD 4 步蒸馏，CFG 固定 1.0，不要再叠加加速/蒸馏 LoRA；仅支持首帧控制，需首尾帧过渡请切换 Wan 2.2 / MiniMax H3。",
    "promptMaxChars": 2000,
    "loraLoader": "video-ltx25",
    "supportsChinese": false,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-ltx25",
    "video": {
      "kind": "native",
      "backend": "ltx25",
      "supportsFirstFrame": true,
      "supportsLastFrame": false,
      "maxReferences": 1,
      "supportsDualExpertLora": false,
      "supportsDuration": true,
      "nsfwRoutes": [
        "fp8_scaled_turbo"
      ],
      "defaultNsfwRoute": "fp8_scaled_turbo",
      "modes": [
        "fast",
        "balanced"
      ],
      "defaultMode": "fast",
      "fps": 24,
      "duration": {
        "min": 3,
        "max": 10,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "720p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      512,
      768,
      1280
    ]
  },
  {
    "id": "minimax-h3-turbo",
    "label": "MiniMax H3 Turbo (音画一体)",
    "family": "H3",
    "short": "H3 Turbo",
    "description": {
      "zh": "开源 33B 单流剪枝版音画一体主力，支持 2 步 pi-H3 / 4 步 LightX2V 极速出片、原生 32kHz 立体声与首尾帧；RTX 5090 自动启用 NVFP4（11.67 GiB）+ LightVAE Lite 加速",
      "en": "Open-weight pruned 33B audio-video powerhouse with 2-step pi-H3 / 4-step LightX2V turbo modes, native 32kHz stereo audio, first-last frame support, and automatic Blackwell NVFP4 + LightVAE Lite acceleration on RTX 5090"
    },
    "repo": "MiniMaxAI/MiniMax-H3",
    "params": "33B Pruned NVFP4/INT8",
    "license": "MiniMax H3 Community License",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 24,
    "size": 864,
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 1032192,
      "step": 16
    },
    "executionSizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 1032192,
      "step": 16
    },
    "recommendedMaxPixels": 414720,
    "steps": 4,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 14800,
    "loadSeconds": 28,
    "steadySeconds": 65,
    "tier": "usable",
    "negativeHint": "blurry, jitter, distorted limbs, audio glitches, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "MiniMax H3 Turbo（原生 24fps + 32kHz 立体声）：用自然语言同时描述画面运镜、主体动作与环境音效/对白；fast 档走 2 步 pi-H3，balanced 档走 4 步 LightX2V Turbo，支持首尾帧与自定义 H3 底模/LoRA。",
    "promptMaxChars": 2000,
    "loraLoader": "video-minimax-h3",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-minimax-h3",
    "video": {
      "kind": "native",
      "backend": "minimax_h3",
      "supportsFirstFrame": true,
      "supportsLastFrame": true,
      "maxReferences": 2,
      "supportsDualExpertLora": false,
      "supportsDuration": true,
      "modes": [
        "fast",
        "balanced",
        "quality"
      ],
      "defaultMode": "balanced",
      "fps": 24,
      "duration": {
        "min": 4,
        "max": 14,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "768p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      480,
      768,
      864
    ]
  },
  {
    "id": "minimax-h3-10eros-nsfw",
    "label": "MiniMax H3 · 10Eros-Max (NSFW)",
    "family": "H3",
    "short": "10Eros H3",
    "description": {
      "zh": "基于 MiniMax H3 FL2VA 的社区预调优 NSFW 有声底模（10Eros-Max v1.0，内置 8 步 Turbo），实测 32kHz 立体声音效与人声质感出色，RTX 4090 单条 5 秒约 255 秒；动作流畅度弱于 Wan 2.2 Rapid AIO，更适合原生有声优先场景",
      "en": "Community pre-tuned NSFW audio-video derivative of MiniMax H3 FL2VA (10Eros-Max v1.0 with baked 8-step Turbo). Strong 32kHz stereo audio (~255s per 5s clip on RTX 4090), though motion fluidity trails Wan 2.2 Rapid AIO—best when native joint audio matters most"
    },
    "repo": "TenStrip/10Eros-Max",
    "params": "33B Hybrid-INT8 8-step",
    "license": "MiniMax H3 Community License",
    "licenseKind": "open",
    "gated": false,
    "gpus": 1,
    "downloadGb": 22.9,
    "size": 864,
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1344,
      "maxPixels": 1032192,
      "step": 16
    },
    "executionSizeRange": {
      "min": 480,
      "max": 1344,
      "maxPixels": 1032192,
      "step": 16
    },
    "recommendedMaxPixels": 414720,
    "steps": 8,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 1,
    "peakVramMb": 11419,
    "loadSeconds": 32,
    "steadySeconds": 255.5,
    "tier": "usable",
    "negativeHint": "blurry, jitter, distorted anatomy, audio glitches, watermark",
    "promptStyle": "natural",
    "qualityPrefix": "",
    "promptGuide": "MiniMax H3 · 10Eros-Max v1.0（内置 8 步 Turbo + 32kHz 立体声）：无需叠加外部加速 LoRA，直接用自然语言描述人物动作、表情、镜头节奏与环境音；支持首尾帧与叠加 DR34ML4Y 等社区 H3 LoRA。",
    "promptMaxChars": 2000,
    "loraLoader": "video-minimax-h3",
    "supportsChinese": true,
    "supportsImg2Img": false,
    "supportsHiresFix": false,
    "supportsReference": true,
    "supportsInpaint": false,
    "supportsControlNet": false,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    },
    "inpaintOnly": false,
    "supportsNegative": false,
    "providers": [
      "vast",
      "private-worker",
      "salad",
      "local-gpu"
    ],
    "mediaType": "video",
    "category": "video",
    "vastProfile": "video-minimax-h3",
    "video": {
      "kind": "native",
      "backend": "minimax_h3",
      "supportsFirstFrame": true,
      "supportsLastFrame": true,
      "maxReferences": 2,
      "supportsDualExpertLora": false,
      "supportsDuration": true,
      "modes": [
        "fast",
        "balanced",
        "quality"
      ],
      "defaultMode": "balanced",
      "fps": 24,
      "duration": {
        "min": 4,
        "max": 14,
        "step": 1,
        "default": 5
      },
      "resolutions": [
        "480p",
        "768p"
      ],
      "defaultResolution": "480p",
      "ratios": [
        "16:9",
        "9:16",
        "1:1"
      ],
      "defaultRatio": "16:9"
    },
    "sizeOptions": [
      480,
      768,
      864
    ]
  }
]
export const LOCAL_GPU_UI_MODEL_ASSETS = {
  "realvisxl-lightning": {
    "id": "realvisxl-lightning",
    "variantId": "",
    "label": "RealVisXL V5 Lightning",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 3100,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "sgm_uniform"
    },
    "bytes": 3132396170,
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-lightning-Q4_K.gguf",
        "bytes": 2797755008
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "biglust-v16": {
    "id": "biglust-v16",
    "variantId": "",
    "label": "BigLust v1.6",
    "available": true,
    "mode": "quality",
    "precision": "FP16",
    "precisionTier": "full",
    "minVramMb": 7500,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 7272699500,
    "files": [
      {
        "key": "modelPath",
        "file": "bigLust_v16.safetensors",
        "bytes": 6938058338
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "lustify-endgame-dmd2": {
    "id": "lustify-endgame-dmd2",
    "variantId": "",
    "label": "Lustify Endgame DMD2",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 5200,
    "loader": "sdxl",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "lcm",
      "scheduler": "exponential"
    },
    "steps": 6,
    "cfg": 1.5,
    "stepRange": {
      "min": 4,
      "max": 12,
      "step": 1,
      "fast": 6,
      "balanced": 6,
      "fine": 8
    },
    "cfgRange": {
      "min": 1,
      "max": 2.5
    },
    "bytes": 5018746370,
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-sdxl-endgamedmd2-sdxl.gguf",
        "bytes": 3048578880
      },
      {
        "key": "clipLPath",
        "file": "lustify-endgame-clip_l.safetensors",
        "bytes": 246144152
      },
      {
        "key": "clipGPath",
        "file": "lustify-endgame-clip_g.safetensors",
        "bytes": 1389382176
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "sana-sprint-1.6b": {
    "id": "sana-sprint-1.6b",
    "variantId": "",
    "label": "SANA-Sprint 1.6B",
    "available": false,
    "mode": "fast",
    "precision": "",
    "minVramMb": 5200,
    "reason": "当前官方转换仓库只提供 SANA-Sprint 0.6B 的 GGUF，1.6B 暂无可校验的本机权重。",
    "bytes": 0,
    "files": []
  },
  "z-image-turbo": {
    "id": "z-image-turbo",
    "variantId": "",
    "label": "Z-Image Turbo",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 7400,
    "loader": "z-image",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler"
    },
    "bytes": 6529198326,
    "files": [
      {
        "key": "modelPath",
        "file": "z_image_turbo-Q4_K.gguf",
        "bytes": 3864250304
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "bytes": 2497281120
      }
    ]
  },
  "qwen-image-2.1": {
    "id": "qwen-image-2.1",
    "variantId": "",
    "label": "Qwen-Image 2.1",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 14500,
    "loader": "qwen-image-2.1",
    "splitDiffusion": true,
    "supportsReference": true,
    "maxReferences": 1,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete",
      "customSigmas": [
        1,
        0.978453,
        0.95418,
        0.926626,
        0.89508,
        0.845148,
        0.704534,
        0.414568,
        0
      ]
    },
    "bytes": 11061889432,
    "files": [
      {
        "key": "modelPath",
        "file": "qwen-image-2.1-turbo-Q4_K_M.gguf",
        "bytes": 4199565120
      },
      {
        "key": "vaePath",
        "file": "qwen_image_2.1_vae_bf16.safetensors",
        "bytes": 675509688
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "bytes": 5027784800
      },
      {
        "key": "llmVisionPath",
        "file": "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "bytes": 1159029824
      }
    ]
  },
  "moss-image": {
    "id": "moss-image",
    "variantId": "",
    "label": "MOSS-Image SFT",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 11500,
    "loader": "moss_image",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 9364123881,
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q4_K.gguf",
        "bytes": 3327400800
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "bytes": 19989325
      }
    ]
  },
  "krea-2": {
    "id": "krea-2",
    "variantId": "",
    "label": "Krea 2 Turbo",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 11500,
    "loader": "krea2",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 10237386214,
    "files": [
      {
        "key": "modelPath",
        "file": "Krea-2-Turbo-Q4_K_M.gguf",
        "bytes": 7486289232
      },
      {
        "key": "vaePath",
        "file": "wan_2.1_vae.safetensors",
        "bytes": 253815318
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664
      }
    ]
  },
  "flux3-klein": {
    "id": "flux3-klein",
    "variantId": "",
    "label": "FLUX.3 Image Klein",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 7600,
    "loader": "flux3",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 6347516060,
    "files": [
      {
        "key": "modelPath",
        "file": "flux3-image-klein-Q4_K.gguf",
        "bytes": 3514023104
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664
      }
    ]
  },
  "flux2-klein-4b": {
    "id": "flux2-klein-4b",
    "variantId": "local-q4",
    "label": "FLUX.2 Klein 4B",
    "available": true,
    "mode": "fast",
    "precision": "Q4_0",
    "precisionTier": "q4",
    "minVramMb": 5400,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 5125780750,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-4b-Q4_0.gguf",
        "bytes": 2460378560
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "bytes": 168120878
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312
      }
    ]
  },
  "flux2-klein-9b": {
    "id": "flux2-klein-9b",
    "variantId": "",
    "label": "FLUX.2 Klein 9B",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 10500,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 11037895100,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-9b-Q4_K_M.gguf",
        "bytes": 5673900320
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488
      }
    ]
  },
  "chroma1-hd": {
    "id": "chroma1-hd",
    "variantId": "",
    "label": "Chroma1-HD Flash",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 9600,
    "loader": "chroma",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "heun",
      "scheduler": "smoothstep"
    },
    "bytes": 8630323766,
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Flash-Q4_K_M.gguf",
        "bytes": 5566533792
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072
      }
    ]
  },
  "wai-nsfw-illustrious": {
    "id": "wai-nsfw-illustrious",
    "variantId": "",
    "label": "WAI-NSFW-Illustrious v14",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 3600,
    "loader": "sdxl",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler_a",
      "scheduler": "discrete"
    },
    "bytes": 2786120122,
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140_Q4_K_M.gguf",
        "bytes": 1633076448
      },
      {
        "key": "clipLPath",
        "file": "waiNSFWIllustrious_v140_clip_l.safetensors",
        "bytes": 123676324
      },
      {
        "key": "clipGPath",
        "file": "waiNSFWIllustrious_v140_clip_g.safetensors",
        "bytes": 694726188
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  }
}
export const LOCAL_GPU_UI_VARIANT_ASSETS = {
  "realvisxl-lightning::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "RealVisXL V5 Lightning Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 4600,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "sgm_uniform"
    },
    "bytes": 4514830026,
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-lightning-Q8_0.gguf",
        "bytes": 4180188864
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "realvisxl-lightning::quality-q4": {
    "id": "quality-q4",
    "variantId": "quality-q4",
    "label": "RealVisXL V5.0 原版 Q4_K",
    "available": true,
    "mode": "quality",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 3100,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "dpm++2m",
      "scheduler": "karras"
    },
    "bytes": 3132396170,
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-Q4_K.gguf",
        "bytes": 2797755008
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "realvisxl-lightning::quality-q8": {
    "id": "quality-q8",
    "variantId": "quality-q8",
    "label": "RealVisXL V5.0 原版 Q8_0",
    "available": true,
    "mode": "quality",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 4600,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "dpm++2m",
      "scheduler": "karras"
    },
    "bytes": 4514830026,
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-Q8_0.gguf",
        "bytes": 4180188864
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "lustify-endgame-dmd2::local-fp16": {
    "id": "local-fp16",
    "variantId": "local-fp16",
    "label": "Lustify Endgame DMD2 FP16",
    "available": true,
    "mode": "fast",
    "precision": "FP16",
    "precisionTier": "full",
    "minVramMb": 7500,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "lcm",
      "scheduler": "exponential"
    },
    "bytes": 7272708036,
    "files": [
      {
        "key": "modelPath",
        "file": "lustifySDXLNSFW_endgameDMD2.safetensors",
        "bytes": 6938066874
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "lustify-endgame-dmd2::quality-fp16": {
    "id": "quality-fp16",
    "variantId": "quality-fp16",
    "label": "Lustify Endgame 原版 FP16",
    "available": true,
    "mode": "quality",
    "precision": "FP16",
    "precisionTier": "full",
    "minVramMb": 7500,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "dpm++2m",
      "scheduler": "karras"
    },
    "bytes": 7272684426,
    "files": [
      {
        "key": "modelPath",
        "file": "lustifySDXLNSFW_endgame.safetensors",
        "bytes": 6938043264
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "lustify-endgame-dmd2::quality-q8": {
    "id": "quality-q8",
    "variantId": "quality-q8",
    "label": "Lustify Endgame 原版 Q8_0",
    "available": true,
    "mode": "quality",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 4600,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "dpm++2m",
      "scheduler": "karras"
    },
    "bytes": 4514830698,
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-endgame-Q8_0.gguf",
        "bytes": 4180189536
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "lustify-endgame-dmd2::quality-q4": {
    "id": "quality-q4",
    "variantId": "quality-q4",
    "label": "Lustify Endgame 原版 Q4_K",
    "available": true,
    "mode": "quality",
    "precision": "Q4_K",
    "precisionTier": "q4",
    "minVramMb": 3200,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "dpm++2m",
      "scheduler": "karras"
    },
    "bytes": 3132396842,
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-endgame-Q4_K.gguf",
        "bytes": 2797755680
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "z-image-turbo::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "Z-Image Turbo Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 10200,
    "loader": "z-image",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler"
    },
    "bytes": 9242388726,
    "files": [
      {
        "key": "modelPath",
        "file": "z_image_turbo-Q8_0.gguf",
        "bytes": 6577440704
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "bytes": 2497281120
      }
    ]
  },
  "qwen-image-2.1::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "Qwen-Image 2.1 Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 18000,
    "loader": "qwen-image-2.1",
    "splitDiffusion": true,
    "supportsReference": true,
    "maxReferences": 1,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete",
      "customSigmas": [
        1,
        0.978453,
        0.95418,
        0.926626,
        0.89508,
        0.845148,
        0.704534,
        0.414568,
        0
      ]
    },
    "bytes": 14503184792,
    "files": [
      {
        "key": "modelPath",
        "file": "qwen-image-2.1-turbo-Q8_0.gguf",
        "bytes": 7640860480
      },
      {
        "key": "vaePath",
        "file": "qwen_image_2.1_vae_bf16.safetensors",
        "bytes": 675509688
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "bytes": 5027784800
      },
      {
        "key": "llmVisionPath",
        "file": "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "bytes": 1159029824
      }
    ]
  },
  "moss-image::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "MOSS-Image SFT Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 14500,
    "loader": "moss_image",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 11742294249,
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q8_0.gguf",
        "bytes": 5705571168
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "bytes": 19989325
      }
    ]
  },
  "moss-image::distill-4step-local-q4": {
    "id": "distill-4step-local-q4",
    "variantId": "distill-4step-local-q4",
    "label": "MOSS-Image 4 步蒸馏 Q4_K",
    "available": true,
    "mode": "fast",
    "precision": "Q4_K + LoRA",
    "precisionTier": "q4",
    "minVramMb": 12000,
    "loader": "moss_image",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 9958757513,
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q4_K.gguf",
        "bytes": 3327400800
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "bytes": 19989325
      },
      {
        "key": "builtinLoraPath",
        "file": "moss_sft_4step_rank_64_lora.safetensors",
        "bytes": 594633632
      }
    ]
  },
  "moss-image::distill-4step-local-q8": {
    "id": "distill-4step-local-q8",
    "variantId": "distill-4step-local-q8",
    "label": "MOSS-Image 4 步蒸馏 Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0 + LoRA",
    "precisionTier": "q8",
    "minVramMb": 15000,
    "loader": "moss_image",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 12336927881,
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q8_0.gguf",
        "bytes": 5705571168
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "bytes": 19989325
      },
      {
        "key": "builtinLoraPath",
        "file": "moss_sft_4step_rank_64_lora.safetensors",
        "bytes": 594633632
      }
    ]
  },
  "krea-2::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "Krea 2 Turbo Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 18500,
    "loader": "krea2",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 16457055716,
    "files": [
      {
        "key": "modelPath",
        "file": "Krea-2-Turbo-Q8_0.gguf",
        "bytes": 13705958734
      },
      {
        "key": "vaePath",
        "file": "wan_2.1_vae.safetensors",
        "bytes": 253815318
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664
      }
    ]
  },
  "flux3-klein::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "FLUX.3 Image Klein Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 10800,
    "loader": "flux3",
    "splitDiffusion": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "discrete"
    },
    "bytes": 8985208988,
    "files": [
      {
        "key": "modelPath",
        "file": "flux3-image-klein-Q8_0.gguf",
        "bytes": 6151716032
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664
      }
    ]
  },
  "flux2-klein-4b::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "FLUX.2 Klein 4B Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 7400,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 6966031630,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-4b-Q8_0.gguf",
        "bytes": 4300629440
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "bytes": 168120878
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312
      }
    ]
  },
  "flux2-klein-4b::quality-q4": {
    "id": "quality-q4",
    "variantId": "quality-q4",
    "label": "FLUX.2 Klein Base 4B Q4_0",
    "available": true,
    "mode": "quality",
    "precision": "Q4_0",
    "precisionTier": "q4",
    "minVramMb": 5400,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 5125780750,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-4b-Q4_0.gguf",
        "bytes": 2460378560
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "bytes": 168120878
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312
      }
    ]
  },
  "flux2-klein-4b::quality-q8": {
    "id": "quality-q8",
    "variantId": "quality-q8",
    "label": "FLUX.2 Klein Base 4B Q8_0",
    "available": true,
    "mode": "quality",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 7400,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 6966031630,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-4b-Q8_0.gguf",
        "bytes": 4300629440
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "bytes": 168120878
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312
      }
    ]
  },
  "flux2-klein-9b::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "FLUX.2 Klein 9B Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 15100,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 15609686460,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-9b-Q8_0.gguf",
        "bytes": 10245691680
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488
      }
    ]
  },
  "flux2-klein-9b::quality-q4": {
    "id": "quality-q4",
    "variantId": "quality-q4",
    "label": "FLUX.2 Klein Base 9B Q4_K_M",
    "available": true,
    "mode": "quality",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 10800,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 11272907196,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-9b-Q4_K_M.gguf",
        "bytes": 5908912416
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488
      }
    ]
  },
  "flux2-klein-9b::quality-q8": {
    "id": "quality-q8",
    "variantId": "quality-q8",
    "label": "FLUX.2 Klein Base 9B Q8_0",
    "available": true,
    "mode": "quality",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 14900,
    "loader": "flux2",
    "splitDiffusion": true,
    "supportsReference": true,
    "gated": false,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "flux2"
    },
    "bytes": 15342299580,
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-9b-Q8_0.gguf",
        "bytes": 9978304800
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "bytes": 336211292
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488
      }
    ]
  },
  "chroma1-hd::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "Chroma1-HD Flash Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 13800,
    "loader": "chroma",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "heun",
      "scheduler": "smoothstep"
    },
    "bytes": 12799199798,
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Flash-Q8_0.gguf",
        "bytes": 9735409824
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072
      }
    ]
  },
  "chroma1-hd::quality-q4": {
    "id": "quality-q4",
    "variantId": "quality-q4",
    "label": "Chroma1-HD 原版 Q4_K_M",
    "available": true,
    "mode": "quality",
    "precision": "Q4_K_M",
    "precisionTier": "q4",
    "minVramMb": 9600,
    "loader": "chroma",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "smoothstep"
    },
    "bytes": 8630323766,
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Q4_K_M.gguf",
        "bytes": 5566533792
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072
      }
    ]
  },
  "chroma1-hd::quality-q8": {
    "id": "quality-q8",
    "variantId": "quality-q8",
    "label": "Chroma1-HD 原版 Q8_0",
    "available": true,
    "mode": "quality",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 13800,
    "loader": "chroma",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler",
      "scheduler": "smoothstep"
    },
    "bytes": 12799199798,
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Q8_0.gguf",
        "bytes": 9735409824
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "bytes": 167666902
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072
      }
    ]
  },
  "wai-nsfw-illustrious::local-q8": {
    "id": "local-q8",
    "variantId": "local-q8",
    "label": "WAI-NSFW-Illustrious v14 Q8_0",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 4800,
    "loader": "sdxl",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "euler_a",
      "scheduler": "discrete"
    },
    "bytes": 3889473722,
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140_Q8_0.gguf",
        "bytes": 2736430048
      },
      {
        "key": "clipLPath",
        "file": "waiNSFWIllustrious_v140_clip_l.safetensors",
        "bytes": 123676324
      },
      {
        "key": "clipGPath",
        "file": "waiNSFWIllustrious_v140_clip_g.safetensors",
        "bytes": 694726188
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  },
  "wai-nsfw-illustrious::quality-fp16": {
    "id": "quality-fp16",
    "variantId": "quality-fp16",
    "label": "WAI-NSFW-Illustrious v14 FP16",
    "available": true,
    "mode": "quality",
    "precision": "FP16",
    "precisionTier": "full",
    "minVramMb": 7500,
    "loader": "sdxl",
    "splitDiffusion": false,
    "sampling": {
      "sampleMethod": "euler_a",
      "scheduler": "discrete"
    },
    "bytes": 7272681844,
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140.safetensors",
        "bytes": 6938040682
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "bytes": 334641162
      }
    ]
  }
}
export const LOCAL_GPU_UI_PREVIEW_TAE_ASSETS = {
  "sdxl": {
    "id": "taesdxl",
    "loader": "sdxl",
    "file": "taesdxl.safetensors",
    "bytes": 9793292
  },
  "z-image": {
    "id": "taef1",
    "loader": "z-image",
    "file": "taef1.safetensors",
    "bytes": 9848636
  },
  "chroma": {
    "id": "taef1",
    "loader": "chroma",
    "file": "taef1.safetensors",
    "bytes": 9848636
  },
  "flux2": {
    "id": "taef2",
    "loader": "flux2",
    "file": "taef2.safetensors",
    "bytes": 10723524
  },
  "flux3": {
    "id": "taef2",
    "loader": "flux3",
    "file": "taef2.safetensors",
    "bytes": 10723524
  },
  "moss_image": {
    "id": "taef2",
    "loader": "moss_image",
    "file": "taef2.safetensors",
    "bytes": 10723524
  }
}
