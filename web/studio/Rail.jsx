/**
 * 左侧创作面板（表单式）。
 *
 * 分区按内容分组；接收 { t, ui, form, actions }。
 *
 * 0.13.0 布局（320px 单轨，自上而下）：
 *  1. 提示词：输入框 / 英译与润色 / 空白态灵感示例 / 润色建议。
 *  2. 参考图 / 底图（按模型能力使用原生多图参考或单图整图重绘）。
 *  3. 画面设置：标题栏实时显示当前像素读数；5 个画幅比例 → 「自定义宽高」折叠。
 *  4. 高级设置（折叠）：排除项仅在当前模型/CFG 可用时出现；步数、CFG、随机种子。
 *  5. 页脚：生成张数 1~4 → 立即生成 → 规格摘要。
 *
 * 阶段十五 Phase A1：面板顶部在有未提交修改时显示「已修改… · 尚未生成」+
 * 「恢复原参数」，替代原来的「正在微调：{prompt}」行（两者互斥）。
 *
 * 主表单承接文本生图、原生多图参考和单图底图整图重绘；画布处理入口在舞台动作坞。
 *
 * M2.6（导入图焦点隔离）：舞台停在裸导入图或其无参数放大产物时，整块表单与本面板
 * 页脚一起 `inert`（字段值原样保留），顶部换成锁定引导 + 「新建创作」出口；
 * 判定布尔值来自组合层 `library.importLocked`。
 */

import React from 'react'
import { LIMITS } from '../../shared/contract.js'
import { localGpuAssetOf } from '../../shared/local-gpu-ui.js'
import { promptMaxCharsOf } from '../../shared/models-guide.js'

import { COUNT_OPTIONS } from '../constants.js'
import { clampSize } from '../logic/clamp.js'
import { formSectionChangesOf, styleLoraChangedOf } from '../logic/form.js'
import { formatText } from '../logic/format.js'
import { presetLabelOf } from '../logic/generate.js'
import { referenceListOf } from '../logic/reference.js'
import { imageToolParametersOf, imageToolRangesOf, toolPromptPlaceholderOf } from '../logic/imageTool.js'
import { controlFeatureEnabled, controlFingerprintOf, controlModesOf } from '../logic/control.js'
import { Icon } from './icons.jsx'
import { PanelModeTabs } from './PanelModeTabs.jsx'
import { ControlSection } from './rail/ControlSection.jsx'
import { FrameSection } from './rail/FrameSection.jsx'
import { Mesh3DForm } from './rail/Mesh3DForm.jsx'
import { ParamsSection } from './rail/ParamsSection.jsx'
import { PromptSection } from './rail/PromptSection.jsx'
import { ReferenceSection } from './rail/ReferenceSection.jsx'
import { PoseSection } from './rail/PoseSection.jsx'
import { StyleSection } from './rail/StyleSection.jsx'
import { useOptionalStudioContext } from './StudioContext.tsx'
import { generateOriginRef } from './studioDomRefs.js'
import { ToolAdvancedParameters } from './stage/ToolAdvancedParameters.tsx'

