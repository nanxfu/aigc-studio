/**
 * 左栏第 3 节：画面比例预设与折叠的自定义宽高草稿输入。
 *
 * 主表单只做纯文生图，尺寸始终由用户选择；参考图 / 蒙版迁到舞台图片工具后
 * 这里不再有「跟随参考图」分支。
 */

import React from 'react'

import { VIDEO } from '../../../shared/contract.js'
import {
  GENERATION_SIZE_TIERS,
  generationRatioIdOf,
  generationSizePolicyOf,
  generationTierIdForSize,
  normalizeGenerationSize,
  tierGenerationSize,
  tierGenerationSizeForAspect,
} from '../../../shared/generation-size.js'

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'
import { DEFAULT_RATIOS } from '../presets.js'
import { Drawer, useAnimateOpen } from './Drawer.jsx'
import { Fieldset } from './Fieldset.jsx'

const RATIO_PLATFORM_HINTS = Object.freeze({
  '1:1': { zh: '1:1 · 电商主图 / 图标 / 头像', en: '1:1 · E-commerce / Icon / Avatar' },
  '16:9': { zh: '16:9 · B站 / YouTube / 游戏横屏', en: '16:9 · Video / Game Landscape' },
  '9:16': { zh: '9:16 · 短视频 / 手机壁纸', en: '9:16 · Shorts / Mobile Wallpaper' },
  '4:3': { zh: '4:3 · 绘本 / PPT 演示插图', en: '4:3 · Slides / Picture Book' },
  '3:4': { zh: '3:4 · 小红书 / 竖版海报 / 角色立绘', en: '3:4 · Social Post / Poster / Portrait' },
  '3:2': { zh: '3:2 · 经典相机横幅摄影', en: '3:2 · Classic 35mm Landscape' },
  '2:3': { zh: '2:3 · 竖版人像 / 书封海报', en: '2:3 · Vertical Portrait / Book Cover' },
  '21:9': { zh: '21:9 · 公众号头图 / 电影宽银幕', en: '21:9 · Banner / Cinema Widescreen' },
})

function ratioHintOf(id) {
  const hint = RATIO_PLATFORM_HINTS[id]
  if (!hint) return undefined
  const isEn = typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string'
    && document.documentElement.lang.toLowerCase().startsWith('en')
  return isEn ? hint.en : hint.zh
}

/**
 * 表单尺寸 → 宽/高输入框的展示文本。
 *
 * 表单里只存合法数字，这里再归一一次，保证「输入框看到的」与「将提交的」是同一个值；
 * 旧快照 / 测试夹具里出现空串时也不会渲染出空白或 `undefined`。
 */
function sizeDraftOf(width, height, preset, hiresFix = null) {
  const size = normalizeGenerationSize(width, height, preset || {}, { hiresFix: Boolean(hiresFix) })
  return { width: String(size.width), height: String(size.height) }
}

