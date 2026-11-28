import assert from 'node:assert/strict'
import { createTestClient, collectText, findNodes, nodesByClass } from './helpers/render.mjs'
import { createCheckRunner } from './helpers/check.mjs'
import { historyItem, image, preset, NOW } from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()
const byClass = (tree, name) => nodesByClass(tree, name)[0]

await check('材质预览：必须四通道齐全且属于同一材质版本', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  try {
    const channels = ['albedo', 'normal', 'roughness', 'metallic'].map(role => ({ role, url: `/${role}.png`, workEntry: { item: { jobId: 'material-1' } } }))
    assert.ok(client.internals.helpers.materialChannelsOf(channels))
    assert.equal(client.internals.helpers.materialChannelsOf(channels.slice(1)), null)
    assert.equal(client.internals.helpers.materialChannelsOf(channels.map(item => item.role === 'normal' ? { ...item, workEntry: { item: { jobId: 'material-2' } } } : item)), null)
  } finally { client.unmount() }
})

await check('作品库：复制完成不把旧选择的成功反馈贴到新选择', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  let resolveCopy
  const entries = [7, 8].map(seed => ({ image: image(seed), item: historyItem }))
  const props = { t: client.internals.i18n.fallbackTranslate('zh'), gallery: entries, presets: [preset], favorites: [], defaultSelecting: true,
    onExport: () => new Promise(resolve => { resolveCopy = resolve }) }
  try {
    let tree = await client.mountRaw(client.components.Gallery, props)
    byClass(tree, 'ofs-gallery-media').props.onClick()
    tree = await client.rerenderRaw()
    const exportButton = findNodes(tree, node => node.type === 'button' && collectText(node).join('') === '复制路径')[0]
    const copy = exportButton.props.onClick()
    tree = await client.rerenderRaw()
    byClass(tree, 'ofs-gallery-picked-item').props.onClick()
    tree = await client.rerenderRaw()
    nodesByClass(tree, 'ofs-gallery-media')[1].props.onClick()
    await client.rerenderRaw()
    resolveCopy(true)
    await copy
    tree = await client.rerenderRaw()
    assert.ok(!collectText(byClass(tree, 'ofs-gallery-picked-status')).join('').includes('已复制'))
    assert.equal(nodesByClass(tree, 'ofs-gallery-picked-item').length, 1)
  } finally { client.unmount() }
})

await check('待查看作品：关闭不丢结果，新完成批次再次出现，点第二张回看第二张', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  const outputs = [image(7), image(8)]
  const reviewed = []
  const props = { t: client.internals.i18n.fallbackTranslate('zh'), compute: { retainedJobs: [{ id: 'new-job', status: 'done', output: { images: outputs } }], setQueueOpen() {} },
    actions: { reviewJob: job => reviewed.push(job) }, library: { selected: { item: { jobId: 'old-job' }, image: image(2) }, workspaceMode: 'work' } }
  try {
    let currentProps = props
    const Harness = () => client.react.createElement(client.components.CompletedWorksNotice, currentProps)
    let tree = await client.mountRaw(Harness, {})
    const thumbnails = findNodes(byClass(tree, 'ofs-completed-thumbs'), node => node.type === 'button')
    thumbnails[1].props.onClick()
    assert.equal(reviewed[0].output.images[0].path, outputs[1].path)
    const close = findNodes(tree, node => node.type === 'button' && node.props['aria-label'] === props.t('studio.guidance.close'))[0]
    close.props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-completed-notice').length, 0)
    currentProps = { ...props, compute: { ...props.compute, retainedJobs: [...props.compute.retainedJobs, { id: 'newer-job', status: 'done', output: { images: [image(9)] } }] } }
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-completed-notice').length, 1)
    currentProps = { ...props, library: { ...props.library, selected: { item: { jobId: 'new-job' }, image: outputs[0] } } }
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-completed-notice').length, 0, '正在看的批次不重复提醒')
  } finally { client.unmount() }
})

await check('序列帧：逐帧选择暂停播放并保留选中的帧', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  let pauses = 0
  const props = { t: client.internals.i18n.fallbackTranslate('zh'), sourceUrl: '/sprite.png', sourceWidth: 96, sourceHeight: 96,
    frames: [0, 1, 2, 3].map(index => ({ name: String(index), x: index % 2 * 48, y: Math.floor(index / 2) * 48, w: 48, h: 48 })),
    playing: true, onTogglePlay: () => { pauses += 1 } }
  try {
    let currentProps = props
    const Harness = () => client.react.createElement(client.components.SpritePlayer, currentProps)
    let tree = await client.mountRaw(Harness, {})
    nodesByClass(tree, 'ofs-sprite-frame')[2].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(pauses, 1)
    assert.equal(nodesByClass(tree, 'ofs-sprite-frame')[2].props['aria-pressed'], true)
    currentProps = { ...props, playing: false }
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-sprite-frame')[2].props['aria-pressed'], true)
  } finally { client.unmount() }
})

await check('助手复制：等待真实写入，拒绝不显示成功，成功可重试', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  let release
  let writes = 0
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: {
    writeText: () => { writes += 1; return new Promise((resolve, reject) => { release = { resolve, reject } }) },
  } })
  try {
    let tree = await client.mountRaw(client.components.CopyMiniButton, { t: client.internals.i18n.fallbackTranslate('zh'), text: 'exact prompt' })
    const pending = tree.props.onClick()
    await tree.props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(writes, 1, '重复点击只发起一次剪贴板写入')
    assert.equal(tree.props.disabled, true)
    assert.ok(!tree.props.className.includes('is-copied'))
    release.reject(new Error('denied'))
    await pending
    tree = await client.rerenderRaw()
    assert.ok(collectText(tree).join('').includes('复制失败'))
    assert.ok(!tree.props.className.includes('is-copied'))
    const retry = tree.props.onClick()
    release.resolve()
    await retry
    tree = await client.rerenderRaw()
    assert.ok(tree.props.className.includes('is-copied'))
  } finally {
    if (clipboardDescriptor) Object.defineProperty(globalThis.navigator, 'clipboard', clipboardDescriptor)
    else delete globalThis.navigator.clipboard
    client.unmount()
  }
})

summary()
