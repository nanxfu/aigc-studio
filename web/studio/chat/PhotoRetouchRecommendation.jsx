import React from 'react'

import { Icon } from '../icons.jsx'

export function PhotoRetouchRecommendation({ t, items = [], stageEntry, onApply }) {
  const list = Array.isArray(items) ? items.filter((item) => item && item.title).slice(0, 3) : []
  if (list.length === 0) return null
  const hasStage = Boolean(stageEntry && stageEntry.image)
  return (
    <section className="ofs-photo-recommendation" aria-label={t('studio.photoAtlas.recommendation')}>
      <div className="ofs-photo-recommendation-head">
        <span className="ofs-photo-recommendation-mark"><Icon name="palette" size={12} /></span>
        <div><strong>{t('studio.photoAtlas.recommendation')}</strong><span>{t('studio.photoAtlas.recommendationHint')}</span></div>
      </div>
      <div className="ofs-photo-recommendation-list">
        {list.map((item) => (
          <article key={item.id} className="ofs-photo-recommendation-card">
            <div className="ofs-photo-recommendation-card-head"><strong>{item.title}</strong><span>{item.categoryLabel}</span></div>
            {item.poster ? <img className="ofs-photo-recommendation-poster" src={item.poster} alt="" /> : null}
            {item.intro ? <p>{item.intro}</p> : null}
            {item.prompt ? <div className="ofs-photo-recommendation-prompt">{item.prompt}</div> : <div className="ofs-photo-recommendation-missing">{t('studio.photoAtlas.noPrompt')}</div>}
            {item.prompt ? <div className="ofs-photo-recommendation-actions">
              <button type="button" className="ofs-chip" disabled={!hasStage} onClick={() => onApply(item.prompt, 'img2img', item)}><Icon name="image" size={11} />{hasStage ? t('studio.photoAtlas.apply') : t('studio.photoAtlas.needStage')}</button>
              {hasStage ? <button type="button" className="ofs-chip" onClick={() => onApply(item.prompt, 'inpaint', item)}>{t('studio.photoAtlas.applyInpaint')}</button> : null}
            </div> : null}
          </article>
        ))}
      </div>
    </section>
  )
}
