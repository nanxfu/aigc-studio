# MOSS-Image 与 Krea 2 九维实测及模型海报

日期：2026-12-03，北京时间 02:26–03:03 完成 GPU 批跑。
状态：两款模型各 9 张、合计 **18/18** 样本生成、Host 落盘及完整性检查通过；
模型卡海报、工作台九维预览与网站双语九宫格已补齐。模型发布级别保持
`registered / autoRecommend:false`，本记录不代替发布镜像验收或质量统计评估。

实施提交：`afd2ab0`（固定云端接入与首轮诊断）、`70c71fa`（九维样片、海报、工作台及网站展示）。
原图与 GPU 日志保存在本地 `bench-results/`，未提交；可分发的 WebP 预览及索引已随第二笔提交入库。
以下“待提交内容”指 `70c71fa` 提交前导出的 Git index 验证快照，测试结果对应这批实现。

## 题集与执行身份

题目唯一来源：`tools/bench-9dim-prompts.mjs`；与原七款模型保持相同英文提示词，
固定种子 `202601–202609`，每维每模型只生成一张，没有改提示词挑图。
涵盖文字海报、写实人像、空间关系、动漫动态、材质折射、中式美学、超现实融合、
3D 微缩和科幻尺度。完整题目见 [统一提示词](../../plans/MODEL_BENCHMARK_PROMPTS.md)。

- Krea 权限复查 HTTP 200；14 个文件、35,678,119,918 bytes 真实下载并逐文件校验。
  固定提交 `98e0fe118d17c9e3547fbb2e25acdbae2cadf7c7`，方案
  `turbo-cloud@1`，digest `56cb0917589054702b14248f2bcdaad454d39b355589bb492d942c1170139f0a`。
- MOSS 18 个文件、27,219,772,520 bytes 下载并校验，固定提交
  `f972bd4b4b9e3852133cc5da954d87bc32cd8fb9`，方案 `sft-cloud@1`，digest
  `d7b66827ed0a61a506b46d229255d8668d76371a593eb4d318f28f42aa58d523`。
- 同一 Salad RTX A6000 48GB 节点，先 Krea、再卸载切换 MOSS，没有跨设备混用性能数字。
  Host 使用 `private-worker` 方案；Salad 是此次租赁基础设施，未登记为发布镜像已验收。
- Python 3.11.14、torch 2.9.1+cu128、Diffusers 0.43.0、Transformers 5.23.0、
  Accelerate 1.15.0、PEFT 0.21.3、HF Hub 1.33.0、safetensors 0.8.0。
  内核 `6.18.58.1-microsoft-standard-WSL2`，CUDA 自检通过。
- 两者 BF16、CPU offload；MOSS 按维护方案使用 FP32 VAE。
  使用 `expandable_segments:False` 及 `HF_HUB_DISABLE_XET=1`，复用前轮诊断结论。
  120GiB 盘 / 48GiB RAM 是租赁请求，未当作模型最低资源保证。

每张图片都通过真实 `SessionManager` / `JobQueue.submitPrepared` → Worker HTTP →
SHA 校验下载 → PNG / `meta.json` 落盘；再检查输出 PNG 1024²、原图 SHA、
固定 prompt / seed、步数 / CFG、元数据与提交 plan digest 一致。Krea→MOSS 切换后
新模型重新固定下载与加载，其余维度复用热管线。

## 耗时与显存

尺寸均为 1024²，Krea 8 步 / CFG 0；MOSS 30 步 / CFG 3。
表中为 Worker 的推理秒数，包含模型各自的文本编码与 VAE 解码，不含下载及 Host 传输。

| 维度 | Krea 2 Turbo | MOSS-Image SFT |
| --- | ---: | ---: |
| 01 文字海报 | 48.56s | 68.66s |
| 02 写实人像 | 54.83s | 66.86s |
| 03 空间关系 | 48.18s | 66.71s |
| 04 动漫动态 | 54.26s | 68.41s |
| 05 材质折射 | 55.84s | 69.98s |
| 06 中式美学 | 47.98s | 66.51s |
| 07 超现实融合 | 50.99s | 68.12s |
| 08 3D 微缩 | 60.32s | 66.58s |
| 09 科幻尺度 | 49.24s | 66.28s |
| 九张中位数 | **50.99s** | **66.86s** |

Krea 首图端到端 485.375s，其中模型准备 429.8s；MOSS 首图端到端 389.681s，
模型准备 310.1s。两者各自后八张无重新加载。

观察到的 torch allocator 峰值：Krea **25,154 MiB（24.56 GiB）**，
MOSS **16,064 MiB（15.69 GiB）**。它不是最低可用显存或完整进程峰值，
不能据此承诺 24GB Krea 或 16GB MOSS。Host 资源采样保留原始值，未把宿主 RAM 当模型需求。
由于步数与架构不同，这组耗时不是相同步数的效率排名；与早期 T4 / L4 数据也不直接排名。

## 人工观察及局限

这是一组固定样本观察，不是多种子统计或经过匿名评分的盲测，未生成九维分数或总排名。

- 两款的 `BREW 2026` / `TOKYO ART MUSEUM` 拼写正确，完成指定三色和几何海报版式。
  该题是英文文字，不能代替中文密集长文本测试；MOSS 首轮中英海报另见 GPU 记录。
