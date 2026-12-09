/**
 * 画廊集合条：筛选、创建、重命名、删除集合。
 *
 * 集合只保存路径引用，删除集合不会删除作品；具体成员增删由画廊批量选择托盘负责。
 */

import React from 'react'

import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

export function CollectionBar(props) {
  const {
    t,
    collections = [],
    value = '',
    onChange,
    busy = false,
    active = null,
    onCreate,
    onRename,
    onDelete,
  } = props
  const [creating, setCreating] = React.useState(false)
  const [draftName, setDraftName] = React.useState('')
  const [renaming, setRenaming] = React.useState(false)
  const [renameName, setRenameName] = React.useState('')
  const [confirmingDelete, setConfirmingDelete] = React.useState(false)

  const activeId = active?.id
  const activeName = active ? active.name : ''
  React.useEffect(() => {
    void activeId
    setRenaming(false)
    setConfirmingDelete(false)
    setRenameName(activeName)
  }, [activeId, activeName])

  function submitCreate(event) {
    event?.preventDefault?.()
    const name = draftName.trim()
    if (!name || busy || typeof onCreate !== 'function') return
    onCreate(name)
    setDraftName('')
    setCreating(false)
  }

  function submitRename(event) {
    event?.preventDefault?.()
    const name = renameName.trim()
    if (!active || !name || busy || typeof onRename !== 'function') return
    onRename(active.id, name)
    setRenaming(false)
  }

  function confirmDelete() {
    if (!active || busy || typeof onDelete !== 'function') return
    onDelete(active.id)
    setConfirmingDelete(false)
  }

  return (
    <div className="ofs-gallery-collections" role="region" aria-label={t('studio.gallery.collections')}>
      <label className="ofs-gallery-collection-select">
        <Icon name="folder" size={13} />
        <select
          className={value ? 'is-on' : undefined}
          value={value}
          aria-label={t('studio.gallery.collections')}
          onChange={(event) => onChange?.(event.target.value)}
          disabled={busy}
        >
          <option value="">{t('studio.gallery.allCollections')}</option>
          {collections.map((collection) => (
            <option key={collection.id} value={collection.id}>
              {formatText(t('studio.gallery.collectionOption'), {
                name: collection.name,
                count: Array.isArray(collection.paths) ? collection.paths.length : 0,
              })}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" size={12} className="ofs-gallery-collection-caret" />
      </label>

      {creating ? (
        <form className="ofs-gallery-collection-form" onSubmit={submitCreate}>
          <input
            className="ofs-gallery-collection-input"
            value={draftName}
            maxLength={60}
            autoFocus
            placeholder={t('studio.gallery.collectionNamePlaceholder')}
            aria-label={t('studio.gallery.collectionNew')}
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setCreating(false)
                setDraftName('')
              }
            }}
          />
          <button type="submit" className="ofs-chip" disabled={busy || !draftName.trim()}>
            {t('studio.gallery.collectionCreate')}
          </button>
          <button type="button" className="ofs-icon-btn" onClick={() => { setCreating(false); setDraftName('') }} aria-label={t('studio.gallery.cancel')}>
            <Icon name="close" size={12} />
          </button>
        </form>
      ) : (
        <button type="button" className="ofs-chip ofs-gallery-collection-new" onClick={() => setCreating(true)} disabled={busy}>
          <Icon name="plus" size={12} />
          {t('studio.gallery.collectionNew')}
        </button>
      )}

      {active ? (
        renaming ? (
          <form className="ofs-gallery-collection-form" onSubmit={submitRename}>
            <input
              className="ofs-gallery-collection-input"
              value={renameName}
              maxLength={60}
              autoFocus
              aria-label={t('studio.gallery.collectionRename')}
              onChange={(event) => setRenameName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setRenaming(false)
              }}
            />
            <button type="submit" className="ofs-chip" disabled={busy || !renameName.trim()}>
              {t('studio.gallery.collectionRename')}
            </button>
            <button type="button" className="ofs-icon-btn" onClick={() => setRenaming(false)} aria-label={t('studio.gallery.cancel')}>
              <Icon name="close" size={12} />
            </button>
          </form>
        ) : (
          <span className="ofs-gallery-collection-actions">
            <button
              type="button"
              className="ofs-icon-btn"
              title={t('studio.gallery.collectionRename')}
              aria-label={t('studio.gallery.collectionRename')}
              disabled={busy}
              onClick={() => { setRenameName(active.name); setRenaming(true); setConfirmingDelete(false) }}
            >
              <Icon name="edit" size={13} />
            </button>
            {confirmingDelete ? (
              <>
                <span className="ofs-gallery-collection-confirm">{t('studio.gallery.collectionDeleteConfirm')}</span>
                <button type="button" className="ofs-chip is-danger" onClick={confirmDelete} disabled={busy}>
                  {t('studio.gallery.confirmDelete')}
                </button>
                <button type="button" className="ofs-chip" onClick={() => setConfirmingDelete(false)}>
                  {t('studio.gallery.cancel')}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ofs-icon-btn"
                title={t('studio.gallery.collectionDelete')}
                aria-label={t('studio.gallery.collectionDelete')}
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                <Icon name="trash" size={13} />
              </button>
            )}
          </span>
        )
      ) : null}

      {busy ? <span className="ofs-gallery-collection-busy" role="status">{t('studio.gallery.collectionBusy')}</span> : null}
    </div>
  )
}
