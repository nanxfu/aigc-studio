import assert from 'node:assert/strict'
import { createTestClient, nodesByClass, collectText } from './helpers/render.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const job = {
  id: 'generating-1', tool: 'generate', status: 'running', stageCode: 'running',
  params: { width: 768, height: 1152 }, progress: { done: 0, total: 1, step: 2, steps: 4 },
  preview: { url: 'data:image/jpeg;base64,/9j/2Q==', width: 64, height: 96, step: 2, steps: 4 },
}

for (const locale of ['zh', 'en']) {
  await check(`生成预览：${locale} 真正预览、固定任务画幅、加载失败与取消反馈`, async () => {
    const client = await createTestClient({ responses: {}, testBuild: true, locale })
    const props = {
      t: client.internals.i18n.fallbackTranslate(locale),
      ui: { zoom: false, setZoom() {}, copyPath() {} },
      compute: { activeJob: job, sessionState: 'ready' },
      form: { form: { width: 1024, height: 1024 }, useInspiration() {} },
      library: { workspaceMode: 'new_draft', newDraftCard: { pending: true } }, actions: {},
    }
    let current = props
    const Harness = () => client.react.createElement(client.components.Stage, current)
    try {
      let tree = await client.mountRaw(Harness, {})
      assert.equal(nodesByClass(tree, 'ofs-frame--generation')[0].props.style['--ofs-frame-r'], String(768 / 1152))
      assert.equal(nodesByClass(tree, 'ofs-generation-image').length, 1)
      nodesByClass(tree, 'ofs-generation-image')[0].props.onLoad({ currentTarget: { dataset: {} } })
      tree = await client.rerenderRaw()
      assert.ok(collectText(tree).join('').includes(locale === 'zh' ? '生成预览' : 'Generation preview'))
      nodesByClass(tree, 'ofs-generation-image')[0].props.onError()
      tree = await client.rerenderRaw()
      assert.equal(nodesByClass(tree, 'ofs-generation-image').length, 0)
      assert.ok(collectText(tree).join('').includes(locale === 'zh' ? '完成后' : 'when ready'))
      current = { ...props, compute: { ...props.compute, activeJob: { ...job, cancelRequested: true } } }
      tree = await client.rerenderRaw()
      assert.equal(nodesByClass(tree, 'ofs-generation')[0].props['data-playing'], 'false')
      assert.ok(collectText(tree).join('').includes(locale === 'zh' ? '停止' : 'Stopping'))
      current = { ...props, compute: { ...props.compute, activeJob: null } }
      tree = await client.rerenderRaw()
      assert.equal(nodesByClass(tree, 'ofs-frame--generation').length, 0)
    } finally { client.unmount() }
  })
}

await check('正在回看作品时，后台生成不覆盖选中图片', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  try {
    const tree = await client.mountRaw(client.components.Stage, {
      t: client.internals.i18n.fallbackTranslate('zh'), ui: { zoom: false, setZoom() {}, copyPath() {} },
      compute: { activeJob: job }, form: { form: {}, useInspiration() {} },
      library: { workspaceMode: 'work', selected: { image: { path: 'old.png', url: '/old.png', width: 1024, height: 1024 } }, isFavorite() { return false }, toggleFavorite() {} },
      actions: {},
    })
    assert.equal(nodesByClass(tree, 'ofs-frame--generation').length, 0)
    assert.equal(nodesByClass(tree, 'ofs-image')[0].props.src, '/old.png')
  } finally { client.unmount() }
})

await check('真实预览已显示后，成图加载期间保留像素，完成不重新灰白显影', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  const image = { path: 'result.png', url: '/result.png', width: 768, height: 1152 }
  const props = {
    t: client.internals.i18n.fallbackTranslate('zh'), ui: { zoom: false, setZoom() {}, copyPath() {} },
    compute: { activeJob: job }, form: { form: {}, useInspiration() {} },
    library: { workspaceMode: 'new_draft', newDraftCard: { pending: true }, isFavorite() { return false }, toggleFavorite() {} }, actions: {},
  }
  let current = props
  const Harness = () => client.react.createElement(client.components.Stage, current)
  try {
    let tree = await client.mountRaw(Harness, {})
    nodesByClass(tree, 'ofs-generation-image')[0].props.onLoad({ currentTarget: { dataset: {} } })
    await client.rerenderRaw()
    current = { ...props, compute: { activeJob: null }, library: { ...props.library, workspaceMode: 'work', selected: { image, item: { jobId: job.id, images: [image], finishedAt: new Date(Date.now()).toISOString() } } } }
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'is-preview-complete').length, 1)
    assert.equal(nodesByClass(tree, 'ofs-completion-preview')[0].props.src, job.preview.url)
    assert.equal(nodesByClass(tree, 'is-developing').length, 0)
  } finally { client.unmount() }
})

await check('本机 PNG 预览按采样步更新，不等待整批最终结果', async () => {
  const client = await createTestClient({ responses: {}, testBuild: true })
  const pngJob = { ...job, provider: 'local-gpu', preview: { ...job.preview, url: 'data:image/png;base64,aGVsbG8=' } }
  let activeJob = pngJob
  const Harness = () => client.react.createElement(client.components.Stage, {
    t: client.internals.i18n.fallbackTranslate('zh'), ui: { zoom: false, setZoom() {}, copyPath() {} },
    compute: { activeJob }, form: { form: {}, useInspiration() {} },
    library: { workspaceMode: 'new_draft', newDraftCard: { pending: true } }, actions: {},
  })
  try {
    let tree = await client.mountRaw(Harness, {})
    assert.equal(nodesByClass(tree, 'ofs-generation-image')[0].props.src, pngJob.preview.url)
    activeJob = { ...pngJob, preview: { ...pngJob.preview, url: 'data:image/png;base64,d29ybGQ=', step: 3 }, progress: { ...pngJob.progress, step: 3 } }
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-generation-image')[0].props.src, activeJob.preview.url)
    assert.equal(nodesByClass(tree, 'ofs-image').length, 0)
  } finally { client.unmount() }
})

summary()
