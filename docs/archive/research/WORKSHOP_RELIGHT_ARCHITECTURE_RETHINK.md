# 重打光架构重选：从手工恢复材质到学习光照变换

> **日期**：2026-11-30。用户要求重新审视整条方案，而非继续修补法线/着色器。<br>
> **结论**：当前“独立预测几何/本征 → 手工去光 → PBR再着色 → 规则修边”具有结构性局限。保留为轻量粗预览及控制信号生成器；高质量主路线改为**源图条件的神经光照变换**。优先实跑已发布模型，不立即自训通用模型或把未发布论文列为产品能力。<br>
> **证据边界**：此前本机实际实验见 [`WORKSHOP_RELIGHT_SOTA_RESEARCH.md`](WORKSHOP_RELIGHT_SOTA_RESEARCH.md) §8–12；本轮新增网络来源、公开代码/权重核验与架构提案，**没有运行下面的新候选推理**。固定版本来源快照位于 `.tmp/relight-alternative-architecture-2026-11-30/sources.json`。<br>
> **产品约束**：允许约1秒一次调灯更新；首次准备和更新成本分别计量；AMD 880M本机不能假定能执行CUDA论文速度；人像、室内、室外、插画和游戏资产不能共享未经验证的泛化承诺。

## 1. 当前方案的局限属于哪里

当前路径近似为 `I → N/D/A/S/R → 修改光照 → 新图`。其中N/D/A/S/R由不同模型或启发式独立得到，往往不满足同一个场景、坐标、相机与成像模型：

1. **单图不可辨识**：深色条纹可能是材质、阴影、污渍或镜面环境。`I=A×S+R`并不能从一张图唯一解出A/S/R。增加滤波不能创造缺失信息；生成模型能提出合理解释，也不能保证恢复真实被挡细节。
2. **错误累积**：法线把纹理当起伏，底色把阴影烤入材质，2.5D高度场不知道背面遮挡。后续PBR越强，越会清楚渲染这些误差。屏幕空间GI不是补齐场外几何。
3. **手工乘法表达有限**：`I_target = I_source × gain`能保留源纹理，也会保留源硬阴影和亮发丝。近零像素不能凭有限gain恢复细节；新增高光、移除投影需要更丰富的加性或生成变换。
4. **几何代理被当作最终真相**：当前深度是归一化相对场，光球Z不是metric距离；聚光收束没有完整光锥朝向。它能表达用户意图，不能被当作可精确path trace的完整场景。
5. **预览与最终模型脱节**：图形学预览与另一模型的最终重绘没有天然一致性。更大模型不保证沿用灯位、阴影、颜色或人脸。多套renderer还增加后端语义差异。
6. **评估范围不足**：之前多为仓库生成样图和解析场景，有助定位错误，却不证明真实复杂照片可用。需要真实同场景多光照目标和固定失效样本。

前面的法线/边缘/高亮工作有用，但继续将同一架构局部调优作为高质量主线，预计收益会递减。此前应更早进行架构比较，而不是把更多试验图数量等同于产品成熟度。

## 2. 本轮网络核查：真正可借鉴的替代路线

### 2.1 几何只负责控制，学习模型负责成像

