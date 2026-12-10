/**
 * 本文件由 tools/build-assets.mjs 从 models/<id>/backends/sd-cpp.json + models/_shared/sd-cpp.json 生成，请勿手改。
 * 修改模型请编辑 models/<id>/ 下的源文件，然后运行 npm run models:build。
 */
export const LOCAL_GPU_ENGINES = {
  "vulkan": {
    "id": "vulkan",
    "label": "Vulkan",
    "file": "sd-master-da1c031-bin-win-vulkan-x64.zip",
    "url": "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1203-da1c031/sd-master-da1c031-bin-win-vulkan-x64.zip",
    "bytes": 32527297,
    "sha256": "01146642e16092308ac55cb1a34bd214ac177c4ec44d40023c605eea8bb4b36f",
    "archives": [
      {
        "file": "sd-master-da1c031-bin-win-vulkan-x64.zip",
        "url": "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1203-da1c031/sd-master-da1c031-bin-win-vulkan-x64.zip",
        "bytes": 32527297,
        "sha256": "01146642e16092308ac55cb1a34bd214ac177c4ec44d40023c605eea8bb4b36f"
      }
    ]
  },
  "cuda": {
    "id": "cuda",
    "label": "CUDA",
    "file": "sd-master-da1c031-bin-win-cuda12-x64.zip",
    "url": "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1203-da1c031/sd-master-da1c031-bin-win-cuda12-x64.zip",
    "bytes": 993106107,
    "sha256": "56024e6e0d0021e545566fc35ddc7034c482dfbc2fda79e59aac3a53e7725507",
    "archives": [
      {
        "file": "sd-master-da1c031-bin-win-cuda12-x64.zip",
        "url": "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1203-da1c031/sd-master-da1c031-bin-win-cuda12-x64.zip",
        "bytes": 429654061,
        "sha256": "56024e6e0d0021e545566fc35ddc7034c482dfbc2fda79e59aac3a53e7725507"
      },
      {
        "file": "cudart-sd-bin-win-cu12-x64.zip",
        "url": "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1203-da1c031/cudart-sd-bin-win-cu12-x64.zip",
        "bytes": 563452046,
        "sha256": "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d"
      }
    ]
  }
}

export const LOCAL_GPU_PREVIEW_TAE_ASSETS = {
  "sdxl": {
    "id": "taesdxl",
    "loader": "sdxl",
    "file": "taesdxl.safetensors",
    "url": "https://huggingface.co/madebyollin/taesdxl/resolve/b20258aaef75ef61e659c1e0f14f251cf0ad153e/diffusion_pytorch_model.safetensors",
    "bytes": 9793292,
    "sha256": "ff4824aca94dd6111e0340fa749347fb74101060d9712cb5ef1ca8f1cf17502f"
  },
  "z-image": {
    "id": "taef1",
    "loader": "z-image",
    "file": "taef1.safetensors",
    "url": "https://huggingface.co/madebyollin/taef1/resolve/b1b2d00e9e440cfbf3dedb34266864da86016ceb/diffusion_pytorch_model.safetensors",
    "bytes": 9848636,
    "sha256": "47a6c2bff850da04b267cab70fe3553fef57255eb9a8e76852baa0a87850e54d"
  },
  "chroma": {
    "id": "taef1",
    "loader": "chroma",
    "file": "taef1.safetensors",
    "url": "https://huggingface.co/madebyollin/taef1/resolve/b1b2d00e9e440cfbf3dedb34266864da86016ceb/diffusion_pytorch_model.safetensors",
    "bytes": 9848636,
    "sha256": "47a6c2bff850da04b267cab70fe3553fef57255eb9a8e76852baa0a87850e54d"
  },
  "flux2": {
    "id": "taef2",
    "loader": "flux2",
    "file": "taef2.safetensors",
    "url": "https://huggingface.co/madebyollin/taef2/resolve/bd244ebfe4398c84fbf312a2f1c868c676b500e3/taef2.safetensors",
    "bytes": 10723524,
    "sha256": "701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a"
  },
  "flux3": {
    "id": "taef2",
    "loader": "flux3",
    "file": "taef2.safetensors",
    "url": "https://huggingface.co/madebyollin/taef2/resolve/bd244ebfe4398c84fbf312a2f1c868c676b500e3/taef2.safetensors",
    "bytes": 10723524,
    "sha256": "701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a"
  },
  "moss_image": {
    "id": "taef2",
    "loader": "moss_image",
    "file": "taef2.safetensors",
    "url": "https://huggingface.co/madebyollin/taef2/resolve/bd244ebfe4398c84fbf312a2f1c868c676b500e3/taef2.safetensors",
    "bytes": 10723524,
    "sha256": "701d31c0ecbef3b609fe236e2e3a65ffb17f3a94237acdd771e8ea3194df557a"
  }
}