export function Rail(props) {
  const ctx = useOptionalStudioContext()
  const { t, isEn, ui, form, actions, library, embedded, compute, imageTool } = { ...(ctx || {}), ...props }
  const imageToolEditing = Boolean(imageTool?.editorOpen && imageTool?.activeTool?.id === 'inpaint')
  const [inpaintAdvancedOpen, setInpaintAdvancedOpen] = React.useState(false)
  React.useEffect(() => {
    if (!imageToolEditing) setInpaintAdvancedOpen(false)
  }, [imageToolEditing])
  const mesh3dMode = ui?.panelMode === 'mesh3d'
  // 线稿/草图参考（Phase 2.4）：放开 SDXL ControlNet 的 lineart / scribble / canny 模式，
  // 与姿势库（depth）在左栏并列展示，各自独立响应状态与未提交变更圆点。
  const sketchControlModes = React.useMemo(
    () => controlModesOf(form?.activePreset).filter((item) => item !== 'depth'),
    [form?.activePreset],
  )
  // Studio 的外壳已经包了 .ofs-panel；embedded 时这里只提供内容，避免嵌套卡片。
  const mesh3dContent = (
    <Mesh3DForm
      t={t}
      ui={ui}
      form={form}
      actions={actions}
      library={library}
      compute={compute}
      locked={Boolean(library && library.importLocked)}
    />
  )
  if (mesh3dMode) {
    return embedded ? (
      mesh3dContent
    ) : (
      <aside className="ofs-panel ofs-panel--mesh3d">
        <PanelModeTabs
          t={t}
          mode={ui?.panelMode || 'form'}
          setMode={ui?.setPanelMode}
          onNewCreation={actions?.newMesh3dCreation}
          creationMode="mesh3d"
          switchCreationMode={actions?.switchCreationMode}
        />
        {mesh3dContent}
      </aside>
    )
  }
  if (imageToolEditing) {
    const toolPresets = Array.isArray(imageTool.toolPresets) ? imageTool.toolPresets : []
    const toolPreset = imageTool.effectivePreset || toolPresets.find((item) => item.id === imageTool.presetId)
    const defaults = imageToolParametersOf(toolPreset)
    const { stepsRange, cfgRange } = imageToolRangesOf(toolPreset)
    const changedCount = [
      String(imageTool.seed ?? '').trim() !== '',
      imageTool.negativeActive && imageTool.negativePromptEdited,
      stepsRange && imageTool.steps != null && imageTool.steps !== defaults.steps,
      cfgRange && imageTool.cfg != null && imageTool.cfg !== defaults.cfg,
      Boolean(imageTool.styleLora),
    ].filter(Boolean).length
    const targetPrompt = typeof imageTool.target?.prompt === 'string' ? imageTool.target.prompt : ''
    const promptPlaceholder = toolPromptPlaceholderOf({
      t,
      toolId: 'inpaint',
      targetPrompt,
    })
    function resetAdvancedParameters() {
      imageTool.setSeed('')
      if (imageTool.negativeActive && imageTool.negativePromptEdited) imageTool.resetNegativePrompt()
      if (stepsRange) imageTool.setSteps(String(defaults.steps))
      if (cfgRange) imageTool.setCfg(String(defaults.cfg))
      if (imageTool.styleLora) imageTool.setToolLora(null)
    }
    const toolContent = (
      <>
        <div className="ofs-inpaint-head">
          <button type="button" className="ofs-text-action" onClick={imageTool.closeTool}>
            <Icon name="chevronLeft" size={14} />
            {t('studio.imageTool.backToCreation')}
          </button>
          <button
            type="button"
            className="ofs-icon-btn"
            aria-label={t('studio.imageTool.exit')}
            title={t('studio.imageTool.exit')}
            disabled={imageTool.submitting}
            onClick={imageTool.discardTool}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className="ofs-inpaint-scroll">
          <div className="ofs-inpaint-model-row">
            <span className="ofs-tool-preset-label">{t('studio.imageTool.presetLabel')}</span>
            {toolPresets.length > 1 ? (
              <select
                className="ofs-tool-select"
                value={imageTool.presetId || ''}
                aria-label={t('studio.imageTool.presetLabel')}
                onChange={(event) => imageTool.selectPreset(event.target.value)}
              >
                {toolPresets.map((item) => (
                  <option key={item.id} value={item.id}>{presetLabelOf(item)}</option>
                ))}
              </select>
            ) : toolPreset ? <span className="ofs-tool-preset-name">{presetLabelOf(toolPreset)}</span> : null}
          </div>
          <label className="ofs-inpaint-prompt">
            <span className="ofs-tool-label">{t('studio.imageTool.promptLabel')}</span>
            <textarea
              rows={3}
              value={imageTool.prompt || ''}
              placeholder={promptPlaceholder}
              aria-label={t('studio.imageTool.promptLabel')}
              onChange={(event) => imageTool.setPrompt(event.target.value)}
            />
          </label>
          <label className="ofs-inpaint-strength">
            <span className="ofs-inpaint-strength-label">
              <span className="ofs-tool-label">{t('studio.imageTool.strengthLabel')}</span>
              <b className="ofs-tool-readout">{Number(imageTool.strength || 0).toFixed(2)}</b>
            </span>
            <input
              type="range"
              min={LIMITS.strength.min}
              max={imageTool.strengthMax || LIMITS.strength.max}
              step={LIMITS.strength.step}
              value={imageTool.strength || LIMITS.strength.default}
              aria-label={t('studio.imageTool.strengthLabel')}
              onChange={(event) => imageTool.setStrength(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="ofs-tool-advanced-toggle ofs-inpaint-advanced-toggle"
            aria-expanded={inpaintAdvancedOpen}
            aria-controls="ofs-inpaint-advanced"
            onClick={() => setInpaintAdvancedOpen((open) => !open)}
          >
            {t('studio.imageTool.advanced')}
            <span className={changedCount ? 'ofs-tool-advanced-state is-changed' : 'ofs-tool-advanced-state'}>
              {changedCount
                ? formatText(t('studio.imageTool.advancedChanged'), { count: changedCount })
                : t('studio.imageTool.advancedRecommended')}
            </span>
            <Icon name="chevronDown" size={12} />
          </button>
          {inpaintAdvancedOpen ? (
            <ToolAdvancedParameters
              {...imageTool}
              t={t}
              effectivePreset={toolPreset}
              id="ofs-inpaint-advanced"
              changedCount={changedCount}
              advancedHasOverrides={changedCount > 0}
              onCountChange={imageTool.setCount}
              onNegativePromptChange={imageTool.setNegativePrompt}
              onResetAdvanced={resetAdvancedParameters}
              onSeedChange={imageTool.setSeed}
              onStepsChange={imageTool.setSteps}
              onCfgChange={imageTool.setCfg}
              onToolLoraChange={imageTool.setToolLora}
              onResetNegativePrompt={imageTool.resetNegativePrompt}
            />
          ) : null}
        </div>
        <div className="ofs-inpaint-foot">
          <div className="ofs-qty-row">
            <span className="ofs-qty-label">{t('studio.imageTool.countLabel')}</span>
            <div className="ofs-qty" role="group" aria-label={t('studio.imageTool.countLabel')}>
              {Array.from({ length: 4 }, (_, index) => index + 1).map((count) => (
                <button
                  key={count}
                  type="button"
                  className={imageTool.count === count ? 'ofs-qty-option is-on' : 'ofs-qty-option'}
                  aria-pressed={imageTool.count === count}
                  onClick={() => imageTool.setCount(count)}
                >{count}</button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="ofs-btn is-primary ofs-generate"
            disabled={!imageTool.canSubmit || imageTool.submitting}
            aria-busy={imageTool.submitting ? 'true' : undefined}
            onClick={imageTool.submit}
          >
            <Icon name="sparkles" size={16} />
            {t('studio.imageTool.submit')}
          </button>
          {imageTool.submitBlockedKey ? (
            <p className="ofs-hint ofs-tool-blocked" role="status">{t(imageTool.submitBlockedKey)}</p>
          ) : null}
        </div>
      </>
    )
    return embedded ? toolContent : <aside className="ofs-panel ofs-panel--form ofs-panel--inpaint">{toolContent}</aside>
  }
  // 3D 表单不消费扩散字段（prompt / steps / cfg…），先于 2D 表单的派生计算返回，
  // 避免在只有 3D 参数的最小 props 下读取未定义的提示词。
  const {
    advancedOpen,
    toggleAdvancedOpen,
    setAdvancedOpen,
    negativeOpen,
    setNegativeOpen,
    panelMode: mode,
    setPanelMode: setMode,
  } = ui
  // 业务路径由 useStudioUi 的 toggleAdvancedOpen 更新并持久化；
  // 预览 / 测试只注入 setAdvancedOpen 时退化为纯本地切换。
  const toggleAdvanced = typeof toggleAdvancedOpen === 'function'
    ? toggleAdvancedOpen
    : () => setAdvancedOpen((open) => !open)
  const {
    form: fields,
    patchForm,
    ratioId,
    activePreset,
    framePreset,
    applyRatio,
    applyResolutionTier,
    applyCustomSize,
    applyCfg,
    resetSeed,
    negativeActive,
    negativeHint,
    refineGroups,
    refineOriginPrompt,
    refineSelectedIds,
    refineNotice,
    dismissRefineNotice,
    enhancing,
    mergingRefine,
    enhance,
    translating,
    translate,
    translatingI2v,
    translateI2v,
    toggleRefineOption,
    clearRefineSelection,
    applyRefineTweaks,
    restoreRefineOrigin,
    toggleRefine,
    // L1 提示词智能：联想候选 / 质检结果 / 一键修复（usePromptTags 聚合而来）。
    promptStyle,
    trackCaret,
    tagSuggestions,
    tagSuggestOpen,
    tagSuggestIndex,
    tagSuggestStyle,
    tagSuggestMove,
    tagSuggestClose,
    tagSuggestHover,
    fetchTagSuggestions,
    lintIssues,
    promptAnnotations,
    promptTerms,
    promptTelemetry,
    lintFixAllCount,
    lexiconStatus,
    clipBudget,
    dismissLintIssue,
    applyLintRecommendation,
    applyAllLintRecommendations,
    applyAnnotationFix,
    englishPromptHint,
    newCreation,
    draftView,
    cleanBaseline,
    // 原生参考图槽（阶段十五 Phase C2）：能力位、切换目标名与契约上限。
    referenceSupported,
    referenceSwitchLabel,
    referenceMax,
    setControl,
    clearControl,
  } = form
  const { sending, generate, restoreOriginal } = actions

  const hasPrompt = fields.prompt.trim().length > 0
  const currentWidth = clampSize(fields.width)
  const currentHeight = clampSize(fields.height)
  const frameSizeText = `${currentWidth} × ${currentHeight}${
    fields.hiresFix ? ` · ${t('studio.rail.sizeTier.hiresFixShort')}` : ''
  }`

  // 未提交草稿（1A 多作品草稿）：顶部不再堆文字状态条；改用分组标题旁的就地变化点 + 页脚
  // 「恢复原参数 + 生成新图」对偶按钮直接传达当前修改范围与提交后果。
  const draftSource = draftView && draftView.active && draftView.source ? draftView.source : null
  const draftActive = Boolean(draftView && draftView.active && draftView.source)
  const canRestore = Boolean(draftSource) && typeof restoreOriginal === 'function'
  const originPatch = form.origin && form.origin.patch && typeof form.origin.patch === 'object'
    ? form.origin.patch
    : null
  const sectionChanges = (() => {
    if (!draftActive) {
      return { prompt: false, references: false, frame: false, negative: false, advanced: false, count: false, preset: false }
    }
    if (typeof cleanBaseline === 'string' && cleanBaseline) {
      return formSectionChangesOf(fields, cleanBaseline)
    }
    const refCount = referenceListOf(fields.references).length
    const originWidth = Number(originPatch?.width)
    const originHeight = Number(originPatch?.height)
    const originSteps = Number(originPatch?.steps)
    const originCfg = Number(originPatch?.cfg)
    const originSeed = typeof originPatch?.seed === 'string' ? originPatch.seed.trim() : ''
    const currentSeed = String(fields.seed ?? '').trim()
    return {
      prompt: Boolean(originPatch && typeof originPatch.prompt === 'string' && originPatch.prompt.trim() !== fields.prompt.trim()),
      references: refCount > 0,
      frame: Boolean(originPatch && ((Number.isFinite(originWidth) && originWidth !== currentWidth) || (Number.isFinite(originHeight) && originHeight !== currentHeight))),
      negative: Boolean(originPatch && typeof originPatch.negative === 'string' && originPatch.negative.trim() !== String(fields.negative ?? '').trim()),
      advanced: Boolean(originPatch && ((Number.isFinite(originSteps) && originSteps !== Number(fields.steps)) || (Number.isFinite(originCfg) && originCfg !== Number(fields.cfg)) || originSeed !== currentSeed)),
      count: false,
      preset: Boolean(originPatch && typeof originPatch.presetId === 'string' && originPatch.presetId && originPatch.presetId !== fields.presetId),
    }
  })()
  const styleChanged = Boolean(draftActive && typeof cleanBaseline === 'string' && cleanBaseline && styleLoraChangedOf(fields, cleanBaseline))
  // 结构控制的「未提交修改」点：与干净基准里的 control 指纹比较，
  // 而不是「有图就亮」——提交成功后同一张控制图仍是基准的一部分，圆点应熄灭。
  const controlChanged = (() => {
    if (!controlFeatureEnabled() || !fields.control) return false
    if (typeof cleanBaseline !== 'string' || !cleanBaseline) return false
    try {
      const base = JSON.parse(cleanBaseline)
      return controlFingerprintOf(fields.control) !== String(base.control || '')
    } catch {
      return false
    }
  })()

  const poseChanged = Boolean(controlChanged && fields.control?.mode === 'depth')
  const sketchControlChanged = Boolean(
    controlChanged && fields.control && fields.control.mode !== 'depth',
  )
  const startNewCreation = typeof newCreation === 'function' ? newCreation : () => {}
  // 受限模型（gated）预检：未配置 HF Token 时，生成一定会失败；在左栏直接给出可执行提示。
  const gatedTokenMissing = Boolean(
    activePreset && activePreset.gated === true && compute && compute.hfTokenConfigured === false
    && !(compute.provider === 'local-gpu' && localGpuAssetOf(activePreset.id, fields.variantId)?.gated === false),
  )

  // 排除项：只有当前模型 + CFG 真的消费负向词时才出现（Host 与 Client 共用同一判定）。
  const showNegative = negativeActive === true
  const negativePlaceholder = negativeHint.length > 60
    ? `${negativeHint.slice(0, 60)}…`
    : (negativeHint || t('studio.negativePlaceholder'))

  // 页脚规格摘要：图片是「尺寸 · 比例 · 张数」；视频是「画幅/跟随首帧 · 时长 · 分辨率 · 单条」。
  const isVideo = Boolean(activePreset && activePreset.mediaType === 'video')
  const refItems = referenceListOf(fields.references)
  const firstFrame = isVideo && refItems.length > 0 ? refItems[0] : null
  const hasFirstFrame = Boolean(firstFrame)
  const videoRatios = Array.isArray(activePreset?.video?.ratios) && activePreset.video.ratios.length > 0
    ? activePreset.video.ratios
    : []
  const activeVideoRatio = typeof fields.ratio === 'string' && (videoRatios.length === 0 || videoRatios.includes(fields.ratio))
    ? fields.ratio
    : (activePreset?.video?.defaultRatio || videoRatios[0] || ratioId || '16:9')
  const countValue = Number.isFinite(Number(fields.count)) ? Math.round(Number(fields.count)) : 1
  const qtyIndex = Math.max(0, COUNT_OPTIONS.indexOf(countValue))
  const videoDuration = activePreset?.video?.supportsDuration === true
    ? formatText(t('studio.video.seconds'), {
        seconds: Number.isFinite(Number(fields.duration))
          ? Math.round(Number(fields.duration))
          : (activePreset?.video?.duration?.default ?? 5),
      })
    : t('studio.video.durationFixed')
  const videoFrameSummary = hasFirstFrame
    ? t('studio.video.followFirstFrame')
    : activeVideoRatio
  const videoCostValue = Number(activePreset?.cloud?.estCostPerVideo)
  const videoCostText = Number.isFinite(videoCostValue) && videoCostValue > 0
    ? `~$${videoCostValue.toFixed(2)}/${t('unit.video')}`
    : ''
  const specParts = isVideo
    ? [
        videoFrameSummary,
        videoDuration,
        fields.resolution ? String(fields.resolution) : '',
        t('unit.video'),
        videoCostText,
      ].filter(Boolean)
    : [
        frameSizeText,
        ratioId || t('studio.rail.custom'),
        `${countValue} ${t('unit.image')}`,
      ].filter(Boolean)

  // 导入图焦点隔离（M2.6）：舞台停在裸导入图（或其无参数放大产物）时，左栏整体锁定。
  // 判定口径只在组合层做一次（`isImportLockedOf`），这里只读布尔值，避免两处漂移。
  const locked = Boolean(library && library.importLocked)
  const content = (
    <>
      {embedded ? null : (
        <PanelModeTabs t={t} mode={mode} setMode={setMode} onNewCreation={startNewCreation} />
      )}

      {/* M2.6：导入图锁定态留在顶部，给锁定引导 + 「新建创作」出口；
          常规作品查看 / 改词不在面板顶部插状态条，避免输入时整块内容往下跳。 */}
      {locked ? (
        <div className="ofs-lock-hint" role="note">
          <div className="ofs-lock-head">
            <Icon name={library.selected?.image?.mediaType === 'mesh3d' ? 'cube' : 'image'} size={12} />
            <span className="ofs-lock-title">{t(library.selected?.image?.mediaType === 'mesh3d' ? 'studio.mesh3d.title' : 'studio.lock.title')}</span>
            <button
              type="button"
              className="ofs-lock-action"
              onClick={() => startNewCreation()}
            >
              <Icon name="plus" size={11} />
              {t('studio.rail.newCreation')}
            </button>
          </div>
          <p className="ofs-lock-body">{t(library.selected?.image?.mediaType === 'mesh3d' ? 'studio.mesh3d.formHint' : 'studio.lock.formHint')}</p>
        </div>
      ) : null}

      {gatedTokenMissing ? (
        <div className="ofs-gate-hint" role="note">
          <Icon name="alert" size={12} />
          <span className="ofs-grow">
            {formatText(t('studio.rail.gatedHint'), {
              preset: presetLabelOf(activePreset) || fields.presetId,
            })}
          </span>
          {ui && typeof ui.openSettings === 'function' ? (
            <button
              type="button"
              className="ofs-gate-action"
              onClick={() => ui.openSettings(null, 'compute')}
            >
              {t('studio.rail.gatedAction')}
            </button>
          ) : null}
        </div>
      ) : null}

      {activePreset?.licenseNotice ? (
        <div className="ofs-gate-hint" role="note">
          <Icon name="alert" size={12} />
          <span className="ofs-grow">{activePreset.licenseNotice[isEn ? 'en' : 'zh'] || activePreset.licenseNotice.zh}</span>
        </div>
      ) : null}

      {/* 锁定态只让提示词 / 参考图 / 画面设置 / 高级参数整块不可交互（`inert`），
          字段值与草稿原样保留；解锁后立即恢复，不需要重新填。 */}
      <div
        className={locked ? 'ofs-panel-scroll is-locked' : 'ofs-panel-scroll'}
        inert={locked ? true : undefined}
        aria-disabled={locked ? 'true' : undefined}
      >
        {ui.handoffReceipt ? <div className="ofs-handoff-receipt" role="status">
          <Icon name="check" size={13} />
          <span>{formatText(t(ui.handoffReceipt.cross ? 'studio.handoff.cross' : 'studio.handoff.done'), {
            model: ui.handoffReceipt.model, count: ui.handoffReceipt.count, ratio: ui.handoffReceipt.ratio || ratioId || frameSizeText,
          })}</span>
          <button type="button" className="ofs-icon-btn" aria-label={t('studio.guidance.close')} onClick={ui.dismissHandoffReceipt}><Icon name="close" size={12} /></button>
        </div> : null}
        <div className="ofs-handoff-field" data-received={ui.handoffReceipt ? 'true' : undefined}>
        <PromptSection
          t={t}
          prompt={fields.prompt}
          promptMaxChars={promptMaxCharsOf(fields.presetId)}
          patchForm={patchForm}
          generate={generate}
          translating={translating}
          translate={translate}
          translatingI2v={translatingI2v}
          translateI2v={translateI2v}
          isVideo={isVideo}
          hasFirstFrame={hasFirstFrame}
          enhancing={enhancing}
          mergingRefine={mergingRefine}
          enhance={enhance}
          englishPromptHint={englishPromptHint}
          refineGroups={refineGroups}
          refineOriginPrompt={refineOriginPrompt}
          refineSelectedIds={refineSelectedIds}
          refineNotice={refineNotice}
          dismissRefineNotice={dismissRefineNotice}
          toggleRefineOption={toggleRefineOption}
          clearRefineSelection={clearRefineSelection}
          applyRefineTweaks={applyRefineTweaks}
          restoreRefineOrigin={restoreRefineOrigin}
          toggleRefine={toggleRefine}
          onOpenAssistantSettings={
            ui && typeof ui.openSettings === 'function'
              ? () => ui.openSettings(null, 'assistant')
              : undefined
          }
          tagSuggestions={tagSuggestions}
          tagSuggestOpen={tagSuggestOpen}
          tagSuggestIndex={tagSuggestIndex}
          tagSuggestStyle={tagSuggestStyle}
          onTagSuggestPick={tagSuggestClose}
          onTagSuggestMove={tagSuggestMove}
          onTagSuggestHover={tagSuggestHover}
          onTagSuggestClose={tagSuggestClose}
          fetchTagSuggestions={fetchTagSuggestions}
          lintIssues={lintIssues}
          promptAnnotations={promptAnnotations}
          promptTerms={promptTerms}
          promptTelemetry={promptTelemetry}
          lintFixAllCount={lintFixAllCount}
          onLintFix={applyLintRecommendation}
          onLintFixAll={applyAllLintRecommendations}
          onAnnotationFix={applyAnnotationFix}
          onLintDismiss={dismissLintIssue}
          lexiconCount={lexiconStatus && Number.isFinite(lexiconStatus.tags) ? lexiconStatus.tags : 0}
          lexiconStatus={lexiconStatus}
          clipBudget={clipBudget}
          onCaretChange={trackCaret}
          promptStyle={promptStyle}
          canReset={Boolean(draftActive && canRestore)}
          resetDisabled={Boolean(sending || locked)}
          onResetParams={() => restoreOriginal()}
          onOpenCompare={
            ui && typeof ui.openPromptCompare === 'function'
              ? ui.openPromptCompare
              : undefined
          }
        />
        </div>

        {/* 原生参考多图与单图重绘底槽共用同一份表单 references。 */}
        <ReferenceSection
          t={t}
          references={fields.references}
          referenceSupported={referenceSupported === true}
          referenceSwitchLabel={referenceSwitchLabel || ''}
          referenceMax={referenceMax}
          img2imgMode={Boolean(form.img2imgMode)}
          provider={compute && typeof compute.provider === 'string' ? compute.provider : ''}
          strength={fields.strength}
          onStrengthChange={(strength) => patchForm({ strength })}
          mode={isVideo ? 'video' : 'image'}
          works={library && Array.isArray(library.gallery) ? library.gallery : []}
          favorites={library && Array.isArray(library.favorites) ? library.favorites : []}
          collections={library && Array.isArray(library.collections) ? library.collections : []}
          hasMore={Boolean(library && library.hasMore)}
          loadingMore={Boolean(library && library.loadingMore)}
          onLoadMore={library && typeof library.loadMore === 'function' ? library.loadMore : undefined}
          busy={Boolean(actions && actions.referenceUploading)}
          draggingWork={ui && ui.draggingWork ? ui.draggingWork : null}
          onEndWorkDrag={() => ui && typeof ui.setDraggingWork === 'function' && ui.setDraggingWork(null)}
          actions={actions}
          changed={sectionChanges.references}
        />

        <PoseSection
          t={t}
          preset={activePreset}
          control={fields.control}
          targetWidth={fields.width}
          targetHeight={fields.height}
          disabled={Boolean(sending || locked)}
          busy={Boolean(actions && actions.referenceUploading)}
          provider={compute && typeof compute.provider === 'string' ? compute.provider : ''}
          changed={poseChanged}
          actions={{ setControl, clearControl }}
        />

        {sketchControlModes.length > 0 &&
        (ui?.experimental?.sketchControl === true ||
          Boolean(fields.control?.mode && sketchControlModes.includes(fields.control.mode))) ? (
          <ControlSection
            t={t}
            preset={activePreset}
            control={fields.control}
            modes={sketchControlModes}
            title={t('studio.control.sketchTitle')}
            collapsible
            disabled={Boolean(sending || locked)}
            busy={Boolean(actions && actions.referenceUploading)}
            provider={compute && typeof compute.provider === 'string' ? compute.provider : ''}
            changed={sketchControlChanged}
            actions={{ setControl, clearControl }}
          />
        ) : null}

        <div className="ofs-handoff-field" data-received={ui.handoffReceipt ? 'true' : undefined}>
        <FrameSection
          t={t}
          width={fields.width}
          height={fields.height}
          frameSizeText={frameSizeText}
          ratioId={isVideo ? activeVideoRatio : ratioId}
          preset={framePreset || activePreset}
          hiresFix={fields.hiresFix}
          hiresFixAvailable={activePreset?.supportsHiresFix === true
            && referenceListOf(fields.references).length === 0
            && !['local-gpu', 'cloud-api'].includes(compute && compute.provider)}
          video={isVideo ? (activePreset?.video || {}) : null}
          resolution={fields.resolution}
          hasFirstFrame={hasFirstFrame}
          firstFrame={firstFrame}
          applyRatio={applyRatio}
          applyResolutionTier={applyResolutionTier}
          applyCustomSize={applyCustomSize}
          changed={sectionChanges.frame}
        />
        </div>

        <StyleSection
          variantId={fields.variantId}
          fields={fields}
          localGpu={compute?.localGpu}
          presets={Array.isArray(compute?.presets) ? compute.presets : []}
          selectPreset={form?.selectPreset}
          t={t}
          activePreset={activePreset}
          provider={compute && typeof compute.provider === 'string' ? compute.provider : ''}
          styleLora={fields.styleLora}
          styleLocked={fields.styleLocked === true}
          patchForm={patchForm}
          changed={styleChanged}
        />

        <ParamsSection
          t={t}
          isEn={isEn}
          fields={fields}
          activePreset={activePreset}
          provider={compute && typeof compute.provider === 'string' ? compute.provider : ''}
          localGpu={compute?.localGpu || null}
          patchForm={patchForm}
          applyCfg={applyCfg}
          resetSeed={resetSeed}
          showNegative={showNegative}
          negativeOpen={negativeOpen}
          setNegativeOpen={setNegativeOpen}
          negativePlaceholder={negativePlaceholder}
          advancedOpen={advancedOpen}
          toggleAdvanced={toggleAdvanced}
          negativeChanged={sectionChanges.negative}
          advancedChanged={sectionChanges.advanced}
        />
      </div>

      <div
        className={locked ? 'ofs-panel-foot is-locked' : 'ofs-panel-foot'}
        inert={locked ? true : undefined}
        aria-disabled={locked ? 'true' : undefined}
      >
        {/* 生成张数提权到页脚：抽卡是高频动作，不再埋进高级折叠区。视频固定单条，不显示张数。 */}
        {isVideo ? null : (
          <div className="ofs-qty-row ofs-handoff-field" data-received={ui.handoffReceipt ? 'true' : undefined}>
            <span className="ofs-qty-label">
              {t('studio.countShort')}
              {sectionChanges.count ? <span className="ofs-fieldset-dot" aria-hidden="true" /> : null}
            </span>
            <div
              className="ofs-qty"
              role="group"
              aria-label={t('studio.count')}
              style={{ '--ofs-qty-index': String(qtyIndex) }}
            >
              <span className="ofs-qty-thumb" aria-hidden="true" />
              {COUNT_OPTIONS.map((value) => (
                <button
                  type="button"
                  key={value}
                  className={countValue === value ? 'ofs-qty-option is-on' : 'ofs-qty-option'}
                  onClick={() => patchForm({ count: value })}
                  disabled={locked}
                  aria-pressed={countValue === value}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>
        )}
        {(() => {
          const generateLabel = sending
            ? t('studio.generating')
            : draftActive
              ? (isVideo ? t('studio.generateNewVideo') : t('studio.generateNew'))
              : (isVideo ? t('studio.generateVideo') : t('studio.generate'))
          return (
            <button
              type="button"
              ref={generateOriginRef}
              className={sending ? 'ofs-btn is-primary ofs-generate is-busy' : 'ofs-btn is-primary ofs-generate'}
              onClick={() => generate()}
              disabled={sending || !hasPrompt || locked}
            >
              <Icon name="sparkles" size={16} />
              {generateLabel}
            </button>
          )
        })()}
        <p className="ofs-hint ofs-spec-summary">
          {specParts.join(' · ')}
        </p>
      </div>
    </>
  )

  if (embedded) return content
  return <aside className="ofs-panel ofs-panel--form">{content}</aside>
}
