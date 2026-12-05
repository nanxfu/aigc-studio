# 自适应硬件与运行校准引擎技术设计（Adaptive Runtime Calibration Engine）

日期：2026-12-04
状态：设计草案（待评审）
适用范围：本机 GPU（`local-gpu` / `sd-cpp`）为主，兼顾云端 Provider（`colab` / `private-worker` / `salad`）耗时对比

---

## 1. 背景与第一性原理

### 1.1 现状与缺口
当前系统在硬件适配与显存保护上已有较完整的**静态先验**与**单次 OOM 降档**能力：
- **静态先验**：`shared/gpu-benchmark.js` 提供 GPU 性能天梯字典、`evaluateDeviceCapability` 与 `evaluatePresetLocalFit`，用于估算 `estSeconds`、`vramNeedGb` 与 `ready / tight / unsupported` 判定。
- **启动预算与 OOM 降档**：`server/local-gpu/runtime.js` 提供 `localGpuBudgetOf`、`decideLocalGpuTuning` 与 `resolveLocalGpuTuning`；`server/providers/local-gpu.js` 在 OOM 后会通过 `nextOomTuning` 降档并将 `runtimeTuning` 持久化到 `local-gpu.json`。

但现有链路缺少**“从真实运行观测中持续校准”**的闭环：
1. **估算不会随使用变准**：同一台机器即使已稳定运行某个模型几十次，`evaluatePresetLocalFit` 仍返回静态查表值；新接入的估算型模型（如 `krea-2`、`moss-image`）无法用本机实测数据修正静态误判。
2. **OOM 降档粒度过粗**：当前 `runtimeTuning` 按 `(presetId, variantId)` 一刀切锁死低档位（如 `cpu` / `disk`），未区分画幅像素面积（例如 `1024²` 全速稳过、`1280²` 才 OOM），也无法在后台显存释放后自动恢复高速档位。
3. **缺少生成前耗时与切模型代价感知**：调整分辨率、步数或切换 12B 大模型时，用户看不到贴近本机真实速度的 ETA，也不清楚切换常驻模型会额外增加多少冷加载秒数。

### 1.2 为什么不引入重型 ML 训练
在单机个人桌面软件场景下，单个用户的样本量高度稀疏（每个 `模型 × 档位 × 画幅` 组合可能只有几次到几十次运行）。引入 PyTorch/ONNX 在线训练不仅增加包体积与维护成本、与生图争抢显存，且小样本极易过拟合和不可解释。

因此本引擎采用**贝叶斯先验 + 在线经验校准（Prior + Online Calibration）**：
- **纯 JS 实现**，零额外依赖、零显存占用、毫秒级计算；
- **完全可解释**：每条预估和档位决策都能向用户说明依据（例如“基于本机 6 次实测”）；
- **从第 1 次真实运行就开始收敛**，无数据或损坏时无缝回退到现有静态先验。

### 1.3 非目标（Non-Goals）
- 不上传任何硬件或使用遥测到外部服务器（100% 本地闭环）。
- 不修改现有 `shared/runtime-plans.lock.json` 的确定性执行方案约束，不绕过用户显式配置的 `paramsBackend` / `vaeTiling` / `offloadToCpu`。
- 不在后台自动替用户切换本机/云端 Provider（Phase 3 仅提供可点击的对比建议）。

---

## 2. 总体架构与数据流

```mermaid
flowchart LR
  A["Job 执行<br/>local-gpu/bridge.js<br/>jobs/progress.js"] -->|"完成 / OOM / 超时 / 取消"| B["遥测采集器<br/>server/runtime-calibration/collector.js"]
  B -->|"原子写入"| C[("本地账本<br/>&lt;userData&gt;/runtime-telemetry.json")]
  C --> D["在线校准引擎<br/>shared/runtime-calibration.js"]
  E["静态先验<br/>shared/gpu-benchmark.js"] --> D
  D -->|"动态 ETA & 切模冷加载代价"| F["前端生成面板 & 模型卡<br/>modelPickerLogic.js"]
  D -->|"按画幅动态选档 & 安全边界"| G["本地启动调优<br/>server/local-gpu/runtime.js"]
  D -->|"本机 vs 云端耗时对比 (Phase 3)"| H["Provider 路由提示"]
```

核心模块划分（保持 `shared/` 纯函数可测、`server/` 负责落盘与采集）：
- `shared/runtime-calibration.js`（新增，纯函数）：硬件指纹归一、EWMA 耗时更新、先验融合预测、显存安全边界更新与判定、`evaluatePresetLocalFit` 校准叠加。
- `server/runtime-calibration/store.js`（新增）：`<userData>/runtime-telemetry.json` 读写、版本校验、环形裁剪、原子写（复用 `server/fs-atomic.js`）与一键重置。
- `server/runtime-calibration/collector.js`（新增）：挂载到本机 GPU 生命周期与任务结束回调，提取观测指标并异步落盘（错误静默记日志，绝不阻塞主流程）。