| 方法 | 第一方发布与机制 | 能否立即进入本项目实验 | 重要边界 |
| --- | --- | --- | --- |
| **PIXLRelight，Oxford，2026** | [论文][A1]、[官方代码][A2]、[权重][A3]已发布。源RGB与目标9通道 `A/S/R`融合，网络输出6通道gain/bias修整源图；目标条件可来自Cycles，而非直接把预测底色当成片 | **室内/全场景神经修整首测之一**。固定源码 `f8cb2dba4d08…`、权重 `5def370459c1…`；约2.56GB模型 | 代码MIT，权重CC-BY-NC-4.0。作者0.09s为RTX A6000单forward，不含几何、材质、分解或path tracing。主要室内；粗几何整体错误、强投影/镜面仍会传播。仿射头有助细节保持，**不是身份/结构绝不变化的保证** |
| **FreeLit，NYCU，2026** | [论文][A4]、[官方代码][A5]及Hub checkpoint已发布。light mask + 几何生成lightmap和粗结果，ControlNet扩散学习最终光效；有材质稳定和SSIM引导 | **局部彩灯/室内点亮首测之一**。源码 `46208e6d8fc4…`；checkpoint `8ca6237c2b11…` | 代码MIT；HF checkpoint没有本轮可读README/明确模型卡license，底模/依赖另核。不要下载约127.5GB整仓（含多个消融和优化器），只选推理组件。`--guidance_img target`使用目标真值是不可部署上界；正常测试只用input guidance。没有本项目1秒性能证据 |
| **ScribbleLight，CVPR2025** | [论文/项目][A6]、[代码][A7]有推理入口；法线和涂抹引导albedo-conditioned diffusion | 室内局部控制的成熟比较对象；不必只盯2026新论文 | scribble不是精确3D灯位；需要本征条件，纹理/授权/权重链单独核验 |
| **LightCtrl：Learning Latent Proxies，CVPR2026** | [论文][A8]明确提出不必完整dense intrinsic decomposition，用稀疏物理proxy与lighting-aware mask引导扩散 | **方法启发**，本轮未核实完整官方可下载推理包，不列可用模型 | 同名的GVCLab视频LightCtrl是另一篇工作。本文limitations仍有长距离投影、真实复杂场景、高光细节问题，不能宣称稀疏proxy解决所有物理误差 |
| **LGI：Joint Shadow Generation and Relighting，ICLR2026** | [官方论文][A9]以深度生成光照相关遮挡图，接bridge matching联合产生阴影和重打光 | **控制表示候选**，本轮未核实可下载官方推理checkpoint | 研究任务有shadow-free输入/合成场景条件，不能直接等同任意原图去旧影；论文明确logos可能失真 |

“神经修整”不是在当前着色器输出上再叠普通img2img就算完成。必须使用模型训练时定义的条件（如线性A/S/R、lightmap、shadow map），否则引导分布不一致，效果不可推定。

### 2.2 直接图像编辑：工程距离更近的现成候选

| 方法 | 可核验输入与发布 | 本项目优先级与边界 |
| --- | --- | --- |
| **FLUX.2 Klein Sun-Direction 4B/9B LoRA** | [作者模型卡][A10]、[光球renderer][A11]及[公开demo源码][A12]。原图/中性图 + 受目标方向照明的球体参考图；trigger `match the sun direction from the reference`。4B权重184,832,752字节，Apache-2.0卡；4B底模也是Apache | **室外日光方向第一优先工程烟测**：本项目已有Klein原生多参考图和LoRA装载。4B新增adapter约185MB，不需要先装整套重建系统。作者明确只训练室外、强原光需先overcast；v1色温/硬度/多灯控制不能夸大。实际公开交互demo是9B，4B版本有独立权重但仍须自行验证 |
| **Qwen-Image-Edit-2509 Relight LoRA** | [作者模型卡][A13]、[公开4步demo][A14]，约236MB relight文件，配Lightning；支持文字光向/光质编辑 | **泛场景生成重塑对照**。文字控制比精确灯位弱，和本项目Qwen-Image2.1文生/参考模型不是同一pipeline。不能只把该LoRA挂到当前Qwen2.1模型。必须使用对应2509 Edit底模与代码 |
| **Klein Relight Brush / De-light LoRA demo** | [公开Space源码][A15]先生成neutral图，再把画笔位置/颜色/尺寸转换成提示词。4步9B推理 | 有交互参考价值，**不是空间条件已经进入模型的证明**。本轮读到源码明确羽化mask只做preview，实际pipeline主要接prompt与processed image；不能拿拖动画笔界面声称精确pixel或3D控制。De-light LoRA卡为other、基于9B，不能自动当4B/宽松商用组件 |
| **GenLit，SIGGRAPH Asia2025** | [官方代码][A16]有checkpoint链接，把固定图像的光源轨迹作为视频生成条件 | 可用轨迹一致性对照。视频整段生成不是每次拖灯亚秒响应；官方许可/底模与资源分别核验。可以生成光照样本，但输出普通视频帧不等于可线性组合的OLAT基底 |

