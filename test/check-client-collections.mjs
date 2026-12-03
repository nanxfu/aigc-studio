/** 作品集合：筛选、创建、加入/移出、重命名/删除与导出清单。 */

import assert from 'node:assert/strict'

import { galleryManifestOf } from '../web/logic/gallery.js'
import { createCheckRunner } from './helpers/check.mjs'
import { collectText, createTestClient, findNodes, nodesByClass } from './helpers/render.mjs'
import { historyItem, image, NOW, preset } from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()
const byClass = (tree, name) => nodesByClass(tree, name)[0]
const buttonByText = (tree, text) => findNodes(tree, (node) => (
  node.type === 'button' && collectText(node).join('').includes(text)
))[0]

await check('集合清单：只写相对路径与生成参数，不泄漏绝对路径', () => {
  const manifest = galleryManifestOf({
    collection: { id: 'c1', name: '主角' },
    entries: [{
      image: { ...image(7), absolute: '/Users/me/outputs/secret.png', path: 'outputs/job/07.png' },
      item: { prompt: 'hero', presetId: preset.id, params: { prompt: 'hero', presetId: preset.id, width: 768, height: 1024, seed: 42 } },
    }],
    exportedAt: '2026-12-03T00:00:00.000Z',
  })
  assert.equal(manifest.schema, 'aigc-studio.collection.v1')
  assert.deepEqual(manifest.collection, { id: 'c1', name: '主角' })
  assert.equal(manifest.count, 1)
  assert.equal(manifest.items[0].path, 'outputs/job/07.png')
  assert.equal(manifest.items[0].width, 1024)
  assert.equal(manifest.items[0].seed, 42)
  assert.equal(JSON.stringify(manifest).includes('/Users/me'), false, '清单不能带本机绝对路径')
})

await check('画廊集合：筛选、创建、加入与移出都走同一份集合状态', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const entries = [7, 8].map(seed => ({ image: image(seed), item: historyItem }))
  const path7 = entries[0].image.path
  const created = []
  const added = []
  const removed = []
  const renamed = []
  const deleted = []
  let collections = [{ id: 'c1', name: '主角', paths: [path7] }]
  const t = client.internals.i18n.fallbackTranslate('zh')
  const props = {
    t,
    gallery: entries,
    presets: [preset],
    favorites: [],
    collections,
    defaultSelecting: true,
    onCreateCollection: (name, paths) => {
      created.push({ name, paths })
      collections = [{ id: 'c2', name, paths: [] }, ...collections]
      props.collections = collections
      return collections
    },
    onAddToCollection: (id, paths) => {
      added.push({ id, paths })
      collections = collections.map((item) => (item.id === id ? { ...item, paths } : item))
      props.collections = collections
      return collections
    },
    onRemoveFromCollection: (id, paths) => {
      removed.push({ id, paths })
      collections = collections.map((item) => (item.id === id ? { ...item, paths: [] } : item))
      props.collections = collections
      return collections
    },
    onRenameCollection: (id, name) => {
      renamed.push({ id, name })
      collections = collections.map((item) => (item.id === id ? { ...item, name } : item))
      props.collections = collections
      return collections
    },
    onDeleteCollection: (id) => {
      deleted.push(id)
      collections = collections.filter((item) => item.id !== id)
      props.collections = collections
      return collections
    },
  }
  try {
    let tree = await client.mountRaw(client.components.Gallery, props)
    // 集合条默认显示全部作品；选中“主角”后只剩该集合成员。
    const select = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === t('studio.gallery.collections'))[0]
    assert.equal(select.props.value, '')
    assert.equal(nodesByClass(tree, 'ofs-gallery-media').length, 2)
    select.props.onChange({ target: { value: 'c1' } })
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-gallery-media').length, 1)

    // 新建集合：输入名称后创建，并自动切到新集合。
    buttonByText(tree, t('studio.gallery.collectionNew')).props.onClick()
    tree = await client.rerenderRaw()
    const nameInput = findNodes(tree, (node) => node.type === 'input' && node.props['aria-label'] === t('studio.gallery.collectionNew'))[0]
    nameInput.props.onChange({ target: { value: '场景' } })
    tree = await client.rerenderRaw()
    findNodes(tree, (node) => node.type === 'form' && collectText(node).join('').includes(t('studio.gallery.collectionCreate')))[0].props.onSubmit({ preventDefault() {} })
    await client.rerenderRaw()
    assert.deepEqual(created, [{ name: '场景', paths: [] }])

    // 新建后自动切到新集合（空）；切回全部作品选一张，再切到新集合加入。
    tree = await client.rerenderRaw()
    let picker = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === t('studio.gallery.collections'))[0]
    picker.props.onChange({ target: { value: '' } })
    tree = await client.rerenderRaw()
    nodesByClass(tree, 'ofs-gallery-media')[0].props.onClick()
    tree = await client.rerenderRaw()
    picker = findNodes(tree, (node) => node.type === 'select' && node.props['aria-label'] === t('studio.gallery.collections'))[0]
    picker.props.onChange({ target: { value: 'c2' } })
    tree = await client.rerenderRaw()
    buttonByText(tree, t('studio.gallery.collectionAdd')).props.onClick()
    await client.rerenderRaw()
    assert.deepEqual(added, [{ id: 'c2', paths: [path7] }])
    buttonByText(tree, t('studio.gallery.collectionRemove')).props.onClick()
    await client.rerenderRaw()
    assert.deepEqual(removed, [{ id: 'c2', paths: [path7] }])

    // 重命名当前集合。
    tree = await client.rerenderRaw()
    const renameBtn = findNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === t('studio.gallery.collectionRename'))[0]
    renameBtn.props.onClick()
    tree = await client.rerenderRaw()
    const renameInput = findNodes(tree, (node) => node.type === 'input' && node.props['aria-label'] === t('studio.gallery.collectionRename'))[0]
    renameInput.props.onChange({ target: { value: '场景组' } })
    tree = await client.rerenderRaw()
    findNodes(tree, (node) => node.type === 'form' && collectText(node).join('').includes(t('studio.gallery.collectionRename')))[0]
      .props.onSubmit({ preventDefault() {} })
    await client.rerenderRaw()
    assert.deepEqual(renamed, [{ id: 'c2', name: '场景组' }])

    // 删除集合需要二次确认。
    tree = await client.rerenderRaw()
    const deleteBtn = findNodes(tree, (node) => node.type === 'button' && node.props['aria-label'] === t('studio.gallery.collectionDelete'))[0]
    deleteBtn.props.onClick()
    tree = await client.rerenderRaw()
    buttonByText(tree, t('studio.gallery.confirmDelete')).props.onClick()
    await client.rerenderRaw()
    assert.deepEqual(deleted, ['c2'])
  } finally { client.unmount() }
})

summary()