export const LOCAL_GPU_MODEL_ASSETS = {
  "realvisxl-lightning": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-lightning-Q4_K.gguf",
        "url": "https://huggingface.co/off-grid-ai/realvisxl-v5.0-lightning-GGUF/resolve/91480522810fb0f920f7de5eab984b4eb8569dcf/realvisxl-v5.0-lightning-Q4_K.gguf",
        "bytes": 2797755008,
        "sha256": "2c821ab5b61c572b7085d7951e5247a05688e5f77c64d84724073235cb90875e"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 3132396170,
    "id": "realvisxl-lightning"
  },
  "biglust-v16": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "bigLust_v16.safetensors",
        "url": "https://huggingface.co/Brandon0922/bigLust_v16.safetensors/resolve/aaf5ea94c0275f2f9f691fd0fd6ab95b5816a8eb/bigLust_v16.safetensors",
        "bytes": 6938058338,
        "sha256": "4c1e096b9493dbb5c0ab84fd80fd20aa64817544e565dda95a45c637fc839aaf"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 7272699500,
    "id": "biglust-v16"
  },
  "lustify-endgame-dmd2": {
    "variantId": "",
    "label": "Lustify Endgame DMD2",
    "available": true,
    "mode": "fast",
    "precision": "Q8_0",
    "precisionTier": "q8",
    "minVramMb": 5200,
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
    "loader": "sdxl",
    "splitDiffusion": true,
    "sampling": {
      "sampleMethod": "lcm",
      "scheduler": "exponential"
    },
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-sdxl-endgamedmd2-sdxl.gguf",
        "url": "https://huggingface.co/HappyAcc/lustify-sdxl-nsfwsfw-endgamedmd2-sdxl-q8_0.gguf/resolve/97f25b89261527a471c24220dfc49dbb79eb035d/lustify-sdxl-endgamedmd2-sdxl.gguf",
        "bytes": 3048578880,
        "sha256": "a0eded22536aeaef2f8258ce1e01db5e7d8ffce9430ad1c2e626e61199259e86"
      },
      {
        "key": "clipLPath",
        "file": "lustify-endgame-clip_l.safetensors",
        "url": "https://huggingface.co/John6666/lustify-sdxl-nsfwsfw-endgame-sdxl/resolve/fc35e1aebfe71fa307187014783b49068ccdb752/text_encoder/model.safetensors",
        "bytes": 246144152,
        "sha256": "13def7575c87ca89a13a720e5f9bba26ce12edfa28f75c2281924cfed0cb2c88"
      },
      {
        "key": "clipGPath",
        "file": "lustify-endgame-clip_g.safetensors",
        "url": "https://huggingface.co/John6666/lustify-sdxl-nsfwsfw-endgame-sdxl/resolve/fc35e1aebfe71fa307187014783b49068ccdb752/text_encoder_2/model.safetensors",
        "bytes": 1389382176,
        "sha256": "9c6d9f98051b3d821664af73afd15f9e7262df3492d799b74fe48fa2e8d38de5"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 5018746370,
    "id": "lustify-endgame-dmd2"
  },
  "sana-sprint-1.6b": {
    "variantId": "",
    "label": "SANA-Sprint 1.6B",
    "available": false,
    "mode": "fast",
    "precision": "",
    "minVramMb": 5200,
    "reason": "当前官方转换仓库只提供 SANA-Sprint 0.6B 的 GGUF，1.6B 暂无可校验的本机权重。",
    "files": [],
    "bytes": 0,
    "id": "sana-sprint-1.6b"
  },
  "z-image-turbo": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "z_image_turbo-Q4_K.gguf",
        "url": "https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/c61c0e422dc8b541b7548cf33a4ef8302b0f8085/z_image_turbo-Q4_K.gguf",
        "bytes": 3864250304,
        "sha256": "14b375ab4f226bc5378f68f37e899ef3c2242b8541e61e2bc1aff40976086fbd"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "bytes": 2497281120,
        "sha256": "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597"
      }
    ],
    "bytes": 6529198326,
    "id": "z-image-turbo"
  },
  "qwen-image-2.1": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "qwen-image-2.1-turbo-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen-Image-2.1-Turbo-GGUF/resolve/bd53e520a64472adaff780da0b2f2d7eb1605e30/qwen-image-2.1-turbo-Q4_K_M.gguf",
        "bytes": 4199565120,
        "sha256": "8940e8b522af886e0c0f5afddf720e82dd223cb9a43580b5f61c4d740452ac20"
      },
      {
        "key": "vaePath",
        "file": "qwen_image_2.1_vae_bf16.safetensors",
        "url": "https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/aacf31a6d48e707f352ecba714cee0680da3479b/vae/qwen_image_2.1_vae_bf16.safetensors",
        "bytes": 675509688,
        "sha256": "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "bytes": 5027784800,
        "sha256": "67d1659bfe71b89d50b45a4ad1a9e5b997e5bb16ce5da66a6a6167abd569e9e2"
      },
      {
        "key": "llmVisionPath",
        "file": "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "bytes": 1159029824,
        "sha256": "ca524100ebf825c9a870db1c580d03879e0da0ab2541697e2458e64891cf9d38"
      }
    ],
    "bytes": 11061889432,
    "id": "qwen-image-2.1"
  },
  "moss-image": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q4_K.gguf",
        "url": "https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/2df0cb525ccf55467c6f8a9ee52fa8310db23b34/MOSS-Image-SFT-Q4_K.gguf",
        "bytes": 3327400800,
        "sha256": "902dbb0364d8b313cd91792b3cfe7c87b987386f0c5414986f3f1027b82b2225"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464,
        "sha256": "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "url": "https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/resolve/f972bd4b4b9e3852133cc5da954d87bc32cd8fb9/tokenizer/tokenizer.json",
        "bytes": 19989325,
        "sha256": "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"
      }
    ],
    "bytes": 9364123881,
    "id": "moss-image"
  },
  "krea-2": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Krea-2-Turbo-Q4_K_M.gguf",
        "url": "https://huggingface.co/Abiray/Krea-2-Turbo-GGUF/resolve/ac1417a9e773b4244b683744b5264f5944d0ff0f/Krea-2-Turbo-Q4_K_M.gguf",
        "bytes": 7486289232,
        "sha256": "1e23e478144ce4c1adc6854efe2ff52930a836cf4e0008b6a0e41d235d9bdd07"
      },
      {
        "key": "vaePath",
        "file": "wan_2.1_vae.safetensors",
        "url": "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/d6258323e18f14c60d37899da97ca555f3118259/split_files/vae/wan_2.1_vae.safetensors",
        "bytes": 253815318,
        "sha256": "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664,
        "sha256": "66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a"
      }
    ],
    "bytes": 10237386214,
    "id": "krea-2"
  },
  "flux3-klein": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux3-image-klein-Q4_K.gguf",
        "url": "https://huggingface.co/leejet/flux-3-image-klein-GGUF/resolve/57dfa91df2284f4985a4107c399d05d12e0f9b63/flux3-image-klein-Q4_K.gguf",
        "bytes": 3514023104,
        "sha256": "19ddbfbed61da4bb16ebf169aaf48e9e5db43aba557be1ee537e9f00f586092e"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664,
        "sha256": "66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a"
      }
    ],
    "bytes": 6347516060,
    "id": "flux3-klein"
  },
  "flux2-klein-4b": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-4b-Q4_0.gguf",
        "url": "https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/resolve/3b1f5a9dc3abb32238b053aeb3d823c30afdacbd/flux-2-klein-4b-Q4_0.gguf",
        "bytes": 2460378560,
        "sha256": "d1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "url": "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294/vae/diffusion_pytorch_model.safetensors",
        "bytes": 168120878,
        "sha256": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/22c9fc8a8c7700b76a1789366280a6a5a1ad1120/Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312,
        "sha256": "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a"
      }
    ],
    "bytes": 5125780750,
    "id": "flux2-klein-4b"
  },
  "flux2-klein-9b": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-9b-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/FLUX.2-klein-9B-GGUF/resolve/6db9b2d0479c98795589c94c9beef5cc818c6966/flux-2-klein-9b-Q4_K_M.gguf",
        "bytes": 5673900320,
        "sha256": "23cadc53168a1b9c607a79d2b8cf942deeb0b48dcdb6024bf757360c7a746c19"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488,
        "sha256": "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785"
      }
    ],
    "bytes": 11037895100,
    "id": "flux2-klein-9b"
  },
  "chroma1-hd": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Flash-Q4_K_M.gguf",
        "url": "https://huggingface.co/silveroxides/Chroma1-Flash-GGUF/resolve/b0a50e822dbd7ade978a76808a395cfb60c8f66f/Chroma1-HD-Flash-Q4_K_M.gguf",
        "bytes": 5566533792,
        "sha256": "59b7ecbc09e8ebe6b260b01da93c9edf465289ef8650e510a637b58a144eaa49"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "url": "https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/005a6ea51a7d0b84d677b3e633bb52a8c85a83d9/t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072,
        "sha256": "6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4"
      }
    ],
    "bytes": 8630323766,
    "id": "chroma1-hd"
  },
  "wai-nsfw-illustrious": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140_Q4_K_M.gguf",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/diffusion_models/waiNSFWIllustrious_v140_Q4_K_M.gguf",
        "bytes": 1633076448,
        "sha256": "9cc4feb39bacea328eed024d221a77116dca2f613377b0ee349fbda071be8013"
      },
      {
        "key": "clipLPath",
        "file": "waiNSFWIllustrious_v140_clip_l.safetensors",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/clip/waiNSFWIllustrious_v140_clip_l.safetensors",
        "bytes": 123676324,
        "sha256": "f7e1ab01e62d61c16b5a4d405e2ac211e754090c172182cec66dd947d2851c76"
      },
      {
        "key": "clipGPath",
        "file": "waiNSFWIllustrious_v140_clip_g.safetensors",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/clip/waiNSFWIllustrious_v140_clip_g.safetensors",
        "bytes": 694726188,
        "sha256": "590704fc0c33c05184339cc6515b663a4a6286ac204e74b71ae068253dc5e9eb"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 2786120122,
    "id": "wai-nsfw-illustrious"
  }
}