仓库接线核对：`worker/inference/loaders/diffusers.py`的Flux2Loader已经支持 `Flux2KleinPipeline(image=[PIL...])`与单LoRA；native reference并非常规img2img，不使用strength。Sun4B可低成本复用该基础，但当前仍没有实跑新的adapter或修改公共模型清单。

### 2.3 学习可重打光表示/光传输，而不是强求显式PBR完美

| 方向 | 第一方证据 | 适用与发布限制 |
| --- | --- | --- |
| **DiFaReli++，TPAMI2026** | [项目][A17]与[代码][A18]提供single-shot人像重打光、SH方向与cast-shadow控制，明确绕开准确本征分解要求 | 人像专用首测。README给checkpoint链接，代码MIT；需要DECA/FLAME、ArcFace、DiffAE、parsing等，第三方权重条款不同，且例程用256对齐脸。单网络步不含庞大的预处理 |
| **POLARNet / DynOLAT** | [POLARNet代码][A19]、[DynOLAT项目][A20]预测OLAT方向响应，再在线性空间组合，可调整多光强度 | **长期架构参考**。本轮POLARNet README明确checkpoint分发待后续；DynOLAT仓库仍在准备代码，不应列可立即部署模型。DynOLAT限定人体视频、先flat-light适配，旧影/彩光仍可能残留，VAE有细节限制 |
| **LuxRemix，CVPR2026** | [项目][A21]将室内光源拆成OLAT和ambient，可开关/调色/强度；多视图harmonization + 3DGS交互 | 当前公开“Code”跳到[数据集工具仓库][A22]，不是完整重打光模型权重。数据约12K场景、9.7TB、非商用研究，不为研究本功能直接下载全量。主要重混现有光源，不保证任意新增灯位 |
| **NeAR，CVPR2026** | [论文/项目][A23]、[推理代码][A24]和[权重][A25]已发布：单图变lighting-homogenized 3D latent，再用光照相关decoder输出可重打光3DGS | **游戏道具/3D资产专项候选**。Linux/CUDA扩展，约5.97GB已发布模型文件还不含全部依赖。HF权重卡Apache，但主仓库缺少根license，本轮不推定整链路同授权。重建资产可能改变形状/细节，不直接替换整张人像/室内照片 |
| **Neural Render Proxies，Disney/EGSR2026** | [官方项目][A26]从完整已知CG场景缓存光路样本，训练每场景轻网络，实现作者报告30–60Hz近似path tracing | 证明“低频准备光传输 → 高频调灯”可行；**并非从任意单张照片立即恢复代理**。需要已知静态场景、固定相机/材质。社区重实现不等于官方模型已可下载 |

同任务比较时，更老但已发布的成熟方案也保留：Neural Gaffer（物体、HDRI），Cosmos DiffusionRenderer（重型HDRI inverse/forward），当前IC-Light baseline。不能以论文年份或跨数据集指标替代同图测试。

## 3. 工业产品给出的额外约束

[Adobe Research 2026-11-10官方说明][A27]记录了三个与本项目直接相关的事实：

- 模型由大量同场景多光照合成样本训练，用户以画面灯位而非prompt精确操作。
- 初版约9秒预览，低分辨率预览与高质量成片曾有光照差异。
- 后续一步蒸馏改善了预览/成片照明一致性。

[Photoshop官方使用说明][A28]描述最多3盏灯、低分辨率预览、Done生成原尺寸，需联网且消耗生成额度。这证明成熟产品也在处理速度和一致性的权衡，**不证明其私有模型已开源、端侧执行或适用于我们的GPU预算**。

