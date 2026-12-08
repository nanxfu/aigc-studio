  # stable-diffusion.cpp 归因补丁（M5.3）
  
  本目录维护 `sd.cpp`（`leejet/stable-diffusion.cpp`）的两个 out-of-tree 补丁，用于给本机
  `sd-server` 增加「潜变量探针落盘」与「单步因果差分」能力，供宿主成图后复盘使用。
  
  ## 上游锚点
  
  | 项 | 值 |
  | --- | --- |
  | 仓库 | `https://github.com/leejet/stable-diffusion.cpp` |
  | 版本 | `master-1203-da1c031`（与 `models/_shared/sd-cpp.json` 的 `engine.releaseTag` 一致） |
  | 引擎包 SHA-256 | `01146642e16092308ac55cb1a34bd214ac177c4ec44d40023c605eea8bb4b36f`（win-vulkan-x64） |
  
  两个补丁都只挂在 DGL 的稳定扩展点上，不碰任何架构的 FlashAttention / SageAttention 内核。
  上游新增模型架构（SDXL / FLUX / Chroma / Wan / Qwen-Image / Z-Image）会自动受益。
  
  ## 补丁内容
  
  ### 0001-save-probe-latents.patch — 采样期潜变量探针
  
  与规划文档 §4.3 的描述有一处**关键差异**，已按上游真实结构实现：
  
  - 规划假设可直接在 `sample()` 的循环里抓 `ggml_tensor* x`。**在该 tag 上不成立**：
    `sample()` 是 DGL 算子（`src/dgl/ops/sampling.cpp`），循环变量是 `sd::Tensor<float>`，
    且没有暴露给外部遍历的钩子。
  - 上游已经提供了专用扩展点 `SamplingObserver`（`src/dgl/ops/sampling_observer.h`），
    `PreviewObserver` 就是它的参考实现。本补丁改为实现一个 `LatentProbeObserver`，
    通过 DGL 内建算子 `latent_probe(dir, steps, strength)` 注册。
  - 因此**零侵入采样循环**：只在 `before_prediction` 里把当前 `x_t` 拷一份落盘，
    不参与计算、不改张量、不影响随机数。
  
  产出的文件：
  
  | 文件 | 作用 |
  | --- | --- |
  | `src/dgl/ops/latent_probe.h` / `.cpp` | 观察者实现 + fp16 序列化 |
  | `src/dgl/bindings/latent_probe.h` / `.cpp` | DGL 绑定 `latent_probe(...)` |
  | `src/dgl/bindings/registration.cpp` | 两行：一个 include、一条 registry 注册 |
  
  **落盘格式**（`<strength>.stepNNN.latents.bin`，小端）：
  
  ```
  magic      8 字节  "SDCPPLT1"
  version    u32     1
  step       i32     采样步号
  sigma      f32     该步 sigma
  channels   i32
  height     i32
  width      i32
  payload    fp16 × (channels * height * width)
  ```
  
  维度顺序沿用 `sd::Tensor` 约定：`shape[0]` 是最连续维，即 `[width, height, channels]`。
  首步与末步不采：首步是纯噪声、末步已完全去噪，对「这条从句影响了构图/细节」都没有信息量。
  
  ### 0002-attribution-delta-endpoint.patch — 单步因果差分
  
  同样按上游真实结构实现，与规划的差异：
  
  - 规划要求新增 `POST /v1/attribution/delta` 路由。**上游已有通用 DGL 脚本端点**
    （`POST /sdcpp/v1/dgl/script`，见 `examples/server/routes_dgl.cpp`），
    再开一条专用路由等于重复造一套错误处理、鉴权、互斥与作业管理。
  - 本补丁改为注册一个 DGL 内建算子 `attribution::causal_delta(positive, ablated, latents)`，
    宿主用既有端点按需调用。它天然复用 DGL 的组件缓存（按 `{operation, params}` 命中），
    因此不会重新加载权重。
  
  | 文件 | 作用 |
  | --- | --- |
  | `src/dgl/ops/attribution.h` / `.cpp` | `run_causal_delta`：CFG 归一化打分 + 64×64 差分图 |
  | `src/dgl/bindings/attribution.h` / `.cpp` | DGL 绑定：读探针文件、遍历 predictor 列表、组装输出 |
  | `src/dgl/bindings/registration.cpp` | 两行：一个 include、一条 registry 注册 |
  
  **数学口径**：
  
  ```
  S(c_i) = || eps(x_t, P) - eps(x_t, P \ c_i) ||₂  /  || eps(x_t, P) - eps(x_t, ∅) ||₂
  ```
  
  分母**必须**取 `GuiderOutput.pred_cond` 与 `pred_uncond` 的差，不能取 `pred`：
  `pred` 已经过 CFG 合成（`pred = uncond + scale·(cond − uncond)`），
  拿它当条件预测会把 guidance 放大系数混进分母，不同 cfg 强度之间就不可比了。
  
  分母 ≤ 1e-6 时整次复盘标记 `degenerate`：CFG 为 0 或潜变量已收敛，
  任何比值都是噪声，绝不返回 `inf` / `nan`。
  
  DGL 内建名称：`attribution::causal_delta`
  
  | 参数 | 类型 | 说明 |
  | --- | --- | --- |
  | `positive` | Predictor | 原始（含 CFG）predictor；取其 `pred_cond` / `pred_uncond` |
  | `ablated` | Predictor 列表 | 删词后的 predictor，1–8 条 |
  | `latents` | String | 探针文件路径 |
  
  返回 `Dict`：`{ degenerate: bool, grid: int, results: [{ index, causal_score, map }] }`，
  `map` 是 64×64 f32 张量（值域 0..1）。
  
  ## 应用方式
  
  ```bash
  git clone --depth 1 --branch master-1203-da1c031 https://github.com/leejet/stable-diffusion.cpp
  cd stable-diffusion.cpp
  git apply /path/to/patches/sd-cpp/0001-save-probe-latents.patch
  git apply /path/to/patches/sd-cpp/0002-attribution-delta-endpoint.patch
  ```
  
  Windows 上直接用 `build.ps1`（内部完成 clone、打补丁、CMake 构建与产物收集）。
  
  ## 构建
  
  ```powershell
  pwsh patches/sd-cpp/build.ps1 -OutDir ./patches/sd-cpp/out
  ```
  
  前置条件：`git`、`cmake` ≥ 3.20、以及 MSVC 2022（或 clang/LLVM）；Vulkan SDK 由
  CMake 的 `SD_VULKAN=ON` 走系统驱动，不需要额外安装 SDK。脚本缺少任一工具时会**明确
  报错并说明要装什么**，不会静默跳过。
  
  ## 采样与差分的调用示例
  
  ```dgl
  # 1) 生成时挂探针
  observer = latent_probe(dir = "attribution-latents", steps = "0.25,0.55", strength = "job-123")
  latent = sample(start, sigmas, predict = predict, method = "euler", rng = rng, observer = observer)
  
  # 2) 复盘时按需差分（只有 VLM 筛出的 2–5 条疑点才跑）
  delta = attribution::causal_delta(positive = predict, ablated = [predict_without_clause_1], latents = "job-123.step008.latents.bin")
  ```
  
  ## 已知限制与维护须知
  
  - **补丁未经真实编译验证。** 生成补丁的环境没有 C++ 工具链（无 cmake / cl / g++），
    因此两个补丁只做到「对 pristine 上游树 `git apply` 干净通过」+ 静态一致性检查。
    首次真机构建时请重点核对下面几处。
  - 需核对的上游面：
    - `SamplingObserver` 的四个虚函数签名（`before_prediction` / `after_prediction` /
      `step_completed` / `end`）在 `src/dgl/ops/sampling_observer.h`；
    - `PredictionExecution::evaluate` 的返回字段 `pred_cond` / `pred_uncond`
      （`src/dgl/ops/predictor.h` + `src/runtime/guidance.h`）；
    - `DiffusionPredictionStep` 需要 `base` / `mask` 两个引用成员，构造时传了空 mask
      （`src/dgl/models/diffusion_prediction.h`）；若上游给 `mask` 加了默认值以外的语义，
      这里要跟着改。
  - `sd::Tensor` 的 `shape[0]` 是最连续维，探针读写与差分图都依赖这一点；
    上游若调整维度顺序，读写两端必须同时改。
  - 上游 `master` 分支变动频繁：rebase 时只要 `SamplingObserver` 与
    `PredictionExecution` 两个接口不变，两个补丁都不需要改。
  - CI 用 `.github/workflows/sdcpp-attribution-engine.yml` 在 Windows 上构建并跑
    `git apply --check`，以真实编译结果为准；该工作流产出的 zip 才是可信产物。
