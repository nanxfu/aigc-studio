# MOSS-Image / Krea 2 首轮接入记录

日期：2026-12-02。范围：云端实验接入、固定资产清单、离线验收与 GPU 探针入口。

两款模型已进入目录，均为单 `default` 档、`registered`、`autoRecommend: false`。
目前允许用户明确选择 Colab / 自建 Worker 发起文生图。2026-12-02 至 12-03 追加实测：
MOSS 已在 Salad 租用 A6000 上完成真实出图、热缓存与 Host 图片/元数据链路；Krea 首轮被 HF
仓库授权阻挡，获准后也完成相同链路。详见 [GPU 实测与分配器修复](KREA2_AND_MOSS_IMAGE_GPU_VALIDATION_20261202.md)
和 [两款模型九维测试与海报](KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)。
实验节点证据未等同已发布镜像验收，自动推荐仍关闭。

2026-12-03 更新：用户已获得 Krea-2-Turbo 权限，现有 Token 访问固定提交配置文件返回
HTTP 200；下方 403 仅为首轮历史状态。已复用 `tools/bench-9dim-prompts.mjs`
的统一提示词和种子完成 18/18 张，模型卡海报、工作台预览和双语网站均已补齐。
Krea 的固定文件、Host 图片/元数据链路已通过；首轮三张海报没有冒充九维题集。

## 固定源与下载量

| 模型 | 固定提交 | 运行文件 | 文件合计 |
| --- | --- | ---: | ---: |
| MOSS-Image SFT | `f972bd4b4b9e3852133cc5da954d87bc32cd8fb9` | 18 | 27,219,772,520 bytes（约 25.35 GiB） |
| Krea 2 Turbo | `98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7` | 14 | 35,678,119,918 bytes（约 33.23 GiB） |

文件字节数、LFS SHA-256 与普通 Git blob SHA-1 来自 Hugging Face 的
`/api/models/<repo>?blobs=true`。首轮为服务端元数据核对；追加 GPU 实测已完整下载并校验
MOSS 的 18 个文件和 Krea 的 14 个文件。
实际 Worker 在加载前固定 revision 下载，再逐文件核验字节数与哈希，错误即停止。
Krea 的重复单文件 `turbo.safetensors` 不进入 Diffusers 清单。

源：