由此新增一个工程门槛：**让预览成为最终模型的低分辨率版本或蒸馏版本，并测量两者是否同灯位、同方向、同阴影**。同模型不同尺寸也不能自动保证一致；必须固定裁切/坐标/seed和条件尺度，实际对比。

## 4. 推荐替代方案：源图条件的神经光照变换

这是基于公开方法和本项目实验提出的工程组合，尚未实现或证明效果；不声称为新的SOTA算法。

```text
不可变原图 ──→ 源图编码/身份与细节锚点 ───────────────┐
               （仅真正源图独立的分支可缓存）         │
                                                      ↓
灯位/类型/颜色/强度 → 模型专用照明条件 → 神经光照变换 → 预览/成片
                           ↑                          ↑
                 深度/法线/粗PBR代理 ──────────────────┘
                 （提供控制先验与可选遮挡，不作为成片）
```

### 4.1 最重要的变化

1. **源图RGB始终进入模型**，不是先被预测albedo替换。几何和材质不准确时，模型仍可利用源细节；对黑暗区域、强投影的恢复仍需要先验，不保证真实。
2. **由训练好的模型学习旧光→目标光变换**，不再仅靠手工gain/shadow/rim规则组合成片。输出可采用RGB仿射修整和受约束残差；仿射与残差不天然保证身份，需要训练/评估。
3. **照明条件随adapter变化**：Klein用球体参考；PIXL用Cycles A/S/R；FreeLit用其lightmap/normal/mask；DiFaReli++用其face/shading/shadow/SH。不要将一张随意的PBR RGB代理当所有模型通用条件。
4. **一次准备缓存按内容和版本隔离**：源图hash、条件坐标、几何/模型/adapter版本。更换灯位只重新算照明条件；若模型源编码与光照条件融合，不能擅自缓存完整中间latent或拿旧KV当正确特征。
5. **所有编辑从同一原图起步**，避免最终图再次去光、再重打光累积细节漂移。中性化图是一份可比较的派生参考，不静默替换原始身份锚点。

### 4.2 交互分级

- **拖动中**：光源标记立即跟手，可显示当前低成本代理；代理明确是构图/灯位示意，不能暗示准确最终阴影。
- **停手后**：250–500ms防抖，将最后灯位送到相应神经模型；新请求使旧结果过期。目标约1秒级更新是GPU待测目标，不从4步或0.09s论文forward直接推断。
- **确认后**：同模型/同条件的更高分辨率输出；若另换质量模型，必须让用户重新看一次结果比较，不能声称精确复现预览。
- **轻端无GPU**：保留当前CPU/WebGPU保守光效，或复用已有云Worker进行神经更新。新方案的模型不会因为浏览器界面存在就能在浏览器本地推理。

### 4.3 局部保细节的提案与风险

可以研究 `output = source × gain + bias + residual`，输出残差由模型依据目标照明与源内容预测，同时加入源自重建、同一灯位往返、非光照区域稳定与配对多光照监督。低频gain可优先保留纹理；高频残差专门允许新投影/高光出现。

但要明确：将源图高频直接无条件加回，会把旧硬阴影边缘也带回；将照明敏感mask设得过窄，会阻止应出现的新投影；只用身份embedding不保证文字或皮肤细节。需要在训练和验收中显式覆盖这些反例，而非用保护规则全部锁死。

## 5. 自行提出的中期方向：缓存光响应，可选局部代理蒸馏

在用户长时间反复调同一作品时，可研究先为此作品准备一小组**共享几何/身份、曝光标定的光响应**，再在线性空间组合/插值或训练小型每图代理。这样把重计算放到低频准备，调灯只跑轻网络或合成。

### 5.1 物理成立的部分

对固定几何、材质、相机的被动线性光传输，结果可写为：

`I_linear = emission + Σ(light_radiance_j × response_j)`。

真正校准的单光贡献可叠加，包括相同固定场景中的投影、反射与多次反弹。色调映射与显示gamma必须在合成后统一执行；ambient/emission只算一次。

### 5.2 不能直接做的事