export const LOCAL_GPU_VARIANT_ASSETS = {
  "realvisxl-lightning::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-lightning-Q8_0.gguf",
        "url": "https://huggingface.co/off-grid-ai/realvisxl-v5.0-lightning-GGUF/resolve/91480522810fb0f920f7de5eab984b4eb8569dcf/realvisxl-v5.0-lightning-Q8_0.gguf",
        "bytes": 4180188864,
        "sha256": "394933bd1db6b2c7792d4a3db05583d571d296b61a6bd6987f1d7d9ae2971c98"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 4514830026,
    "id": "local-q8"
  },
  "realvisxl-lightning::quality-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-Q4_K.gguf",
        "url": "https://huggingface.co/off-grid-ai/realvisxl-v5.0-GGUF/resolve/7e4c2545f4a96f4de154b9bca522bd9da8795b66/realvisxl-v5.0-Q4_K.gguf",
        "bytes": 2797755008,
        "sha256": "0b7fe34a9f8e2200e37622a8053f51491f47ce1f518040e26d14211a0b874fa5"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 3132396170,
    "id": "quality-q4"
  },
  "realvisxl-lightning::quality-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "realvisxl-v5.0-Q8_0.gguf",
        "url": "https://huggingface.co/off-grid-ai/realvisxl-v5.0-GGUF/resolve/7e4c2545f4a96f4de154b9bca522bd9da8795b66/realvisxl-v5.0-Q8_0.gguf",
        "bytes": 4180188864,
        "sha256": "c11beac0aea6a92f6d63349accae77db893f9c67b3e8d310acf6f86d1e2d9a41"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 4514830026,
    "id": "quality-q8"
  },
  "lustify-endgame-dmd2::local-fp16": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "lustifySDXLNSFW_endgameDMD2.safetensors",
        "url": "https://huggingface.co/xxxpo13/LUSTIFY_SDXL/resolve/48c860f06d94174fb8e1469477630b53a8f16660/lustifySDXLNSFW_endgameDMD2.safetensors",
        "bytes": 6938066874,
        "sha256": "d6507210883702affe8ca166274ef9b1bb3a7c45e331a56825712d794d756e89"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 7272708036,
    "id": "local-fp16"
  },
  "lustify-endgame-dmd2::quality-fp16": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "lustifySDXLNSFW_endgame.safetensors",
        "url": "https://huggingface.co/xxxpo13/LUSTIFY_SDXL/resolve/48c860f06d94174fb8e1469477630b53a8f16660/lustifySDXLNSFW_endgame.safetensors",
        "bytes": 6938043264,
        "sha256": "8c7b3ca29623c55c876fea72723ab5d464d8606c60056caae40cfbc173beb1f1"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 7272684426,
    "id": "quality-fp16"
  },
  "lustify-endgame-dmd2::quality-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-endgame-Q8_0.gguf",
        "url": "https://huggingface.co/nanxfu/lustify-endgame-gguf/resolve/3696b14313d923f29c4eb4281e401902a7e7cb3f/lustify-endgame-Q8_0.gguf",
        "bytes": 4180189536,
        "sha256": "7a80f52c8fa54aeaf883ceabf53479ccd11458397405ca5cbd147dccf96f81ab"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 4514830698,
    "id": "quality-q8"
  },
  "lustify-endgame-dmd2::quality-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "lustify-endgame-Q4_K.gguf",
        "url": "https://huggingface.co/nanxfu/lustify-endgame-gguf/resolve/3696b14313d923f29c4eb4281e401902a7e7cb3f/lustify-endgame-Q4_K.gguf",
        "bytes": 2797755680,
        "sha256": "d28ede7cc215d57e3a751f31a825e56fa4e0ff4cab8efd8f7e636cb984cf6a21"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 3132396842,
    "id": "quality-q4"
  },
  "z-image-turbo::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "z_image_turbo-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/Z-Image-Turbo-GGUF/resolve/c61c0e422dc8b541b7548cf33a4ef8302b0f8085/z_image_turbo-Q8_0.gguf",
        "bytes": 6577440704,
        "sha256": "df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        "bytes": 2497281120,
        "sha256": "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597"
      }
    ],
    "bytes": 9242388726,
    "id": "local-q8"
  },
  "qwen-image-2.1::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "qwen-image-2.1-turbo-Q8_0.gguf",
        "url": "https://huggingface.co/unsloth/Qwen-Image-2.1-Turbo-GGUF/resolve/bd53e520a64472adaff780da0b2f2d7eb1605e30/qwen-image-2.1-turbo-Q8_0.gguf",
        "bytes": 7640860480,
        "sha256": "399d2ddc3636f36456e2f5bfa57187da4e38721bc046430317f42a9eab5b1712"
      },
      {
        "key": "vaePath",
        "file": "qwen_image_2.1_vae_bf16.safetensors",
        "url": "https://huggingface.co/Comfy-Org/Qwen-Image-2.1/resolve/aacf31a6d48e707f352ecba714cee0680da3479b/vae/qwen_image_2.1_vae_bf16.safetensors",
        "bytes": 675509688,
        "sha256": "bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        "bytes": 5027784800,
        "sha256": "67d1659bfe71b89d50b45a4ad1a9e5b997e5bb16ce5da66a6a6167abd569e9e2"
      },
      {
        "key": "llmVisionPath",
        "file": "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/mmproj-Qwen3VL-8B-Instruct-F16.gguf",
        "bytes": 1159029824,
        "sha256": "ca524100ebf825c9a870db1c580d03879e0da0ab2541697e2458e64891cf9d38"
      }
    ],
    "bytes": 14503184792,
    "id": "local-q8"
  },
  "moss-image::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/2df0cb525ccf55467c6f8a9ee52fa8310db23b34/MOSS-Image-SFT-Q8_0.gguf",
        "bytes": 5705571168,
        "sha256": "740040af6492ae5f951d5b7a8cb56927c1a02e64696f4bd4bd124bb798ce5635"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464,
        "sha256": "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "url": "https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/resolve/f972bd4b4b9e3852133cc5da954d87bc32cd8fb9/tokenizer/tokenizer.json",
        "bytes": 19989325,
        "sha256": "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"
      }
    ],
    "bytes": 11742294249,
    "id": "local-q8"
  },
  "moss-image::distill-4step-local-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q4_K.gguf",
        "url": "https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/2df0cb525ccf55467c6f8a9ee52fa8310db23b34/MOSS-Image-SFT-Q4_K.gguf",
        "bytes": 3327400800,
        "sha256": "902dbb0364d8b313cd91792b3cfe7c87b987386f0c5414986f3f1027b82b2225"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464,
        "sha256": "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "url": "https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/resolve/f972bd4b4b9e3852133cc5da954d87bc32cd8fb9/tokenizer/tokenizer.json",
        "bytes": 19989325,
        "sha256": "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"
      },
      {
        "key": "builtinLoraPath",
        "file": "moss_sft_4step_rank_64_lora.safetensors",
        "url": "https://huggingface.co/lvladikov/MOSS-SFT-Distill-4step-LoRA/resolve/a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c/moss_sft_4step_rank_64_lora.safetensors",
        "bytes": 594633632,
        "sha256": "ee75c67bccdb11343e419b8434e904dbcaec8e7f443b3b722cc4924a69424767"
      }
    ],
    "bytes": 9958757513,
    "id": "distill-4step-local-q4"
  },
  "moss-image::distill-4step-local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "MOSS-Image-SFT-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/MOSS-Image-SFT-GGUF/resolve/2df0cb525ccf55467c6f8a9ee52fa8310db23b34/MOSS-Image-SFT-Q8_0.gguf",
        "bytes": 5705571168,
        "sha256": "740040af6492ae5f951d5b7a8cb56927c1a02e64696f4bd4bd124bb798ce5635"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3.5-9B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
        "bytes": 5680522464,
        "sha256": "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8"
      },
      {
        "key": "tokenizerPath",
        "file": "moss-qwen3.5-tokenizer.json",
        "url": "https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/resolve/f972bd4b4b9e3852133cc5da954d87bc32cd8fb9/tokenizer/tokenizer.json",
        "bytes": 19989325,
        "sha256": "06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523"
      },
      {
        "key": "builtinLoraPath",
        "file": "moss_sft_4step_rank_64_lora.safetensors",
        "url": "https://huggingface.co/lvladikov/MOSS-SFT-Distill-4step-LoRA/resolve/a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c/moss_sft_4step_rank_64_lora.safetensors",
        "bytes": 594633632,
        "sha256": "ee75c67bccdb11343e419b8434e904dbcaec8e7f443b3b722cc4924a69424767"
      }
    ],
    "bytes": 12336927881,
    "id": "distill-4step-local-q8"
  },
  "krea-2::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Krea-2-Turbo-Q8_0.gguf",
        "url": "https://huggingface.co/Abiray/Krea-2-Turbo-GGUF/resolve/ac1417a9e773b4244b683744b5264f5944d0ff0f/Krea-2-Turbo-Q8_0.gguf",
        "bytes": 13705958734,
        "sha256": "8be11f7fa2b63cab28be213246001195ebe04f271a703b351461e0b775e3f775"
      },
      {
        "key": "vaePath",
        "file": "wan_2.1_vae.safetensors",
        "url": "https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/d6258323e18f14c60d37899da97ca555f3118259/split_files/vae/wan_2.1_vae.safetensors",
        "bytes": 253815318,
        "sha256": "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664,
        "sha256": "66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a"
      }
    ],
    "bytes": 16457055716,
    "id": "local-q8"
  },
  "flux3-klein::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux3-image-klein-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/flux-3-image-klein-GGUF/resolve/57dfa91df2284f4985a4107c399d05d12e0f9b63/flux3-image-klein-Q8_0.gguf",
        "bytes": 6151716032,
        "sha256": "8b71ffd749bcacbd50cc0acca4f2d31a044c94412743e1e780db99bf13f89752"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        "bytes": 2497281664,
        "sha256": "66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a"
      }
    ],
    "bytes": 8985208988,
    "id": "local-q8"
  },
  "flux2-klein-4b::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-4b-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/FLUX.2-klein-4B-GGUF/resolve/3b1f5a9dc3abb32238b053aeb3d823c30afdacbd/flux-2-klein-4b-Q8_0.gguf",
        "bytes": 4300629440,
        "sha256": "0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "url": "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294/vae/diffusion_pytorch_model.safetensors",
        "bytes": 168120878,
        "sha256": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/22c9fc8a8c7700b76a1789366280a6a5a1ad1120/Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312,
        "sha256": "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a"
      }
    ],
    "bytes": 6966031630,
    "id": "local-q8"
  },
  "flux2-klein-4b::quality-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-4b-Q4_0.gguf",
        "url": "https://huggingface.co/leejet/FLUX.2-klein-base-4B-GGUF/resolve/d12671125306ca6b5f6db1b33ed4c80c8511a53f/flux-2-klein-base-4b-Q4_0.gguf",
        "bytes": 2460378560,
        "sha256": "c3a2854510677b7aa37dd7547d908c54889a76c6d6aa3ffe902fcaa092d1328b"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "url": "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294/vae/diffusion_pytorch_model.safetensors",
        "bytes": 168120878,
        "sha256": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/22c9fc8a8c7700b76a1789366280a6a5a1ad1120/Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312,
        "sha256": "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a"
      }
    ],
    "bytes": 5125780750,
    "id": "quality-q4"
  },
  "flux2-klein-4b::quality-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-4b-Q8_0.gguf",
        "url": "https://huggingface.co/leejet/FLUX.2-klein-base-4B-GGUF/resolve/d12671125306ca6b5f6db1b33ed4c80c8511a53f/flux-2-klein-base-4b-Q8_0.gguf",
        "bytes": 4300629440,
        "sha256": "197fbc64147d4f0a0ddf4c9e667b05a3790a73ed12f92d391f0f4d286ee30fe8"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae.safetensors",
        "url": "https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/resolve/e7b7dc27f91deacad38e78976d1f2b499d76a294/vae/diffusion_pytorch_model.safetensors",
        "bytes": 168120878,
        "sha256": "ca70d2202afe6415bdbcb8793ba8cd99fd159cfe6192381504d6c4d3036e0f04"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-4B-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/Qwen3-4B-GGUF/resolve/22c9fc8a8c7700b76a1789366280a6a5a1ad1120/Qwen3-4B-Q4_K_M.gguf",
        "bytes": 2497281312,
        "sha256": "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a"
      }
    ],
    "bytes": 6966031630,
    "id": "quality-q8"
  },
  "flux2-klein-9b::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-9b-Q8_0.gguf",
        "url": "https://huggingface.co/unsloth/FLUX.2-klein-9B-GGUF/resolve/6db9b2d0479c98795589c94c9beef5cc818c6966/flux-2-klein-9b-Q8_0.gguf",
        "bytes": 10245691680,
        "sha256": "68957129335ce59ddadcb771f9c375f0ceb587b9c03a104e427fe303d3aab4c6"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488,
        "sha256": "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785"
      }
    ],
    "bytes": 15609686460,
    "id": "local-q8"
  },
  "flux2-klein-9b::quality-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-9b-Q4_K_M.gguf",
        "url": "https://huggingface.co/unsloth/FLUX.2-klein-base-9B-GGUF/resolve/62ede6c5d20015b63112603ae59b556ca75f5bc9/flux-2-klein-base-9b-Q4_K_M.gguf",
        "bytes": 5908912416,
        "sha256": "e251d3b2dcd7a2b954754763252a388f0c8fcb992fc5b243d041aa97a3c81668"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488,
        "sha256": "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785"
      }
    ],
    "bytes": 11272907196,
    "id": "quality-q4"
  },
  "flux2-klein-9b::quality-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "flux-2-klein-base-9b-Q8_0.gguf",
        "url": "https://huggingface.co/unsloth/FLUX.2-klein-base-9B-GGUF/resolve/62ede6c5d20015b63112603ae59b556ca75f5bc9/flux-2-klein-base-9b-Q8_0.gguf",
        "bytes": 9978304800,
        "sha256": "0f625ee27883d25379e897ea7b4328ec13376455bf6c2159f3aef7a801c88f10"
      },
      {
        "key": "vaePath",
        "file": "flux2-vae-9b.safetensors",
        "url": "https://huggingface.co/Comfy-Org/flux2-klein-9B/resolve/1138ce884c8e977cdacacbe779784fec4426bb3f/split_files/vae/flux2-vae.safetensors",
        "bytes": 336211292,
        "sha256": "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3"
      },
      {
        "key": "llmPath",
        "file": "Qwen3-8B-Q4_K_M.gguf",
        "url": "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/7c41481f57cb95916b40956ab2f0b139b296d974/Qwen3-8B-Q4_K_M.gguf",
        "bytes": 5027783488,
        "sha256": "d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785"
      }
    ],
    "bytes": 15342299580,
    "id": "quality-q8"
  },
  "chroma1-hd::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Flash-Q8_0.gguf",
        "url": "https://huggingface.co/silveroxides/Chroma1-Flash-GGUF/resolve/b0a50e822dbd7ade978a76808a395cfb60c8f66f/Chroma1-HD-Flash-Q8_0.gguf",
        "bytes": 9735409824,
        "sha256": "8dd6330a785a342a92ffc827979e883dc9504ed262d2cf65c678c0ef1b7f7063"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "url": "https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/005a6ea51a7d0b84d677b3e633bb52a8c85a83d9/t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072,
        "sha256": "6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4"
      }
    ],
    "bytes": 12799199798,
    "id": "local-q8"
  },
  "chroma1-hd::quality-q4": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Q4_K_M.gguf",
        "url": "https://huggingface.co/silveroxides/Chroma1-HD-GGUF/resolve/d3b77bf4eb5b84c0b50e9a1e83f6e8074ed85f82/Chroma1-HD-Q4_K_M.gguf",
        "bytes": 5566533792,
        "sha256": "086f561e371d442b82b2c3689149da75046754c62a35293932cda397fc2bf9d2"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "url": "https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/005a6ea51a7d0b84d677b3e633bb52a8c85a83d9/t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072,
        "sha256": "6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4"
      }
    ],
    "bytes": 8630323766,
    "id": "quality-q4"
  },
  "chroma1-hd::quality-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "Chroma1-HD-Q8_0.gguf",
        "url": "https://huggingface.co/silveroxides/Chroma1-HD-GGUF/resolve/d3b77bf4eb5b84c0b50e9a1e83f6e8074ed85f82/Chroma1-HD-Q8_0.gguf",
        "bytes": 9735409824,
        "sha256": "8c8d66177bfc584573dd21584399ebc1f00bde60acbbc48ac3cc8f58f10c6094"
      },
      {
        "key": "vaePath",
        "file": "z-image-ae.safetensors",
        "url": "https://huggingface.co/Tongyi-MAI/Z-Image-Turbo/resolve/f332072aa78be7aecdf3ee76d5c247082da564a6/vae/diffusion_pytorch_model.safetensors",
        "bytes": 167666902,
        "sha256": "f5b59a26851551b67ae1fe58d32e76486e1e812def4696a4bea97f16604d40a3"
      },
      {
        "key": "t5xxlPath",
        "file": "t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "url": "https://huggingface.co/city96/t5-v1_1-xxl-encoder-gguf/resolve/005a6ea51a7d0b84d677b3e633bb52a8c85a83d9/t5-v1_1-xxl-encoder-Q4_K_M.gguf",
        "bytes": 2896123072,
        "sha256": "6be2b0b7e2de7cf2919340c88cb802a103a997ce46c53131cec91958c1db1af4"
      }
    ],
    "bytes": 12799199798,
    "id": "quality-q8"
  },
  "wai-nsfw-illustrious::local-q8": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140_Q8_0.gguf",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/diffusion_models/waiNSFWIllustrious_v140_Q8_0.gguf",
        "bytes": 2736430048,
        "sha256": "9b71b471de72193fec8e2ba937859031c58452fb9a1dc7e3a3d72254396aa9b7"
      },
      {
        "key": "clipLPath",
        "file": "waiNSFWIllustrious_v140_clip_l.safetensors",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/clip/waiNSFWIllustrious_v140_clip_l.safetensors",
        "bytes": 123676324,
        "sha256": "f7e1ab01e62d61c16b5a4d405e2ac211e754090c172182cec66dd947d2851c76"
      },
      {
        "key": "clipGPath",
        "file": "waiNSFWIllustrious_v140_clip_g.safetensors",
        "url": "https://huggingface.co/Coercer/waiNSFWIllustrious_v140_GGUF/resolve/ba8ff42c35042ee5ab719d7390ad442b60e03e9b/clip/waiNSFWIllustrious_v140_clip_g.safetensors",
        "bytes": 694726188,
        "sha256": "590704fc0c33c05184339cc6515b663a4a6286ac204e74b71ae068253dc5e9eb"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 3889473722,
    "id": "local-q8"
  },
  "wai-nsfw-illustrious::quality-fp16": {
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
    "files": [
      {
        "key": "modelPath",
        "file": "waiNSFWIllustrious_v140.safetensors",
        "url": "https://huggingface.co/Ine007/waiNSFWIllustrious_v140/resolve/597b3a43f33194abf0df44db060c7371c5da00a7/waiNSFWIllustrious_v140.safetensors",
        "bytes": 6938040682,
        "sha256": "bdb59bac77d94ae7a55ff893170f9554c3f349e48a1b73c0c17c0b7c6f4d41a2"
      },
      {
        "key": "vaePath",
        "file": "sdxl-vae-fp16-fix.safetensors",
        "url": "https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/207b116dae70ace3637169f1ddd2434b91b3a8cd/sdxl_vae.safetensors",
        "bytes": 334641162,
        "sha256": "235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1"
      }
    ],
    "bytes": 7272681844,
    "id": "quality-fp16"
  }
}
