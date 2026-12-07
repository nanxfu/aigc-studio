/**
 * 创作助手空态欢迎区（The Monochrome Print Room 极简气质）。
 *
 * - 上段：克制徽章 + 3 条简洁专业的功能入口；
 * - 下段：「风格灵感」海报卡墙（5 张与 INSPIRE_KEYS 一一对应的预置风格参考图，
 *   第 1 张跨两列做宽幅头图 + 下方 2×2 齐平排布，直观展示 5 种风格方向）；
 * - 点击一律只填入对话草稿并聚焦输入框，不越过用户直接改表单。
 */

import React from 'react'

import { INSPIRE_KEYS } from '../../constants.js'
import { Icon } from '../icons.jsx'
import inspire1 from '../posters/inspire-1.webp'
import inspire2 from '../posters/inspire-2.webp'
import inspire3 from '../posters/inspire-3.webp'
import inspire4 from '../posters/inspire-4.webp'
import inspire5 from '../posters/inspire-5.webp'

const INSPIRE_POSTERS = Object.freeze({
  'studio.inspire.1': inspire1,
  'studio.inspire.2': inspire2,
  'studio.inspire.3': inspire3,
  'studio.inspire.4': inspire4,
  'studio.inspire.5': inspire5,
})

const STARTER_SCENES = Object.freeze([
  { id: 'draft', icon: 'sparkles', titleKey: 'studio.chat.empty.sceneDraftTitle', descKey: 'studio.chat.empty.sceneDraftDesc', promptKey: 'studio.chat.empty.sceneDraftPrompt' },
  { id: 'refine', icon: 'brush', titleKey: 'studio.chat.empty.sceneRefineTitle', descKey: 'studio.chat.empty.sceneRefineDesc', promptKey: 'studio.chat.empty.sceneRefinePrompt' },
  { id: 'explore', icon: 'images', titleKey: 'studio.chat.empty.sceneExploreTitle', descKey: 'studio.chat.empty.sceneExploreDesc', promptKey: 'studio.chat.empty.sceneExplorePrompt' },
])

const PERSONA_WORKFLOW_CHIPS = Object.freeze([
  {
    id: 'game-assets',
    icon: 'cube',
    zhLabel: '像素游戏道具包',
    enLabel: 'Pixel Game Props',
    zhPrompt: '帮我按游戏资产工作流批量生成 4 张 16-bit 像素风游戏道具图标（纯白无阴影底），并规划自动抠图与转矢量/像素对齐流水线。',
    enPrompt: 'Use the game-assets workflow to batch generate 4 crisp 16-bit pixel art game item icons on a solid white background, then propose a cutout + pixel-snap pipeline.',
  },
  {
    id: 'character-sheet',
    icon: 'sliders',
    zhLabel: '固定画风角色多动作',
    enLabel: 'Character Multi-Pose',
    zhPrompt: '先帮我查一下当前可用的 LoRA 配方和 5 视角姿势库，规划一套固定画风、多动作的角色立绘批量出图方案。',
    enPrompt: 'Check available LoRA recipes and 5-angle pose library first, then propose a consistent character batch generation plan across multiple poses.',
  },
  {
    id: 'ecommerce-graphic',
    icon: 'frame',
    zhLabel: '海报排版 / 商品换景',
    enLabel: 'Poster & E-commerce',
    zhPrompt: '按平面与电商工作流，帮我规划一张 3:4 极简中英文标题海报，或基于当前商品图做抠图换场景与光影融合。',
    enPrompt: 'Use the ecommerce-graphic workflow to design a 3:4 minimalist editorial poster with crisp typography, or plan a subject-preserving product background swap.',
  },
  {
    id: 'short-video',
    icon: 'play',
    zhLabel: '一句话拆短视频分镜',
    enLabel: 'Video Storyboard',
    zhPrompt: '按短视频分镜工作流，把「雨夜赛博街头的黑猫跃过霓虹招牌」拆成 4 个连续镜头，先批量生成风格统一的首帧图。',
    enPrompt: 'Use the short-video workflow to break "a black cat leaping across neon signs in a rainy cyberpunk alley" into 4 coherent storyboard keyframes first.',
  },
])

function isEnglishUi() {
  if (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string') {
    return document.documentElement.lang.toLowerCase().startsWith('en')
  }
  return false
}

export function ChatEmptyState({ t, locked, onPickPrompt }) {
  const en = isEnglishUi()
  return (
    <div className="ofs-chat-empty">
      <div className="ofs-chat-empty-hero">
        <span className="ofs-chat-empty-badge" aria-hidden="true">
          <Icon name="sparkles" size={16} />
        </span>
        <h3 className="ofs-chat-empty-title">{t('studio.chat.empty.title')}</h3>
        <p className="ofs-chat-empty-text">{t('studio.chat.empty')}</p>
      </div>

      <div className="ofs-chat-starters">
        {STARTER_SCENES.map((scene) => {
          const prompt = t(scene.promptKey)
          return (
            <button
              type="button"
              key={scene.id}
              className="ofs-chat-starter"
              disabled={locked}
              onClick={() => onPickPrompt(prompt)}
              title={prompt}
            >
              <span className="ofs-chat-starter-icon" aria-hidden="true">
                <Icon name={scene.icon} size={13} />
              </span>
              <span className="ofs-chat-starter-body">
                <span className="ofs-chat-starter-title">{t(scene.titleKey)}</span>
                <span className="ofs-chat-starter-desc">{t(scene.descKey)}</span>
              </span>
            </button>
          )
        })}
      </div>

      <div
        className="ofs-chat-persona-chips"
        style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' }}
        aria-label={en ? 'Workflow quick starters' : '人群场景快启'}
      >
        {PERSONA_WORKFLOW_CHIPS.map((chip) => {
          const prompt = en ? chip.enPrompt : chip.zhPrompt
          return (
            <button
              key={chip.id}
              type="button"
              className="ofs-chip"
              disabled={locked}
              onClick={() => onPickPrompt(prompt)}
              title={prompt}
            >
              <Icon name={chip.icon} size={12} />
              {en ? chip.enLabel : chip.zhLabel}
            </button>
          )
        })}
      </div>

      <div className="ofs-chat-examples-wrap">
        <div className="ofs-chat-examples-head">
          <span className="ofs-chat-examples-label">{t('studio.chat.empty.examplesLabel')}</span>
          <span className="ofs-chat-examples-rule" aria-hidden="true" />
        </div>
        <div className="ofs-chat-examples">
          {INSPIRE_KEYS.map((key, index) => {
            const poster = INSPIRE_POSTERS[key]
            const label = t(`${key}.label`)
            const prompt = t(key)
            return (
              <button
                type="button"
                key={key}
                className={index === 0 ? 'ofs-chat-example is-featured' : 'ofs-chat-example'}
                onClick={() => onPickPrompt(prompt)}
                disabled={locked}
                title={prompt}
              >
                {poster ? (
                  <img
                    className="ofs-chat-example-poster"
                    src={poster}
                    alt=""
                    loading="lazy"
                    draggable={false}
                  />
                ) : null}
                <span className="ofs-chat-example-scrim" aria-hidden="true" />
                <span className="ofs-chat-example-label">{label}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
