import React from 'react'

import { PHOTO_RETOUCH_CATEGORIES, PHOTO_RETOUCH_RECIPES, searchPhotoRetouchRecipes } from '../../shared/photo-recipes.js'
import { Icon } from './icons.jsx'
import { useFocusTrap } from './hooks/useFocusTrap.js'

function categoryLabel(id) {
  return PHOTO_RETOUCH_CATEGORIES.find((item) => item.id === id)?.label || id
}

export function PhotoRetouchAtlasDrawer({ t, stageEntry, onClose, onApply, exiting = false }) {
  const panelRef = React.useRef(null)
  const closeRef = React.useRef(null)
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('')
  const [selected, setSelected] = React.useState(null)
  const result = searchPhotoRetouchRecipes({ keyword: query, category, limit: 40 })
  const items = result.items
  useFocusTrap({ panelRef, initialFocusRef: closeRef, onClose: exiting ? undefined : onClose })

  const active = selected || items[0] || null
  const hasStage = Boolean(stageEntry && stageEntry.image)

  return (
    <div className="ofs-photo-atlas" data-exiting={exiting ? 'true' : undefined} onClick={exiting ? undefined : onClose}>
      <aside className="ofs-photo-atlas-panel" role="dialog" aria-modal="true" aria-label={t('studio.photoAtlas.title')} ref={panelRef} onClick={(event) => event.stopPropagation()}>
        <header className="ofs-photo-atlas-head">
          <div>
            <p className="ofs-photo-atlas-kicker">PHOTO RETOUCH</p>
            <h2>{t('studio.photoAtlas.title')}</h2>
            <p>{t('studio.photoAtlas.subtitle')}</p>
          </div>
          <button ref={closeRef} type="button" className="ofs-icon-btn" onClick={onClose} aria-label={t('studio.photoAtlas.close')} title={t('studio.photoAtlas.close')}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="ofs-photo-atlas-search">
          <Icon name="search" size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('studio.photoAtlas.search')} aria-label={t('studio.photoAtlas.search')} />
          {query ? <button type="button" onClick={() => setQuery('')} aria-label={t('studio.photoAtlas.clear')}><Icon name="close" size={12} /></button> : null}
        </div>

        <div className="ofs-photo-atlas-chips" role="tablist" aria-label={t('studio.photoAtlas.categories')}>
          <button type="button" className={!category ? 'is-on' : ''} onClick={() => setCategory('')}>{t('studio.photoAtlas.all')}</button>
          {PHOTO_RETOUCH_CATEGORIES.map((item) => <button type="button" key={item.id} className={category === item.id ? 'is-on' : ''} onClick={() => setCategory(item.id)}>{item.label}</button>)}
        </div>

        <div className="ofs-photo-atlas-body">
          <div className="ofs-photo-atlas-list" role="listbox" aria-label={t('studio.photoAtlas.results')}>
            {items.map((item) => (
              <button type="button" key={item.id} className={active?.id === item.id ? 'is-on' : ''} onClick={() => setSelected(item)} role="option" aria-selected={active?.id === item.id}>
                <span className="ofs-photo-atlas-item-title">{item.title}</span>
                <span className="ofs-photo-atlas-item-meta">{categoryLabel(item.category)} · {item.prompt ? t('studio.photoAtlas.hasPrompt') : t('studio.photoAtlas.referenceOnly')}</span>
              </button>
            ))}
            {items.length === 0 ? <p className="ofs-photo-atlas-empty">{result.hint}</p> : null}
          </div>

          {active ? (
            <article className="ofs-photo-atlas-detail">
              <div className="ofs-photo-atlas-detail-head">
                <div>
                  <span className="ofs-photo-atlas-category">{categoryLabel(active.category)}</span>
                  <h3>{active.title}</h3>
                </div>
                <span className="ofs-photo-atlas-source">YS ATLAS</span>
              </div>
              <div className={active.poster ? 'ofs-photo-atlas-poster is-ready' : 'ofs-photo-atlas-poster'}>
                {active.poster ? <img src={active.poster} alt={active.title} /> : <span>{t('studio.photoAtlas.posterPlanned')}</span>}
              </div>
              {active.intro ? <p className="ofs-photo-atlas-intro">{active.intro}</p> : null}
              {active.prompt ? <pre className="ofs-photo-atlas-prompt">{active.prompt}</pre> : <p className="ofs-photo-atlas-missing">{t('studio.photoAtlas.noPrompt')}</p>}
              <div className="ofs-photo-atlas-tags">{(active.tags || []).slice(0, 6).map((tag) => <span key={tag}>{tag}</span>)}</div>
              <div className="ofs-photo-atlas-actions">
                <button type="button" className="ofs-btn is-primary" disabled={!hasStage || !active.prompt} onClick={() => onApply(active.prompt, 'img2img', active)}>
                  <Icon name="image" size={13} />{hasStage ? t('studio.photoAtlas.apply') : t('studio.photoAtlas.needStage')}
                </button>
                {hasStage && active.prompt ? <button type="button" className="ofs-btn is-quiet" onClick={() => onApply(active.prompt, 'inpaint', active)}>{t('studio.photoAtlas.applyInpaint')}</button> : null}
              </div>
            </article>
          ) : null}
        </div>
      </aside>
    </div>
  )
}