- **不能把数张普通扩散重打光成片直接相加**：每张可能带完整ambient、不同曝光和色调映射，身份/几何也可能不同。固定seed只是辅助，不等于物理一致。
- 现有点光位置不是有限方向环境光基底的同义词。任意近场灯位、投影锐度变化需要更多空间采样或可连续建模的light transport；简单交叉淡化会产生双影。
- 由中性图计算的 `J(light)-J(neutral)` 是局部差分响应，不是真正非负OLAT贡献；多灯和大幅变化可能超出有效域，不能宣称能量守恒。
- 预生成很多basis会消耗GPU时间、显存/磁盘；先做12–24个方向/少量强度的研究网格，不为每张用户图无条件准备几百个。

### 5.3 可测的版本

先选择一个已有表现合格的神经模型作teacher，固定源图和相机，产生受控条件网格。对 **未参与准备的灯位** 检查原始teacher与轻代理在方向、阴影移动、细节、色彩上的差异。若某区域插值不可靠，调用teacher追加采样；超域时退回teacher，不把不可靠近似显示为真实结果。

这是一个**可能需要训练/蒸馏的中期研发方向**，不是今天能凭缓存几张图交付的通用实时模型。应在现成模型烟测胜出以后考虑，优先不训练。

## 6. 立即可执行的替代路线对照

### 6.1 P0：现成模型，先证明画质增益

| 实验 | 输入/控制 | 为什么先做 | 退出条件 |
| --- | --- | --- | --- |
| **室外：Klein4B Sun-Direction** | 4张室外真实图；原图、作者overcast准备各一组；球参考左右/前/后方向，固定seed | 约185MB adapter；复用当前Klein参考图+LoRA基础，工程代价最低 | 光向不跟球、旧影不变或neutral明显改人则不默认；作者示例9B速度不能沿用4B本机数据 |
| **室内：PIXLRelight** | 先官方样例和官方Cycles条件；再4张本项目室内图，比较官方条件与现有轻代理条件 | 把神经修整是否能提高同图画质单独测清；无需立即自训 | 模型只是跟随错误代理或文字/细节失真则限制场景；记录forward、条件准备与总时延 |
| **室内局部光：FreeLit** | 官方eval四图，严格input SSIM guidance；选一个checkpoint并固定依赖 | 判断mask+几何lightmap是否优于手工最终shader；可查看新投影/反射 | 不用target真值引导；慢或需要GT通道则不标1秒可部署。weights授权须补齐 |
| **人像：DiFaReli++ vs 当前IC-Light** | 同一批强旧影人像，身份/发丝/帽子/眼镜固定裁切；SH方向和shadow控制 | 专用人脸路径检验去旧影收益，不再让室内模型替代人像模型 | 若只在256对齐脸好看、全幅接缝明显，则仅保留人像脸部用途；不掩盖预处理耗时 |
| **泛化编辑对照：Qwen Edit Relight** | 4类图同方向和光质文字；与其自身neutral设置比较 | 测复杂成片先验的上限与身份漂移，不把prompt当严格3D控制 | 若只是氛围滤镜、不能跟灯位，作为创意重塑备选而非精确布光 |

每个候选先4张，**最多两条并行模型路线**，不重新陷入十几个模型只核查不做决定。按工程现状，首轮建议 **Klein4B室外** 和 **PIXLRelight室内**；若重投影/新阴影是主需求，再以FreeLit替换PIXL的第二槽。高质量Cosmos保持HDRI对照，不直接默认“最大模型最好”。

### 6.2 验收不要继续只看生成样图

使用16张固定失败场景 + [WildRelight真实同场景HDR/环境图][A29]的小子集（CC-BY-4.0，30场景/196对）+ 可用的MIIW/VIDIT等官方测试。真实配对图需要记录曝光、对齐方式及运动遮罩；不能把时间变化的场景当绝对静态真值。

必要的检查：

