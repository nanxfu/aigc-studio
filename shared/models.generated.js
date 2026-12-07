/**
 * 本文件由 tools/build-assets.mjs 从 models/<id>/{spec,backends/*}.json 生成，请勿手改。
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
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
      "salad"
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
          "salad"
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
          "salad"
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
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
          "private-worker",
          "local-gpu"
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
          "salad"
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
      "zh": "5B DiT + Qwen3.5-9B，中英长文本与 JSON 布局文生图（实验接入）",
      "en": "5B DiT + Qwen3.5-9B, bilingual long text and JSON layouts (experimental)"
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
    "promptGuide": "MOSS-Image SFT：支持中英文长描述与 JSON 布局，文本内容用双引号准确引用；用自然语言写明主体、位置、文字层级与光线，也可直接粘贴完整布局 JSON。最多 4096 token（含模板），工作台输入上限 16000 字符；不要擅自改写或压缩布局 JSON。默认 CFG 3，负向分支跳过第 22 层。",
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
        "providers": [
          "colab",
          "private-worker",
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
        "downloadGb": 10.94,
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
          "private-worker",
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
          "private-worker",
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
          "salad"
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
          "salad"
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
          "salad"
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
          "salad"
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
          "salad"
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
      "zh": "8.9B 去蒸馏原生无审查 DiT：支持 Flash 10 步极速档与原版 30 步质量档（云端 Q6_K / 本机 Q4 & Q8）",
      "en": "8.9B de-distilled uncensored DiT with 10-step Flash fast tier & 30-step full quality tier (cloud Q6_K / local Q4 & Q8)"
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
    "steps": 10,
    "stepRange": {
      "min": 8,
      "max": 45,
      "step": 1,
      "fast": 8,
      "balanced": 10,
      "fine": 14
    },
    "stepsRange": {
      "min": 8,
      "max": 45
    },
    "cfg": 1.5,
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
    "promptGuide": "Chroma1-HD（8.9B Apache-2.0 原生无审查 DiT，T5-XXL 编码器）：支持详细自然语言段落描写人物外貌、体态、服装与肌肤细节、光线和镜头；极速 Flash 档 8~12 步（CFG 1~2），质量原版 30 步（CFG 3.5~5.0）；完整消费负向词，避免在正向词写 no xxx。",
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
        "steps": 10,
        "cfg": 1.5,
        "cfgRange": {
          "min": 1,
          "max": 3
        },
        "stepRange": {
          "min": 8,
          "max": 16,
          "step": 1,
          "fast": 8,
          "balanced": 10,
          "fine": 14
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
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
      "zh": "开源 MoE 双专家图生视频主力，支持 High/Low 双槽自定义 LoRA、MagCache 动作保护与离线批量预编码",
      "en": "Open-source MoE dual-expert I2V powerhouse with High/Low LoRA slots, MagCache motion guard, and batch pre-encoding"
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
    "steps": 14,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 4,
    "peakVramMb": 22289,
    "loadSeconds": 20.1,
    "steadySeconds": 140.1,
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
      "supportsLastFrame": false,
      "maxReferences": 1,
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
  }
]

export const PRESETS = [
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
    ],
    "pipeline": {
      "loader": "sdxl-lora",
      "base": "stabilityai/stable-diffusion-xl-base-1.0",
      "lora": {
        "repo": "ByteDance/SDXL-Lightning",
        "weight": "sdxl_lightning_4step_lora.safetensors"
      },
      "scheduler": {
        "type": "euler",
        "timestepSpacing": "trailing"
      },
      "variant": "fp16",
      "downloadGb": 6.78,
      "allowPatterns": [
        "model_index.json",
        "**/config.json",
        "**/*.json",
        "**/*.txt",
        "**/*.fp16.safetensors"
      ],
      "deviceMap": null
    }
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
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
      "salad"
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
          "salad"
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
          "salad"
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
    ],
    "pipeline": {
      "loader": "sdxl-gguf",
      "base": "off-grid-ai/realvisxl-v5.0-lightning-GGUF",
      "variant": "Q4_K",
      "downloadGb": 2.61,
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "lightning",
        "source": {
          "repo": "SG161222/RealVisXL_V5.0_Lightning",
          "revision": "f4454158cedaab9f0688c199561d6c92525f3a85",
          "files": [
            {
              "path": "README.md",
              "bytes": 2482,
              "hash": {
                "algorithm": "git-sha1",
                "value": "9c0f6f8528a38d01c3f7dc7859c45c5f92eabb2a"
              }
            }
          ]
        },
        "license": "CreativeML OpenRAIL++-M",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "base",
        "source": {
          "repo": "SG161222/RealVisXL_V5.0",
          "revision": "ac93e0dda1f6d448cae19bbfab8c5e720a5e48bc",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 708,
              "hash": {
                "algorithm": "git-sha1",
                "value": "76b03ea2dd74a0f91f68951013d899c82e0b2752"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 526,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b60b9eed5dcaee8d28e4dad5d34132bf45d5e9cf"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 584,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ac4122e37529c597f3c7f68e967534b63aa6a632"
              }
            },
            {
              "path": "text_encoder/model.fp16.safetensors",
              "bytes": 246144152,
              "hash": {
                "algorithm": "sha256",
                "value": "0a873801e35a008b17e228189a83a8b41e068ffe7bde7c1105e8c6e947758bc5"
              }
            },
            {
              "path": "text_encoder_2/config.json",
              "bytes": 594,
              "hash": {
                "algorithm": "git-sha1",
                "value": "024774b3a5a47f06f7a5a3efced2c837a772d512"
              }
            },
            {
              "path": "text_encoder_2/model.fp16.safetensors",
              "bytes": 1389382176,
              "hash": {
                "algorithm": "sha256",
                "value": "dfa429b268cd3f6297927f1fd3eacac04781b17ab4caa97892a461ff41400a5e"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 573514,
              "hash": {
                "algorithm": "git-sha1",
                "value": "1876098c4dcbf22af518537b3bd63102a05e1313"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 496,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ad919e089d4d032a933a2a9087de2857d55af3bc"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 734,
              "hash": {
                "algorithm": "git-sha1",
                "value": "d3269e79768869e2475079df12936e4f5a5f00e2"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 1109372,
              "hash": {
                "algorithm": "git-sha1",
                "value": "521b2c5def638d17b1e463ce25597140a1720005"
              }
            },
            {
              "path": "tokenizer_2/merges.txt",
              "bytes": 573514,
              "hash": {
                "algorithm": "git-sha1",
                "value": "1876098c4dcbf22af518537b3bd63102a05e1313"
              }
            },
            {
              "path": "tokenizer_2/special_tokens_map.json",
              "bytes": 484,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4473e143ec2843c3cf9d6db8b1062f1e71076615"
              }
            },
            {
              "path": "tokenizer_2/tokenizer_config.json",
              "bytes": 893,
              "hash": {
                "algorithm": "git-sha1",
                "value": "5f7b9260a5b05507390f563c9277c19128c9a74c"
              }
            },
            {
              "path": "tokenizer_2/vocab.json",
              "bytes": 1109372,
              "hash": {
                "algorithm": "git-sha1",
                "value": "521b2c5def638d17b1e463ce25597140a1720005"
              }
            },
            {
              "path": "unet/config.json",
              "bytes": 1850,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e8514f0869ff13b3364bd674adaf3f681c978bab"
              }
            },
            {
              "path": "unet/diffusion_pytorch_model.fp16.safetensors",
              "bytes": 5135149760,
              "hash": {
                "algorithm": "sha256",
                "value": "ea10386073d39ffdde9fda426745b3f5e9dcd2af204c128ece0f4ea84570ffee"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 807,
              "hash": {
                "algorithm": "git-sha1",
                "value": "88ddc47ac1dfd7b81dd7f248f56fc6245cd565b9"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.fp16.safetensors",
              "bytes": 167335342,
              "hash": {
                "algorithm": "sha256",
                "value": "6353737672c94b96174cb590f711eac6edf2fcce5b6e91aa9d73c5adc589ee48"
              }
            }
          ]
        },
        "license": "CreativeML OpenRAIL++-M",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "4 步 Lightning 蒸馏版，适合本机快速试构图",
          "en": "4-step Lightning distilled edition for quick local composition trials"
        },
        "default": true,
        "editions": [
          "lightning"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "RealVisXL V5.0 非蒸馏原版（20–50 步），细节与光影上限更高",
          "en": "RealVisXL V5.0 full undistilled edition (20–50 steps) with higher detail and lighting ceiling"
        },
        "default": false,
        "editions": [
          "base"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "lightning-local-q4",
        "revision": 4,
        "editionId": "lightning",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "full",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "full",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "full",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 5,
          "cfg": 1.5,
          "stepRange": null,
          "cfgRange": {
            "min": 1,
            "max": 2
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "sgm_uniform"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 3100,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            512,
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto",
            "local-q4"
          ]
        },
        "digest": "008d2d0fe81d7ec3ab2eafa926b538885fd4b811289b50e1fefc12ca5e297572"
      },
      {
        "id": "lightning-local-q8",
        "revision": 4,
        "editionId": "lightning",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 5,
          "cfg": 1.5,
          "stepRange": null,
          "cfgRange": {
            "min": 1,
            "max": 2
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "sgm_uniform"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 4600,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            512,
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "digest": "2b68c59e03da5bafaa089efbb26732db4d6d10cccc1eadb5799279b451e5ec91"
      },
      {
        "id": "base-cloud",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "quality",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "dtype": "fp16",
            "deviceMap": null,
            "cpuOffload": false,
            "lora": null,
            "variant": "fp16",
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "unet"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "text_encoder",
                "text_encoder_2"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "model_index.json",
                "scheduler",
                "tokenizer",
                "tokenizer_2"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 5.5,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 45
          },
          "cfgRange": {
            "min": 4,
            "max": 7
          },
          "scheduler": {
            "type": "dpmpp-2m-karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            512,
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality"
          ]
        },
        "presentation": {
          "id": "quality",
          "mode": "quality",
          "precisionTier": "full",
          "label": {
            "zh": "质量 V5.0 原版 (FP16)",
            "en": "Quality V5.0 Base (FP16)"
          },
          "precision": "FP16",
          "tier": "usable",
          "runtime": "diffusers",
          "downloadGb": 6.47,
          "peakVramMb": null,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "sdxl",
            "dtype": "fp16",
            "base": "SG161222/RealVisXL_V5.0",
            "lora": null,
            "scheduler": {
              "type": "dpmpp-2m-karras"
            },
            "variant": "fp16",
            "downloadGb": 6.47,
            "allowPatterns": [
              "model_index.json",
              "**/config.json",
              "**/*.json",
              "**/*.txt",
              "**/*.fp16.safetensors"
            ],
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          },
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
          }
        },
        "digest": "5870833e483049bddf515c1a6b5cded252c4b448d89cc9ab28a86bd81eab70aa"
      },
      {
        "id": "base-local-q4",
        "revision": 3,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 5.5,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 45
          },
          "cfgRange": {
            "min": 4,
            "max": 7
          },
          "scheduler": {
            "sampleMethod": "dpm++2m",
            "scheduler": "karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 3100,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            512,
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality-q4"
          ]
        },
        "presentation": {
          "id": "quality-q4",
          "mode": "quality",
          "precisionTier": "q4",
          "label": {
            "zh": "质量 V5.0 原版 (Q4_K)",
            "en": "Quality V5.0 Base (Q4_K)"
          },
          "precision": "GGUF Q4_K",
          "tier": "usable",
          "runtime": "sd-cpp",
          "downloadGb": 2.92,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl-gguf",
            "base": "off-grid-ai/realvisxl-v5.0-GGUF",
            "variant": "Q4_K",
            "downloadGb": 2.92,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          },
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
          }
        },
        "digest": "e853cfc29790d824e4d6790b7601df54331f96c766772d7f642a098a121dbdf5"
      },
      {
        "id": "base-local-q8",
        "revision": 3,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "realvisxl-lightning",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 5.5,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 45
          },
          "cfgRange": {
            "min": 4,
            "max": 7
          },
          "scheduler": {
            "sampleMethod": "dpm++2m",
            "scheduler": "karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 4600,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            512,
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality-q8"
          ]
        },
        "presentation": {
          "id": "quality-q8",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "质量 V5.0 原版 (Q8_0)",
            "en": "Quality V5.0 Base (Q8_0)"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "runtime": "sd-cpp",
          "downloadGb": 4.2,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl-gguf",
            "base": "off-grid-ai/realvisxl-v5.0-GGUF",
            "variant": "Q8_0",
            "downloadGb": 4.2,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          },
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
          }
        },
        "digest": "2d5e307214028ca2638ddd92f3f2cdebb4db90e772cdb0496e83b1d58845aedf"
      }
    ],
    "runtimePolicy": {
      "lightning-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Tier migrated from default to fast (rev 2); previous rev 1 AMD 880M product HTTP acceptance retained as historical evidence.",
          "historicalEvidence": [
            {
              "record": "docs/MODEL_RUNTIME_HOST2_REPORT.md",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Rev 1 (default tier) AMD 880M / Vulkan 1024-square 4-step CFG 1 generate/img2img/inpaint HTTP binding and cancellation passed.",
              "gaps": [
                "Plan revision incremented to 2 after adding quality tier",
                "Peak RAM/UMA and complete quality scope remain unknown"
              ]
            }
          ]
        }
      },
      "lightning-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only; existing measurements are not plan-scoped GPU acceptance."
        }
      },
      "base-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "RealVisXL V5.0 full undistilled cloud FP16 quality tier registration; awaits GPU acceptance."
        }
      },
      "base-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "RealVisXL V5.0 full undistilled local Q4_K quality tier registration; awaits GPU acceptance."
        }
      },
      "base-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "RealVisXL V5.0 full undistilled local Q8_0 quality tier registration; awaits GPU acceptance."
        }
      }
    }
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
      "private-worker",
      "local-gpu"
    ],
    "sizeOptions": [
      768,
      1024,
      1152
    ],
    "pipeline": {
      "loader": "sdxl",
      "base": "John6666/big-lust-v16-sdxl",
      "dtype": "bf16",
      "lora": null,
      "scheduler": {
        "type": "euler"
      },
      "variant": null,
      "downloadGb": 6.9,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "text_encoder_2/**",
        "tokenizer/**",
        "tokenizer_2/**",
        "unet/**",
        "vae/**"
      ],
      "deviceMap": null
    }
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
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
          "private-worker",
          "local-gpu"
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
    ],
    "pipeline": {
      "loader": "sdxl",
      "base": "John6666/lustify-sdxl-nsfwsfw-endgame-sdxl",
      "dtype": "bf16",
      "lora": null,
      "scheduler": {
        "type": "dpmpp-2m-sde-karras"
      },
      "variant": null,
      "downloadGb": 6.9,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "text_encoder_2/**",
        "tokenizer/**",
        "tokenizer_2/**",
        "unet/**",
        "vae/**"
      ],
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "dmd2",
        "source": {
          "repo": "xxxpo13/LUSTIFY_SDXL",
          "revision": "48c860f06d94174fb8e1469477630b53a8f16660",
          "files": [
            {
              "path": "lustifySDXLNSFW_endgameDMD2.safetensors",
              "bytes": 6938066874,
              "hash": {
                "algorithm": "sha256",
                "value": "d6507210883702affe8ca166274ef9b1bb3a7c45e331a56825712d794d756e89"
              }
            },
            {
              "path": "sdxl-vae-fp16-fix.safetensors",
              "bytes": 334641162,
              "hash": {
                "algorithm": "sha256",
                "value": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
              }
            }
          ]
        },
        "license": "CreativeML OpenRAIL++-M",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "endgame",
        "source": {
          "repo": "xxxpo13/LUSTIFY_SDXL",
          "revision": "48c860f06d94174fb8e1469477630b53a8f16660",
          "files": [
            {
              "path": "lustifySDXLNSFW_endgame.safetensors",
              "bytes": 6938043264,
              "hash": {
                "algorithm": "sha256",
                "value": "8c7b3ca29623c55c876fea72723ab5d464d8606c60056caae40cfbc173beb1f1"
              }
            },
            {
              "path": "sdxl-vae-fp16-fix.safetensors",
              "bytes": 334641162,
              "hash": {
                "algorithm": "sha256",
                "value": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
              }
            }
          ]
        },
        "license": "CreativeML OpenRAIL++-M",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "endgame-gguf",
        "source": {
          "repo": "nanxfu/lustify-endgame-gguf",
          "revision": "3696b14313d923f29c4eb4281e401902a7e7cb3f",
          "files": [
            {
              "path": "lustify-endgame-Q8_0.gguf",
              "bytes": 4180189536,
              "hash": {
                "algorithm": "sha256",
                "value": "7a80f52c8fa54aeaf883ceabf53479ccd11458397405ca5cbd147dccf96f81ab"
              }
            },
            {
              "path": "sdxl-vae-fp16-fix.safetensors",
              "bytes": 334641162,
              "hash": {
                "algorithm": "sha256",
                "value": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
              }
            },
            {
              "path": "lustify-endgame-Q4_K.gguf",
              "bytes": 2797755680,
              "hash": {
                "algorithm": "sha256",
                "value": "d28ede7cc215d57e3a751f31a825e56fa4e0ff4cab8efd8f7e636cb984cf6a21"
              }
            }
          ]
        },
        "license": "CreativeML OpenRAIL++-M",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "DMD2 6 步极速档",
          "en": "Six-step DMD2 fast tier"
        },
        "default": true,
        "editions": [
          "dmd2"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "Endgame 原版质量档",
          "en": "Endgame full quality tier"
        },
        "default": false,
        "editions": [
          "endgame",
          "endgame-gguf"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "local-fp16",
        "revision": 1,
        "editionId": "dmd2",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-fp16",
        "compatibility": {
          "aliases": [
            "local-fp16"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "local-fp16",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "local-fp16",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "local-fp16",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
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
          "scheduler": {
            "sampleMethod": "lcm",
            "scheduler": "exponential"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "local-fp16",
          "mode": "fast",
          "precisionTier": "full",
          "label": {
            "zh": "Endgame DMD2 无损 (FP16 · 6.94 GB)",
            "en": "Endgame DMD2 Full (FP16 · 6.94 GB)"
          },
          "precision": "FP16",
          "tier": "fast",
          "steps": 6,
          "stepRange": {
            "min": 4,
            "max": 12,
            "step": 1,
            "fast": 6,
            "balanced": 6,
            "fine": 8
          },
          "cfg": 1.5,
          "cfgRange": {
            "min": 1,
            "max": 2.5
          },
          "runtime": "sd-cpp",
          "downloadGb": 7.27,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "xxxpo13/LUSTIFY_SDXL",
            "dtype": "fp16",
            "lora": null,
            "scheduler": null,
            "variant": "FP16",
            "downloadGb": 7.27,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "bafef4d2738be868af0b93f918c0edf9c814fc29e65e1a05c753aa8a3485cabd"
      },
      {
        "id": "quality-fp16",
        "revision": 1,
        "editionId": "endgame",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-fp16",
        "compatibility": {
          "aliases": [
            "quality-fp16"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-fp16",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-fp16",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-fp16",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 25,
          "cfg": 5,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "scheduler": {
            "sampleMethod": "dpm++2m",
            "scheduler": "karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-fp16",
          "mode": "quality",
          "precisionTier": "full",
          "label": {
            "zh": "Lustify Endgame 原版 (FP16 · 6.94 GB)",
            "en": "Lustify Endgame Full (FP16 · 6.94 GB)"
          },
          "precision": "FP16",
          "tier": "usable",
          "steps": 25,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfg": 5,
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "runtime": "sd-cpp",
          "downloadGb": 7.27,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "xxxpo13/LUSTIFY_SDXL",
            "dtype": "fp16",
            "lora": null,
            "scheduler": null,
            "variant": "FP16",
            "downloadGb": 7.27,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "cd939e4d180d35ec4e455dc3d87335476dd8ebc957536666a00cf09e3b1b4725"
      },
      {
        "id": "quality-q8",
        "revision": 1,
        "editionId": "endgame-gguf",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q8",
        "compatibility": {
          "aliases": [
            "quality-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 25,
          "cfg": 5,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "scheduler": {
            "sampleMethod": "dpm++2m",
            "scheduler": "karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 4600,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-q8",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "Lustify Endgame 原版 (Q8_0 · 4.18 GB)",
            "en": "Lustify Endgame Full (Q8_0 · 4.18 GB)"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "steps": 25,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfg": 5,
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "runtime": "sd-cpp",
          "downloadGb": 4.51,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "nanxfu/lustify-endgame-gguf",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q8_0",
            "downloadGb": 4.51,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "e0fe40194350decb480cb2fa0a692ab753ea52db14ecab0a695b26afd307dd03"
      },
      {
        "id": "quality-q4",
        "revision": 1,
        "editionId": "endgame-gguf",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q4",
        "compatibility": {
          "aliases": [
            "quality-q4"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "lustify-endgame-dmd2",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 25,
          "cfg": 5,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "scheduler": {
            "sampleMethod": "dpm++2m",
            "scheduler": "karras"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 3200,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-q4",
          "mode": "quality",
          "precisionTier": "q4",
          "label": {
            "zh": "Lustify Endgame 原版 (Q4_K · 2.8 GB)",
            "en": "Lustify Endgame Full (Q4_K · 2.8 GB)"
          },
          "precision": "GGUF Q4_K",
          "tier": "usable",
          "steps": 25,
          "stepRange": {
            "min": 18,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 25,
            "fine": 35
          },
          "cfg": 5,
          "cfgRange": {
            "min": 3,
            "max": 8
          },
          "runtime": "sd-cpp",
          "downloadGb": 3.13,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "nanxfu/lustify-endgame-gguf",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q4_K",
            "downloadGb": 3.13,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "6a819c2243ec12644cf1c91e92016ad14b79444d609659341cdc8343b989d64f"
      }
    ],
    "runtimePolicy": {
      "local-fp16": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the retired top-level variants projection; presentation now lives beside the owning runtime plan."
        }
      },
      "quality-fp16": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "quality-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "quality-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 3,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      }
    }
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
    ],
    "pipeline": {
      "loader": "sana-sprint",
      "base": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers",
      "dtype": "bf16",
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 9.07,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "tokenizer/**",
        "transformer/**",
        "vae/**"
      ],
      "deviceMap": null
    }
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
          "salad"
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
    ],
    "pipeline": {
      "loader": "zimage",
      "base": "Tongyi-MAI/Z-Image-Turbo",
      "dtype": "bf16",
      "cpuOffload": true,
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 30.64,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "tokenizer/**",
        "transformer/**",
        "vae/**"
      ],
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "turbo",
        "source": {
          "repo": "Tongyi-MAI/Z-Image-Turbo",
          "revision": "f332072aa78be7aecdf3ee76d5c247082da564a6",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 467,
              "hash": {
                "algorithm": "git-sha1",
                "value": "570c63a7c5580f63d0a8ed622324f50015dcf914"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 173,
              "hash": {
                "algorithm": "git-sha1",
                "value": "2349bc43351afa730341d07dd44fce4ace1c4257"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 726,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e49eccdc32f36da9c09cfa0e737084f9e0105e5e"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 239,
              "hash": {
                "algorithm": "git-sha1",
                "value": "20a8a9156fc8c3f25295ca067f61fdf120d517c5"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00003.safetensors",
              "bytes": 3957900840,
              "hash": {
                "algorithm": "sha256",
                "value": "328a91d3122359d5547f9d79521205bc0a46e1f79a792dfe650e99fc2d651223"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00003.safetensors",
              "bytes": 3987450520,
              "hash": {
                "algorithm": "sha256",
                "value": "6cd087b316306a68c562436b5492edbcf6e16c6dba3a1308279caa5a58e21ca5"
              }
            },
            {
              "path": "text_encoder/model-00003-of-00003.safetensors",
              "bytes": 99630640,
              "hash": {
                "algorithm": "sha256",
                "value": "7ca841ee75b9c61267c0c6148fd8d096d3d21b6d3e161256a9b878154f91fc52"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 32819,
              "hash": {
                "algorithm": "git-sha1",
                "value": "95c0a0059df040d75dc6c396b174382cf61d2f91"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 1671853,
              "hash": {
                "algorithm": "git-sha1",
                "value": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422654,
              "hash": {
                "algorithm": "sha256",
                "value": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 9732,
              "hash": {
                "algorithm": "git-sha1",
                "value": "417d038a63fa3de29cfde265caedae14d1a58d92"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 473,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c579190a5e03d602a2fd9647221c9d0d9441f150"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 805,
              "hash": {
                "algorithm": "git-sha1",
                "value": "894fa30ac1950cef422189d2d4cef11043c62875"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 167666902,
              "hash": {
                "algorithm": "sha256",
                "value": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "turbo-gguf",
        "source": {
          "repo": "unsloth/Z-Image-Turbo-GGUF",
          "revision": "b40f712c569ecfff42f2307dcc43399ae1d71318",
          "files": [
            {
              "path": "z-image-turbo-Q4_K_M.gguf",
              "bytes": 3850130496,
              "hash": {
                "algorithm": "sha256",
                "value": "4ab6bceb1f0b82c9e725f123848018eac662a6fc1d467c019e13e701afb7b55c"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "default",
        "label": {
          "zh": "默认",
          "en": "Default"
        },
        "description": {
          "zh": "使用 Z-Image Turbo 的现有云端量化与本机权重方案",
          "en": "Use the existing Z-Image Turbo cloud quantization and local weights"
        },
        "default": true,
        "editions": [
          "turbo",
          "turbo-gguf"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "compact-q4-cloud",
        "revision": 1,
        "editionId": "turbo-gguf",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "compact-q4",
        "compatibility": {
          "aliases": [
            "compact-q4"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "zimage",
          "options": {
            "loader": "zimage",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/Z-Image-Turbo-GGUF",
                  "file": "z-image-turbo-Q4_K_M.gguf",
                  "modelClass": "ZImageTransformer2DModel",
                  "configRepo": "Tongyi-MAI/Z-Image-Turbo",
                  "configSubfolder": "transformer"
                },
                "textEncoder": {
                  "mode": "base",
                  "repo": "Tongyi-MAI/Z-Image-Turbo",
                  "subfolder": "text_encoder"
                },
                "vae": {
                  "mode": "base",
                  "repo": "Tongyi-MAI/Z-Image-Turbo",
                  "subfolder": "vae"
                }
              }
            },
            "deviceMap": null
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo-gguf",
              "paths": [
                "z-image-turbo-Q4_K_M.gguf"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 9,
          "cfg": 0,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 14100,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "compact-q4",
          "label": {
            "zh": "轻量 Q4",
            "en": "Compact Q4"
          },
          "precision": "GGUF Q4_K_M",
          "runtime": "diffusers",
          "downloadGb": 11.23,
          "peakVramMb": 14100,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "zimage",
            "base": "Tongyi-MAI/Z-Image-Turbo",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 11.23,
            "downloads": [
              {
                "repo": "Tongyi-MAI/Z-Image-Turbo",
                "revision": "f332072aa78be7aecdf3ee76d5c247082da564a6",
                "allowPatterns": [
                  "model_index.json",
                  "scheduler/**",
                  "text_encoder/**",
                  "tokenizer/**",
                  "vae/**",
                  "transformer/config.json"
                ]
              },
              {
                "repo": "unsloth/Z-Image-Turbo-GGUF",
                "revision": "b40f712c569ecfff42f2307dcc43399ae1d71318",
                "files": [
                  "z-image-turbo-Q4_K_M.gguf"
                ]
              }
            ],
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/Z-Image-Turbo-GGUF",
                  "file": "z-image-turbo-Q4_K_M.gguf",
                  "modelClass": "ZImageTransformer2DModel",
                  "configRepo": "Tongyi-MAI/Z-Image-Turbo",
                  "configSubfolder": "transformer"
                },
                "textEncoder": {
                  "mode": "base",
                  "repo": "Tongyi-MAI/Z-Image-Turbo",
                  "subfolder": "text_encoder"
                },
                "vae": {
                  "mode": "base",
                  "repo": "Tongyi-MAI/Z-Image-Turbo",
                  "subfolder": "vae"
                }
              }
            },
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": 14100,
            "loadSeconds": 43,
            "steadySeconds": 5.85,
            "downloadGb": null
          }
        },
        "digest": "3ab0427142ed762eada81aa7243de4757fd6459b3a18a9830057311868e62765"
      },
      {
        "id": "local-q8",
        "revision": 1,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "z-image",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "z-image-turbo",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "z-image-turbo",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "z-image-turbo",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 9,
          "cfg": 0,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 10200,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "local-q8",
          "label": {
            "zh": "Q8_0",
            "en": "Q8_0"
          },
          "precision": "GGUF Q8_0",
          "precisionTier": "q8",
          "runtime": "sd-cpp",
          "downloadGb": 8.61,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "zimage",
            "base": "Tongyi-MAI/Z-Image-Turbo",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 8.61,
            "allowPatterns": [
              "model_index.json",
              "scheduler/**",
              "text_encoder/**",
              "tokenizer/**",
              "transformer/**",
              "vae/**"
            ],
            "deviceMap": null
          }
        },
        "digest": "1e4e4c3c8980e6a20f73fc0ed9bd02c240d515db9206e746a8ad8785c9740a43"
      }
    ],
    "runtimePolicy": {
      "compact-q4-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the retired top-level variants projection; presentation now lives beside the owning runtime plan."
        }
      },
      "local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      }
    }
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
    ],
    "pipeline": {
      "loader": "qwen-image-2.1",
      "base": "Qwen/Qwen-Image-2.1-Turbo",
      "dtype": "bf16",
      "cpuOffload": true,
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 30.26,
      "allowPatterns": [
        "model_index.json",
        "processor/**",
        "scheduler/**",
        "text_encoder/**",
        "transformer/**",
        "vae/**"
      ],
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "turbo",
        "source": {
          "repo": "Qwen/Qwen-Image-2.1-Turbo",
          "revision": "fc13ba1986fcb905854dc8de2f52eee395f49b5b",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 578,
              "hash": {
                "algorithm": "git-sha1",
                "value": "cdc1dae2997ff637225c42c388196b38a9bbaae8"
              }
            },
            {
              "path": "processor/chat_template.jinja",
              "bytes": 5292,
              "hash": {
                "algorithm": "git-sha1",
                "value": "124386803f142761528f710e77ae483f5f8c4fc4"
              }
            },
            {
              "path": "processor/processor_config.json",
              "bytes": 1300,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7ad6acdf4203f22b7b990e36ccc3a1fe38563d5e"
              }
            },
            {
              "path": "processor/tokenizer.json",
              "bytes": 11422650,
              "hash": {
                "algorithm": "sha256",
                "value": "be75606093db2094d7cd20f3c2f385c212750648bd6ea4fb2bf507a6a4c55506"
              }
            },
            {
              "path": "processor/tokenizer_config.json",
              "bytes": 705,
              "hash": {
                "algorithm": "git-sha1",
                "value": "6577e86ca277ad0367551e280ba1d58ad4d42c52"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "72837792c1944182b3707415cdaeb825e6bf5598"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1542,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b5881fa79f7c988a9ac2f91e4f1192deed7ac034"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 241,
              "hash": {
                "algorithm": "git-sha1",
                "value": "5d04d3c8d7d02d1092ae021f236c5b1c11661a96"
              }
            },
            {
              "path": "text_encoder/model.safetensors",
              "bytes": 17534340584,
              "hash": {
                "algorithm": "sha256",
                "value": "a1eee8233f3063466dd3b06e857b0a2cf13a77c543908374771d51a546beb2e0"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 370,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b3f8d1cf08a94a1d4ec09e2bfeb5344af25f2983"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00001-of-00002.safetensors",
              "bytes": 9968332504,
              "hash": {
                "algorithm": "sha256",
                "value": "6cccd922767f01694461bdcf1f34ea7b771f3442e4d5e338ea9aa55277431cc0"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00002-of-00002.safetensors",
              "bytes": 4261951904,
              "hash": {
                "algorithm": "sha256",
                "value": "69f53ebb063d2f606bdaff7e22e0e2144f28d978d73dc75e6e4293fc5982eab5"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors.index.json",
              "bytes": 30283,
              "hash": {
                "algorithm": "git-sha1",
                "value": "bd64579cfd093a6a4ea8fb492217790018c53c0d"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 2172,
              "hash": {
                "algorithm": "git-sha1",
                "value": "9b780c2dd9601cb0b93ae8f462b58dd3a7468347"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 675508656,
              "hash": {
                "algorithm": "sha256",
                "value": "71879ffd5321e6d10c3c87513e2b474b1252efa7f3dec2969214a9bf06a6dd5c"
              }
            }
          ]
        },
        "license": "Qwen Research License",
        "licenseKind": "restricted",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "default",
        "label": {
          "zh": "默认",
          "en": "Default"
        },
        "description": {
          "zh": "使用当前维护的默认出图方案",
          "en": "Use the maintained default generation plan"
        },
        "default": true,
        "editions": [
          "turbo"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "turbo-cloud",
        "revision": 1,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "qwen-image-2.1",
          "options": {
            "dtype": "bf16",
            "deviceMap": null,
            "cpuOffload": true,
            "lora": null,
            "variant": null,
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "model_index.json",
                "scheduler",
                "processor"
              ]
            }
          },
          {
            "role": "visionEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "text_encoder"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": {
            "min": 1,
            "max": 3
          },
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto"
          ]
        },
        "digest": "cff31b082efd2d73a5bc881406a8377aec6d0f5fd278e12b93cae482208a5acd"
      },
      {
        "id": "turbo-local-q4",
        "revision": 2,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "qwen-image-2.1",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "full",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "full",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "full",
              "key": "llmPath"
            }
          },
          {
            "role": "visionEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "full",
              "key": "llmVisionPath"
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": {
            "min": 1,
            "max": 3
          },
          "scheduler": {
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
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 1,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 14500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto",
            "local-q4"
          ]
        },
        "digest": "cfe36813349c8feb8bc3824b3376cc9484472a16fc063ca4db722d01f36c7834"
      },
      {
        "id": "turbo-local-q8",
        "revision": 2,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "qwen-image-2.1",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          },
          {
            "role": "visionEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "qwen-image-2.1",
              "variantId": "local-q8",
              "key": "llmVisionPath"
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": {
            "min": 1,
            "max": 3
          },
          "scheduler": {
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
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 1,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 18000,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "digest": "17242dd715138bfb4ec9525f890a0868dff83655806333e481eee8a64c5a86bc"
      }
    ],
    "runtimePolicy": {
      "turbo-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "product",
          "evidence": [
            {
              "record": "docs/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md",
              "planDigest": "cff31b082efd2d73a5bc881406a8377aec6d0f5fd278e12b93cae482208a5acd",
              "runtimeVersion": "0.43.0",
              "deviceClass": "discrete:nvidia l4",
              "backends": [
                "cuda"
              ],
              "operations": [
                "generate",
                "reference"
              ],
              "sizes": [
                1024
              ],
              "maxReferences": 1,
              "transparent": false,
              "adapters": [],
              "sampling": {
                "steps": {
                  "min": 8,
                  "max": 8
                },
                "cfg": {
                  "min": 1,
                  "max": 1
                }
              }
            }
          ],
          "note": "Exact pinned snapshot/hash verification, Host generation/reference/warm repeat and metadata passed. Historical evidence retained; automatic recommendation awaits scoped resource requirements.",
          "historicalEvidence": [
            {
              "record": "bench-results/9dim/qwen-image-2.1/",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Nine Turbo cloud quality/typography samples on Colab L4; existing images remain valid evidence.",
              "gaps": [
                "Exact source snapshot hashes not recovered",
                "Pinned Worker preparation not accepted",
                "Peak per-card/RAM coverage unknown"
              ]
            }
          ]
        }
      },
      "turbo-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Old CLI evidence and multi-reference failure retained; do not treat as current HTTP acceptance.",
          "historicalEvidence": [
            {
              "record": "bench-results/vast-20261126/p02-summary-v2.json",
              "identityMatch": "different-runtime",
              "outcome": "mixed",
              "scope": "RTX4090 old sd.cpp 79dc7ca CLI t2i/edit/alpha succeeded; second native reference was ignored and remains negative evidence.",
              "gaps": [
                "Old CLI engine differs from maintained 52491bd HTTP",
                "Exact component identity needs recovery",
                "Multi-reference must remain limited to one",
                "No portable resource guarantee"
              ]
            }
          ]
        }
      },
      "turbo-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only. Existing measurements are not plan-scoped GPU acceptance."
        }
      }
    }
  },
  {
    "id": "moss-image",
    "label": "MOSS-Image",
    "family": "MOSS-Image",
    "short": "MOSS",
    "description": {
      "zh": "5B DiT + Qwen3.5-9B，中英长文本与 JSON 布局文生图（实验接入）",
      "en": "5B DiT + Qwen3.5-9B, bilingual long text and JSON layouts (experimental)"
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
    "promptGuide": "MOSS-Image SFT：支持中英文长描述与 JSON 布局，文本内容用双引号准确引用；用自然语言写明主体、位置、文字层级与光线，也可直接粘贴完整布局 JSON。最多 4096 token（含模板），工作台输入上限 16000 字符；不要擅自改写或压缩布局 JSON。默认 CFG 3，负向分支跳过第 22 层。",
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
        "providers": [
          "colab",
          "private-worker",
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
        "downloadGb": 10.94,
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
      1280
    ],
    "pipeline": {
      "loader": "moss_image",
      "base": "OpenMOSS-Team/MOSS-Image-SFT",
      "dtype": "bf16",
      "cpuOffload": true,
      "deviceMap": null,
      "lora": null,
      "variant": null,
      "accel": {},
      "slg": {
        "enabled": true,
        "layer": 22
      },
      "dependencyVersions": {
        "torch": "2.9.1",
        "torchvision": "0.24.1",
        "transformers": "5.23.0"
      },
      "scheduler": {
        "type": "flow-match-euler",
        "shift": 5
      },
      "downloadGb": 25.35,
      "allowPatterns": [
        "model_index.json",
        "scheduler/scheduler_config.json",
        "text_encoder/config.json",
        "text_encoder/model-00001-of-00004.safetensors",
        "text_encoder/model-00002-of-00004.safetensors",
        "text_encoder/model-00003-of-00004.safetensors",
        "text_encoder/model-00004-of-00004.safetensors",
        "text_encoder/model.safetensors.index.json",
        "tokenizer/chat_template.jinja",
        "tokenizer/tokenizer.json",
        "tokenizer/tokenizer_config.json",
        "transformer/config.json",
        "transformer/diffusion_pytorch_model-00001-of-00003.safetensors",
        "transformer/diffusion_pytorch_model-00002-of-00003.safetensors",
        "transformer/diffusion_pytorch_model-00003-of-00003.safetensors",
        "transformer/diffusion_pytorch_model.safetensors.index.json",
        "vae/config.json",
        "vae/diffusion_pytorch_model.safetensors"
      ]
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "sft",
        "source": {
          "repo": "OpenMOSS-Team/MOSS-Image-SFT",
          "revision": "f972bd4b4b9e3852133cc5da954d87bc32cd8fb9",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 412,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e0d852161bd5721db9faf3827b6a589cc063840f"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 494,
              "hash": {
                "algorithm": "git-sha1",
                "value": "899d57de13c4ed6ee76ed25117e382e99efbfccc"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 2813,
              "hash": {
                "algorithm": "git-sha1",
                "value": "a745bd0815eddf6b913e3a4ecf9cc9ed5f5f5625"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00004.safetensors",
              "bytes": 4973910744,
              "hash": {
                "algorithm": "sha256",
                "value": "abfaa3d3a8612508c85ee8f6da9c734b862f10298b903765c4ad384177c32b0b"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00004.safetensors",
              "bytes": 4988364288,
              "hash": {
                "algorithm": "sha256",
                "value": "9112637fa6bf4d07bafd6ae268852b18d3d0c1242f4ee901c5579006e5bd4894"
              }
            },
            {
              "path": "text_encoder/model-00003-of-00004.safetensors",
              "bytes": 4954202112,
              "hash": {
                "algorithm": "sha256",
                "value": "956f1ef51d0cfe610b0d22987c0b7821c36e3ce228abceccef523518bcf079dc"
              }
            },
            {
              "path": "text_encoder/model-00004-of-00004.safetensors",
              "bytes": 1869001848,
              "hash": {
                "algorithm": "sha256",
                "value": "9e21d20e8adde88c3e0b65d4a0d251f143d98ee9d52db36b4348361091e4e208"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 64641,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f0ed1b0ede41b6f8b6e1170abebf8d4468a93779"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 7756,
              "hash": {
                "algorithm": "git-sha1",
                "value": "a585dec894e63da457d9440ec6aa7caa16d20860"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 19989325,
              "hash": {
                "algorithm": "sha256",
                "value": "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 1123,
              "hash": {
                "algorithm": "git-sha1",
                "value": "6913705fa6a05ee4498df98d776803ba8b39f413"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 240,
              "hash": {
                "algorithm": "git-sha1",
                "value": "09ba6435c9566086eab63a37366157a97d9fa2d8"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00001-of-00003.safetensors",
              "bytes": 4991978016,
              "hash": {
                "algorithm": "sha256",
                "value": "e40d3444940a0b0fd7cd45ba7959a5bd3d5efd7ddf87aae5ce4d87ce8aa03d01"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00002-of-00003.safetensors",
              "bytes": 4983137016,
              "hash": {
                "algorithm": "sha256",
                "value": "d106da790ec2924ffd8af04b4ffa8f8de281a974b58e55649c3ec596dc8ef033"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00003-of-00003.safetensors",
              "bytes": 189549184,
              "hash": {
                "algorithm": "sha256",
                "value": "11f637ab17c7093344a6110a1e87ffda8e56558dc55183d8e790222cfcdcf52d"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors.index.json",
              "bytes": 40298,
              "hash": {
                "algorithm": "git-sha1",
                "value": "97208f5194db604c0b57f5d3a983dc7ce0e53bb5"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 838,
              "hash": {
                "algorithm": "git-sha1",
                "value": "3c982a055138a9d5b52bac025c1831949c489a92"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 249521372,
              "hash": {
                "algorithm": "sha256",
                "value": "c3bdf94dc67ec69b30ea9fe1fa8340085679cae64d019f7c7e4a9921f1a7f17a"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "default",
        "label": {
          "zh": "默认",
          "en": "Default"
        },
        "description": {
          "zh": "SFT 原版文生图",
          "en": "SFT text-to-image"
        },
        "default": true,
        "editions": [
          "sft"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "sft-cloud",
        "revision": 1,
        "editionId": "sft",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "colab",
          "private-worker"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "loader": "moss_image",
          "backends": [
            "cuda"
          ],
          "options": {
            "dtype": "bf16",
            "cpuOffload": true,
            "deviceMap": null,
            "lora": null,
            "variant": null,
            "accel": {},
            "slg": {
              "enabled": true,
              "layer": 22
            },
            "dependencyVersions": {
              "torch": "2.9.1",
              "torchvision": "0.24.1",
              "transformers": "5.23.0"
            }
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "sft",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "sft",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "edition-files",
              "editionId": "sft",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "sft",
              "paths": [
                "model_index.json",
                "scheduler",
                "tokenizer"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3,
          "stepRange": {
            "min": 25,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 50
          },
          "cfgRange": {
            "min": 2.5,
            "max": 6
          },
          "scheduler": {
            "type": "flow-match-euler",
            "shift": 5
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 27219772520,
          "basis": "unknown",
          "sizes": [
            768,
            1024,
            1280
          ],
          "sizeRange": {
            "min": 256,
            "max": 1536,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto"
          ]
        },
        "digest": "d7b66827ed0a61a506b46d229255d8668d76371a593eb4d318f28f42aa58d523"
      },
      {
        "id": "sft-local-q4",
        "revision": 1,
        "editionId": "sft",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "moss_image",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": null,
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": null,
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": null,
              "key": "llmPath"
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": null,
              "key": "tokenizerPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3,
          "stepRange": {
            "min": 25,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 50
          },
          "cfgRange": {
            "min": 2.5,
            "max": 6
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 11500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 9364123881,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1280
          ],
          "sizeRange": {
            "min": 256,
            "max": 1536,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto",
            "local-q4"
          ]
        },
        "digest": "597b880600e752b45f583ad23a0603efc167d56a1dbcfc20ce472695a1f5cda0"
      },
      {
        "id": "sft-local-q8",
        "revision": 1,
        "editionId": "sft",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "moss_image",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "local-file",
              "presetId": "moss-image",
              "variantId": "local-q8",
              "key": "tokenizerPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3,
          "stepRange": {
            "min": 25,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 30,
            "fine": 50
          },
          "cfgRange": {
            "min": 2.5,
            "max": 6
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 14500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 11742294249,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1280
          ],
          "sizeRange": {
            "min": 256,
            "max": 1536,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "digest": "3bf8b4dd62e3b16e5a20bc4545998ff608ac618d167e5d7e027782ec54d09d22"
      }
    ],
    "runtimePolicy": {
      "sft-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned snapshot download/hash checks, four 1024-square generations and Host metadata passed on rented RTX A6000 via private-worker with CPU offload and expandable_segments disabled. Remains registered: the deployed product image, allocator identity and portable resource requirements need acceptance.",
          "historicalEvidence": [
            {
              "record": "docs/KREA2_AND_MOSS_IMAGE_GPU_VALIDATION_20261202.md",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Exact SFT snapshot and sft-cloud@1 digest on Salad RTX A6000 as an isolated private-worker: 1024-square, 30 steps, CFG 3, CPU offload, bilingual text/layout, warm cache and Host PNG/meta digest passed. No mid-sampling cancellation or resource guarantee.",
              "gaps": [
                "Experimental source bundle and explicit expandable_segments:False environment, not an accepted released Worker image",
                "RAM, disk and minimum per-card requirements remain unknown; observed allocator peak is not minimum VRAM",
                "Other devices, providers, sampling ranges and sizes are untested"
              ]
            },
            {
              "record": "docs/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Exact SFT snapshot and sft-cloud@1 digest: all nine fixed prompts/seeds, 1024-square, 30 steps, CFG 3, CPU offload on RTX A6000. Host PNG/meta digests passed after switching from Krea, and warm cache was reused.",
              "gaps": [
                "Experimental source bootstrap and explicit native CUDA allocator, not a released Worker image acceptance",
                "Single sample per dimension; no numerical quality ranking, mid-sampling cancellation or minimum resource guarantee"
              ]
            }
          ]
        }
      },
      "sft-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned Q4_K GGUF manifest for sd-cpp master-1173-95bb623 with Qwen3.5-9B, external tokenizer.json and FLUX.2 VAE; awaits local GPU acceptance."
        }
      },
      "sft-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned Q8_0 GGUF manifest for sd-cpp master-1173-95bb623; awaits local GPU acceptance."
        }
      }
    }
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
          "private-worker",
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
    ],
    "pipeline": {
      "loader": "krea2",
      "base": "krea/Krea-2-Turbo",
      "dtype": "bf16",
      "cpuOffload": true,
      "deviceMap": null,
      "lora": null,
      "variant": null,
      "accel": {},
      "scheduler": {
        "type": "flow-match-euler"
      },
      "downloadGb": 33.23,
      "allowPatterns": [
        "model_index.json",
        "scheduler/scheduler_config.json",
        "text_encoder/config.json",
        "text_encoder/model.safetensors",
        "tokenizer/chat_template.jinja",
        "tokenizer/tokenizer.json",
        "tokenizer/tokenizer_config.json",
        "transformer/config.json",
        "transformer/diffusion_pytorch_model-00001-of-00003.safetensors",
        "transformer/diffusion_pytorch_model-00002-of-00003.safetensors",
        "transformer/diffusion_pytorch_model-00003-of-00003.safetensors",
        "transformer/diffusion_pytorch_model.safetensors.index.json",
        "vae/config.json",
        "vae/diffusion_pytorch_model.safetensors"
      ]
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "turbo",
        "source": {
          "repo": "krea/Krea-2-Turbo",
          "revision": "98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 586,
              "hash": {
                "algorithm": "git-sha1",
                "value": "889dbf53a26b78303ec0d9782c9bd3a1a13e2483"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "204c6206e278b595772d8ddaf69d9371de2d23b2"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1559,
              "hash": {
                "algorithm": "git-sha1",
                "value": "259091957835d33e698926946f7a86189240ae30"
              }
            },
            {
              "path": "text_encoder/model.safetensors",
              "bytes": 8875715136,
              "hash": {
                "algorithm": "sha256",
                "value": "8434db05292f95e0041589a7c82abeb39385be59c85b54ae11caa7b45e9f4f13"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 5292,
              "hash": {
                "algorithm": "git-sha1",
                "value": "124386803f142761528f710e77ae483f5f8c4fc4"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422650,
              "hash": {
                "algorithm": "sha256",
                "value": "be75606093db2094d7cd20f3c2f385c212750648bd6ea4fb2bf507a6a4c55506"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 664,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f23dc7a19faf556b079ef8110de34a186f5c7dbe"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 588,
              "hash": {
                "algorithm": "git-sha1",
                "value": "a1bbdd4203a18e23ee90aa3b0c9fca5cff0b72ef"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00001-of-00003.safetensors",
              "bytes": 9970652128,
              "hash": {
                "algorithm": "sha256",
                "value": "9ca6a4951e447d8465cf64e0d7324b65da1a44d373d7d1b7d610fc395b164861"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00002-of-00003.safetensors",
              "bytes": 9829444456,
              "hash": {
                "algorithm": "sha256",
                "value": "d092b7b22d2febe37354a54f2cfa4891b4fda397e27a3a465ee64f7597ecaad3"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00003-of-00003.safetensors",
              "bytes": 6483240784,
              "hash": {
                "algorithm": "sha256",
                "value": "df51a0e537a56ba2ebf06c0d190d3f8571f967ae1f8e7b8acf05c33b5821cdce"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors.index.json",
              "bytes": 42906,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e959598c3b2daa75125a2bc1f52ee864291314aa"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 791,
              "hash": {
                "algorithm": "git-sha1",
                "value": "9dd30f0ac610d69cca7d1ececb454ffe5918f27d"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 507591892,
              "hash": {
                "algorithm": "sha256",
                "value": "ab1b61103959913d6c7e628cf793dbb2ca4726a40a3b3ae206c52b8e75bf6f08"
              }
            }
          ]
        },
        "license": "Krea 2 Community License",
        "licenseKind": "restricted",
        "gated": true
      }
    ],
    "generationTiers": [
      {
        "id": "default",
        "label": {
          "zh": "默认",
          "en": "Default"
        },
        "description": {
          "zh": "Turbo 文生图",
          "en": "Turbo text-to-image"
        },
        "default": true,
        "editions": [
          "turbo"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "turbo-cloud",
        "revision": 1,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "colab",
          "private-worker"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "loader": "krea2",
          "backends": [
            "cuda"
          ],
          "options": {
            "dtype": "bf16",
            "cpuOffload": true,
            "deviceMap": null,
            "lora": null,
            "variant": null,
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "turbo",
              "paths": [
                "model_index.json",
                "scheduler",
                "tokenizer"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 0,
          "stepRange": {
            "min": 6,
            "max": 12,
            "step": 1,
            "fast": 6,
            "balanced": 8,
            "fine": 12
          },
          "cfgRange": null,
          "scheduler": {
            "type": "flow-match-euler"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 35678119918,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto"
          ]
        },
        "digest": "56cb0917589054702b14248f2bcdaad454d39b355589bb492d942c1170139f0a"
      },
      {
        "id": "turbo-local-q4",
        "revision": 1,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "krea2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": null,
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": null,
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": null,
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 0,
          "stepRange": {
            "min": 6,
            "max": 12,
            "step": 1,
            "fast": 6,
            "balanced": 8,
            "fine": 12
          },
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 11500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 10237386214,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto",
            "local-q4"
          ]
        },
        "digest": "f2690bfed596df9ff534bad95220694229aaa0dc6e6a2a8dab3519558a5ca1f0"
      },
      {
        "id": "turbo-local-q8",
        "revision": 1,
        "editionId": "turbo",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "krea2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "krea-2",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 8,
          "cfg": 0,
          "stepRange": {
            "min": 6,
            "max": 12,
            "step": 1,
            "fast": 6,
            "balanced": 8,
            "fine": 12
          },
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 18500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 16457055716,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "digest": "f25fe2143d36b6e50e49b14331a8fe1117c7dd4d92d41f540ca1ae7b7749d307"
      }
    ],
    "runtimePolicy": {
      "turbo-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Authorized pinned snapshot download/hash verification and all nine 1024-square benchmark generations with Host metadata passed on RTX A6000 via isolated private-worker. Remains registered: released image, allocator identity and portable requirements await acceptance.",
          "historicalEvidence": [
            {
              "record": "docs/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Exact Turbo snapshot and turbo-cloud@1 digest: nine fixed prompts/seeds, 1024-square, 8 steps, CFG 0, BF16 and CPU offload on rented RTX A6000. All PNG/meta digests passed; warm repeats reused the same pipeline.",
              "gaps": [
                "Experimental source bootstrap and explicit native CUDA allocator, not a released Worker image acceptance",
                "Observed allocator peak is not minimum VRAM; RAM and portable resource requirements remain unknown",
                "Single sample per dimension; other sizes, devices and parameter ranges untested"
              ]
            }
          ]
        }
      },
      "turbo-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned Q4_K_M GGUF manifest for sd-cpp master-1173-95bb623 with Wan2.1 VAE and Qwen3-VL-4B; awaits local GPU acceptance."
        }
      },
      "turbo-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned Q8_0 GGUF manifest for sd-cpp master-1173-95bb623; awaits local GPU acceptance."
        }
      }
    }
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
          "private-worker",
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
    ],
    "pipeline": {
      "loader": "flux3",
      "base": "black-forest-labs/flux-3-image-klein",
      "dtype": "bf16",
      "cpuOffload": true,
      "deviceMap": null,
      "lora": null,
      "variant": null,
      "accel": {},
      "scheduler": null,
      "downloadGb": 18.93,
      "allowPatterns": [
        "modular_model_index.json",
        "text_encoder/chat_template.json",
        "text_encoder/config.json",
        "text_encoder/generation_config.json",
        "text_encoder/merges.txt",
        "text_encoder/model-00001-of-00002.safetensors",
        "text_encoder/model-00002-of-00002.safetensors",
        "text_encoder/model.safetensors.index.json",
        "text_encoder/preprocessor_config.json",
        "text_encoder/tokenizer.json",
        "text_encoder/tokenizer_config.json",
        "text_encoder/video_preprocessor_config.json",
        "text_encoder/vocab.json",
        "transformer/config.json",
        "transformer/diffusion_pytorch_model-00001-of-00002.safetensors",
        "transformer/diffusion_pytorch_model-00002-of-00002.safetensors",
        "transformer/diffusion_pytorch_model.safetensors.index.json",
        "vae/config.json",
        "vae/diffusion_pytorch_model.safetensors"
      ]
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "distilled",
        "source": {
          "repo": "black-forest-labs/flux-3-image-klein",
          "revision": "3b767ff9b5261d71645e2ec49d87d298d955238d",
          "files": [
            {
              "path": "modular_model_index.json",
              "bytes": 2115,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b0ce87edf5923b7ea2dbde5bf182a69c90d522a5"
              }
            },
            {
              "path": "text_encoder/chat_template.json",
              "bytes": 5502,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e49e75bdda104c8de941eb20e0b3765184fb27bc"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1505,
              "hash": {
                "algorithm": "git-sha1",
                "value": "22be8bb79043d39840ca5e70d7a2dab80311602c"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 269,
              "hash": {
                "algorithm": "git-sha1",
                "value": "e116347d7ef42621c7a5957f82c015c38d939c1f"
              }
            },
            {
              "path": "text_encoder/merges.txt",
              "bytes": 1671839,
              "hash": {
                "algorithm": "git-sha1",
                "value": "20024bfe7c83998e9aeaf98a0cd6a2ce6306c2f0"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00002.safetensors",
              "bytes": 4967229296,
              "hash": {
                "algorithm": "sha256",
                "value": "30a01a0556622645a3cce87b655bbbbbc1f170c196099f1b666c93202c3339a9"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00002.safetensors",
              "bytes": 3908490048,
              "hash": {
                "algorithm": "sha256",
                "value": "046296a2a387efb43b0c997d5833c789604d168834f6e0d3064bf7bb13d002a6"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 64742,
              "hash": {
                "algorithm": "git-sha1",
                "value": "3b52de97496e2f4501dfa92a87642f60db3e22a1"
              }
            },
            {
              "path": "text_encoder/preprocessor_config.json",
              "bytes": 390,
              "hash": {
                "algorithm": "git-sha1",
                "value": "2ea84a437d448ff71b08df68fdd949d5cc4ebb64"
              }
            },
            {
              "path": "text_encoder/tokenizer.json",
              "bytes": 7032403,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c6cc1014128b19d1fc46b1d30a23e3b1d35db421"
              }
            },
            {
              "path": "text_encoder/tokenizer_config.json",
              "bytes": 10868,
              "hash": {
                "algorithm": "git-sha1",
                "value": "d3d3763207692c78780f4bf42d4dadf49a5c8012"
              }
            },
            {
              "path": "text_encoder/video_preprocessor_config.json",
              "bytes": 385,
              "hash": {
                "algorithm": "git-sha1",
                "value": "3ba673a5ad7d4d13f54155ecd38b2a94a6dac8fe"
              }
            },
            {
              "path": "text_encoder/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 436,
              "hash": {
                "algorithm": "git-sha1",
                "value": "84626bbb88a60c8904542727b500b6cdce2b918c"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00001-of-00002.safetensors",
              "bytes": 9907529352,
              "hash": {
                "algorithm": "sha256",
                "value": "4f01de41470090586d7a25aa4aec93987724eae45db45b68de2b3f566f438a8b"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00002-of-00002.safetensors",
              "bytes": 1189878064,
              "hash": {
                "algorithm": "sha256",
                "value": "6f6217ab2c7ce5ef177ec202f79d4c2ddab78111c4645030c8828ec615d5f02c"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors.index.json",
              "bytes": 37951,
              "hash": {
                "algorithm": "git-sha1",
                "value": "8f2daa0415e6bea35c8f7fb643058554050b3ed0"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 808,
              "hash": {
                "algorithm": "git-sha1",
                "value": "2410d0e0a4b381022ad7ab0ac3007c3c8a5d010c"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 336213556,
              "hash": {
                "algorithm": "sha256",
                "value": "d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5"
              }
            }
          ]
        },
        "license": "FLUX Kommunity License",
        "licenseKind": "restricted",
        "gated": true
      }
    ],
    "generationTiers": [
      {
        "id": "default",
        "label": {
          "zh": "默认",
          "en": "Default"
        },
        "description": {
          "zh": "16 步蒸馏文生图",
          "en": "16-step distilled text-to-image"
        },
        "default": true,
        "editions": [
          "distilled"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "distilled-cloud",
        "revision": 1,
        "editionId": "distilled",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "colab",
          "private-worker"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "loader": "flux3",
          "backends": [
            "cuda"
          ],
          "options": {
            "dtype": "bf16",
            "cpuOffload": true,
            "deviceMap": null,
            "lora": null,
            "variant": null,
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "modular_model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 16,
          "cfg": 0,
          "stepRange": {
            "min": 4,
            "max": 20,
            "step": 1,
            "fast": 8,
            "balanced": 16,
            "fine": 20
          },
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 20320946362,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto"
          ]
        },
        "digest": "82e76c1a06aacd1a646b465c07b1a0dfbfed24b6be01b7f35eb53d46e7196ae7"
      },
      {
        "id": "distilled-local-q4",
        "revision": 1,
        "editionId": "distilled",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux3",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": null,
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": null,
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": null,
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 16,
          "cfg": 0,
          "stepRange": {
            "min": 4,
            "max": 20,
            "step": 1,
            "fast": 8,
            "balanced": 16,
            "fine": 20
          },
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7600,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 6347516060,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto",
            "local-q4"
          ]
        },
        "digest": "af84339a9854ec116fd0f499a31276261aacc9d48a2a3c2720449ecfa121e660"
      },
      {
        "id": "distilled-local-q8",
        "revision": 1,
        "editionId": "distilled",
        "tierIds": [
          "default"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux3",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP32",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux3-klein",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 16,
          "cfg": 0,
          "stepRange": {
            "min": 4,
            "max": 20,
            "step": 1,
            "fast": 8,
            "balanced": 16,
            "fine": 20
          },
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate"
          ],
          "maxReferences": 0,
          "transparent": false,
          "adapters": []
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 10800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": 8985208988,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ],
          "sizeRange": {
            "min": 256,
            "max": 1280,
            "step": 16
          }
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "digest": "45aeac0add579ea47e869246128a1f976d19c3d1bd4bc48ed06c5f10b973293e"
      }
    ],
    "runtimePolicy": {
      "distilled-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Source manifest from HF API metadata, not a completed weight download or GPU acceptance. Exact files are verified at Worker load. Resource thresholds and quality remain unmeasured."
        }
      },
      "distilled-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned GGUF manifest for sd-cpp master-1173-95bb623; awaits local GPU acceptance and existing local model regression."
        }
      },
      "distilled-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Pinned Q8_0 GGUF manifest for sd-cpp master-1173-95bb623; awaits local GPU acceptance."
        }
      }
    }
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
          "salad"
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
    ],
    "pipeline": {
      "loader": "flux2",
      "dtype": "fp16",
      "base": "black-forest-labs/FLUX.2-klein-4B",
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 16,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "tokenizer/**",
        "transformer/**",
        "vae/**"
      ],
      "deviceMap": "balanced"
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "distilled",
        "source": {
          "repo": "black-forest-labs/FLUX.2-klein-4B",
          "revision": "e7b7dc27f91deacad38e78976d1f2b499d76a294",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 446,
              "hash": {
                "algorithm": "git-sha1",
                "value": "554a39bf1019138dd0b28809b745df8ef33657c8"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7e53605e2643440b310fa554f087641893883c5f"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1536,
              "hash": {
                "algorithm": "git-sha1",
                "value": "86f951d170cfd1fdc1c8a57a041e05c27b7b789b"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 214,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f5af93d0c7764fa38e3b1cd3aaba1b6307246d3b"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00002.safetensors",
              "bytes": 4967215360,
              "hash": {
                "algorithm": "sha256",
                "value": "8c0506e7f4936fa7e26183a4fd8da4e2bdbc5990ba64ae441f965d51228f36ea"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00002.safetensors",
              "bytes": 3077766632,
              "hash": {
                "algorithm": "sha256",
                "value": "82f2bd839378541b0557bfabaf37c7d3d637071fdcb73302dedd7cf61162ce07"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 32855,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b65d8063815c8679d85bb919337b36fae8de75cf"
              }
            },
            {
              "path": "tokenizer/added_tokens.json",
              "bytes": 707,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b54f9135e44c1e81047e8d05cb027af8bc039eed"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 4168,
              "hash": {
                "algorithm": "git-sha1",
                "value": "01be9b307daa2d425f7c168c9fb145a286e0afb4"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 1671853,
              "hash": {
                "algorithm": "git-sha1",
                "value": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 613,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ac23c0aaa2434523c494330aeb79c58395378103"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422654,
              "hash": {
                "algorithm": "sha256",
                "value": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 5404,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ddaf69808214a44fdd26d3785b66c1367c78277a"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 541,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f21592ae2bc9f43052e78785bde7414f219ae369"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors",
              "bytes": 7751109744,
              "hash": {
                "algorithm": "sha256",
                "value": "9f29f9edcfdae452a653ffb51a534ca4decd389952c225724ff3b94042612a6e"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 821,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c3f38eb4c188a96a462519159356bd0fcc28cd14"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 168120878,
              "hash": {
                "algorithm": "sha256",
                "value": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "base",
        "source": {
          "repo": "black-forest-labs/FLUX.2-klein-base-4B",
          "revision": "a3b4f4849157f664bdbc776fd7453c2783562f4d",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 422,
              "hash": {
                "algorithm": "git-sha1",
                "value": "8bd1147173cb71f16e20819cbb8b7955695f5a16"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7e53605e2643440b310fa554f087641893883c5f"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1536,
              "hash": {
                "algorithm": "git-sha1",
                "value": "86f951d170cfd1fdc1c8a57a041e05c27b7b789b"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 214,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f5af93d0c7764fa38e3b1cd3aaba1b6307246d3b"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00002.safetensors",
              "bytes": 4967215360,
              "hash": {
                "algorithm": "sha256",
                "value": "8c0506e7f4936fa7e26183a4fd8da4e2bdbc5990ba64ae441f965d51228f36ea"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00002.safetensors",
              "bytes": 3077766632,
              "hash": {
                "algorithm": "sha256",
                "value": "82f2bd839378541b0557bfabaf37c7d3d637071fdcb73302dedd7cf61162ce07"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 32855,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b65d8063815c8679d85bb919337b36fae8de75cf"
              }
            },
            {
              "path": "tokenizer/added_tokens.json",
              "bytes": 707,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b54f9135e44c1e81047e8d05cb027af8bc039eed"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 4168,
              "hash": {
                "algorithm": "git-sha1",
                "value": "01be9b307daa2d425f7c168c9fb145a286e0afb4"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 1671853,
              "hash": {
                "algorithm": "git-sha1",
                "value": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 613,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ac23c0aaa2434523c494330aeb79c58395378103"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422654,
              "hash": {
                "algorithm": "sha256",
                "value": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 5404,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ddaf69808214a44fdd26d3785b66c1367c78277a"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 531,
              "hash": {
                "algorithm": "git-sha1",
                "value": "bc01657cf4dab7af77161271db7bc2f2098fe804"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors",
              "bytes": 7751109744,
              "hash": {
                "algorithm": "sha256",
                "value": "e109674697ffa1a3983126e32512f5428a9442bd8df59f9c95566ee90a473bb6"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 821,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c3f38eb4c188a96a462519159356bd0fcc28cd14"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 168120878,
              "hash": {
                "algorithm": "sha256",
                "value": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "使用现有蒸馏版，便于快速试构图",
          "en": "Use the existing distilled edition for quick composition trials"
        },
        "default": true,
        "editions": [
          "distilled"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "使用 Base 权重与独立采样范围",
          "en": "Use Base weights with their own sampling range"
        },
        "default": false,
        "editions": [
          "base"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "distilled-cloud",
        "revision": 1,
        "editionId": "distilled",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "kaggle",
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "full",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "dtype": "fp16",
            "deviceMap": "balanced",
            "cpuOffload": false,
            "lora": null,
            "variant": null,
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "model_index.json",
                "scheduler",
                "tokenizer"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 2,
            "perCardVramMb": null,
            "sharding": true
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "full",
            "auto"
          ]
        },
        "digest": "43d5cffeae48e278e71a8a47f05bb63958eb8ae2fbbdb3e832e0c4e18bad46cd"
      },
      {
        "id": "base-cloud",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "kaggle",
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "quality",
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "dtype": "bf16",
            "deviceMap": "balanced",
            "cpuOffload": false,
            "lora": null,
            "variant": null,
            "accel": {}
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "model_index.json",
                "scheduler",
                "tokenizer"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 2,
            "perCardVramMb": null,
            "sharding": true
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality"
          ]
        },
        "presentation": {
          "id": "quality",
          "mode": "quality",
          "precisionTier": "full",
          "label": {
            "zh": "质量 Base (BF16)",
            "en": "Quality Base (BF16)"
          },
          "precision": "BF16",
          "tier": "usable",
          "runtime": "diffusers",
          "downloadGb": 16,
          "peakVramMb": null,
          "providers": [
            "kaggle",
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "flux2",
            "dtype": "bf16",
            "base": "black-forest-labs/FLUX.2-klein-base-4B",
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 16,
            "allowPatterns": [
              "model_index.json",
              "scheduler/**",
              "text_encoder/**",
              "tokenizer/**",
              "transformer/**",
              "vae/**"
            ],
            "deviceMap": "balanced"
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          },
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
          }
        },
        "digest": "a1480dbe52400a289521851784947faa5d064c01275cd3d0ad242f9c9f5d7cb3"
      },
      {
        "id": "distilled-local-q4",
        "revision": 2,
        "editionId": "distilled",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q4",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 5400,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "local-q4",
            "full",
            "auto"
          ]
        },
        "presentation": {
          "id": "local-q4",
          "mode": "fast",
          "precisionTier": "q4",
          "label": {
            "zh": "极速 GGUF Q4_0",
            "en": "Fast GGUF Q4_0"
          },
          "precision": "GGUF Q4_0",
          "tier": "fast",
          "runtime": "sd-cpp",
          "downloadGb": 4.77,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-4B",
            "dtype": "fp16",
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 4.77,
            "deviceMap": null
          },
          "steps": 4,
          "cfg": 1
        },
        "digest": "5452d741a4d3342aeae26a20345873590a3daa0996b7959d7133d5b266111b1a"
      },
      {
        "id": "distilled-local-q8",
        "revision": 2,
        "editionId": "distilled",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7400,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "presentation": {
          "id": "local-q8",
          "mode": "fast",
          "precisionTier": "q8",
          "label": {
            "zh": "极速 GGUF Q8_0",
            "en": "Fast GGUF Q8_0"
          },
          "precision": "GGUF Q8_0",
          "tier": "fast",
          "runtime": "sd-cpp",
          "downloadGb": 6.49,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-4B",
            "dtype": "fp16",
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 6.49,
            "deviceMap": null
          },
          "steps": 4,
          "cfg": 1
        },
        "digest": "c272da00515b7ba976d77a2d6041b388a01cf5ba4d688955b1f94e86186379fc"
      },
      {
        "id": "base-local-q4",
        "revision": 2,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q4",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q4",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 5400,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality-q4"
          ]
        },
        "presentation": {
          "id": "quality-q4",
          "mode": "quality",
          "precisionTier": "q4",
          "label": {
            "zh": "质量 Base GGUF Q4_0",
            "en": "Quality Base GGUF Q4_0"
          },
          "precision": "GGUF Q4_0",
          "tier": "usable",
          "runtime": "sd-cpp",
          "downloadGb": 4.77,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-base-4B",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 4.77,
            "deviceMap": null
          },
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
          }
        },
        "digest": "1c67f509d1b21236ce248acba8e770bc43b4e3059259a11b0c8fe9aeacc06296"
      },
      {
        "id": "base-local-q8",
        "revision": 2,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q8",
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-4b",
              "variantId": "quality-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7400,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "compatibility": {
          "aliases": [
            "quality-q8"
          ]
        },
        "presentation": {
          "id": "quality-q8",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "质量 Base GGUF Q8_0",
            "en": "Quality Base GGUF Q8_0"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "runtime": "sd-cpp",
          "downloadGb": 6.49,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-base-4B",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 6.49,
            "deviceMap": null
          },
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
          }
        },
        "digest": "6bacb7b4308f7af39ec56cb4de3cc20d9e69185e507490df9102672757089b9d"
      }
    ],
    "runtimePolicy": {
      "distilled-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "product",
          "evidence": [
            {
              "record": "docs/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md",
              "planDigest": "43d5cffeae48e278e71a8a47f05bb63958eb8ae2fbbdb3e832e0c4e18bad46cd",
              "runtimeVersion": "0.43.0",
              "deviceClass": "discrete:tesla t4",
              "backends": [
                "cuda"
              ],
              "operations": [
                "generate",
                "reference"
              ],
              "sizes": [
                1024
              ],
              "maxReferences": 1,
              "transparent": false,
              "adapters": [],
              "sampling": {
                "steps": {
                  "min": 4,
                  "max": 4
                },
                "cfg": {
                  "min": 1,
                  "max": 1
                }
              }
            }
          ],
          "note": "Exact pinned snapshot/hash verification, Host generation/reference/warm repeat and metadata passed. Historical evidence retained; automatic recommendation awaits scoped resource requirements.",
          "historicalEvidence": [
            {
              "record": "bench-results/9dim/flux2-klein-4b/",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Nine 1024-square distilled cloud samples on Kaggle dual T4; keep existing quality evidence.",
              "gaps": [
                "Exact source snapshot hashes not recovered",
                "New pinned Worker bridge not accepted",
                "Peak per-card/RAM requirements unknown"
              ]
            },
            {
              "record": "bench-results/gpu-live/2026-11-21T12-40-47/report.json",
              "identityMatch": "partial",
              "outcome": "positive",
              "scope": "Diffusers 0.43.0 dual T4 native single/double reference and 1280x720 output; preserves determinism/reference-effect observations.",
              "gaps": [
                "Exact source snapshot hashes not recovered",
                "Recorded 7928 MiB allocator metric is not per-card capacity",
                "Pinned preparation bridge requires targeted acceptance"
              ]
            }
          ]
        }
      },
      "base-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only; existing measurements are not plan-scoped GPU acceptance."
        }
      },
      "distilled-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only. Existing measurements are not plan-scoped GPU acceptance."
        }
      },
      "distilled-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 3,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only. Existing measurements are not plan-scoped GPU acceptance."
        }
      },
      "base-local-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 4,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only. Existing measurements are not plan-scoped GPU acceptance."
        }
      },
      "base-local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 5,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Compatibility registration only. Existing measurements are not plan-scoped GPU acceptance."
        }
      }
    }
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
          "salad"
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
          "salad"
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
          "salad"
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
          "salad"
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
    ],
    "pipeline": {
      "loader": "flux2",
      "base": "black-forest-labs/FLUX.2-klein-9B",
      "dtype": "bf16",
      "cpuOffload": true,
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 34.7,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "tokenizer/**",
        "transformer/**",
        "vae/**"
      ],
      "deviceMap": "balanced"
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "distilled",
        "source": {
          "repo": "black-forest-labs/FLUX.2-klein-9B",
          "revision": "1498bcb8aaebb230bae82c34b02ecc4087beebac",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 446,
              "hash": {
                "algorithm": "git-sha1",
                "value": "554a39bf1019138dd0b28809b745df8ef33657c8"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7e53605e2643440b310fa554f087641893883c5f"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1538,
              "hash": {
                "algorithm": "git-sha1",
                "value": "dd0d909c489845c5042d866f0d9f258784a90304"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 214,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f5af93d0c7764fa38e3b1cd3aaba1b6307246d3b"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00004.safetensors",
              "bytes": 4902257696,
              "hash": {
                "algorithm": "sha256",
                "value": "c0dc64934ae0f730ddc80d99af44968d01a89e8454df07d762096ea1356446bc"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00004.safetensors",
              "bytes": 4915960368,
              "hash": {
                "algorithm": "sha256",
                "value": "d58533b468c31caa0222540a8aefddea1d74dc6e1fee928da8556d3d85729d6e"
              }
            },
            {
              "path": "text_encoder/model-00003-of-00004.safetensors",
              "bytes": 4983068496,
              "hash": {
                "algorithm": "sha256",
                "value": "74927fec432e050365bf757bb30348f560a44394efac89f492680b7c910b64fd"
              }
            },
            {
              "path": "text_encoder/model-00004-of-00004.safetensors",
              "bytes": 1580230264,
              "hash": {
                "algorithm": "sha256",
                "value": "cb73f466fade5716702bda38d4e3b321c9358c39889e46fb9d613fb038bfcb2f"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 32914,
              "hash": {
                "algorithm": "git-sha1",
                "value": "991332e2a7dada9479948259f715fe1f6c69db54"
              }
            },
            {
              "path": "tokenizer/added_tokens.json",
              "bytes": 707,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b54f9135e44c1e81047e8d05cb027af8bc039eed"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 4168,
              "hash": {
                "algorithm": "git-sha1",
                "value": "01be9b307daa2d425f7c168c9fb145a286e0afb4"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 1671853,
              "hash": {
                "algorithm": "git-sha1",
                "value": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 613,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ac23c0aaa2434523c494330aeb79c58395378103"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422654,
              "hash": {
                "algorithm": "sha256",
                "value": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 5404,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ddaf69808214a44fdd26d3785b66c1367c78277a"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 542,
              "hash": {
                "algorithm": "git-sha1",
                "value": "028532655afc211b01866fc5059b61a53af736be"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 821,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c3f38eb4c188a96a462519159356bd0fcc28cd14"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 168120878,
              "hash": {
                "algorithm": "sha256",
                "value": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
              }
            }
          ]
        },
        "license": "FLUX Non-Commercial License",
        "licenseKind": "restricted",
        "gated": true
      },
      {
        "id": "base",
        "source": {
          "repo": "black-forest-labs/FLUX.2-klein-base-9B",
          "revision": "8e4154e4c94c6eb08644d0761d404e1c28d325c2",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 422,
              "hash": {
                "algorithm": "git-sha1",
                "value": "8bd1147173cb71f16e20819cbb8b7955695f5a16"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 486,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7e53605e2643440b310fa554f087641893883c5f"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 1538,
              "hash": {
                "algorithm": "git-sha1",
                "value": "dd0d909c489845c5042d866f0d9f258784a90304"
              }
            },
            {
              "path": "text_encoder/generation_config.json",
              "bytes": 214,
              "hash": {
                "algorithm": "git-sha1",
                "value": "f5af93d0c7764fa38e3b1cd3aaba1b6307246d3b"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00004.safetensors",
              "bytes": 4902257696,
              "hash": {
                "algorithm": "sha256",
                "value": "c0dc64934ae0f730ddc80d99af44968d01a89e8454df07d762096ea1356446bc"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00004.safetensors",
              "bytes": 4915960368,
              "hash": {
                "algorithm": "sha256",
                "value": "d58533b468c31caa0222540a8aefddea1d74dc6e1fee928da8556d3d85729d6e"
              }
            },
            {
              "path": "text_encoder/model-00003-of-00004.safetensors",
              "bytes": 4983068496,
              "hash": {
                "algorithm": "sha256",
                "value": "74927fec432e050365bf757bb30348f560a44394efac89f492680b7c910b64fd"
              }
            },
            {
              "path": "text_encoder/model-00004-of-00004.safetensors",
              "bytes": 1580230264,
              "hash": {
                "algorithm": "sha256",
                "value": "cb73f466fade5716702bda38d4e3b321c9358c39889e46fb9d613fb038bfcb2f"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 32914,
              "hash": {
                "algorithm": "git-sha1",
                "value": "991332e2a7dada9479948259f715fe1f6c69db54"
              }
            },
            {
              "path": "tokenizer/added_tokens.json",
              "bytes": 707,
              "hash": {
                "algorithm": "git-sha1",
                "value": "b54f9135e44c1e81047e8d05cb027af8bc039eed"
              }
            },
            {
              "path": "tokenizer/chat_template.jinja",
              "bytes": 4168,
              "hash": {
                "algorithm": "git-sha1",
                "value": "01be9b307daa2d425f7c168c9fb145a286e0afb4"
              }
            },
            {
              "path": "tokenizer/merges.txt",
              "bytes": 1671853,
              "hash": {
                "algorithm": "git-sha1",
                "value": "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 613,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ac23c0aaa2434523c494330aeb79c58395378103"
              }
            },
            {
              "path": "tokenizer/tokenizer.json",
              "bytes": 11422654,
              "hash": {
                "algorithm": "sha256",
                "value": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 5404,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ddaf69808214a44fdd26d3785b66c1367c78277a"
              }
            },
            {
              "path": "tokenizer/vocab.json",
              "bytes": 2776833,
              "hash": {
                "algorithm": "git-sha1",
                "value": "4783fe10ac3adce15ac8f358ef5462739852c569"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 532,
              "hash": {
                "algorithm": "git-sha1",
                "value": "18be32de66f7a23e012bea711592a1388e6451da"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00001-of-00002.safetensors",
              "bytes": 9801069272,
              "hash": {
                "algorithm": "sha256",
                "value": "1f63382abfccc0a8cbd034555010ebe9f94c5a33ffcc55ac08900ef2893e57b8"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model-00002-of-00002.safetensors",
              "bytes": 8356121608,
              "hash": {
                "algorithm": "sha256",
                "value": "d891d8c65a14816e84148cb81d9455acd666f66ef703df497659ff0b1c1516ca"
              }
            },
            {
              "path": "transformer/diffusion_pytorch_model.safetensors.index.json",
              "bytes": 24875,
              "hash": {
                "algorithm": "git-sha1",
                "value": "53b7e151560e69b6b242208b98da4eb25b0111c6"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 821,
              "hash": {
                "algorithm": "git-sha1",
                "value": "c3f38eb4c188a96a462519159356bd0fcc28cd14"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 168120878,
              "hash": {
                "algorithm": "sha256",
                "value": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
              }
            }
          ]
        },
        "license": "FLUX Non-Commercial License",
        "licenseKind": "restricted",
        "gated": true
      },
      {
        "id": "distilled-gguf",
        "source": {
          "repo": "unsloth/FLUX.2-klein-9B-GGUF",
          "revision": "6db9b2d0479c98795589c94c9beef5cc818c6966",
          "files": [
            {
              "path": "flux-2-klein-9b-Q4_K_M.gguf",
              "bytes": 5673900320,
              "hash": {
                "algorithm": "sha256",
                "value": "23cadc53168a1b9c607a79d2b8cf942deeb0b48dcdb6024bf757360c7a746c19"
              }
            },
            {
              "path": "flux-2-klein-9b-Q6_K.gguf",
              "bytes": 7865162016,
              "hash": {
                "algorithm": "sha256",
                "value": "6405d601eb37c4625d023ea11bdc93fba06842a1e78f66119e7b5983a0eb9545"
              }
            },
            {
              "path": "flux-2-klein-9b-Q8_0.gguf",
              "bytes": 10245691680,
              "hash": {
                "algorithm": "sha256",
                "value": "68957129335ce59ddadcb771f9c375f0ceb587b9c03a104e427fe303d3aab4c6"
              }
            }
          ]
        },
        "license": "FLUX Non-Commercial License",
        "licenseKind": "restricted",
        "gated": true
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "蒸馏版 4 步与本机量化权重",
          "en": "Distilled 4-step and local quantized weights"
        },
        "default": true,
        "editions": [
          "distilled",
          "distilled-gguf"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "Base 原版权重与独立采样范围",
          "en": "Base weights with their own sampling range"
        },
        "default": false,
        "editions": [
          "base"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "quality-cloud",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "quality",
        "compatibility": {
          "aliases": [
            "quality"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "loader": "flux2",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "deviceMap": "balanced"
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "transformer"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "BF16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "quality",
          "mode": "quality",
          "precisionTier": "full",
          "label": {
            "zh": "质量 Base (BF16)",
            "en": "Quality Base (BF16)"
          },
          "precision": "BF16",
          "tier": "usable",
          "steps": 32,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfg": 4,
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "runtime": "diffusers",
          "downloadGb": 34.7,
          "peakVramMb": null,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-base-9B",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 34.7,
            "allowPatterns": [
              "model_index.json",
              "scheduler/**",
              "text_encoder/**",
              "tokenizer/**",
              "transformer/**",
              "vae/**"
            ],
            "deviceMap": "balanced"
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "1fa5ffb1d016609db59993bb17c5315f264ef1ed09e708c26b589d1b2ecbf3fe"
      },
      {
        "id": "quality-q4-local",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q4",
        "compatibility": {
          "aliases": [
            "quality-q4"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q4",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 10800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "quality-q4",
          "mode": "quality",
          "precisionTier": "q4",
          "label": {
            "zh": "质量 Base (Q4_K_M)",
            "en": "Quality Base (Q4_K_M)"
          },
          "precision": "GGUF Q4_K_M",
          "tier": "usable",
          "steps": 32,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfg": 4,
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "runtime": "sd-cpp",
          "downloadGb": 10.5,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "unsloth/FLUX.2-klein-base-9B-GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q4_K_M",
            "downloadGb": 10.5,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "3c8881d6967c44b2bd8e94bee0c9ac5fb0ed87a36f30732e59b1c25a3e29494c"
      },
      {
        "id": "quality-q8-local",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q8",
        "compatibility": {
          "aliases": [
            "quality-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "quality-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 32,
          "cfg": 4,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 14900,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "quality-q8",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "质量 Base (Q8_0)",
            "en": "Quality Base (Q8_0)"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "steps": 32,
          "stepRange": {
            "min": 20,
            "max": 50,
            "step": 1,
            "fast": 25,
            "balanced": 32,
            "fine": 50
          },
          "cfg": 4,
          "cfgRange": {
            "min": 3,
            "max": 5
          },
          "runtime": "sd-cpp",
          "downloadGb": 14.3,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "unsloth/FLUX.2-klein-base-9B-GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q8_0",
            "downloadGb": 14.3,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "652f7bef105fa2ee323f156940da5eb6ee2703de79cec5348c38380507e6f9d0"
      },
      {
        "id": "q4-k-m-cloud",
        "revision": 1,
        "editionId": "distilled-gguf",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "q4-k-m",
        "compatibility": {
          "aliases": [
            "q4-k-m"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "loader": "flux2",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q4_K_M.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled-gguf",
              "paths": [
                "flux-2-klein-9b-Q4_K_M.gguf"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 12800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "q4-k-m",
          "label": {
            "zh": "轻量 Q4_K_M",
            "en": "Compact Q4_K_M"
          },
          "precision": "GGUF Q4_K_M",
          "runtime": "diffusers",
          "downloadGb": 21.8,
          "peakVramMb": 12800,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-9B",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 21.8,
            "downloads": [
              {
                "repo": "black-forest-labs/FLUX.2-klein-9B",
                "allowPatterns": [
                  "model_index.json",
                  "scheduler/**",
                  "text_encoder/**",
                  "tokenizer/**",
                  "vae/**",
                  "transformer/config.json"
                ]
              },
              {
                "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                "revision": "6db9b2d0479c",
                "files": [
                  "flux-2-klein-9b-Q4_K_M.gguf"
                ]
              }
            ],
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q4_K_M.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "digest": "a8c8b647b097c60cc78309e241557b9fa08b7392b71f8ad45d3fa644fda7fd14"
      },
      {
        "id": "q6-k-cloud",
        "revision": 1,
        "editionId": "distilled-gguf",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "q6-k",
        "compatibility": {
          "aliases": [
            "q6-k"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "loader": "flux2",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q6_K.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q6_K",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled-gguf",
              "paths": [
                "flux-2-klein-9b-Q6_K.gguf"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 14800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "q6-k",
          "label": {
            "zh": "均衡 Q6_K",
            "en": "Balanced Q6_K"
          },
          "precision": "GGUF Q6_K",
          "runtime": "diffusers",
          "downloadGb": 24,
          "peakVramMb": 14800,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-9B",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 24,
            "downloads": [
              {
                "repo": "black-forest-labs/FLUX.2-klein-9B",
                "allowPatterns": [
                  "model_index.json",
                  "scheduler/**",
                  "text_encoder/**",
                  "tokenizer/**",
                  "vae/**",
                  "transformer/config.json"
                ]
              },
              {
                "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                "revision": "6db9b2d0479c",
                "files": [
                  "flux-2-klein-9b-Q6_K.gguf"
                ]
              }
            ],
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q6_K.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "digest": "755ba01da7a457b90186eb8f159907018538b4e734ae2165711d1bda45ec4701"
      },
      {
        "id": "q8-0-cloud",
        "revision": 1,
        "editionId": "distilled-gguf",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "colab",
          "private-worker",
          "salad"
        ],
        "legacyVariantId": "q8-0",
        "compatibility": {
          "aliases": [
            "q8-0"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "loader": "flux2",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q8_0.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled-gguf",
              "paths": [
                "flux-2-klein-9b-Q8_0.gguf"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "distilled",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 16800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "q8-0",
          "label": {
            "zh": "高清 Q8_0",
            "en": "High Q8_0"
          },
          "precision": "GGUF Q8_0",
          "runtime": "diffusers",
          "downloadGb": 26.4,
          "peakVramMb": 16800,
          "providers": [
            "colab",
            "private-worker",
            "salad"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-9B",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 26.4,
            "downloads": [
              {
                "repo": "black-forest-labs/FLUX.2-klein-9B",
                "allowPatterns": [
                  "model_index.json",
                  "scheduler/**",
                  "text_encoder/**",
                  "tokenizer/**",
                  "vae/**",
                  "transformer/config.json"
                ]
              },
              {
                "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                "revision": "6db9b2d0479c",
                "files": [
                  "flux-2-klein-9b-Q8_0.gguf"
                ]
              }
            ],
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "unsloth/FLUX.2-klein-9B-GGUF",
                  "file": "flux-2-klein-9b-Q8_0.gguf",
                  "modelClass": "Flux2Transformer2DModel",
                  "configRepo": "black-forest-labs/FLUX.2-klein-9B",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "digest": "80e44158d360decd55212c7a7e133f05fa33174d3637abcf07bceb9f3aeee77e"
      },
      {
        "id": "local-q8",
        "revision": 1,
        "editionId": "distilled",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "flux2",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "flux2-klein-9b",
              "variantId": "local-q8",
              "key": "llmPath"
            }
          }
        ],
        "sampling": {
          "steps": 4,
          "cfg": 1,
          "stepRange": null,
          "cfgRange": null,
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "flux2"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "reference"
          ],
          "maxReferences": 2,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 15100,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024
          ]
        },
        "presentation": {
          "id": "local-q8",
          "label": {
            "zh": "Q8_0",
            "en": "Q8_0"
          },
          "precision": "GGUF Q8_0",
          "precisionTier": "q8",
          "runtime": "sd-cpp",
          "downloadGb": 14.54,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "flux2",
            "base": "black-forest-labs/FLUX.2-klein-9B",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 14.54,
            "allowPatterns": [
              "model_index.json",
              "scheduler/**",
              "text_encoder/**",
              "tokenizer/**",
              "transformer/**",
              "vae/**"
            ],
            "deviceMap": "balanced"
          }
        },
        "digest": "43f1852babb6786289c6c8b0ea055f1cc21c577556e16e60ccf497aae7446d77"
      }
    ],
    "runtimePolicy": {
      "quality-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the retired top-level variants projection; presentation now lives beside the owning runtime plan."
        }
      },
      "quality-q4-local": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "quality-q8-local": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "q4-k-m-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 3,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "q6-k-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 4,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "q8-0-cloud": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 5,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 6,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      }
    }
  },
  {
    "id": "chroma1-hd",
    "label": "Chroma1-HD",
    "family": "Chroma",
    "short": "Chroma1-HD",
    "description": {
      "zh": "8.9B 去蒸馏原生无审查 DiT：支持 Flash 10 步极速档与原版 30 步质量档（云端 Q6_K / 本机 Q4 & Q8）",
      "en": "8.9B de-distilled uncensored DiT with 10-step Flash fast tier & 30-step full quality tier (cloud Q6_K / local Q4 & Q8)"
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
    "steps": 10,
    "stepRange": {
      "min": 8,
      "max": 45,
      "step": 1,
      "fast": 8,
      "balanced": 10,
      "fine": 14
    },
    "stepsRange": {
      "min": 8,
      "max": 45
    },
    "cfg": 1.5,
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
    "promptGuide": "Chroma1-HD（8.9B Apache-2.0 原生无审查 DiT，T5-XXL 编码器）：支持详细自然语言段落描写人物外貌、体态、服装与肌肤细节、光线和镜头；极速 Flash 档 8~12 步（CFG 1~2），质量原版 30 步（CFG 3.5~5.0）；完整消费负向词，避免在正向词写 no xxx。",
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
        "steps": 10,
        "cfg": 1.5,
        "cfgRange": {
          "min": 1,
          "max": 3
        },
        "stepRange": {
          "min": 8,
          "max": 16,
          "step": 1,
          "fast": 8,
          "balanced": 10,
          "fine": 14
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
    ],
    "pipeline": {
      "loader": "chroma",
      "base": "lodestones/Chroma1-HD",
      "dtype": "bf16",
      "cpuOffload": true,
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 16.5,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "tokenizer/**",
        "vae/**",
        "transformer/config.json"
      ],
      "quantization": {
        "scheme": "gguf",
        "computeDtype": "bf16",
        "components": {
          "transformer": {
            "repo": "silveroxides/Chroma1-Flash-GGUF",
            "file": "Chroma1-HD-Flash-Q6_K.gguf",
            "modelClass": "ChromaTransformer2DModel",
            "configRepo": "lodestones/Chroma1-HD",
            "configSubfolder": "transformer"
          }
        }
      },
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "flash",
        "source": {
          "repo": "silveroxides/Chroma1-Flash-GGUF",
          "revision": "b0a50e822dbd7ade978a76808a395cfb60c8f66f",
          "files": [
            {
              "path": "Chroma1-HD-Flash-Q4_K_M.gguf",
              "bytes": 5566533792,
              "hash": {
                "algorithm": "sha256",
                "value": "59b7ecbc09e8ebe6b260b01da93c9edf465289ef8650e510a637b58a144eaa49"
              }
            },
            {
              "path": "z-image-ae.safetensors",
              "bytes": 167666902,
              "hash": {
                "algorithm": "sha256",
                "value": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
              }
            },
            {
              "path": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
              "bytes": 2896123072,
              "hash": {
                "algorithm": "sha256",
                "value": "6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4"
              }
            },
            {
              "path": "Chroma1-HD-Flash-Q8_0.gguf",
              "bytes": 9735409824,
              "hash": {
                "algorithm": "sha256",
                "value": "8dd6330a785a342a92ffc827979e883dc9504ed262d2cf65c678c0ef1b7f7063"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "base",
        "source": {
          "repo": "lodestones/Chroma1-HD",
          "revision": "0e0c60ece1e82b17cb7f77342d765ba5024c40c0",
          "files": [
            {
              "path": "model_index.json",
              "bytes": 494,
              "hash": {
                "algorithm": "git-sha1",
                "value": "3766e2b9c9921bc3dbee32dd137f29ddb0cbaa85"
              }
            },
            {
              "path": "scheduler/scheduler_config.json",
              "bytes": 482,
              "hash": {
                "algorithm": "git-sha1",
                "value": "1876155ecfc2ff4f1d03d9d51136dae67e294904"
              }
            },
            {
              "path": "text_encoder/config.json",
              "bytes": 741,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7b49ed844ac688510aeda1d22e4975f4477c4f36"
              }
            },
            {
              "path": "text_encoder/model-00001-of-00002.safetensors",
              "bytes": 4994582224,
              "hash": {
                "algorithm": "sha256",
                "value": "ec87bffd1923e8b2774a6d240c922a41f6143081d52cf83b8fe39e9d838c893e"
              }
            },
            {
              "path": "text_encoder/model-00002-of-00002.safetensors",
              "bytes": 4530066360,
              "hash": {
                "algorithm": "sha256",
                "value": "a5640855b301fcdbceddfa90ae8066cd9414aff020552a201a255ecf2059da00"
              }
            },
            {
              "path": "text_encoder/model.safetensors.index.json",
              "bytes": 19921,
              "hash": {
                "algorithm": "git-sha1",
                "value": "2ec5af72751ce5482cdc10d7c2ea353f791c8bb7"
              }
            },
            {
              "path": "tokenizer/added_tokens.json",
              "bytes": 2593,
              "hash": {
                "algorithm": "git-sha1",
                "value": "3f5132007c4fcf42b75b65c8b6aa49c7098bcdf4"
              }
            },
            {
              "path": "tokenizer/special_tokens_map.json",
              "bytes": 2543,
              "hash": {
                "algorithm": "git-sha1",
                "value": "17ade346a1042cbe0c1436f5bedcbd85c099d582"
              }
            },
            {
              "path": "tokenizer/spiece.model",
              "bytes": 791656,
              "hash": {
                "algorithm": "sha256",
                "value": "d60acb128cf7b7f2536e8f38a5b18a05535c9e14c7a355904270e15b0945ea86"
              }
            },
            {
              "path": "tokenizer/tokenizer_config.json",
              "bytes": 20847,
              "hash": {
                "algorithm": "git-sha1",
                "value": "ab25e5b781898f1326d306c8313c0f7562280db4"
              }
            },
            {
              "path": "transformer/config.json",
              "bytes": 490,
              "hash": {
                "algorithm": "git-sha1",
                "value": "7f1a47d431e695bd9096c3cf41ae86addcb21ae3"
              }
            },
            {
              "path": "vae/config.json",
              "bytes": 819,
              "hash": {
                "algorithm": "git-sha1",
                "value": "61d8c2c328b253952fc10cf77afd955fdde2675f"
              }
            },
            {
              "path": "vae/diffusion_pytorch_model.safetensors",
              "bytes": 167666902,
              "hash": {
                "algorithm": "sha256",
                "value": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "base-gguf",
        "source": {
          "repo": "silveroxides/Chroma1-HD-GGUF",
          "revision": "d3b77bf4eb5b84c0b50e9a1e83f6e8074ed85f82",
          "files": [
            {
              "path": "Chroma1-HD-Q6_K.gguf",
              "bytes": 7650971808,
              "hash": {
                "algorithm": "sha256",
                "value": "53d3619d77acfa8ee78c700cca1eb45a6c856e6d9563301140a3a04957657379"
              }
            }
          ]
        },
        "license": "Apache-2.0",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "Flash 极速档",
          "en": "Flash fast tier"
        },
        "default": true,
        "editions": [
          "flash"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "原版质量档",
          "en": "Full quality tier"
        },
        "default": false,
        "editions": [
          "base",
          "base-gguf"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "quality-cloud-q6",
        "revision": 1,
        "editionId": "base-gguf",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "salad",
          "private-worker"
        ],
        "legacyVariantId": "quality-cloud-q6",
        "compatibility": {
          "aliases": [
            "quality-cloud-q6"
          ]
        },
        "runtime": {
          "engine": "diffusers",
          "version": "0.43.0",
          "backends": [
            "cuda"
          ],
          "loader": "chroma",
          "options": {
            "loader": "chroma",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "silveroxides/Chroma1-HD-GGUF",
                  "file": "Chroma1-HD-Q6_K.gguf",
                  "modelClass": "ChromaTransformer2DModel",
                  "configRepo": "lodestones/Chroma1-HD",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q6_K",
            "asset": {
              "kind": "edition-files",
              "editionId": "base-gguf",
              "paths": [
                "Chroma1-HD-Q6_K.gguf"
              ]
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "text_encoder"
              ]
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "vae"
              ]
            }
          },
          {
            "role": "config",
            "precision": "none",
            "asset": {
              "kind": "edition-files",
              "editionId": "base",
              "paths": [
                "model_index.json"
              ]
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3.5,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "scheduler": null
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": null,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "unknown",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-cloud-q6",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "云端原版 (Q6_K · 30步)",
            "en": "Cloud Full (Q6_K · 30 steps)"
          },
          "precision": "GGUF Q6_K",
          "tier": "usable",
          "steps": 30,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfg": 3.5,
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "runtime": "diffusers",
          "downloadGb": 16.5,
          "peakVramMb": null,
          "providers": [
            "salad",
            "private-worker"
          ],
          "pipeline": {
            "loader": "chroma",
            "base": "lodestones/Chroma1-HD",
            "dtype": "bf16",
            "cpuOffload": true,
            "lora": null,
            "scheduler": null,
            "variant": null,
            "downloadGb": 16.5,
            "allowPatterns": [
              "model_index.json",
              "scheduler/**",
              "text_encoder/**",
              "tokenizer/**",
              "vae/**",
              "transformer/config.json"
            ],
            "quantization": {
              "scheme": "gguf",
              "computeDtype": "bf16",
              "components": {
                "transformer": {
                  "repo": "silveroxides/Chroma1-HD-GGUF",
                  "file": "Chroma1-HD-Q6_K.gguf",
                  "modelClass": "ChromaTransformer2DModel",
                  "configRepo": "lodestones/Chroma1-HD",
                  "configSubfolder": "transformer"
                }
              }
            },
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": 16.5
          }
        },
        "digest": "d52521b240e4ebafdb4718750a1ff459d8121f870ddabe99a880f2e48aa31884"
      },
      {
        "id": "local-q8",
        "revision": 1,
        "editionId": "flash",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "chroma",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "local-q8",
              "key": "t5xxlPath"
            }
          }
        ],
        "sampling": {
          "steps": 10,
          "cfg": 1.5,
          "stepRange": {
            "min": 8,
            "max": 16,
            "step": 1,
            "fast": 8,
            "balanced": 10,
            "fine": 14
          },
          "cfgRange": {
            "min": 1,
            "max": 3
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 13800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "local-q8",
          "mode": "fast",
          "precisionTier": "q8",
          "label": {
            "zh": "极速 Flash (Q8_0)",
            "en": "Fast Flash (Q8_0)"
          },
          "precision": "GGUF Q8_0",
          "tier": "fast",
          "steps": 10,
          "stepRange": {
            "min": 8,
            "max": 16,
            "step": 1,
            "fast": 8,
            "balanced": 10,
            "fine": 14
          },
          "cfg": 1.5,
          "cfgRange": {
            "min": 1,
            "max": 3
          },
          "runtime": "sd-cpp",
          "downloadGb": 12.8,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "chroma",
            "base": "silveroxides/Chroma1-Flash-GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q8_0",
            "downloadGb": 12.8,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "d7c9873caa72a0c83ec25af028b99ad7d2dd2a2df8aca093a8c704c503cf22a8"
      },
      {
        "id": "quality-q4",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q4",
        "compatibility": {
          "aliases": [
            "quality-q4"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "chroma",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q4",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q4",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q4",
              "key": "t5xxlPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3.5,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 9600,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-q4",
          "mode": "quality",
          "precisionTier": "q4",
          "label": {
            "zh": "质量原版 (Q4_K_M)",
            "en": "Quality Full (Q4_K_M)"
          },
          "precision": "GGUF Q4_K_M",
          "tier": "usable",
          "steps": 30,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfg": 3.5,
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "runtime": "sd-cpp",
          "downloadGb": 8.63,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "chroma",
            "base": "silveroxides/Chroma1-HD-GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q4_K_M",
            "downloadGb": 8.63,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "fa549ea0b0f0894bfd7db12ca987360edc54c2440d1c3a95db858112952fcda4"
      },
      {
        "id": "quality-q8",
        "revision": 1,
        "editionId": "base",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-q8",
        "compatibility": {
          "aliases": [
            "quality-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "chroma",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "Q4_K_M",
            "asset": {
              "kind": "local-file",
              "presetId": "chroma1-hd",
              "variantId": "quality-q8",
              "key": "t5xxlPath"
            }
          }
        ],
        "sampling": {
          "steps": 30,
          "cfg": 3.5,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "scheduler": {
            "sampleMethod": "euler",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 13800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-q8",
          "mode": "quality",
          "precisionTier": "q8",
          "label": {
            "zh": "质量原版 (Q8_0)",
            "en": "Quality Full (Q8_0)"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "steps": 30,
          "stepRange": {
            "min": 20,
            "max": 45,
            "step": 1,
            "fast": 24,
            "balanced": 30,
            "fine": 40
          },
          "cfg": 3.5,
          "cfgRange": {
            "min": 2,
            "max": 7
          },
          "runtime": "sd-cpp",
          "downloadGb": 12.8,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "chroma",
            "base": "silveroxides/Chroma1-HD-GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q8_0",
            "downloadGb": 12.8,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "992bf83f406beb687da129ac05317ec3a6b8520f6974350c86d8ebbaa5225753"
      }
    ],
    "runtimePolicy": {
      "quality-cloud-q6": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the retired top-level variants projection; presentation now lives beside the owning runtime plan."
        }
      },
      "local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "quality-q4": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 2,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      },
      "quality-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 3,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      }
    }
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
    ],
    "pipeline": {
      "loader": "anima",
      "base": "circlestone-labs/Anima",
      "weight": "split_files/diffusion_models/anima-turbo-v1.1.safetensors",
      "textEncoder": {
        "repo": "circlestone-labs/Anima",
        "weight": "split_files/text_encoders/qwen_3_06b_base.safetensors"
      },
      "vae": {
        "repo": "Qwen/Qwen-Image",
        "subfolder": "vae"
      },
      "tokenizers": {
        "repo": "hugging-apps/anima-light-lavender-demo",
        "repoType": "space"
      },
      "dtype": "auto",
      "shift": 3,
      "downloadGb": 5.25,
      "allowPatterns": null,
      "deviceMap": null,
      "variant": null,
      "lora": null,
      "scheduler": null
    }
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
    "supportsHiresFix": false,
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
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    },
    "inpaintOnly": false,
    "supportsNegative": true,
    "providers": [
      "salad",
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
    ],
    "pipeline": {
      "loader": "sdxl",
      "base": "votepurchase/waiNSFWIllustrious_v140",
      "dtype": "bf16",
      "lora": null,
      "scheduler": {
        "type": "euler-a"
      },
      "variant": null,
      "downloadGb": 6.9,
      "allowPatterns": [
        "model_index.json",
        "scheduler/**",
        "text_encoder/**",
        "text_encoder_2/**",
        "tokenizer/**",
        "tokenizer_2/**",
        "unet/**",
        "vae/**"
      ],
      "deviceMap": null
    },
    "runtimePlanSchemaVersion": 1,
    "editions": [
      {
        "id": "illustrious-gguf",
        "source": {
          "repo": "Coercer/waiNSFWIllustrious_v140_GGUF",
          "revision": "ba8ff42c35042ee5ab719d7390ad442b60e03e9b",
          "files": [
            {
              "path": "waiNSFWIllustrious_v140_Q8_0.gguf",
              "bytes": 2736430048,
              "hash": {
                "algorithm": "sha256",
                "value": "9b71b471de72193fec8e2ba937859031c58452fb9a1dc7e3a3d72254396aa9b7"
              }
            },
            {
              "path": "waiNSFWIllustrious_v140_clip_l.safetensors",
              "bytes": 123676324,
              "hash": {
                "algorithm": "sha256",
                "value": "f7e1ab01e62d61c16b5a4d405e2ac211e754090c172182cec66dd947d2851c76"
              }
            },
            {
              "path": "waiNSFWIllustrious_v140_clip_g.safetensors",
              "bytes": 694726188,
              "hash": {
                "algorithm": "sha256",
                "value": "590704fc0c33c05184339cc6515b663a4a6286ac204e74b71ae068253dc5e9eb"
              }
            },
            {
              "path": "sdxl-vae-fp16-fix.safetensors",
              "bytes": 334641162,
              "hash": {
                "algorithm": "sha256",
                "value": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
              }
            }
          ]
        },
        "license": "Fair AI Public License 1.0-SD",
        "licenseKind": "open",
        "gated": false
      },
      {
        "id": "illustrious-fp16",
        "source": {
          "repo": "Ine007/waiNSFWIllustrious_v140",
          "revision": "597b3a43f33194abf0df44db060c7371c5da00a7",
          "files": [
            {
              "path": "waiNSFWIllustrious_v140.safetensors",
              "bytes": 6938040682,
              "hash": {
                "algorithm": "sha256",
                "value": "bdb59bac77d94ae7a55ff893170f9554c3f349e48a1b73c0c17c0b7c6f4d41a2"
              }
            },
            {
              "path": "sdxl-vae-fp16-fix.safetensors",
              "bytes": 334641162,
              "hash": {
                "algorithm": "sha256",
                "value": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
              }
            }
          ]
        },
        "license": "Fair AI Public License 1.0-SD",
        "licenseKind": "open",
        "gated": false
      }
    ],
    "generationTiers": [
      {
        "id": "fast",
        "label": {
          "zh": "极速",
          "en": "Fast"
        },
        "description": {
          "zh": "Q8 极速档",
          "en": "Q8 fast tier"
        },
        "default": true,
        "editions": [
          "illustrious-gguf"
        ]
      },
      {
        "id": "quality",
        "label": {
          "zh": "质量",
          "en": "Quality"
        },
        "description": {
          "zh": "FP16 原版质量档",
          "en": "FP16 full quality tier"
        },
        "default": false,
        "editions": [
          "illustrious-fp16"
        ]
      }
    ],
    "runtimePlans": [
      {
        "id": "local-q8",
        "revision": 1,
        "editionId": "illustrious-gguf",
        "tierIds": [
          "fast"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "local-q8",
        "compatibility": {
          "aliases": [
            "local-q8"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": true
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "Q8_0",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "local-q8",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "local-q8",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "local-q8",
              "key": "clipLPath"
            }
          }
        ],
        "sampling": {
          "steps": 26,
          "cfg": 6,
          "stepRange": {
            "min": 6,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 26,
            "fine": 34
          },
          "cfgRange": {
            "min": 1,
            "max": 9
          },
          "scheduler": {
            "sampleMethod": "euler_a",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 4800,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "local-q8",
          "mode": "fast",
          "precisionTier": "q8",
          "label": {
            "zh": "高清 Q8 (3.88 GB)",
            "en": "High Q8 (3.88 GB)"
          },
          "precision": "GGUF Q8_0",
          "tier": "usable",
          "steps": 26,
          "stepRange": {
            "min": 6,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 26,
            "fine": 34
          },
          "cfg": 6,
          "cfgRange": {
            "min": 1,
            "max": 9
          },
          "runtime": "sd-cpp",
          "downloadGb": 3.88,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "Coercer/waiNSFWIllustrious_v140_GGUF",
            "dtype": "bf16",
            "lora": null,
            "scheduler": null,
            "variant": "Q8_0",
            "downloadGb": 3.88,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "9aa7eff18f68f0eb53caaf4ea25bc2327f443374a41834761b70fab563379e87"
      },
      {
        "id": "quality-fp16",
        "revision": 1,
        "editionId": "illustrious-fp16",
        "tierIds": [
          "quality"
        ],
        "providerIds": [
          "local-gpu"
        ],
        "legacyVariantId": "quality-fp16",
        "compatibility": {
          "aliases": [
            "quality-fp16"
          ]
        },
        "runtime": {
          "engine": "sd-cpp",
          "version": "master-1173-95bb623",
          "backends": [
            "vulkan",
            "cuda"
          ],
          "loader": "sdxl",
          "options": {
            "splitDiffusion": false
          }
        },
        "components": [
          {
            "role": "diffusion",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "quality-fp16",
              "key": "modelPath"
            }
          },
          {
            "role": "vae",
            "precision": "FP16",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "quality-fp16",
              "key": "vaePath"
            }
          },
          {
            "role": "textEncoder",
            "precision": "embedded",
            "asset": {
              "kind": "local-file",
              "presetId": "wai-nsfw-illustrious",
              "variantId": "quality-fp16",
              "key": "modelPath"
            }
          }
        ],
        "sampling": {
          "steps": 26,
          "cfg": 6,
          "stepRange": {
            "min": 6,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 26,
            "fine": 34
          },
          "cfgRange": {
            "min": 1,
            "max": 9
          },
          "scheduler": {
            "sampleMethod": "euler_a",
            "scheduler": "discrete"
          }
        },
        "capabilities": {
          "operations": [
            "generate",
            "img2img",
            "inpaint",
            "outpaint"
          ],
          "maxReferences": 0,
          "transparent": null,
          "adapters": null
        },
        "requirements": {
          "gpu": {
            "count": 1,
            "perCardVramMb": 7500,
            "sharding": false
          },
          "ramMb": null,
          "diskBytes": null,
          "basis": "estimated",
          "sizes": [
            768,
            1024,
            1152
          ]
        },
        "presentation": {
          "id": "quality-fp16",
          "mode": "quality",
          "precisionTier": "full",
          "label": {
            "zh": "原版 FP16 (6.94 GB)",
            "en": "Full FP16 (6.94 GB)"
          },
          "precision": "FP16",
          "tier": "usable",
          "steps": 26,
          "stepRange": {
            "min": 6,
            "max": 40,
            "step": 1,
            "fast": 20,
            "balanced": 26,
            "fine": 34
          },
          "cfg": 6,
          "cfgRange": {
            "min": 1,
            "max": 9
          },
          "runtime": "sd-cpp",
          "downloadGb": 7.27,
          "peakVramMb": null,
          "providers": [
            "local-gpu"
          ],
          "pipeline": {
            "loader": "sdxl",
            "base": "Ine007/waiNSFWIllustrious_v140",
            "dtype": "fp16",
            "lora": null,
            "scheduler": null,
            "variant": "FP16",
            "downloadGb": 7.27,
            "deviceMap": null
          },
          "measured": {
            "peakVramMb": null,
            "loadSeconds": null,
            "steadySeconds": null,
            "downloadGb": null
          }
        },
        "digest": "45a3e43924c107382f63905008d28b472548b3a9ecd92f6f865d89045bc2b21f"
      }
    ],
    "runtimePolicy": {
      "local-q8": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 0,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the retired top-level variants projection; presentation now lives beside the owning runtime plan."
        }
      },
      "quality-fp16": {
        "allowNewJobs": true,
        "autoRecommend": false,
        "priority": 1,
        "validation": {
          "level": "registered",
          "evidence": [],
          "note": "Migrated from the former top-level variants projection; execution data retained in the plan presentation."
        }
      }
    }
  },
  {
    "id": "wan22-i2v-a14b",
    "label": "Wan 2.2 I2V A14B",
    "family": "Wan",
    "short": "Wan 2.2",
    "description": {
      "zh": "开源 MoE 双专家图生视频主力，支持 High/Low 双槽自定义 LoRA、MagCache 动作保护与离线批量预编码",
      "en": "Open-source MoE dual-expert I2V powerhouse with High/Low LoRA slots, MagCache motion guard, and batch pre-encoding"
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
    "steps": 14,
    "stepRange": null,
    "stepsRange": null,
    "cfg": 4,
    "peakVramMb": 22289,
    "loadSeconds": 20.1,
    "steadySeconds": 140.1,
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
      "supportsLastFrame": false,
      "maxReferences": 1,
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
    ],
    "pipeline": {
      "loader": "video-wan22",
      "dtype": "bf16",
      "base": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
      "lora": null,
      "scheduler": null,
      "variant": null,
      "downloadGb": 42.913,
      "deviceMap": null,
      "videoAssets": {
        "backend": "wan22",
        "diffusersRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
        "quantFormat": "auto",
        "highNoiseTransformer": {
          "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
          "file": "HighNoise/Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf",
          "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
          "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
          "sha256": "836250abfaa3411694e2c9cf3a0cc18265329d5156d81aa116d5366b0f8f02e7",
          "fp8Sha256": "6122e79d55e0f235698d11d657f3b196c5273c830da00b2b013c5a048d5e6a42"
        },
        "lowNoiseTransformer": {
          "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
          "file": "LowNoise/Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf",
          "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
          "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
          "sha256": "e2f98d834af009d035c6b0918268f2eba0aa8a63025ce942277e2384d40b0866",
          "fp8Sha256": "5471a457b6ac404202a5fbe6c11595a3d5641fc766b00f38763f72303fffc21e"
        },
        "magcacheRatios": {
          "highNoise": [
            1,
            0.954101,
            0.983326,
            0.993039,
            0.997678,
            1.017405,
            1.039201,
            1.088585,
            1.146582,
            1.11798
          ],
          "lowNoise": null
        },
        "textEncoder": {
          "repo": "city96/umt5-xxl-encoder-gguf",
          "file": "umt5-xxl-encoder-Q4_K_M.gguf",
          "tokenizerRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
          "safetensorsRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
          "safetensorsSubfolder": "text_encoder",
          "sha256": "17cf97a5bbbc60a646d6105b832b6f657ce904a8a1ad970e4b59df0c67584a40"
        },
        "vae": {
          "repo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
          "subfolder": "vae",
          "sha256": null
        },
        "distillLoras": {
          "highNoise": {
            "repo": "lightx2v/Wan2.2-Lightning",
            "file": "Wan2.2-I2V-A14B-4steps-lora-rank64-Seko-V1/high_noise_model.safetensors",
            "scale": 1,
            "sha256": "d176c808d6fc461999b68e321efcb7501b20b8c3797523ed0df14f7d1deff11e"
          },
          "lowNoise": {
            "repo": "lightx2v/Wan2.2-Lightning",
            "file": "Wan2.2-I2V-A14B-4steps-lora-rank64-Seko-V1/low_noise_model.safetensors",
            "scale": 1,
            "sha256": "024f21de095bc8fad9809ded3e9e49a2e170dcf27075da8145ba7d60d8aab7f9"
          }
        }
      }
    }
  }
]
