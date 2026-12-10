/**
 * 左栏「离线配音」（MMAudio V2A）：面向无声开源视频后端（当前为 wan22）。
 *
 * 预设决定 variant 与权重：通用拟音走官方 large_44k_v2；社区亲密人声固定绑定
 * large_44k 微调并从 Hugging Face 按需拉取；自定义槽保留手填路径 / URL / repo+file。
 */

import { V2A_AUDIO_PRESETS, V2A_NSFW_NEGATIVE_PROMPT } from '../../../shared/video-audio.js'

function emptyAudio() {
  return { enabled: false, preset: 'generic', prompt: '', negativePrompt: '', checkpoint: '', seed: '' }
}

export function AudioFoleySection({ t, fields = {}, patchForm }) {
  const audio = fields?.videoAudio && typeof fields.videoAudio === 'object'
    ? { ...emptyAudio(), ...fields.videoAudio }
    : emptyAudio()
  const preset = String(audio.preset || 'generic')

  const patchAudio = (patch) => patchForm({
    videoAudio: {
      enabled: audio.enabled === true,
      preset,
      prompt: String(audio.prompt || ''),
      negativePrompt: String(audio.negativePrompt || ''),
      checkpoint: String(audio.checkpoint || ''),
      seed: String(audio.seed || ''),
      ...patch,
    },
  })

  const selectPreset = (next) => {
    const userNegative = String(audio.negativePrompt || '').trim()
    patchAudio({
      preset: next,
      // 切到 NSFW_MM 时补上默认反音乐/说话词；切离时只清掉预设注入的那一条，
      // 用户自己改过的负面词保留。
      ...(next === 'nsfw_mm'
        ? { negativePrompt: userNegative || V2A_NSFW_NEGATIVE_PROMPT }
        : { negativePrompt: userNegative === V2A_NSFW_NEGATIVE_PROMPT ? '' : userNegative }),
      // 预设自带权重或走官方默认；留着上次的自定义路径会让后端多拉一份权重。
      ...(next === 'custom' ? {} : { checkpoint: '' }),
    })
  }

  return (
    <div className="ofs-dual-lora-slots" data-testid="video-audio-foley">
      <div className="ofs-step-head">
        <span className="ofs-field-label">{t('studio.video.audioFoleyTitle')}</span>
      </div>
      <label className="ofs-check-row">
        <input
          type="checkbox"
          checked={audio.enabled === true}
          onChange={(event) => patchAudio({ enabled: event.target.checked })}
        />
        <span>{t('studio.video.audioFoleyToggle')}</span>
      </label>
      <p className="ofs-field-hint">{t('studio.video.audioFoleyHint')}</p>
      {audio.enabled !== true ? null : (
        <>
          <div className="ofs-dual-lora-slot">
            <span className="ofs-field-label">{t('studio.video.audioFoleyPreset')}</span>
            <select
              className="ofs-input"
              aria-label={t('studio.video.audioFoleyPreset')}
              value={preset}
              onChange={(event) => selectPreset(event.target.value)}
            >
              {V2A_AUDIO_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {t(`studio.video.audioFoleyPreset.${item.id}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="ofs-dual-lora-slot">
            <span className="ofs-field-label">{t('studio.video.audioFoleyPrompt')}</span>
            <input
              type="text"
              className="ofs-input"
              value={String(audio.prompt || '')}
              placeholder={t('studio.video.audioFoleyPromptPlaceholder')}
              onChange={(event) => patchAudio({ prompt: event.target.value })}
            />
          </div>
          <div className="ofs-dual-lora-slot">
            <span className="ofs-field-label">{t('studio.video.audioFoleyNegative')}</span>
            <input
              type="text"
              className="ofs-input"
              value={String(audio.negativePrompt || '')}
              placeholder={t('studio.video.audioFoleyNegativePlaceholder')}
              onChange={(event) => patchAudio({ negativePrompt: event.target.value })}
            />
          </div>
          <div className="ofs-dual-lora-slot">
            <span className="ofs-field-label">{t('studio.video.audioFoleySeed')}</span>
            <input
              type="text"
              inputMode="numeric"
              className="ofs-input"
              value={String(audio.seed || '')}
              placeholder={t('studio.video.audioFoleySeedPlaceholder')}
              onChange={(event) => patchAudio({ seed: event.target.value.replace(/[^\d]/g, '') })}
            />
          </div>
          {preset === 'custom' ? (
            <div className="ofs-dual-lora-slot">
              <span className="ofs-field-label">{t('studio.video.audioFoleyCheckpoint')}</span>
              <input
                type="text"
                className="ofs-input"
                value={String(audio.checkpoint || '')}
                placeholder={t('studio.video.audioFoleyCheckpointPlaceholder')}
                onChange={(event) => patchAudio({ checkpoint: event.target.value })}
              />
            </div>
          ) : null}
          <p className="ofs-field-hint">
            {preset === 'nsfw_mm'
              ? t('studio.video.audioFoleyNsfwHint')
              : preset === 'custom'
                ? t('studio.video.audioFoleyCustomHint')
                : ''}
          </p>
        </>
      )}
    </div>
  )
}