- 两款渔夫图均保留皱纹、胡茬、黄色雨衣和阴天光；Krea 画面更偏近距纪实，
  MOSS 显示更多码头与渔船环境。单张图不能据此承诺人像真实性或优劣。
- 左红杯、中笔记本与右侧多肉都出现；精确笔的角度与三物体间距未量化验收。
- 两款动漫图均有青色包裹、雨夜霓虹和人物动态；不是纯粹赛璐璐风格一致性测试。
- 两款材质图具备绿色瓶体、黑石、水花；MOSS 的切面更密集，Krea 轮廓较简洁，
  尚不能据单幅图确认物理折射严格正确。
- 江南样本有白墙黛瓦、雾、水道、舟灯和垂柳，未发现明显场景丢失。
- 两款透明鲸鱼融合体内森林与沙漠天空，但“油画厚笔触”在图中较弱。
- 两款均生成碗中拉面店与微缩人物；MOSS 额外强化了面条/筷子，超出提示词的部分细节。
- 科幻图均有山崖港口、飞船、前景小人物与烟雾；橙色服装等小尺度属性并非全部清楚遵循。

未覆盖多种子、2K、LoRA、参考/编辑、长达 4096 token 的提示词、采样中取消或其他 GPU。
不能从这些样本扩张模型的参考图、inpaint 或透明输出能力。

## 原始结果、海报和产品入口

- 批跑报告与 Worker 日志：`bench-results/krea-moss-9dim/2026-12-02T18-26-40-911Z/`。
- 18 张原图及参数：`bench-results/9dim/{moss-image,krea-2}/<dim>.{png,json}`。
- Host 原始图片 / 元数据位于报告目录 `workspace/outputs/`，每维 JSON 保留相对路径。
- 模型海报：MOSS 选第 01 维（文字海报），Krea 选第 02 维（写实人像），
  导出 112² WebP，分别 1,410 / 1,724 bytes，来自本轮实测原图。
- 工作台样片：`web/public/model-samples/{moss-image,krea-2}/`，每款 9 张 512² WebP；
  索引在 `web/studio/modelSamples.generated.js`，海报绑定在 `modelPickerLogic.js`。
- 网站样片：`site/public/assets/bench/{moss-image,krea-2}/`，中英文模型页新增九维展示区。
  页面沿用现有七模型 A/B 区，不把新设备数据混入旧性能表。

浏览器实查通过：工作台两款模型海报加载、每款 9 张可用预览、九格/单图切换；
网站中英文 18 张图片、键盘打开与 Esc 关闭放大、390 / 768 / 1440px 无横向溢出。
检查使用待提交内容的隔离副本，网站使用构建后的静态预览；没有发布部署网站。

## 代码验收

为排除共享工作区其他任务的未提交改动，从本批 Git index 导出隔离副本核验：

- `npm run models:check` 与 `npm run test:contract` 通过（契约组 5/5）。
- `node test/check-client-logic.mjs` 通过（102/102）。
- 根目录工作台和 `site` 目录的 `npm run build` 均通过。
- 原图 18 张的尺寸、SHA、固定提示词 / 种子、步数 / CFG、方案 digest 均通过；
  桌面与网站 36 份预览、两张海报及索引耗时对应一致。
- 在只有 MOSS / Krea 原始结果的临时目录运行定向构建，原有 13 款 / 117 张索引完整保留，
  18 张网站副本与桌面 WebP 逐字节一致。所选模型缺少任意原始结果时会停止，避免生成残缺索引。
- `node test/check-client-shell.mjs` 为 59/79，20 个用例报渲染不收敛。
  用未包含本批改动的 `15ddb40` 基线单独导出复跑，结果及失败用例完全一致；
  本批没有新增此组失败，也未改动该测试或相关渲染器。该基线问题仍待修复。

可复跑 GPU 探针的 JS / Python 语法检查与 `--dry-run` 通过；dry run 未创建资源。

## 复跑与资源清理

```powershell
node --env-file=.env tools/probes/bench-krea-moss.mjs --dry-run
node --env-file=.env tools/probes/bench-krea-moss.mjs
node tools/build-model-samples.mjs --models moss-image,krea-2 --site
```

第一条只检查配置，不租卡；第二条会新建一台 GPU 并覆盖对应九维输出。
脚本按同一组默认模型顺序批跑，准备超时、任务超时、中断与异常均会删除自己创建的容器；
不会删除其他任务的组。若需保留旧原图，先复制对应结果目录。
第三条只转换所选模型，保留其他模型已登记的样片索引，不要求重新下载其他模型原图。

首次创建 API 触发 15 秒超时，检查并清理后确认组不存在、无运行费用；探针改为
90 秒 API 超时后正常创建。成功组 `aigc-km9-df443aa8ed` 已删除并复查为 404。
按观察到的运行时长 × $0.397/h 估算 GPU 费用 **$0.2193**，不代替平台账单。

Krea 访问和出图的原阻挡已解除，两款目录均追加本轮正向历史证据。
自动推荐仍关闭，原因是实验源启动包、allocator 环境及设备资源边界没有完整纳入
已发布固定方案验收；不把完成九张图自动等同于 product / recommended 级别。