1. **旧影是否真正移动/消除**、新投影是否落到合理接收面，不能只看全图亮度变化。
2. **细节保持**：人物身份/皮肤、文字logo、棋盘纹理、薄结构。原图高频回灌也必须接受旧影反例检查。
3. **连续控制**：相邻灯位平滑；强度/颜色响应单调；多灯线性仅在声明的有效域检查。
4. **预览/成片一致**：同一灯位、目标区域、高光、色彩；不同质量档结果要可比较。
5. **资源**：一次准备、首帧、每次更新、取消/切图、峰值、冷/热启动分别记录。本机AMD与云CUDA不能互相替代测速。

## 7. 这一轮的工程决定

- **停止把手工PBR再着色当高质量唯一主线**；已有核心保留粗预览、轻端fallback和条件产生用途，不继续靠轮廓/bump规则堆出旗舰效果。
- **先实跑源图条件模型**，使用正确官方条件接口。与当前方案同图对照赢了，再决定部署/压缩/蒸馏；未胜出不登记成产品默认。
- **按场景分流**，至少区分室外日光、室内局部光、人像、道具/3D资产。统一灯光状态不等于所有模型接受相同物理参数。
- **预览尽量与最终模型同源**；多个模型互换必须重看结果，拒绝“快预览确定后换大模型一定原样升级”的暗示。
- **一秒目标为待测更新预算**；先证明成片质量，准备模型缓存、低分辨率/少步或scene proxy加速。不能从官方单forward数字直接宣布本项目达标。

这轮完成公开检索、14仓库固定文本/许可证、7模型元信息与3个demo源码核对；只读，无新增权重下载、云卡启动或推理。研究快照404条目按原样记录，不因缺license推定可商用，也不因存在仓库就推定完整模型已发布。

[A1]: https://arxiv.org/abs/2605.18735
[A2]: https://github.com/mlfarinha/pixlrelight
[A3]: https://huggingface.co/mlfarinha/pixlrelight
[A4]: https://arxiv.org/abs/2607.13656
[A5]: https://github.com/nycu-acm/Freelit
[A6]: https://chedgekorea.github.io/ScribbleLight/
[A7]: https://github.com/chedgekorea/scriblit
[A8]: https://arxiv.org/abs/2603.15555
[A9]: https://proceedings.iclr.cc/paper_files/paper/2026/hash/7d7020e945935214d756cd9a65c43170-Abstract-Conference.html
[A10]: https://huggingface.co/eric-venti-seeds/Sun-Direction-Lora-Flux2Klein4B
[A11]: https://github.com/eric-venti-seeds/Sphere-Light-Render-ComfyUI
[A12]: https://huggingface.co/spaces/linoyts/sun-direction-flux2-klein/blob/main/app.py
[A13]: https://huggingface.co/dx8152/Qwen-Image-Edit-2509-Relight
[A14]: https://huggingface.co/spaces/multimodalart/Qwen-Image-Relight/blob/main/app.py
[A15]: https://huggingface.co/spaces/linoyts/FLUX.2-klein-relight-brush/blob/main/app.py
[A16]: https://github.com/sbharadwajj/genlit
[A17]: https://diffusion-face-relighting-pp.github.io/
[A18]: https://github.com/diffusion-face-relighting-pp/difareli-pp_code
[A19]: https://github.com/Rex0191/POLARNet
[A20]: https://zju3dv.github.io/DynOLAT/
[A21]: https://luxremix.github.io/
[A22]: https://github.com/facebookresearch/luxremix-dataset
[A23]: https://near-project.github.io/
[A24]: https://github.com/Luh1124/NeAR
[A25]: https://huggingface.co/luh0502/NeAR
[A26]: https://studios.disneyresearch.com/2026/07/01/neural-render-proxies-for-interactive-and-differentiable-lighting/
[A27]: https://research.adobe.com/news/decades-in-the-making-how-adobe-research-brought-relight-to-photoshop/
[A28]: https://helpx.adobe.com/photoshop/desktop/repair-retouch/clean-restore-images/relight-images-with-interactive-lighting-controls.html
[A29]: https://lez-s.github.io/wildrelight_proj/