---

## 3. Phase 1：本地运行观测账本（Telemetry Ledger）

### 3.1 存储位置与隔离键
- **文件路径**：`path.join(defaultDataDir(), 'runtime-telemetry.json')`（与 `local-gpu.json` 同级，受 `AIGC_STUDIO_DATA_DIR` 控制，测试隔离友好）。
- **硬件环境指纹 `deviceFingerprint`**：
  由以下字段归一后做短 SHA-256（前 12 位）生成：
  ```js
  // 示例：gpuName + vramMb + integrated + backend + engineVersion
  `${normalizeGpuName(gpuName)}|${Math.round(vramMb)}|${integrated ? 'igpu' : 'dgpu'}|${backend}|${engineVersion}`
  ```
  当用户更换显卡、切换 Vulkan/CUDA 后端或升级 `sd-cpp` 引擎版本时，自动落入新桶，旧设备数据不会污染当前校准。

### 3.2 数据结构（Schema v1）
采用**聚合统计桶（`buckets`）+ 有限环形样本（`recentSamples`，单桶最多保留 20 条）**结构，文件体积恒定在几十 KB 以内：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-04T02:00:00.000Z",
  "devices": {
    "a1b2c3d4e5f6": {
      "label": "AMD Radeon 880M (vulkan, master-1173-95bb623)",
      "lastSeenAt": "2026-12-04T02:00:00.000Z",
      "models": {
        "krea-2::local-q4": {
          "load": {
            "count": 4,
            "ewmaMs": 26400,
            "lastMs": 25100
          },
          "tunings": {
            "balanced": {
              "okCount": 12,
              "oomCount": 1,
              "stepPerMpEwmaMs": 1480,
              "overheadEwmaMs": 1200,
              "maxSafePixels": 1048576,
              "minOomPixels": 1638400,
              "lastOutcome": "ok",
              "lastUpdatedAt": "2026-12-04T02:00:00.000Z"
            }
          },
          "recentSamples": [
            {
              "ts": "2026-12-04T02:00:00.000Z",
              "tuningLevel": "balanced",
              "pixels": 1048576,
              "steps": 8,
              "batchSize": 1,
              "coldLoad": false,
              "loadMs": 0,
              "sampleMs": 11840,
              "totalMs": 13100,
              "vramFreeMb": 9200,
              "outcome": "ok"
            }
          ]
        }
      }
    }
  },
  "cloud": {
    "colab::krea-2": {
      "okCount": 5,
      "totalEwmaMs": 18200,
      "stepPerMpEwmaMs": 950,
      "lastUpdatedAt": "2026-12-04T02:00:00.000Z"
    }
  }
}
```

### 3.3 采集埋点设计
1. **冷加载耗时 `loadMs`**：
   - 在 `server/providers/local-gpu.js` 的 `switchRuntime` / `start` 链路记录 `sd-server` 从拉起进程到 `/health` 就绪的耗时，并标记下一次生成任务 `coldLoad = true`。
2. **采样与总耗时 `sampleMs` / `totalMs`**：
   - 在 `server/local-gpu/bridge.js` 的任务状态机中记录 `startedAt`、`firstStepAt`（如有进度回调）与 `finishedAt`。
   - 若用户主动取消（`cancelled`）或电脑休眠导致单次间隔异常（如单步超过 5 分钟），不纳入耗时统计，避免脏数据污染。
3. **OOM 事件**：
   - 在 `server/providers/local-gpu.js` 的 `downgradeRuntime`（`onOomDowngrade`）中同步上报当前失败的 `(presetId, variantId, tuningLevel, pixels, vramFreeMb)`，记录 `outcome: 'oom'`。

---

## 4. Phase 2：在线校准算法与显存安全边界

### 4.1 耗时预测模型（动态 ETA）

#### 物理分解公式
对于一次目标生成请求（画幅 $W \times H$、步数 $S$、批大小 $B$、是否切换模型 $c \in \{0, 1\}$）：

$$M = \frac{W \times H}{1024^2}$$

$$\hat{T}_{\text{total}} = c \cdot \hat{T}_{\text{load}} + \hat{T}_{\text{overhead}} + B \cdot S \cdot M \cdot \hat{k}_{\text{step}}$$

其中：
- $\hat{T}_{\text{load}}$：该模型在本机的冷加载耗时（毫秒）；
- $\hat{T}_{\text{overhead}}$：单次请求的固定编解码/VAE 开销（毫秒）；
- $\hat{k}_{\text{step}}$：在当前 `tuningLevel` 下，每百万像素、每采样步的耗时（毫秒 / step / MP）。

#### 离群值防御与 EWMA 在线更新
每次收到 `outcome === 'ok'` 的有效样本时，先算出本次观测的标准化单步耗时：

$$k_{\text{obs}} = \frac{\max(100, \text{sampleMs})}{B \cdot S \cdot M}$$

为防止前台玩游戏、系统休眠或瞬时 IO 抖动污染均值，当已有样本数 $n \ge 2$ 时，对 $k_{\text{obs}}$ 做温莎化截断（Winsorizing）：

$$k_{\text{clamped}} = \text{clamp}(k_{\text{obs}},\ 0.35 \cdot \hat{k}_{\text{old}},\ 2.5 \cdot \hat{k}_{\text{old}})$$

然后用指数加权移动平均更新（平滑系数 $\alpha = 0.35$，兼顾收敛速度与稳定性）：

$$\hat{k}_{\text{new}} = (1 - \alpha) \cdot \hat{k}_{\text{old}} + \alpha \cdot k_{\text{clamped}}$$

$\hat{T}_{\text{load}}$ 在 `coldLoad === true` 且 `loadMs > 0` 时按同样逻辑更新。

#### 先验与实测平滑融合
为了解决冷启动（$n=0, 1, 2$）时的波动，将实测值与 `shared/gpu-benchmark.js` 的静态先验 $T_{\text{prior}}$ 按样本数加权融合：

$$w = \frac{n}{n + 3}, \quad \hat{T}_{\text{fused}} = (1 - w) \cdot T_{\text{prior}} + w \cdot \hat{T}_{\text{calibrated}}$$

同时输出置信度标签供 UI 展示：
- $n = 0$：`prior`（“硬件估算”）
- $1 \le n \le 2$：`calibrating`（“本机初步校准”）
- $n \ge 3$：`calibrated`（“基于本机 N 次实测”）

### 4.2 动态显存安全边界（升级 `runtimeTuning`）

当前 `server/local-gpu/runtime.js` 的 `resolveLocalGpuTuning` 优先级为：
`显式用户配置 > local-gpu.json 持久化的 runtimeTuning > decideLocalGpuTuning 自动预算`。

升级后，在每个 `(deviceFingerprint, modelKey, tuningLevel)` 桶中维护两个边界值：
- `maxSafePixels`：该档位实测成功过的最大像素面积；
- `minOomPixels`：该档位触发过 OOM 的最小像素面积。

#### 边界更新规则
1. **成功时（`ok`）**：
   - `maxSafePixels = Math.max(maxSafePixels ?? 0, pixels)`
   - 若本次成功的 `pixels >= minOomPixels`（说明此前是偶发后台占显存导致 OOM，现在已恢复），将 `minOomPixels` 清除或上移（连续 2 次成功即清除旧禁区）。
2. **OOM 时（`oom`）**：
   - `minOomPixels = Math.min(minOomPixels ?? Infinity, pixels)`
   - 若 `maxSafePixels >= pixels`，将 `maxSafePixels` 收窄至 `Math.floor(pixels * 0.85)`。

#### 请求级动态选档逻辑
档位从快到慢排列为：`full` → `balanced`（CPU offload + VAE tiling）→ `disk`（磁盘换页 + offload + VAE tiling）。

当未设置用户显式覆盖时：
1. 先按现有 `decideLocalGpuTuning` 计算基础档位 `L0`。
2. 查账本：如果 `L0` 在当前请求像素面积 `pixels` 下满足 `pixels >= minOomPixels * 0.95`，则**在启动前直接自动升一级保护**（`full` → `balanced` → `disk`），避免重复撞墙。
3. 反之，如果此前因 `1280²` OOM 降过档，但当前用户选的是 `1024²` 且账本记录 `full`/`balanced` 在 `1024²` 下 `maxSafePixels >= 1048576`，则允许直接走高速档位，**不再被旧 OOM 永久拖慢**。
4. 兼容现有 `local-gpu.json` 的 `runtimeTuning`：仍保留写入以兼容旧逻辑，但在有校准边界数据时以细粒度边界为准。

### 4.3 回填 `evaluatePresetLocalFit`（修正静态误判）
在 `shared/gpu-benchmark.js` 的 `evaluatePresetLocalFit(preset, hardwareEvaluation, localGpu, calibration = null)` 中增加可选参数 `calibration`：
- **耗时替换**：若校准数据存在（$n \ge 1$），用融合后的 `estSeconds` 覆盖静态估算值，并附带 `estSource`（`prior` / `calibrating` / `calibrated`）、`sampleCount` 与 `coldLoadSeconds`（当目标模型不是当前常驻模型时返回）。
- **适配度修正**：
  - 若模型默认画幅（如 `1024²`）在本机实测稳定通过 `okCount >= 2` 且无 OOM，即使静态字典评为 `tight` 或 `unsupported`（例如新接入的 `krea-2` / `moss-image` 估算偏保守），可校准为 `verdict: 'ready'`，原因注明“本机实测可用”；
  - 若模型默认画幅即使在 `disk` 档位仍连续 OOM（`oomCount >= 2` 且 `okCount === 0`），自动降标为 `verdict: 'unsupported'`，提前提示用户改用小尺寸或云端。

---

## 5. Phase 3（可选延伸）：本机 vs 云端智能路由提示

复用同一份 `runtime-telemetry.json` 中的 `cloud` 分桶数据（从 `server/jobs/progress.js` 记录各云端 Provider 的真实出图耗时）：
- 当用户同时配置了本机 GPU 和至少一个可用云端 Provider（Colab / 自建 Worker / Salad），且满足以下任一条件时，在生成按钮附近展示轻提示：
  1. 本机预计耗时 > 90 秒 且 云端实测均值 < 本机预估的 35%；
  2. 本机在当前分辨率下命中 `minOomPixels` 禁区，且即使降到 `disk` 仍无成功记录。
- 提示提供一键切换操作（例如“本机预计约 2 分 20 秒且显存紧张，切至 Colab 预计约 18 秒”），由用户显式确认，不自动劫持。

---

## 6. 接口与前端集成点

### 6.1 服务端 API（遵循 `shared/contract.js` 的 `ROUTES` 单一来源）
- **读取校准快照**：
  - 在现有 `GET /api/local-gpu/config`（或新增 `GET /api/local-gpu/calibration`）中附带当前 `deviceFingerprint` 的聚合校准摘要（不含大体积 `recentSamples` 明细，仅返回各模型估算参数与安全边界，payload < 5 KB）。
- **重置校准数据**：
  - 新增 `DELETE /api/local-gpu/calibration`（支持按 `modelKey` 单模型重置或全量重置），供用户在升级显卡驱动、清理后台或实测异常后一键清零。

### 6.2 前端接入点
- `web/studio/modelPicker/modelPickerLogic.js`：将校准摘要透传给 `evaluatePresetLocalFit`。
- `web/studio/modelPicker/ModelCardOption.jsx` & `ModelPickerDetails.jsx`：
  - 展示“预计 ~XX 秒（本机 N 次实测）”与“切模型冷加载约 +XX 秒”；
  - 若触发静态→实测校准，显示简洁徽标（如“已实测适配”）。
- `web/studio/settings/LocalHardwarePanel.jsx`：
  - 增加“本机实测校准”区块：展示当前设备指纹下已校准的模型数量、平均速度与“清空校准数据”按钮。

---

## 7. 容错、性能与隐私边界

| 维度 | 设计约束 |
| :--- | :--- |
| **容错** | `runtime-telemetry.json` 缺失、JSON 损坏或 `schemaVersion` 不匹配时，记录 warn 日志并自动回退为纯静态先验，绝不影响生图。 |
| **并发安全** | 复用 `server/fs-atomic.js` 原子写（临时文件 + rename）与内存串行队列，避免连续任务完成时写坏文件。 |
| **性能开销** | 每次任务结束仅执行 1 次纯 JS 算术更新 + 1 次异步 JSON 写盘（< 2 ms），零 CPU/GPU 额外常驻开销。 |
| **隐私与安全** | 仅存本地 `<userData>`，不包含任何 Prompt 文本、图片路径或用户身份信息，只记录数值化性能指标。 |

---

## 8. 分阶段实施与验收计划

### 里程碑拆解
1. **M1（纯函数核心 + 单测）**：
   - 新增 `shared/runtime-calibration.js`：指纹生成、EWMA 截断更新、先验融合、安全边界状态机、ETA 预测。
   - 新增单测 `test/runtime-calibration.mjs`：覆盖冷启动过渡、离群值防污染、OOM 收窄与恢复、不同设备指纹隔离。
2. **M2（账本落盘 + 本机采集闭环）**：
   - 新增 `server/runtime-calibration/store.js` 与 `collector.js`。
   - 接入 `server/providers/local-gpu.js`（冷加载耗时、OOM 上报、动态选档）与 `server/local-gpu/bridge.js`（采样耗时上报）。
   - 在 `test/local-gpu-runtime.mjs` 补充端到端模拟测试：验证 `1280²` OOM 后自动规避，但 `1024²` 仍保持高速档位。
3. **M3（API + 前端展示与重置）**：
   - 扩展 `shared/contract.js`、`server/routes/local-gpu.js` 与 `evaluatePresetLocalFit`。
   - 更新模型卡、生成前 ETA 联动与 `LocalHardwarePanel.jsx` 的重置入口。
   - 跑通 `npm run build`、`npm run test:contract` 及客户端逻辑测试。
4. **M4（可选，Phase 3 云端路由提示）**：
   - 在 `server/jobs/progress.js` 补齐云端耗时采集，并在生成面板接入本机/云端耗时对比提示。