- [MOSS 固定仓库](https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT/tree/f972bd4b4b9e3852133cc5da954d87bc32cd8fb9)
- [Krea 固定仓库](https://huggingface.co/krea/Krea-2-Turbo/tree/98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7)
- [Diffusers 0.43.0](https://pypi.org/project/diffusers/0.43.0/)：本轮读取其 wheel，确认包含 `Krea2Pipeline` 与 `Krea2Transformer2DModel`。

## 与原规划的核对差异

1. **Krea 当前为 gated（`auto`）**。未授权请求配置文件返回 401。目录置 `gated: true`；
   Host 在没有配置 HF Token 时拒绝提交，真实许可访问权仍由 HF 服务验证。Token 存在不等于已获授权。
2. **Krea Turbo 使用 `guidance_scale=0`**。官方例子与 Diffusers 0.43.0 的实现均如此；
   其公式为 `cond + scale * (cond - uncond)`，因此 1 会开启额外 CFG 分支。首轮固定 0，隐藏无效负向词。
3. **VAE 不能按家族名称直接复用**。MOSS 快照 VAE 是 249,521,372 bytes；Krea VAE 是
   507,591,892 bytes。它们分别与当前 Klein 4B / Qwen-Image 2.1 的已登记文件摘要不同。
   本轮按各自官方快照登记，待转换和数值验收后再决定资产复用。
4. **MOSS 需要新运行环境**。官方要求 torch ≥2.9、Transformers ≥5.3；原私有镜像 torch 2.6
   不适用。MOSS 方案固定 `torch==2.9.1`、`torchvision==0.24.1`、`transformers==5.23.0`，
   Diffusers 固定 0.43.0。Colab 按方案安装；自建 Worker 使用独立环境，loader 在下载前检查依赖。
   这组组合已在隔离 A6000 上取得真实出图证据；公共镜像基线没有升级，发布镜像尚待验收。
5. **Salad / 本机 / Krea 2K 延后**。Salad 镜像没有固定方案验收证据；当前 sd.cpp 引擎
   也未完成升级回归，因此不登记可执行本地方案。Krea 首轮提供 768 / 1024 预设，
   手工尺寸范围 256–1280、16 对齐；MOSS 为 256–1536、16 对齐。宽高范围只表示输入能力，
   不代表任意面积均已证实可用。两者均保持每卡显存与 RAM 门槛未知。

## 实现边界

- `models/moss-image.json` 与 `models/krea-2.json` 为唯一可编辑的模型维护源，摘要进入
  `shared/runtime-plans.lock.json`，既有模型的兼容快照保持一致。
- 新模型启用 `requiresRuntimePlan`：普通界面和旧形状请求也必须在 Host 绑定固定方案，
  不能走未固定 revision 的 legacy preload。显式选择允许实验执行；按档位自动推荐继续拒绝。
- MOSS 使用内置的固定上游精简管线，保留 Apache-2.0 许可与修改记录。
  自定义 DiT、scheduler、文本编码器、tokenizer、FP32 VAE 显式从校验后的本地目录加载，
  不加载远程 Python。默认 CFG 3、30 步、shift 5、负向分支跳过第 22 层。
- Krea 使用原生 `Krea2Pipeline`，BF16 + CPU offload，8 步，保留仓库原生 Turbo 调度器。
- 两者首轮仅声明文生图，参考图、图生图、inpaint、透明输出、适配器均不开放。
- MOSS 输入包络为 16,000 字符，客户端、Host 和 Worker 使用同一模型范围；实际 tokenizer
  仍限制为 4,096 token（含模板），字符数不是 token 计数。长布局 JSON 可以直接粘贴。
- Krea 模型卡和创作面板展示双语许可说明；仅允许自用 Worker / Colab 的当前路线，
  未加入公共托管 API 或 Salad 池。营收及托管 API 条款沿用规划中的许可边界。
- MOSS 上游没有标准回调，本地增加 Diffusers 步进回调供进度上报；出图进度、热缓存与
  Host 元数据已实测，采样中取消、实时预览与资源最低门槛仍需独立验收。

## 验证

- `npm run models:build -- --update-plan-lock`、`npm run models:check`、`npm run test:contract`。
- Worker 单测包含新 loader 的 BF16 / CPU offload、原生类缺失、OOM / gated、不执行远程代码、
  依赖预检、SLG / shift 透传、长提示词和 16 对齐边界。
- Host 固定方案测试、Host HTTP 端到端回归、客户端逻辑 / 表单 / 对话渲染、源码包与探针打包检查。
- Edge 浏览器检查 MOSS 长 JSON 保留、Krea 中英文许可说明、浅色 / 深色和页面溢出。
- 根目录工作台 `npm run build`、`site` 目录 `npm run build`。

首轮测试状态：契约组 5/5、Host 固定方案 11/11、Host HTTP 端到端 65/65、Agent 28/28、
源码包 16/16、探针打包 8/8、客户端逻辑 102/102、对话渲染 39/39；Worker 全套通过。
客户端外壳最近一次为 78/79，剩余英文设置页用例在并发设置组件调整后找不到旧控件节点；
本轮未覆盖修改该设置页及其测试。工作台和网站构建均通过。
九维样片批次的隔离测试及 `15ddb40` 基线对照，另见 [九维记录的代码验收](KREA2_AND_MOSS_IMAGE_9DIM_20261203.md#代码验收)。

本机只有 CPU 版 torch 2.8，没有本地 CUDA GPU。追加云端 GPU 实测已取得 MOSS 样张、
加载与稳态耗时、allocator 峰值、Host 元数据证据；追加九维测试也已取得 Krea 对应证据。
统计盲评、其他尺寸 / 设备与采样中取消仍待执行。
本机额外尝试过微型 DiT CPU 算术探针，但当前全局 Diffusers 0.39 / PEFT 0.14 依赖不匹配，
在 import 阶段停止；没有改写全局 Python 依赖，也未把该探针记为通过。

## 下一轮实测入口

下面命令会启动用户自己的 Colab 会话并消耗对应额度；这些 Colab 命令未执行。
用户授权后的实测使用 Kaggle 硬件探针与 Salad 隔离容器，见上方 GPU 记录。

```powershell
node tools/accept-runtime-cloud.mjs --provider colab --model moss-image --gpu A100 --job-timeout-minutes 30 --run-timeout-minutes 90
node tools/accept-runtime-cloud.mjs --provider colab --model krea-2 --gpu A100 --job-timeout-minutes 30 --run-timeout-minutes 90
```

可追加 `--prompt-file <UTF-8 文件>` 与 `--size 1024`，用于海报 / JSON 布局对照。
探针按模型能力决定是否测试参考图，文生图模型只跑首图和热重复；保留真实元数据、
固定方案身份、资源采样和清理结果。报告写入 `bench-results/runtime-cloud/`。
Krea 盲测需另与 Z-Image / Klein 9B 使用相同提示词集对照，未以首图成功替代质量结论。

MOSS 本机 GGUF 和引擎升级仍需独立完成固定资产校验，以及 RealVisXL / Klein / Z-Image /
Qwen 的既有本机出图和参考图回归，通过后再补本机方案。
