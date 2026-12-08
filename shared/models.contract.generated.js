/**
 * 本文件由 tools/build-assets.mjs 从 models/<id>/{spec,backends/diffusers}.json（Worker 契约子集） 生成，请勿手改。
 * 修改模型请编辑 models/<id>/ 下的源文件，然后运行 npm run models:build。
 */
export const MODEL_CONTRACTS = {
  "sdxl-lightning": {
    "loader": "sdxl-lora",
    "base": "stabilityai/stable-diffusion-xl-base-1.0",
    "repo": "stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "supportedOperations": {
      "img2img": true,
      "hiresFix": true,
      "inpaint": true,
      "reference": false,
      "control": false
    }
  },
  "realvisxl-lightning": {
    "loader": "sdxl-gguf",
    "base": "off-grid-ai/realvisxl-v5.0-lightning-GGUF",
    "repo": "SG161222/RealVisXL_V5.0_Lightning",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "cfgRange": {
      "min": 1,
      "max": 2
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    }
  },
  "biglust-v16": {
    "loader": "sdxl",
    "base": "John6666/big-lust-v16-sdxl",
    "repo": "John6666/big-lust-v16-sdxl",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 18,
      "max": 40
    },
    "cfgRange": {
      "min": 3,
      "max": 9
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    }
  },
  "lustify-endgame-dmd2": {
    "loader": "sdxl",
    "base": "John6666/lustify-sdxl-nsfwsfw-endgame-sdxl",
    "repo": "John6666/lustify-sdxl-nsfwsfw-endgame-sdxl",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 4,
      "max": 40
    },
    "cfgRange": {
      "min": 1,
      "max": 8
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    }
  },
  "sana-sprint-1.6b": {
    "loader": "sana-sprint",
    "base": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers",
    "repo": "Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1024,
      "maxPixels": 1048576,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "cfgRange": {
      "min": 3.5,
      "max": 5.5
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "z-image-turbo": {
    "loader": "zimage",
    "base": "Tongyi-MAI/Z-Image-Turbo",
    "repo": "Tongyi-MAI/Z-Image-Turbo",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": false
    }
  },
  "qwen-image-2.1": {
    "loader": "qwen-image-2.1",
    "base": "Qwen/Qwen-Image-2.1-Turbo",
    "repo": "Qwen/Qwen-Image-2.1-Turbo",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2752,
      "maxPixels": 4227072,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "cfgRange": {
      "min": 1,
      "max": 3
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "moss-image": {
    "loader": "moss_image",
    "base": "OpenMOSS-Team/MOSS-Image-SFT",
    "repo": "OpenMOSS-Team/MOSS-Image-SFT",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2359296,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 16000,
    "stepsRange": {
      "min": 25,
      "max": 50
    },
    "cfgRange": {
      "min": 2.5,
      "max": 6
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "krea-2": {
    "loader": "krea2",
    "base": "krea/Krea-2-Turbo",
    "repo": "krea/Krea-2-Turbo",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1280,
      "maxPixels": 1638400,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 6,
      "max": 12
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "flux3-klein": {
    "loader": "flux3",
    "base": "black-forest-labs/flux-3-image-klein",
    "repo": "black-forest-labs/flux-3-image-klein",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1280,
      "maxPixels": 1638400,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 4,
      "max": 20
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "flux2-klein-4b": {
    "loader": "flux2",
    "base": "black-forest-labs/FLUX.2-klein-4B",
    "repo": "black-forest-labs/FLUX.2-klein-4B",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "flux2-klein-9b": {
    "loader": "flux2",
    "base": "black-forest-labs/FLUX.2-klein-9B",
    "repo": "black-forest-labs/FLUX.2-klein-9B",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 2048,
      "maxPixels": 4194304,
      "step": 16
    },
    "recommendedMaxPixels": 2097152,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "chroma1-hd": {
    "loader": "chroma",
    "base": "lodestones/Chroma1-HD",
    "repo": "lodestones/Chroma1-HD",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "recommendedMaxPixels": 1572864,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 8,
      "max": 45
    },
    "cfgRange": {
      "min": 1,
      "max": 7
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "anima-turbo-v1.1": {
    "loader": "anima",
    "base": "circlestone-labs/Anima",
    "repo": "circlestone-labs/Anima",
    "sizeStep": 16,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 16
    },
    "recommendedMaxPixels": 1572864,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "cfgRange": {
      "min": 1,
      "max": 2
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": false,
      "control": false
    }
  },
  "wai-nsfw-illustrious": {
    "loader": "sdxl",
    "base": "votepurchase/waiNSFWIllustrious_v140",
    "repo": "votepurchase/waiNSFWIllustrious_v140",
    "sizeStep": 8,
    "sizeRange": {
      "min": 256,
      "max": 1536,
      "maxPixels": 2097152,
      "step": 8
    },
    "recommendedMaxPixels": 1048576,
    "promptMaxChars": 2000,
    "stepsRange": {
      "min": 6,
      "max": 40
    },
    "cfgRange": {
      "min": 1,
      "max": 9
    },
    "supportedOperations": {
      "img2img": true,
      "hiresFix": false,
      "inpaint": true,
      "reference": false,
      "control": true
    }
  },
  "wan22-i2v-a14b": {
    "loader": "video-wan22",
    "base": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
    "repo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "recommendedMaxPixels": 399360,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "wan22"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "wan22-rapid-aio-nsfw": {
    "loader": "video-wan22",
    "base": "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10",
    "repo": "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10",
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 921600,
      "step": 16
    },
    "recommendedMaxPixels": 399360,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "wan22"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "ltx-2.5": {
    "loader": "video-ltx25",
    "base": "unsloth/LTX-2.5-FP8",
    "repo": "Lightricks/LTX-2.5-Diffusers",
    "sizeStep": 32,
    "sizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "recommendedMaxPixels": 399360,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "ltx25"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "ltx-2.5-nsfw": {
    "loader": "video-ltx25",
    "base": "unsloth/LTX-2.5-FP8",
    "repo": "ChrisColeTech/LTX-2.5-uncensored-v1.1-FP8",
    "sizeStep": 32,
    "sizeRange": {
      "min": 512,
      "max": 1280,
      "maxPixels": 921600,
      "step": 32
    },
    "recommendedMaxPixels": 399360,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "ltx25"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "minimax-h3-turbo": {
    "loader": "video-minimax-h3",
    "base": "MiniMaxAI/MiniMax-H3",
    "repo": "MiniMaxAI/MiniMax-H3",
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1280,
      "maxPixels": 1032192,
      "step": 16
    },
    "recommendedMaxPixels": 414720,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "minimax_h3"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  },
  "minimax-h3-10eros-nsfw": {
    "loader": "video-minimax-h3",
    "base": "TenStrip/10Eros-Max",
    "repo": "TenStrip/10Eros-Max",
    "sizeStep": 16,
    "sizeRange": {
      "min": 480,
      "max": 1344,
      "maxPixels": 1032192,
      "step": 16
    },
    "recommendedMaxPixels": 414720,
    "promptMaxChars": 2000,
    "stepsRange": null,
    "mediaType": "video",
    "video": {
      "kind": "native",
      "backend": "minimax_h3"
    },
    "supportedOperations": {
      "img2img": false,
      "hiresFix": false,
      "inpaint": false,
      "reference": true,
      "control": false
    }
  }
}