export function FrameSection({
  t,
  width,
  height,
  frameSizeText,
  ratioId,
  preset = null,
  hiresFix = null,
  hiresFixAvailable = null,
  video = null,
  resolution = '',
  hasFirstFrame = false,
  firstFrame = null,
  applyRatio,
  applyResolutionTier,
  applyCustomSize,
  changed = false,
}) {
  // 宽/高输入框的编辑草稿：表单里只存合法数字，输入过程中的原始文本（含空串）先落在本地，
  // 失焦 / 回车时再归一化提交。外部改动（比例、档位、切换模型、带回参数）通过下面这个
  // effect 同步回草稿，保证输入框、读数与将提交的宽高永远是同一个值。
  const [sizeDraft, setSizeDraft] = React.useState(() => sizeDraftOf(width, height, preset, hiresFix))
  const syncedSize = React.useRef(undefined)
  const presetSignature = JSON.stringify([
    preset?.id || '',
    preset?.sizeRange || null,
    preset?.executionSizeRange || null,
    preset?.sizeVariants || null,
  ])
  React.useEffect(() => {
    const previous = syncedSize.current
    syncedSize.current = { width, height, presetSignature }
    // 首次挂载的草稿已经由 useState 初始化，不需要再写一次状态。
    if (!previous) return
    if (previous.width === width && previous.height === height && previous.presetSignature === presetSignature) return
    setSizeDraft(sizeDraftOf(width, height, preset, hiresFix))
  }, [width, height, preset, presetSignature, hiresFix])

  // 「自定义宽高」默认折叠；输入草稿逻辑不变，展开后才渲染输入框。
  const [customOpen, setCustomOpen] = React.useState(false)
  const animateOpen = useAnimateOpen()
  const onCustomSize = typeof applyCustomSize === 'function' ? applyCustomSize : () => {}
  const onResolutionTier = typeof applyResolutionTier === 'function' ? applyResolutionTier : () => {}
  const tierHelpId = React.useId()

  const isVideo = Boolean(video && typeof video === 'object')
  if (isVideo) {
    const videoRatios = Array.isArray(video.ratios) && video.ratios.length > 0
      ? video.ratios
      : VIDEO.ratios
    const activeVideoRatio = videoRatios.includes(ratioId)
      ? ratioId
      : (video.defaultRatio || videoRatios[0] || '16:9')
    const firstW = Number(firstFrame && firstFrame.width)
    const firstH = Number(firstFrame && firstFrame.height)
    const videoReadout = hasFirstFrame
      ? (firstW > 0 && firstH > 0
          ? formatText(t('studio.video.followFirstFrameWithSize'), { width: firstW, height: firstH })
          : t('studio.video.followFirstFrame'))
      : [activeVideoRatio, resolution || video.defaultResolution || ''].filter(Boolean).join(' · ')

    return (
      <Fieldset
        title={t('studio.video.frame')}
        changed={changed}
        action={<span className="ofs-fieldset-readout ofs-frame-readout">{videoReadout}</span>}
      >
        <div
          className={hasFirstFrame ? 'ofs-ratio-row ofs-ratio-row--video is-locked' : 'ofs-ratio-row ofs-ratio-row--video'}
          role="group"
          aria-label={t('studio.video.frame')}
        >
          {videoRatios.map((id) => (
            <button
              type="button"
              key={id}
              className={!hasFirstFrame && activeVideoRatio === id ? 'ofs-ratio is-on' : 'ofs-ratio'}
              disabled={hasFirstFrame}
              aria-disabled={hasFirstFrame ? 'true' : undefined}
              onClick={() => applyRatio(id)}
              aria-pressed={!hasFirstFrame && activeVideoRatio === id}
            >
              <span className={`ofs-ratio-glyph ofs-ratio-glyph--${id.replace(':', '-')}`} aria-hidden="true" />
              <span className="ofs-ratio-label">{id}</span>
            </button>
          ))}
        </div>
        {hasFirstFrame ? (
          <p className="ofs-hint is-left ofs-video-frame-note">{t('studio.video.followFirstFrameHint')}</p>
        ) : null}
      </Fieldset>
    )
  }

  /** 改写草稿：输入过程不碰表单，避免半截数字进入提交值。 */
  function updateSizeDraft(key, value) {
    setSizeDraft((prev) => ({ ...prev, [key]: value }))
  }

  /** 提交草稿：空值 / 纯空白恢复修改前的合法值（不写表单）；否则钳制后写回表单。 */
  function commitSizeDraft(key) {
    const raw = String(sizeDraft[key] ?? '').trim()
    if (!raw) {
      setSizeDraft((prev) => ({ ...prev, [key]: sizeDraftOf(width, height, preset, hiresFix)[key] }))
      return
    }
    const requested = normalizeGenerationSize(
      key === 'width' ? raw : width,
      key === 'height' ? raw : height,
      preset || {},
      { hiresFix: Boolean(hiresFix) },
    )
    const value = key === 'width' ? requested.width : requested.height
    setSizeDraft((prev) => ({
      ...prev,
      width: String(requested.width),
      height: String(requested.height),
    }))
    if (requested.width !== Number(width) || requested.height !== Number(height)) {
      onCustomSize({ width: requested.width, height: requested.height })
    }
  }

  const policy = generationSizePolicyOf(preset || {}, { hiresFix: Boolean(hiresFix) })
  const supportsHiresFix = hiresFixAvailable === null
    ? preset?.supportsHiresFix === true
    : hiresFixAvailable === true
  const activeTierId = generationTierIdForSize(width, height, preset || {}, {
    allowHiresFix: supportsHiresFix,
  })
  const sizeVariants = Array.isArray(preset?.sizeVariants) ? preset.sizeVariants : []
  const fixedSizePreset = sizeVariants.length > 0
  const ratioOptions = fixedSizePreset ? [] : DEFAULT_RATIOS
  const tierSamples = GENERATION_SIZE_TIERS.map((tier) => ({
    ...tier,
    size: ratioId
      ? tierGenerationSize(ratioId, tier.id, preset || {}, { allowHiresFix: supportsHiresFix })
      : tierGenerationSizeForAspect(
          Number(width) / Number(height),
          tier.id,
          preset || {},
          { allowHiresFix: supportsHiresFix },
        ),
  }))
  const hasUnavailableTier = tierSamples.some((tier) => !tier.size?.available)
  const hasHiresTier = tierSamples.some((tier) => tier.size?.hiresFixRequired)
  const sizeFields = [
    {
      key: 'width',
      label: t('studio.rail.width'),
      limits: { min: policy.min, max: policy.max, step: policy.step },
    },
    {
      key: 'height',
      label: t('studio.rail.height'),
      limits: { min: policy.min, max: policy.max, step: policy.step },
    },
  ]

  return (
    <Fieldset
      title={t('studio.rail.frame')}
      changed={changed}
      action={<span className="ofs-fieldset-readout ofs-frame-readout">{frameSizeText}</span>}
    >
      {/* 画幅比例独立于尺寸档位：八个按钮各自带着比例读数（1:1 / 16:9 …），
          标题行的尺寸读数已经在说明这一组改的是什么。 */}
      <div
        className="ofs-ratio-row"
        role="group"
        aria-label={fixedSizePreset ? t('studio.rail.sizeFixedChoice') : t('studio.rail.ratio')}
      >
        {fixedSizePreset ? sizeVariants.map((variant) => {
          const variantRatio = variant.ratioId || generationRatioIdOf(variant.width, variant.height)
          const active = width === variant.width && height === variant.height
          return (
            <button
              type="button"
              key={`${variant.width}x${variant.height}`}
              className={active ? 'ofs-ratio is-on' : 'ofs-ratio'}
              onClick={() => onCustomSize({ width: variant.width, height: variant.height })}
              aria-pressed={active}
            >
              <span className={`ofs-ratio-glyph ofs-ratio-glyph--${(variantRatio || '1:1').replace(':', '-')}`} aria-hidden="true" />
              <span className="ofs-ratio-label">{variantRatio || 'Custom'}</span>
              <small>{variant.width}×{variant.height}</small>
            </button>
          )
        }) : ratioOptions.map((ratio) => (
          <button
            type="button"
            key={ratio.id}
            className={ratioId === ratio.id ? 'ofs-ratio is-on' : 'ofs-ratio'}
            onClick={() => applyRatio(ratio.id)}
            aria-pressed={ratioId === ratio.id}
            title={ratioHintOf(ratio.id)}
          >
            <span className={`ofs-ratio-glyph ofs-ratio-glyph--${ratio.id.replace(':', '-')}`} aria-hidden="true" />
            <span className="ofs-ratio-label">{ratio.id}</span>
          </button>
        ))}
      </div>

      {fixedSizePreset ? (
        <p className="ofs-hint is-left ofs-size-fixed-note">{t('studio.rail.sizeFixed')}</p>
      ) : (
        <div className="ofs-size-tier-block">
          <span className="ofs-size-tier-label">{t('studio.rail.sizeTier')}</span>
          <div className="ofs-size-tier-row" role="group" aria-label={t('studio.rail.sizeTier')}>
            {tierSamples.map((tier) => {
              const available = Boolean(tier.size?.available)
              return (
                <button
                  key={tier.id}
                  type="button"
                  className={activeTierId === tier.id && available ? 'ofs-size-tier is-on' : 'ofs-size-tier'}
                  disabled={!available}
                  aria-pressed={activeTierId === tier.id && available}
                  aria-describedby={!available ? tierHelpId : undefined}
                  onClick={() => onResolutionTier(tier.id)}
                >
                  <span>{t(`studio.rail.sizeTier.${tier.id}`)}</span>
                  <small>
                    {tier.size ? `${tier.size.width}×${tier.size.height}` : ''}
                    {tier.size?.hiresFixRequired ? ` · ${t('studio.rail.sizeTier.hiresFixShort')}` : ''}
                  </small>
                </button>
              )
            })}
          </div>
          {hasUnavailableTier ? (
            <p id={tierHelpId} className="ofs-hint is-left ofs-size-tier-help" role="status">
              {t('studio.rail.sizeTierUnavailable')}
            </p>
          ) : null}
          {hasHiresTier ? (
            <p className="ofs-hint is-left ofs-size-tier-help" role="status">
              {hiresFix
                ? t('studio.rail.sizeTier.hiresFixActive')
                : t('studio.rail.sizeTier.hiresFixHint')}
            </p>
          ) : null}
        </div>
      )}
      {policy.recommendedMaxPixels && width * height > policy.recommendedMaxPixels ? (
        <p className="ofs-hint is-left ofs-size-over-recommended">
          {t('studio.rail.sizeOverRecommended')}
        </p>
      ) : null}

      {/* 固定枚举 API 没有可自由编辑的宽高；只有范围型模型展示自定义尺寸。 */}
      {fixedSizePreset ? null : <div className="ofs-frame-custom">
        <button
          type="button"
          className="ofs-custom-toggle"
          aria-expanded={customOpen}
          onClick={() => setCustomOpen((open) => !open)}
        >
          <span>{t('studio.rail.customSize')}</span>
          <span className={customOpen ? 'ofs-chevron is-open' : 'ofs-chevron'} aria-hidden="true">
            <Icon name="chevronDown" size={14} />
          </span>
        </button>
        <Drawer open={customOpen} animate={animateOpen}>
          <div className="ofs-custom-body">
            <div className="ofs-size-custom">
              {sizeFields.map((item, index) => (
                <React.Fragment key={item.key}>
                  {index > 0 ? <span className="ofs-size-custom-times" aria-hidden="true">×</span> : null}
                  <label className="ofs-size-custom-field">
                    <span>{item.label}</span>
                    <input
                      type="number"
                      min={item.limits.min}
                      max={item.limits.max}
                      step={item.limits.step}
                      value={sizeDraft[item.key]}
                      aria-label={item.label}
                      onChange={(event) => updateSizeDraft(item.key, event.target.value)}
                      onBlur={() => commitSizeDraft(item.key)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur()
                      }}
                    />
                  </label>
                </React.Fragment>
              ))}
            </div>
          </div>
        </Drawer>
      </div>}
    </Fieldset>
  )
}
