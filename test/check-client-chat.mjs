/**
 * 对话面板渲染测试（不需要浏览器）。
 *
 * 覆盖：确认卡 v2 / 排除项门控 / 通用澄清 / 意图 v2 状态流 / 表单同步与带入参数面板 /
 * 胶卷回填与草稿托管 / 提示词辅助（英文软提示、润色标签）/
 * 阶段十五 Phase A2（助手 1~4 格结果网格、舞台工具镜像卡、单图聚焦面包屑与快捷胶囊）。
 *
 * 运行：$env:OFS_TEST_BUNDLE=".tmp/phase-a/build/timeline.js"; node test/check-client-chat.mjs
 */

import assert from 'node:assert/strict'
import { LIMITS, presetById, publicPresets } from '../shared/contract.js'
import { generationSizeForRatio } from '../shared/generation-size.js'
import { createCheckRunner } from './helpers/check.mjs'
import { assertStructure, collectText, findNodes, findClass, textareaOfClass, createTestClient } from './helpers/render.mjs'
import {
  NOW, at, preset, realvis, historyItem, readyState, probeOk, toolPreset, studioResponses,
} from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()

// ── 对话确认卡 v2（0.10.0：摘要优先 / 张数 / 模型建议 / 带入参数面板 / 通用澄清） ──

/**
 * ChatPanel 的测试替身：领域对象最小化，动作只记录不执行。
 * 返回 client 供「点示例后重渲染」这类需要本地状态落地的用例继续驱动。
 */
async function mountChatPanel(options = {}) {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const calls = {
    edits: [],
    generated: [],
    handed: [],
    modes: [],
    toasts: [],
    resolved: [],
    decisions: [],
    locked: [],
    patches: [],
    applied: [],
    interpreted: [],
    cleared: [],
    // 阶段十五 Phase A2：结果网格钻取 / 单图聚焦快捷胶囊的调用记录。
    focused: [],
    opens: [],
    zooms: [],
    compares: [],
    rerolls: [],
    imageTools: [],
    backs: [],
    treeLoads: [],
    // M2.7：参考图条 / 跨后端调度 / 聚焦退出。
    addedRefs: [],
    removedRefs: [],
    uploadedRefs: [],
    switchedPresets: [],
    focusClears: [],
    // M3.5 Phase C：探索卡授权。
    startExplores: [],
  }
  const chat = {
    messages: options.messages ?? [],
    interpreting: Boolean(options.interpreting),
    interpret: (text) => calls.interpreted.push(text),
    updateIntentField: (id, field, value) => calls.edits.push({ id, field, value }),
    updateIntent: (id, patch) => calls.edits.push({ id, patch }),
    generateIntent: (message) => calls.generated.push(message),
    handoffIntent: (message) => {
      calls.handed.push(message)
      return options.handoffOk !== false
    },
    toggleIntentLockSeed: (id) => calls.locked.push(id),
    canLockSeed: options.canLockSeed !== false,
    resolveClarify: (id, option) => calls.resolved.push({ id, option }),
    resolveDecision: (id, option) => calls.decisions.push({ id, option }),
    startExplore: (id) => calls.startExplores.push(id),
    newChat: () => calls.cleared.push(true),
    // 单图聚焦返回栈（缺省不聚焦）：渲染用例只关心视图与回调，栈语义在 chat-timeline 里测。
    focus: options.focus ?? null,
    focusDepth: options.focus ? 1 : 0,
    focusBackLabel: options.focusBackLabel ?? '',
    focusImage: (message, image, index) => calls.focused.push({
      messageId: message && message.id,
      path: image && image.path,
      index,
    }),
    focusBack: () => {
      calls.backs.push(true)
      return options.focusBackNext ?? null
    },
    focusClear: () => calls.focusClears.push(true),
    ...(options.chat ?? {}),
  }
  const t = client.internals.i18n.fallbackTranslate(options.locale ?? 'zh')
  try {
    const tree = await client.mountRaw(client.components.ChatPanel, {
      t,
      ui: {
        panelMode: 'chat',
        setPanelMode: (mode) => calls.modes.push(mode),
        showToast: (text) => calls.toasts.push(text),
        compareOpen: options.compareOpen === true,
        setCompareOpen: (value) => calls.compares.push(value),
        setZoom: (value) => calls.zooms.push(value),
      },
      compute: options.compute ?? { provider: 'kaggle', presets: publicPresets() },
      form: {
        patchForm: (patch) => calls.patches.push(patch),
        negativeActive: options.negativeActive === true,
        form: { references: [], ...(options.references ? { references: options.references } : {}), ...(options.fields ?? {}) },
        referenceSupported: options.referenceSupported !== false,
        referenceSwitchLabel: options.referenceSwitchLabel ?? 'FLUX.2 Klein 4B',
        referenceMax: options.referenceMax ?? 2,
        ...(options.form ?? {}),
      },
      chat,
      library: {
        openMessage: (path) => calls.opens.push(path),
        gallery: options.gallery ?? [],
        items: options.items ?? [],
        selected: options.selected ?? null,
        // 版本树按需回填（测试默认只记录调用）；传 loadTree: null 可模拟旧宿主替身缺该函数。
        ...(options.loadTree === null ? {} : { loadTree: (root) => calls.treeLoads.push(root) }),
      },
      actions: {
        sending: Boolean(options.sending),
        reroll: (entry) => calls.rerolls.push(entry),
        openImageTool: (tool, entry, opts) => {
          calls.imageTools.push({ tool, entry, opts })
          return options.openToolOk !== false
        },
        addReference: (entry) => calls.addedRefs.push(entry),
        removeReference: (path) => calls.removedRefs.push(path),
        uploadReferenceFiles: (files) => calls.uploadedRefs.push(files),
        switchToReferencePreset: () => calls.switchedPresets.push(true),
        referenceUploading: options.referenceUploading === true,
      },
    })
    return { client, tree, calls, t }
  } catch (error) {
    client.unmount()
    throw error
  }
}
await check('渲染：本机提案显示固定版本、首次下载代价与下载并生成，已下载其他版本不误报就绪', async () => {
  const mounted = await mountChatPanel({
    compute: { provider: 'local-gpu', presets: publicPresets(), localGpu: { engineReady: true, modelStates: { 'lustify-endgame-dmd2::quality-q8': { ready: true } } } },
    messages: [{ id: 'local-version', role: 'assistant', kind: 'intent', stage: 'done', proposal: true, presetId: 'lustify-endgame-dmd2', variantId: 'full', prompt: 'a ceramic mug', count: 1 }],
  })
  try {
    const text = collectText(mounted.tree).join(' ')
    assert.match(text, /下载并生成/)
    assert.match(text, /首次需下载约/)
    assert.match(text, /极速.*Q8_0/)
  } finally { mounted.client.unmount() }
})

await check('渲染：确认卡摘要优先、张数分段、模型建议与带入参数面板', async () => {
  const message = {
    id: 1,
    role: 'assistant',
    kind: 'intent',
    prompt: 'rainy night city street, wet pavement reflecting neon signs',
    summary: '雨夜城市街景，湿润路面倒映霓虹招牌',
    ratioId: '16:9',
    negative: 'blurry, low quality',
    count: 2,
    lockSeed: false,
    clarify: null,
    modelHint: { presetId: 'flux2-klein-4b', reason: '轻量快速，适合草稿' },
    source: 'model',
  }
  const mounted = await mountChatPanel({ messages: [message], negativeActive: true })
  try {
    const { tree, calls, t } = mounted
    const text = collectText(tree).join(' | ')
    // 摘要优先：中文摘要排在英文提示词之前；比例统一在顶部规格胶囊展示（不重复出现）。
    assert.ok(text.includes('雨夜城市街景，湿润路面倒映霓虹招牌'), '[intent] 应展示中文摘要')
    assert.ok(text.indexOf('雨夜城市街景，湿润路面倒映霓虹招牌') < text.indexOf('英文提示词'), '[intent] 中文摘要应排在英文提示词之前')
    assert.ok(text.includes('更合适的模型：FLUX.2 Klein 4B（轻量快速，适合草稿）'), '[intent] 模型建议应带模型名与理由')
    assert.ok(text.includes('16:9'), '[intent] 规格胶囊应显示比例')
    assert.ok(!text.includes('风格'), '[intent] 0.10.0 起确认卡不再有风格行')
    // 英文提示词 / 排除项都可编辑，长度受契约限制。
    const promptArea = textareaOfClass(tree, 'ofs-intent-prompt')
    assert.ok(promptArea, '[intent] 缺少提示词文本域')
    assert.equal(promptArea.props.value, message.prompt)
    assert.equal(promptArea.props.maxLength, LIMITS.prompt.maxChars)
    assert.equal(promptArea.props['aria-label'], '英文提示词')
    const negativeArea = textareaOfClass(tree, 'ofs-intent-negative')
    assert.ok(negativeArea, '[intent] 负向词可用时应渲染排除项文本域')
    assert.equal(negativeArea.props.value, 'blurry, low quality')
    assert.equal(negativeArea.props.maxLength, LIMITS.negativePrompt.maxChars)
    // 张数：四格分段，当前值来自消息；点击把字段与新值交回 useChatThread。
    const qty = findClass(tree, 'ofs-intent-qty')
    assert.equal(qty.length, 1)
    assert.equal(qty[0].props.role, 'group')
    assert.equal(qty[0].props['aria-label'], '生成张数')
    const qtyOptions = findClass(tree, 'ofs-intent-qty-option')
    assert.equal(qtyOptions.length, 4, '[intent] 生成张数应为 1~4 四格')
    assert.deepEqual(qtyOptions.map((node) => collectText(node).join('')), ['1', '2', '3', '4'])
    assert.deepEqual(qtyOptions.map((node) => node.props['aria-pressed']), [false, true, false, false], '消息 count=2 时第二格高亮')
    qtyOptions[2].props.onClick()
    assert.deepEqual(calls.edits, [{ id: 1, field: 'count', value: 3 }], '[intent] 点张数应把字段与值交回 useChatThread')
    // 行内编辑回调带消息 id 与字段名；白名单校验与契约裁剪由 useChatThread 再做一次。
    promptArea.props.onChange({ target: { value: 'edited rainy street' } })
    negativeArea.props.onChange({ target: { value: 'blurry' } })
    assert.deepEqual(calls.edits.slice(1), [ { id: 1, field: 'prompt', value: 'edited rainy street' }, { id: 1, field: 'negative', value: 'blurry' }, ])
    // 主按钮「按此生成」提交当前消息；次级动作把确认卡写进参数面板并切模式 + 轻提示。
    const goButton = findClass(tree, 'ofs-intent-go')[0]
    assert.ok(goButton, '[intent] 缺少「按此生成」主按钮')
    assert.equal(collectText(goButton).join(''), '按此生成')
    assert.equal(goButton.props.disabled, false)
    goButton.props.onClick()
    assert.equal(calls.generated.length, 1, '[intent] 点「按此生成」应把确认卡交给 generateIntent')
    assert.equal(calls.generated[0].prompt, message.prompt)
    const handoffButton = findClass(tree, 'ofs-intent-handoff')[0]
    assert.ok(handoffButton, '[intent] 缺少「带入参数面板」次级动作')
    assert.equal(collectText(handoffButton).join(''), '带入参数面板')
    handoffButton.props.onClick()
    assert.equal(calls.handed.length, 1, '[intent] 点次级动作应把确认卡交给 handoffIntent')
    assert.deepEqual(calls.modes, ['form'], '[intent] 带入成功后应切回参数表单')
    assert.deepEqual(calls.toasts, [t('studio.chat.intent.handoffDone')], '[intent] 带入成功应给轻提示')
    // 「沿用上张构图（锁定种子）」保持：默认关闭、点一下把这张卡的 id 交回 hook。
    const lockBox = findNodes(tree, (node) => node.type === 'input' && node.props?.type === 'checkbox')[0]
    assert.ok(lockBox, '[intent] 缺少「沿用上张构图」开关')
    assert.equal(lockBox.props.checked, false, '[intent] 锁种开关默认关闭')
    lockBox.props.onChange()
    assert.deepEqual(calls.locked, [1])
    assertStructure('intent-card', tree, {
      required: {
        'ofs-intent': 1,
        'ofs-intent-title': 1,
        'ofs-intent-pills': 1,
        'ofs-intent-summary': 1,
        'ofs-intent-field': 2,
        'ofs-intent-prompt': 1,
        'ofs-intent-negative': 1,
        'ofs-intent-model-hint': 1,
        'ofs-intent-qty': 1,
        'ofs-intent-qty-option': 4,
        'ofs-intent-lock': 1,
        'ofs-intent-actions': 1,
        'ofs-intent-go': 1,
        'ofs-intent-handoff': 1,
      },
      forbidden: ['ofs-intent-question', 'ofs-intent-clarify', 'ofs-intent-note', 'ofs-suggestions'],
    })
  } finally {
    mounted.client.unmount()
  }
})

await check('渲染：排除项按 negativeActive 显隐，本地兜底与空提示词状态', async () => {
  const base = {
    id: 2,
    role: 'assistant',
    kind: 'intent',
    prompt: 'rainy night city street',
    summary: '雨夜城市街景',
    ratioId: '',
    negative: 'blurry',
    count: 1,
    clarify: null,
    modelHint: null,
    source: 'model',
  }
  // 负向词不可用（CFG=0 的极速模型 / FLUX.2 等）：整行排除项与「排除项」文案都不渲染。
  const hidden = await mountChatPanel({ messages: [base], negativeActive: false })
  try {
    const text = collectText(hidden.tree).join(' | ')
    assert.ok(!text.includes('排除项'), '[intent] 负向词不可用时不应出现排除项文案')
    assertStructure('intent-negative-hidden', hidden.tree, {
      required: { 'ofs-intent-field': 1, 'ofs-intent-prompt': 1 },
      forbidden: ['ofs-intent-negative'],
    })
    // 没有模型建议时不渲染弱提示行。
    assert.equal(findClass(hidden.tree, 'ofs-intent-model-hint').length, 0)
  } finally {
    hidden.client.unmount()
  }
  // 本地兜底：prompt 与 summary 都是原文，不重复渲染摘要，改为标注「模型未响应」。
  const local = await mountChatPanel({ messages: [{ ...base, prompt: '雨夜街景', summary: '雨夜街景', negative: '', source: 'local' }], negativeActive: false })
  try {
    const text = collectText(local.tree).join(' | ')
    assert.ok(!text.includes('中文摘要'), '[intent] 原文兜底时不应重复显示摘要')
    assert.ok(text.includes('模型未响应'), '[intent] 本地兜底应说明来源')
    assertStructure('intent-local', local.tree, {
      required: { 'ofs-intent-note': 1 },
      forbidden: ['ofs-intent-summary', 'ofs-intent-summary-label'],
    })
  } finally {
    local.client.unmount()
  }
  // 提示词为空：主按钮与次级动作都禁用，避免一次注定被拒的宿主往返。
  const blank = await mountChatPanel({ messages: [{ ...base, prompt: '   ' }], negativeActive: true })
  try {
    assert.equal(findClass(blank.tree, 'ofs-intent-go')[0].props.disabled, true, '[intent] 空提示词时不应提交')
    assert.equal(findClass(blank.tree, 'ofs-intent-handoff')[0].props.disabled, true, '[intent] 空提示词时不能带入面板')
  } finally {
    blank.client.unmount()
  }
})

await check('渲染：通用澄清卡（问题 + 2~4 选项 + 先按当前设置）', async () => {
  const message = {
    id: 7,
    role: 'assistant',
    kind: 'intent',
    prompt: 'draft rainy street',
    summary: '',
    ratioId: '',
    negative: '',
    count: 1,
    clarify: { question: '想要横版还是竖版？', options: ['横版', '竖版'] },
    modelHint: null,
    source: 'model',
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    const { tree, calls } = mounted
    const text = collectText(tree).join(' | ')
    assert.ok(text.includes('想先确认一下'), '[clarify] 缺少标题')
    assert.ok(text.includes('想要横版还是竖版？'), '[clarify] 缺少问题')
    assert.ok(text.includes('先按当前设置'), '[clarify] 缺少「先按当前设置」')
    assert.ok(!text.includes('生成确认'), '[clarify] 澄清卡不应显示确认卡标题')
    const options = findClass(tree, 'ofs-suggestion')
    assert.deepEqual(options.map((node) => collectText(node).join('')), ['横版', '竖版'], '[clarify] 宿主选项应以胶囊列出')
    options[0].props.onClick()
    assert.deepEqual(calls.resolved, [{ id: 7, option: '横版' }], '[clarify] 点选项应把选项交回 resolveClarify')
    const autoButton = findClass(tree, 'ofs-clarify-auto')[0]
    assert.ok(autoButton, '[clarify] 应有独立次级按钮「先按当前设置」')
    autoButton.props.onClick()
    assert.deepEqual(calls.resolved.at(-1), { id: 7, option: '' }, '[clarify] 「先按当前设置」用空串表示只清澄清')
    assertStructure('clarify-card', tree, {
      required: { 'ofs-intent': 1, 'ofs-intent-clarify': 1, 'ofs-intent-question': 1, 'ofs-suggestions': 1, 'ofs-suggestion': 2, 'ofs-clarify-auto': 1 },
      forbidden: ['ofs-intent-go', 'ofs-intent-handoff', 'ofs-intent-qty', 'ofs-intent-prompt', 'ofs-intent-negative'],
    })
  } finally {
    mounted.client.unmount()
  }
})
// 多维度澄清卡（Phase B）：单选即提交、多选累积后一次提交，维度标题与选项都要可读。
await check('渲染：多维度澄清卡（单选 / 多选 / 提交拼装）', async () => {
  const message = {
    id: 21,
    role: 'assistant',
    kind: 'intent',
    prompt: '',
    summary: '',
    clarify: {
      question: '再确认两件事',
      options: ['写实', '插画'],
      dimensions: [
        {
          id: 'style',
          label: '风格',
          multi: false,
          options: [{ label: '写实', value: '写实' }, { label: '插画', value: '插画' }],
        },
        {
          id: 'light',
          label: '光线',
          multi: true,
          options: [{ label: '霓虹', value: '霓虹' }, { label: '日落', value: '日落' }],
        },
      ],
    },
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    let { tree } = mounted
    const text = collectText(tree).join(' | ')
    assert.ok(text.includes('风格') && text.includes('光线'), '[clarify-dims] 应渲染维度标题')
    assert.ok(text.includes('霓虹') && text.includes('日落'), '[clarify-dims] 应渲染全部选项')
    assertStructure('clarify-dims', tree, {
      required: { 'ofs-clarify-dimension': 2, 'ofs-clarify-actions': 1 },
      forbidden: [],
    })
    const buttons = () => findClass(tree, 'ofs-suggestion')
    const byText = (label) => buttons().find((node) => collectText(node).join('') === label)
    // 多维度下单选不即时提交：先点风格，再累积光线多选，最后一次提交。
    byText('插画').props.onClick()
    tree = await mounted.client.rerenderRaw()
    assert.equal(mounted.calls.resolved.length, 0, '多维度下单选也应等待提交按钮')
    assert.ok(byText('插画').props.className.includes('is-on'), '已选项应高亮')
    byText('霓虹').props.onClick()
    tree = await mounted.client.rerenderRaw()
    byText('日落').props.onClick()
    tree = await mounted.client.rerenderRaw()
    assert.ok(byText('霓虹').props.className.includes('is-on') && byText('日落').props.className.includes('is-on'), '多选可同时高亮')
    const submit = findClass(tree, 'ofs-clarify-submit')[0]
    assert.ok(submit, '[clarify-dims] 多选模式需要「提交选择」主按钮')
    assert.equal(submit.props.disabled, false)
    submit.props.onClick()
    assert.deepEqual(mounted.calls.resolved, [{ id: 21, option: '风格：插画；光线：霓虹、日落' }], '提交时按「维度：值」拼成一条用户输入')
  } finally {
    mounted.client.unmount()
  }
})

await check('渲染：空态示例只填对话草稿，不改参数表单', async () => {
  const mounted = await mountChatPanel({ messages: [] })
  try {
    const { client, calls, t } = mounted
    const examples = findClass(mounted.tree, 'ofs-chat-example')
    assert.equal(examples.length, 5, '[empty] 空态应给出五个灵感示例')
    examples[0].props.onClick()
    const tree = await client.rerenderRaw()
    const composer = findNodes(tree, (node) => node.type === 'textarea')[0]
    assert.equal(composer.props.value, t('studio.inspire.1'), '[empty] 点示例应把示例文案填进对话草稿')
    assert.equal(calls.patches.length, 0, '[empty] 点示例不应越过确认卡直接改参数表单')
  } finally {
    mounted.client.unmount()
  }
})
// 清空对话：清空线程与输入草稿；无内容时按钮禁用。
await check('渲染：清空对话的名称与输入草稿清理', async () => {
  const mounted = await mountChatPanel({ messages: [{ id: 1, role: 'user', text: '画一只橘猫' }] })
  try {
    const { client, calls, t } = mounted
    const button = findClass(mounted.tree, 'ofs-chat-new')[0]
    assert.ok(button, '[new-chat] 缺少新建对话按钮')
    assert.equal(collectText(button).join(''), t('studio.chat.newChat'))
    assert.equal(collectText(button).join(''), '清空对话')
    assert.equal(button.props.disabled, false, '有消息时按钮可用')
    // 先在输入区写点草稿：新建对话后草稿也应清空。
    const composer = findNodes(mounted.tree, (node) => node.type === 'textarea')[0]
    composer.props.onChange({ target: { value: '还没发出去的话' } })
    const tree = await client.rerenderRaw()
    assert.equal(findNodes(tree, (node) => node.type === 'textarea')[0].props.value, '还没发出去的话')
    findClass(tree, 'ofs-chat-new')[0].props.onClick()
    assert.deepEqual(calls.cleared, [true], '点击应把「新建对话」交给 useChatThread')
    const after = await client.rerenderRaw()
    assert.equal(findNodes(after, (node) => node.type === 'textarea')[0].props.value, '', '新建对话应清空输入草稿')
  } finally {
    mounted.client.unmount()
  }
  const empty = await mountChatPanel({ messages: [] })
  try {
    const button = findClass(empty.tree, 'ofs-chat-new')[0]
    assert.equal(button.props.disabled, true, '空线程时按钮禁用')
    assert.ok(!collectText(empty.tree).join(' | ').includes('新建对话'), '不再用新建暗示旧线程会归档')
  } finally {
    empty.client.unmount()
  }
})
// 阶段十五 Phase A2：助手完成气泡用 1~4 格缩略图网格展示全部结果图（不再只取首图）。
await check('渲染：助手完成气泡按 1~4 张渲染结果网格', async () => {
  const result = (name, seed) => ({
    path: `imagen-output/job-1/${name}`,
    file: name,
    url: `/api/file?path=imagen-output%2Fjob-1%2F${name}`,
    width: 1024,
    height: 1024,
    seed,
    seconds: 6.2,
  })
  const images = [result('01.png', 7), result('02.png', 8), result('03.png', 9), result('04.png', 10)]
  const done = {
    id: 10,
    role: 'assistant',
    kind: 'job',
    jobId: 'job-grid',
    stage: 'done',
    text: '已生成，点击缩略图放大。',
    images,
    image: images[0].url,
    imagePath: images[0].path,
    meta: '6.2 秒 · 种子 7',
  }
  const mounted = await mountChatPanel({ messages: [done] })
  try {
    const { tree, calls } = mounted
    // 4 张全部进网格：一个任务一张卡，不再截断成首图。
    assertStructure('result-grid-4', tree, {
      required: { 'ofs-msg-grid': 1, 'ofs-msg-grid-item': 4, 'ofs-msg-grid-label': 1 },
      forbidden: ['ofs-msg-thumb'],
    })
    const text = collectText(tree).join(' | ')
    assert.ok(text.includes('本次生成 4 张'), '[grid] 多图网格应标注本批张数')
    assert.equal(findNodes(tree, (node) => node.type === 'img').length, 4, '[grid] 4 张结果图都应渲染缩略图')
    // 点第 3 张：舞台切到该图（library.openMessage），并把聚焦意图交给 useChatThread。
    findClass(tree, 'ofs-msg-grid-item')[2].props.onClick()
    assert.deepEqual(calls.opens, [images[2].path], '[grid] 点网格图应调用 library.openMessage 切舞台')
    assert.deepEqual(calls.focused, [{ messageId: 10, path: images[2].path, index: 2 }], '[grid] 应把消息 / 图 / 序号交给单图聚焦')
  } finally {
    mounted.client.unmount()
  }
  // 单张：保持整宽单图观感（is-single），不显示张数标签。
  const single = await mountChatPanel({
    messages: [{ ...done, id: 11, images: [images[0]], image: images[0].url, imagePath: images[0].path }],
  })
  try {
    assertStructure('result-grid-1', single.tree, {
      required: { 'ofs-msg-grid': 1, 'ofs-msg-grid-item': 1 },
      forbidden: ['ofs-msg-grid-label'],
    })
    assert.ok(findClass(single.tree, 'ofs-msg-grid')[0].props.className.includes('is-single'), '[grid] 单张应带 is-single')
    single.tree && findClass(single.tree, 'ofs-msg-grid-item')[0].props.onClick()
    assert.deepEqual(single.calls.focused, [{ messageId: 11, path: images[0].path, index: 0 }])
  } finally {
    single.client.unmount()
  }
  // 0.13 及以前的记录只有首图 image / imagePath：升级后仍要显示成一张网格。
  const legacy = await mountChatPanel({
    messages: [{
      id: 12,
      role: 'assistant',
      kind: 'job',
      stage: 'done',
      text: '已生成，点击缩略图放大。',
      image: images[0].url,
      imagePath: images[0].path,
      meta: '6.2 秒 · 种子 7',
    }],
  })
  try {
    assertStructure('result-grid-legacy', legacy.tree, {
      required: { 'ofs-msg-grid': 1, 'ofs-msg-grid-item': 1 },
      forbidden: [],
    })
    const img = findNodes(legacy.tree, (node) => node.type === 'img')[0]
    assert.equal(img.props.src, images[0].url, '[grid] 旧记录应回退用 image 地址渲染')
  } finally {
    legacy.client.unmount()
  }
})

// 阶段十五 Phase A2：舞台图片工具动作镜像成一条独立卡片（底图缩略图 + 文案 + 可选强度）。
await check('渲染：舞台工具动作镜像记录卡', async () => {
  const toolMessage = {
    id: 20,
    role: 'user',
    kind: 'tool',
    tool: 'inpaint',
    text: '对当前图发起了局部涂抹',
    image: '/api/file?path=imagen-output%2Fbase%2F01.png',
    imagePath: 'imagen-output/base/01.png',
    width: 1024,
    height: 1024,
    strength: 0.8,
  }
  const mounted = await mountChatPanel({ messages: [toolMessage] })
  try {
    const { tree, calls } = mounted
    assertStructure('tool-sync', tree, {
      required: { 'ofs-tool-sync': 1, 'ofs-tool-sync-card': 1, 'ofs-tool-sync-title': 1, 'ofs-tool-sync-thumb': 1, 'ofs-tool-sync-chip': 1 },
      forbidden: ['ofs-msg--user', 'ofs-form-sync'],
    })
    const text = collectText(tree).join(' | ')
    assert.ok(text.includes('对当前图发起了局部涂抹'), '[tool] 应展示工具文案')
    assert.ok(text.includes('重绘强度 0.8'), '[tool] 有强度时应展示强度胶囊')
    findClass(tree, 'ofs-tool-sync-thumb')[0].props.onClick()
    assert.deepEqual(calls.opens, ['imagen-output/base/01.png'], '[tool] 点底图缩略图应切到该图')
  } finally {
    mounted.client.unmount()
  }
  // 整图重绘没有强度胶囊（body 缺 reference.strength 的镜像记录）。
  const img2img = await mountChatPanel({
    messages: [{ ...toolMessage, id: 21, tool: 'img2img', text: '对当前图发起了整图重绘', strength: undefined }],
  })
  try {
    assertStructure('tool-sync-img2img', img2img.tree, {
      required: { 'ofs-tool-sync': 1, 'ofs-tool-sync-title': 1 },
      forbidden: ['ofs-tool-sync-chip'],
    })
    assert.ok(collectText(img2img.tree).join(' | ').includes('对当前图发起了整图重绘'), '[tool] 整图重绘文案')
  } finally {
    img2img.client.unmount()
  }
})

// 阶段十五 Phase A2：单图聚焦视图 = 面包屑返回 + 大图 + 参数胶囊 + 快捷动作胶囊。
await check('渲染：单图聚焦的面包屑与快捷动作胶囊', async () => {
  const focusedImage = {
    path: 'imagen-output/job-1/02.png',
    file: '02.png',
    url: '/api/file?path=imagen-output%2Fjob-1%2F02.png',
    width: 1024,
    height: 1024,
    seed: 8,
    seconds: 6.2,
  }
  const parentImage = {
    path: 'imagen-output/base/01.png',
    file: '01.png',
    url: '/api/file?path=imagen-output%2Fbase%2F01.png',
    width: 1024,
    height: 1024,
  }
  const item = { jobId: 'job-1', prompt: '测试用的荷花池塘', sourceImage: parentImage.path, images: [focusedImage] }
  const focus = { messageId: 10, index: 1, count: 4, ...focusedImage }
  const mounted = await mountChatPanel({
    messages: [{ id: 10, role: 'assistant', kind: 'job', stage: 'done', text: '已生成，点击缩略图放大。', images: [focusedImage] }],
    focus,
    focusBackLabel: '4 张生成结果',
    gallery: [{ image: focusedImage, item }],
  })
  try {
    const { tree, calls } = mounted
    const text = collectText(tree).join(' | ')
    // 内联单图快捷操作：保留完整消息流与网格，同时在网格下方展开带图标动作条。
    assert.ok(text.includes('已生成，点击缩略图放大。'), '[focus] 内联聚焦应保留原聊天记录不替换')
    assert.ok(text.includes('已选画面 #2'), '[focus] 应标注当前选中的画面序号')
    assertStructure('focus-view', tree, {
      required: {
        'ofs-msg-grid': 1,
        'ofs-chat-focus-inline': 1,
        'ofs-chat-focus-title': 1,
        'ofs-chat-focus-actions': 1,
        'ofs-chat-focus-action': 5,
      },
      forbidden: [],
    })
    const actions = findClass(tree, 'ofs-chat-focus-action')
    assert.deepEqual(actions.map((node) => collectText(node).join('')), ['选这张继续做变体', '继续涂抹', '对比原图', '重新生成', '查看大图'])
    const actionOf = (label) => actions.find((node) => collectText(node).join('') === label)
    // 对比原图：有 sourceImage 的派生版本才能开拉帘对比。
    actionOf('对比原图').props.onClick()
    assert.deepEqual(calls.compares, [true], '[focus] 对比原图应打开舞台对比层')
    // 继续涂抹：以该图条目为底图打开图片工具。
    actionOf('继续涂抹').props.onClick()
    assert.equal(calls.imageTools.length, 1, '[focus] 继续涂抹应调用 openImageTool')
    assert.equal(calls.imageTools[0].tool, 'inpaint')
    assert.equal(calls.imageTools[0].entry.image.path, focusedImage.path)
    assert.equal(calls.imageTools[0].entry.item.sourceImage, parentImage.path, '[focus] 应带完整条目（含 sourceImage）')
    // 重新生成：沿用该作品参数交给组合层 reroll。
    actionOf('重新生成').props.onClick()
    assert.equal(calls.rerolls.length, 1, '[focus] 重新生成应调用 reroll')
    assert.equal(calls.rerolls[0].image.path, focusedImage.path)
    // 选这张继续做变体（M3.5 Phase C）：带图片路径回流到新一轮对话。
    actionOf('选这张继续做变体').props.onClick()
    // 查看大图：确保舞台停在该图并打开放大层。
    actionOf('查看大图').props.onClick()
    assert.deepEqual(calls.zooms, [true], '[focus] 查看大图应打开放大层')
    assert.equal(calls.opens.at(-1), focusedImage.path, '[focus] 查看大图前应把舞台切到该图')
  } finally {
    mounted.client.unmount()
  }
  // 独立聚焦（不在当前消息流中时）：顶部渲染返回按钮，点返回出栈并把舞台切回上一层节点。
  const back = await mountChatPanel({
    focus,
    focusBackLabel: '4 张生成结果',
    gallery: [{ image: focusedImage, item }],
    focusBackNext: { ...parentImage, messageId: 9, index: 0, count: 2 },
  })
  try {
    const backBtn = findClass(back.tree, 'ofs-chat-back-inline')[0]
    assert.ok(backBtn, '[focus] 独立聚焦顶部应展示返回按钮')
    assert.ok(collectText(backBtn).join('').includes('← 返回上一层（4 张生成结果）'))
    backBtn.props.onClick()
    assert.deepEqual(back.calls.backs, [true], '[focus] 点返回应调用 focusBack')
    assert.equal(back.calls.opens.at(-1), parentImage.path, '[focus] 返回后舞台应切回上一层节点')
  } finally {
    back.client.unmount()
  }
  // 舞台停在别的图时点「对比原图」：先切回焦点图再打开对比（不开关错作品）；
  // 已停在焦点图且 compareOpen=true 时才关闭对比。
  const switched = await mountChatPanel({
    focus,
    focusBackLabel: '4 张生成结果',
    gallery: [{ image: focusedImage, item }],
    selected: { image: parentImage, item: { jobId: 'job-0', prompt: '原图', images: [parentImage] } },
    compareOpen: true,
  })
  try {
    findClass(switched.tree, 'ofs-chat-focus-action')
      .find((node) => collectText(node).join('') === '对比原图')
      .props.onClick()
    assert.equal(switched.calls.opens.at(-1), focusedImage.path, '[focus] 舞台停在别的作品时对比前先切回焦点图')
    assert.deepEqual(switched.calls.compares, [true], '[focus] 切回后应打开对比而非沿用旧图开关反转')
  } finally {
    switched.client.unmount()
  }
  const sameWork = await mountChatPanel({
    focus,
    focusBackLabel: '4 张生成结果',
    gallery: [{ image: focusedImage, item }],
    selected: { image: focusedImage, item },
    compareOpen: true,
  })
  try {
    findClass(sameWork.tree, 'ofs-chat-focus-action')
      .find((node) => collectText(node).join('') === '对比原图')
      .props.onClick()
    assert.equal(sameWork.calls.opens.length, 0, '[focus] 已在焦点图上时不再重复切换')
    assert.deepEqual(sameWork.calls.compares, [false], '[focus] 已在焦点图上再点对比原图应关闭')
  } finally {
    sameWork.client.unmount()
  }
  // 没有 sourceImage 的根图：不出现「对比原图」胶囊，其余动作仍在。
  const root = await mountChatPanel({
    focus,
    focusBackLabel: '4 张生成结果',
    gallery: [{ image: focusedImage, item: { ...item, sourceImage: null } }],
  })
  try {
    assertStructure('focus-view-root', root.tree, {
      required: { 'ofs-chat-focus-action': 4 },
      forbidden: [],
    })
    assert.ok(!collectText(root.tree).join(' | ').includes('对比原图'), '[focus] 根图不应提供对比原图')
  } finally {
    root.client.unmount()
  }
})

// 聚焦图不在已加载分页（/history 未刷新完成或超出分页）时：ChatPanel 按路径向作品库
// 请求版本树条目回填，避免「对比原图」消失、「重新生成」因缺提示词失败。
await check('渲染：聚焦图不在已加载分页时按需回填版本树条目', async () => {
  const focusedImage = {
    path: 'imagen-output/20261109-122000-job-late/01.png',
    url: '/api/file?path=late-01',
    width: 1024,
    height: 1024,
    seed: 21,
    seconds: 6.2,
  }
  const focus = { messageId: 20, index: 0, count: 1, ...focusedImage }

  // 1) 路径不在 gallery / items：挂载后按聚焦路径触发一次 loadTree。
  const missing = await mountChatPanel({
    focus,
    focusBackLabel: '1 张生成结果',
    gallery: [],
    items: [],
  })
  try {
    assert.deepEqual(missing.calls.treeLoads, [focusedImage.path], '[backfill] 应按聚焦路径请求版本树条目')
    // 条目仍缺失期间（回填在途）：快捷动作照常渲染，对比按钮按无 sourceImage 处理。
    assertStructure('focus-backfill-pending', missing.tree, {
      required: { 'ofs-chat-focus-action': 4 },
      forbidden: [],
    })
  } finally {
    missing.client.unmount()
  }

  // 2) 条目已在已加载分页：不再请求版本树。
  const item = { jobId: 'job-late', prompt: '新完成的任务', sourceImage: null, images: [focusedImage] }
  const found = await mountChatPanel({
    focus,
    focusBackLabel: '1 张生成结果',
    gallery: [{ image: focusedImage, item }],
    items: [item],
  })
  try {
    assert.deepEqual(found.calls.treeLoads, [], '[backfill] 条目已在已加载分页时不再请求')
  } finally {
    found.client.unmount()
  }

  // 3) 旧宿主替身没有 loadTree：安全降级，不抛错（回到栈项兜底行为）。
  const legacy = await mountChatPanel({
    focus,
    focusBackLabel: '1 张生成结果',
    gallery: [],
    items: [],
    loadTree: null,
  })
  try {
    assert.deepEqual(legacy.calls.treeLoads, [])
    assert.equal(findClass(legacy.tree, 'ofs-chat-focus-inline').length, 1, '[backfill] 旧宿主下聚焦操作条照常渲染')
  } finally {
    legacy.client.unmount()
  }
})

// 单轨 Agent 的真实状态流转：直接挂载 useChatThread，用 SSE 事件驱动，
// 断言请求参数、提案卡字段、张数钳制、负向词门控、多轮上下文、澄清卡与带入面板。
await check('渲染：单轨 Agent 状态流（SSE 提案 / 澄清 / 张数 / 负向词门控 / 带入面板）', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const React = client.react
  const h = React.createElement
  const { useChatThread } = client.hooks
  const t = client.internals.i18n.fallbackTranslate('zh')
  const latest = { chat: null }
  const calls = { generates: [], patches: [], applied: [] }
  const form = {
    form: { negative: 'blurry', seed: '', presetId: 'sdxl-lightning', cfg: 7, width: 1024, height: 1024, count: 1 },
    negativeActive: true,
    patchForm: (patch) => calls.patches.push(patch),
    applyIntent: (message) => { calls.applied.push(message); return true },
  }

  // 三轮脚本：提案 → 带草稿的澄清 → 直接还原草稿（不消耗请求）。
  const proposal = {
    type: 'proposal',
    step: 1,
    summaryZh: '雨夜城市街景，湿润路面倒映霓虹招牌',
    prompt: 'rainy night city street, wet pavement reflecting neon signs',
    negativePrompt: 'blurry, low quality',
    presetId: 'sdxl-lightning',
    ratioId: '16:9',
    count: 1,
    seed: null,
    notes: '推荐 16:9 电影感构图',
    source: 'agent',
    modelHint: { presetId: 'flux2-klein-4b', reason: '轻量快速，适合草稿' },
  }
  const clarify = {
    type: 'clarify',
    step: 1,
    question: '横版还是竖版？',
    options: ['横版', '竖版'],
    dimensions: [{
      id: 'ratio',
      label: '画幅',
      multi: false,
      options: [{ label: '横版', value: '横版' }, { label: '竖版', value: '竖版' }],
    }],
  }
  const clarifyWithDraft = {
    ...clarify,
    question: '要写实还是插画？',
    options: ['写实', '插画'],
    dimensions: [{
      id: 'style',
      label: '风格',
      multi: false,
      options: [{ label: '写实', value: '写实' }, { label: '插画', value: '插画' }],
    }],
    draft: {
      prompt: 'draft scene, cinematic lighting',
      summaryZh: '按当前设置的草稿',
      presetId: 'sdxl-lightning',
      ratioId: '16:9',
      count: 1,
    },
  }
  const scripts = [
    [proposal],
    [clarify],
    [clarifyWithDraft],
  ]
  // 拦截 /api/agent/chat：用真正的 SSE（body.getReader）驱动事件消费路径。
  const passthrough = globalThis.fetch
  const agentCalls = []
  let scriptIndex = 0
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path !== '/api/agent/chat') return passthrough(url, init)
    const body = init && init.body ? JSON.parse(init.body) : null
    agentCalls.push(body)
    const events = scripts[Math.min(scriptIndex, scripts.length - 1)]
    scriptIndex += 1
    const text = [
      ...events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`),
      `data: ${JSON.stringify({ type: 'done', steps: 1, stopReason: 'awaiting-user', text: '', images: [], pending: events[0] })}\r\n\r\n`,
    ].join('')
    const encoder = new TextEncoder()
    // 故意在事件中途切块，并用 CRLF 分隔，覆盖真实代理/Windows 服务的流式边界。
    const splitAt = text.indexOf('\n') + 1
    const chunks = [text.slice(0, splitAt), text.slice(splitAt)]
    let sent = 0
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (sent >= chunks.length) return { done: true, value: undefined }
              const value = encoder.encode(chunks[sent])
              sent += 1
              return { done: false, value }
            },
            async cancel() {},
            releaseLock() {},
          }
        },
      },
    }
  }

  function Harness(props) {
    const chat = useChatThread({
      t,
      isEn: false,
      alive: async (promise) => promise,
      state: { lastJob: null, presets: [{ id: 'sdxl-lightning' }, { id: 'flux2-klein-4b' }] },
      form,
      generate: async (overrides) => calls.generates.push(overrides),
      getStage: () => ({ imagePath: 'imagen-output/a/01.png', presetId: 'sdxl-lightning', width: 1024, height: 1024, seed: 7, prompt: 'stage prompt' }),
    })
    props.latest.chat = chat
    React.useEffect(() => {
      chat.interpret('画一张横版雨夜街景')
    }, [])
    return h('div', { className: 'ofs-intent-harness' }, String(chat.messages.length))
  }
  try {
    await client.mountRaw(Harness, { latest })
    await client.settle()
    // 请求带表单当前 CFG / 预设 / UI 语言 / 舞台焦点，单轨没有 history 字段。
    const firstRequest = agentCalls[0]
    assert.deepEqual(firstRequest.messages, [{ role: 'user', content: '画一张横版雨夜街景' }])
    assert.equal(firstRequest.cfg, 7, '请求必须带表单当前 CFG')
    assert.equal(firstRequest.presetId, 'sdxl-lightning')
    assert.equal(firstRequest.locale, 'zh')
    assert.equal(firstRequest.stage.imagePath, 'imagen-output/a/01.png', '舞台焦点应随请求上报')
    assert.equal(Object.prototype.hasOwnProperty.call(firstRequest, 'history'), false, '单轨不再有独立的 history 字段')

    // 消息字段：提案卡复用 intent 卡形态，附带推荐模型与说明。
    const intent = latest.chat.messages[1]
    assert.equal(intent.kind, 'intent')
    assert.equal(intent.proposal, true)
    assert.equal(intent.prompt, proposal.prompt)
    assert.equal(intent.summary, proposal.summaryZh)
    assert.equal(intent.ratioId, '16:9')
    assert.equal(intent.negative, 'blurry, low quality')
    assert.equal(intent.count, 1, '宿主没给张数时默认 1')
    assert.equal(intent.presetId, 'sdxl-lightning')
    assert.equal(intent.notes, '推荐 16:9 电影感构图')
    assert.equal(intent.clarify, null)
    assert.deepEqual(intent.modelHint, { presetId: 'flux2-klein-4b', reason: '轻量快速，适合草稿' })
    assert.equal(intent.source, 'agent')

    // 张数行内编辑：钳制 1~4。
    latest.chat.updateIntentField(intent.id, 'count', 3)
    await client.rerenderRaw()
    assert.equal(latest.chat.messages[1].count, 3)
    latest.chat.updateIntentField(intent.id, 'count', 9)
    await client.rerenderRaw()
    assert.equal(latest.chat.messages[1].count, 4, '超过上限应钳制到 4')
    latest.chat.updateIntentField(intent.id, 'count', 0)
    await client.rerenderRaw()
    assert.equal(latest.chat.messages[1].count, 1, '低于下限应钳制到 1')
    latest.chat.updateIntentField(intent.id, 'count', 2)
    await client.rerenderRaw()

    // 按此生成：提示词 / 张数 / 比例尺寸 / 排除项进入覆盖项，并回填表单。
    const intentSize = generationSizeForRatio('16:9', realvis, 1024, 1024)
    await latest.chat.generateIntent(latest.chat.messages[1])
    assert.deepEqual(calls.generates, [{
      prompt: proposal.prompt,
      count: 2,
      negativePrompt: 'blurry, low quality',
      width: intentSize.width,
      height: intentSize.height,
    }], '生成覆盖项应带编辑后的张数与比例尺寸')
    assert.deepEqual(calls.patches.at(-1), {
      prompt: proposal.prompt,
      count: 2,
      width: intentSize.width,
      height: intentSize.height,
      negative: 'blurry, low quality',
    }, '确认卡参数应回填表单')

    // negativeActive=false（CFG=0 或模型不支持负向词）：覆盖项置空串，表单也不写 negative。
    form.negativeActive = false
    await latest.chat.generateIntent(latest.chat.messages[1])
    assert.equal(calls.generates.at(-1).negativePrompt, '', '负向词不可用时提交空串')
    assert.equal(Object.prototype.hasOwnProperty.call(calls.patches.at(-1), 'negative'), false, '负向词不可用时不应写进表单')
    form.negativeActive = true

    // 第二轮：多轮上下文带上用户原话与上一张卡的摘要；宿主回澄清卡。
    await latest.chat.interpret('再画一版')
    await client.settle()
    await client.rerenderRaw()
    const secondRequest = agentCalls[1]
    assert.deepEqual(secondRequest.messages, [
      { role: 'user', content: '画一张横版雨夜街景' },
      { role: 'assistant', content: proposal.summaryZh },
      { role: 'user', content: '再画一版' },
    ], '多轮上下文应带上一轮用户原话与卡片摘要')
    const clarifyCard = latest.chat.messages.at(-1)
    assert.ok(clarifyCard.clarify, '应生成澄清卡')
    assert.equal(clarifyCard.clarify.question, '横版还是竖版？')
    assert.deepEqual(clarifyCard.clarify.options, ['横版', '竖版'])
    assert.deepEqual(clarifyCard.clarify.dimensions[0].options.map((item) => item.value), ['横版', '竖版'])

    // 点选项：旧澄清卡被替换，选项作为用户消息进入下一轮。
    const clarifyCount = latest.chat.messages.length
    latest.chat.resolveClarify(clarifyCard.id, '横版')
    await client.settle()
    await client.rerenderRaw()
    const afterResolve = latest.chat.messages
    assert.equal(afterResolve.some((message) => message.id === clarifyCard.id), false, '选完选项后旧澄清卡应被新一轮结果替换')
    assert.equal(afterResolve.length, clarifyCount + 1, '旧卡移除后新增一条用户消息与一张新卡')
    assert.equal(afterResolve.at(-2).role, 'user')
    assert.equal(afterResolve.at(-2).text, '横版')
    const thirdRequest = agentCalls[2]
    assert.equal(thirdRequest.messages.at(-1).content, '横版', '点选项应以选项文本发起新一轮')
    assert.deepEqual(thirdRequest.messages.at(-2), { role: 'assistant', content: '[Clarify] 横版还是竖版？' }, '新一轮上下文带上澄清问题')

    // 「先按当前设置」：服务端给了草稿 → 直接还原成提案卡，不再发请求。
    const draftClarify = latest.chat.messages.at(-1)
    assert.ok(draftClarify.clarify, '应再次得到澄清卡')
    const requestsBeforeKeep = agentCalls.length
    latest.chat.resolveClarify(draftClarify.id, '')
    await client.rerenderRaw()
    const restored = latest.chat.messages.find((message) => message.id === draftClarify.id)
    assert.ok(restored && restored.clarify === null, '空选项应清掉澄清')
    assert.equal(restored.prompt, 'draft scene, cinematic lighting', '有草稿时应直接还原成提案卡')
    assert.equal(restored.proposal, true)
    assert.equal(agentCalls.length, requestsBeforeKeep, '「先按当前设置」有草稿时不应再发请求')

    // 带入参数面板：转交 form.applyIntent 并把成功与否原样返回。
    assert.equal(latest.chat.handoffIntent(restored), true)
    assert.equal(calls.applied.at(-1).prompt, restored.prompt)
    form.applyIntent = () => false
    assert.equal(latest.chat.handoffIntent(restored), false, '表单拒收时应返回 false')
  } finally {
    globalThis.fetch = passthrough
    client.unmount()
  }
})
// 新建对话的代次守卫：请求中的旧结果返回后绝不能写进新线程。
await check('渲染：新建对话丢弃请求中的旧结果（单轨）', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const React = client.react
  const h = React.createElement
  const { useChatThread } = client.hooks
  const t = client.internals.i18n.fallbackTranslate('zh')
  const latest = { chat: null }
  // alive 由测试决定何时放行，模拟「请求还在路上」。
  const pending = []
  function alive(promise) {
    Promise.resolve(promise).catch(() => {})
    return new Promise((resolve) => pending.push(resolve))
  }
  const form = {
    form: { presetId: 'sdxl-lightning', cfg: 0, seed: '' },
    negativeActive: false,
    patchForm: () => {},
    applyIntent: () => true,
  }
  function Harness(props) {
    const chat = useChatThread({
      t,
      isEn: false,
      alive,
      state: { lastJob: null, presets: [{ id: 'sdxl-lightning' }] },
      form,
      generate: async () => {},
    })
    props.latest.chat = chat
    return h('div', { className: 'ofs-newchat-harness' }, String(chat.messages.length))
  }
  try {
    await client.mountRaw(Harness, { latest })
    await client.settle()
    latest.chat.interpret('旧主题的请求')
    await client.rerenderRaw()
    assert.equal(latest.chat.interpreting, true, '请求中应显示解析状态')
    assert.equal(latest.chat.messages.length, 2, '请求中先落一条用户消息与一条助手气泡')
    // 请求中点新建对话：线程清空、状态就地复位，不必等旧请求回来。
    latest.chat.newChat()
    await client.rerenderRaw()
    assert.equal(latest.chat.messages.length, 0, '新建对话应清空线程')
    assert.equal(latest.chat.interpreting, false, '新建对话应复位解析中状态')
    // 旧请求现在才返回：结果整条丢弃，不改新线程。
    pending[0]({
      ok: true,
      data: {
        text: '',
        steps: 1,
        stopReason: 'awaiting-user',
        images: [],
        pending: { type: 'proposal', prompt: 'stale prompt', summaryZh: '旧主题', presetId: 'sdxl-lightning', count: 1 },
      },
    })
    await client.settle()
    await client.rerenderRaw()
    assert.equal(latest.chat.messages.length, 0, '旧请求返回不得写入新线程')
    assert.equal(latest.chat.interpreting, false, '旧请求不得把新线程重新标记为解析中')
    // 新线程继续可用：下一次请求正常落地。
    latest.chat.interpret('新主题')
    await client.rerenderRaw()
    assert.equal(pending.length, 2, '新线程应能再次发起请求')
    pending[1]({
      ok: true,
      data: {
        text: '',
        steps: 1,
        stopReason: 'awaiting-user',
        images: [],
        pending: { type: 'proposal', prompt: 'fresh prompt', summaryZh: '新主题', presetId: 'sdxl-lightning', count: 1 },
      },
    })
    await client.settle()
    await client.rerenderRaw()
    const messages = latest.chat.messages
    assert.equal(messages.length, 2, '新线程应有用户消息 + 提案卡')
    assert.equal(messages[0].text, '新主题')
    assert.equal(messages[1].kind, 'intent')
    assert.equal(messages[1].prompt, 'fresh prompt')
  } finally {
    client.unmount()
  }
})
// 带入参数面板的端到端粘合：useChatThread.handoffIntent → useStudioForm.applyIntent，
// 确认卡内容真的写进工作台表单（而不是只在 ChatPanel 的测试替身里记录）。
await check('渲染：带入参数面板写入真实表单（useStudio + handoffIntent）', async () => {
  const responses = {
    '/api/state': {
      defaultPreset: 'realvis-v5',
      presets: [realvis, preset],
      session: { state: 'ready', modelId: 'realvis-v5', device: 'Tesla T4', idleTimeoutSec: 1800, error: null },
      jobs: [],
      lastJob: null,
      probe: probeOk,
    },
    '/api/history': { items: [] },
    '/api/library': { favorites: [], deleted: [] },
  }
  const client = await createTestClient({ now: NOW, responses, testBuild: true })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({
      t: client.internals.i18n.fallbackTranslate('zh'),
    })
    latest.studio = studio
    return h('div', { className: 'ofs-handoff-harness' }, String(studio.form.form.count))
  }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    // 初始预设同步为 realvis：CFG 5 > 0 且带推荐负向词，排除项可用。
    assert.equal(latest.studio.form.form.presetId, 'realvis-v5')
    assert.equal(latest.studio.form.negativeActive, true)
    const message = { prompt: '  rainy street, neon lights  ', ratioId: '16:9', negative: 'blurry', count: 3, kind: 'intent' }
    const handoffSize = generationSizeForRatio('16:9', realvis, 1024, 1024)
    assert.equal(latest.studio.chat.handoffIntent(message), true, '带入成功应返回 true')
    await client.rerenderRaw()
    assert.equal(latest.studio.form.form.prompt, 'rainy street, neon lights', '提示词去空白后写入表单')
    assert.equal(latest.studio.form.form.width, handoffSize.width, '比例按当前档位与模型能力换算宽高')
    assert.equal(latest.studio.form.form.height, handoffSize.height)
    assert.equal(latest.studio.form.form.count, 3, '张数写入表单')
    assert.equal(latest.studio.form.form.negative, 'blurry', '负向词可用时写入表单')
    assert.equal(latest.studio.ui.handoffReceipt.count, 3, '交接确认反映实际带入张数')
    assert.equal(latest.studio.ui.handoffReceipt.ratio, '16:9')
    latest.studio.ui.dismissHandoffReceipt()
    await client.rerenderRaw()
    assert.equal(latest.studio.ui.handoffReceipt, null, '收起确认不改动表单')
    // 空提示词：不写表单、返回 false（ChatPanel 据此不切面板、不提示成功）。
    const before = JSON.stringify(latest.studio.form.form)
    assert.equal(latest.studio.chat.handoffIntent({ prompt: '   ', ratioId: '1:1', count: 2 }), false)
    await client.rerenderRaw()
    assert.equal(JSON.stringify(latest.studio.form.form), before, '空提示词不应改动表单')
    assert.equal(latest.studio.chat.handoffIntent({ prompt: 'New model draft', presetId: 'sdxl-lightning', ratioId: '1:1', count: 2 }), true)
    await client.rerenderRaw()
    assert.equal(latest.studio.form.form.presetId, 'sdxl-lightning', '同来源交接实际切到提案模型')
    assert.equal(latest.studio.ui.handoffReceipt.model, 'SDXL Lightning', '交接模型摘要取实际表单')
    latest.studio.form.patchForm({ prompt: 'Edited draft' })
    await client.rerenderRaw()
    assert.equal(latest.studio.ui.handoffReceipt, null, '开始改写即收起交接确认')

    // 灵感一键做同款也走同一套档位换算，不再回落到固定 1280×720。
    const inspirationSize = generationSizeForRatio(
      '16:9',
      preset,
      latest.studio.form.form.width,
      latest.studio.form.form.height,
    )
    const inspiration = latest.studio.form.applyInspirationItem(
      { prompt: 'inspiration frame', width: 1600, height: 900, baseModel: 'SDXL' },
      { switchModel: false, applyFrame: true },
    )
    await client.rerenderRaw()
    assert.equal(inspiration.ratioId, '16:9')
    assert.equal(latest.studio.form.form.width, inspirationSize.width)
    assert.equal(latest.studio.form.form.height, inspirationSize.height)
  } finally {
    client.unmount()
  }
})
// 助手确认卡覆写表单时的状态协同：已有作品脏草稿应先托管、且清掉旧的「正在微调」来源标记。
await check('渲染：助手生成/带入先托管左栏脏草稿并清除旧 origin', async () => {
  const workA = {
    jobId: 'job-a',
    prompt: 'A 的荷花池塘',
    presetId: 'sdxl-lightning',
    width: 1024,
    height: 1024,
    params: { prompt: 'A 的荷花池塘', width: 1024, height: 1024, steps: 4, cfg: 0, seed: 7 },
    images: [{ path: 'imagen-output/job-a/01.png', file: '01.png', url: '/api/file?path=a', width: 1024, height: 1024, seed: 7 }],
  }
  const responses = studioResponses(readyState, { items: [workA] }, { '/api/generate': { id: 'job-b', status: 'queued' } })
  const client = await createTestClient({ now: NOW, responses, testBuild: true })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    latest.studio = studio
    return h('div', { className: 'ofs-chat-draft-harness' }, studio.form.form.prompt)
  }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    // 选中作品 A 并改写提示词形成未提交脏修改。
    latest.studio.actions.previewWork({ image: workA.images[0], item: workA })
    await client.rerenderRaw()
    assert.equal(latest.studio.form.origin && latest.studio.form.origin.path, workA.images[0].path)
    latest.studio.form.patchForm({ prompt: 'A 改到一半的草稿' })
    await client.rerenderRaw()
    assert.equal(latest.studio.form.dirty, true)
    // 点助手「按此生成」：旧脏修改应先托管到作品 A 自己的草稿槽，旧 origin 清空。
    await latest.studio.chat.generateIntent({ prompt: 'neon alley in rain', ratioId: '16:9', count: 1 })
    await client.settle()
    await client.rerenderRaw()
    assert.equal(latest.studio.form.form.prompt, 'neon alley in rain')
    assert.equal(latest.studio.form.origin, null, '助手确认卡覆写后不应残留旧作品「正在微调」')
    assert.equal(latest.studio.form.tuning, null)
    const savedA = latest.studio.form.workFormDrafts && latest.studio.form.workFormDrafts[workA.images[0].path]
    assert.equal(savedA && savedA.form && savedA.form.prompt, 'A 改到一半的草稿', '原左栏未提交修改应托管进对应作品草稿槽')
    // 点回作品 A 后恢复该作品草稿，draftEditing 为 true。
    latest.studio.actions.previewWork({ image: workA.images[0], item: workA })
    await client.rerenderRaw()
    assert.equal(latest.studio.form.form.prompt, 'A 改到一半的草稿')
    assert.equal(latest.studio.form.draftEditing, true, '切回有草稿的作品后 draftEditing 必须暴露为 true')
  } finally {
    client.unmount()
  }
})
// 表单提交同步进助手：除提示词外带结构化参数摘要，且这类记录不进入意图上下文。
await check('渲染：表单提交同步进助手带参数摘要且不进意图上下文', async () => {
    const responses = studioResponses(readyState, { items: [] }, { '/api/generate': { id: 'job-sync', status: 'queued' } })
  const client = await createTestClient({ now: NOW, responses, testBuild: true })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    latest.studio = studio
    return h('div', { className: 'ofs-sync-harness' }, String(studio.chat.messages.length))
  }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    latest.studio.form.patchForm({ prompt: '雨夜街景', width: 1280, height: 720, count: 2, seed: '42' })
    await client.rerenderRaw()
    await latest.studio.actions.generate()
    await client.settle()
    await client.rerenderRaw()
    const messages = latest.studio.chat.messages
    const sync = messages.find((message) => message.kind === 'form')
    assert.ok(sync, '生成提交后应在助手线程里留下参数摘要记录')
    assert.equal(sync.role, 'user', '参数摘要记录挂在用户侧（但带 kind 以示区分）')
    assert.equal(sync.source, 'form', '表单提交的来源标记')
    assert.equal(sync.text, '雨夜街景')
    assert.deepEqual(sync.summary, { presetId: 'sdxl-lightning', ratioId: '16:9', width: 1280, height: 720, count: 2, seed: 42 }, '参数摘要应覆盖模型 / 比例像素 / 张数 / 种子策略（主表单固定纯文生图，不再有参考图字段）')
    const syncIndex = messages.indexOf(sync)
    assert.equal(messages[syncIndex + 1] && messages[syncIndex + 1].kind, 'job', '先参数摘要、后任务气泡')
    // 上下文隔离：参数摘要与任务气泡都不能进意图模型的多轮历史。
    assert.deepEqual(client.PURE.intentHistory(messages), [], '表单同步记录不得进入 intentHistory')
  } finally {
    client.unmount()
  }
})
// 参数摘要的界面呈现：白卡 + 胶囊，与普通用户气泡结构不同；中英文都可用。
await check('渲染：表单同步记录用参数胶囊与普通用户气泡区分', async () => {
  const syncMessage = {
    id: 1,
    role: 'user',
    kind: 'form',
    source: 'form',
    text: '雨夜街景',
    summary: {
      presetId: 'sdxl-lightning',
      ratioId: '16:9',
      width: 1280,
      height: 720,
      count: 2,
      seed: 42,
    },
  }
  const mounted = await mountChatPanel({ messages: [syncMessage, { id: 2, role: 'user', text: '再亮一点' }] })
  try {
    const { tree } = mounted
    assertStructure('form-sync', tree, {
      required: {
        'ofs-form-sync': 1,
        'ofs-form-sync-card': 1,
        'ofs-form-sync-title': 1,
        'ofs-form-sync-prompt': 1,
        'ofs-form-sync-chips': 1,
        // 模型 / 比例像素 / 张数 / 种子：主表单纯文生图后不再有「参考图」胶囊。
        'ofs-form-sync-chip': 4,
        'ofs-msg--user': 1,
      },
      forbidden: [],
    })
    const text = collectText(tree).join(' | ')
    for (const needle of [
      '来自参数表单',
      '雨夜街景',
      'SDXL Lightning',
      '16:9 · 1280 × 720',
      '2 张',
      '种子 42',
      '再亮一点',
    ]) {
      assert.ok(text.includes(needle), `[form-sync] 缺少：${needle}`)
    }
    assert.ok(!text.includes('含参考图') && !text.includes('文生图'), '主表单固定纯文生图，不再显示参考图胶囊')
    // 普通用户消息仍走气泡结构，不能被参数卡片吞掉。
    assert.equal(findClass(tree, 'ofs-msg--user').length, 1)
  } finally {
    mounted.client.unmount()
  }
  // 变体提交：标题与「随机种子」胶囊正确，且没有参考图胶囊。
  const variant = await mountChatPanel({
    messages: [{
      id: 3,
      role: 'user',
      kind: 'form',
      source: 'variant',
      text: '荷花池塘',
      summary: { presetId: 'sdxl-lightning', ratioId: '1:1', width: 1024, height: 1024, count: 1, seed: null },
    }],
  })
  try {
    const text = collectText(variant.tree).join(' | ')
    assert.ok(text.includes('生成变体'), '[form-sync] 变体提交应有独立标题')
    assert.ok(text.includes('随机种子'), '[form-sync] 无固定种子时应标注随机种子')
    assert.ok(text.includes('1024 × 1024'), '[form-sync] 自定义画幅只显示像素')
    assert.ok(!text.includes('文生图'), '[form-sync] 变体同样不再显示参考图胶囊')
  } finally {
    variant.client.unmount()
  }
})
// 等待出图期间继续改表单：这些改动没有提交，生成成功也不能把它们洗成「干净」。
await check('渲染：生成等待期间的手动修改仍算脏', async () => {
    const responses = studioResponses(readyState, { items: [] }, { '/api/generate': { id: 'job-wait', status: 'queued' } })
  const client = await createTestClient({ now: NOW, responses, testBuild: true })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    latest.studio = studio
    return h('div', { className: 'ofs-wait-harness' }, String(studio.form.dirty))
  }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    latest.studio.form.patchForm({ prompt: '第一版提示词' })
    await client.rerenderRaw()
    assert.equal(latest.studio.form.dirty, true)
    // 不 await：先让请求在路上，再模拟用户在等待期间继续输入。
    const pending = latest.studio.actions.generate()
    latest.studio.form.patchForm({ prompt: '等待期间的新草稿' })
    await client.rerenderRaw()
    const ok = await pending
    await client.settle()
    await client.rerenderRaw()
    assert.equal(ok, true, '生成应成功')
    assert.equal(latest.studio.form.form.prompt, '等待期间的新草稿', '等待期间的输入不能被回滚')
    assert.equal(latest.studio.form.dirty, true, '等待期间的修改没有提交，仍应算脏')
  } finally {
    client.unmount()
  }
})
// 胶卷点击的双向同步（阶段十五 Phase A1）：干净表单直接回填（含原图 seed）；
// 脏表单先托管进草稿卡再回填被点作品，并提示「已保留当前草稿」；
// 新建创作清掉绑定上一张作品的状态，但保留当前模型预设与画幅比例。
// 0.13.0：参考图 / 蒙版已迁到舞台图片工具，这里只验证纯文生图字段与草稿保护。
await check('渲染：胶卷点击回填参数、草稿托管与新建创作边界', async () => {
  const state = {
    defaultPreset: 'sdxl-lightning',
    presets: [toolPreset],
    session: { state: 'ready', modelId: 'sdxl-lightning', device: 'Tesla T4', idleTimeoutSec: 1800, error: null },
    jobs: [],
    lastJob: null,
    probe: probeOk,
  }
    const responses = studioResponses(state, { items: [historyItem] }, { '/api/generate': { id: 'job-flow', status: 'queued' } })
  const client = await createTestClient({ now: NOW, responses, testBuild: true })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    latest.studio = studio
    return h('div', { className: 'ofs-flow-harness' }, String(studio.form.dirty))
  }
  const form = () => latest.studio.form
  const thumbB = { image: historyItem.images[1], item: historyItem }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    assert.equal(form().dirty, false, '刚打开时表单是干净的')
    assert.equal(form().form.presetId, 'sdxl-lightning', '初始预设应已同步')
    // 手动改提示词但不点生成 → dirty。
    form().patchForm({ prompt: '我自己的草稿' })
    await client.rerenderRaw()
    assert.equal(form().dirty, true, '手动修改后应标记为脏')
    // 脏时点胶卷：预览照常切换；空白画布未提交修改先托管进 blankDraft，再回填被点作品。
    latest.studio.actions.previewWork(thumbB)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, thumbB.image.path, '预览应切到被点的图')
    assert.equal(form().form.prompt, '测试用的荷花池塘', '脏表单先托管草稿，再回填被点作品的参数')
    assert.equal(form().dirty, false, '回填后表单是干净基准')
    assert.ok(form().blankDraft && form().blankDraft.form.prompt === '我自己的草稿', '空白画布修改应托管进 blankDraft')
    assert.equal(latest.studio.library.newDraftCard.draft, true, '空白画布草稿卡应显示未提交草稿')
    assert.ok(latest.studio.ui.toast && latest.studio.ui.toast.text.includes('已保留当前草稿'), '托管草稿应提示「已保留当前草稿」')
    // 生成提交成功后表单回到干净状态（干净基准更新到刚提交的内容），当前作品草稿为 null（不影响其它草稿）。
    await latest.studio.actions.generate()
    await client.settle()
    await client.rerenderRaw()
    assert.equal(form().dirty, false, '刚生成完应回到干净状态')
    assert.equal(form().draft, null, '当前作品提交成功后草稿槽应为空')
    // 干净时再点胶卷：完整回填该作品参数，保留原图 seed。
    latest.studio.actions.previewWork(thumbB)
    await client.rerenderRaw()
    assert.equal(form().form.prompt, '测试用的荷花池塘', '提示词来自作品')
    assert.equal(form().form.width, 1024, '尺寸用产物像素')
    assert.equal(form().form.height, 1024)
    assert.equal(form().form.steps, 4, '没有 params 时回落到预设推荐值')
    assert.equal(form().form.cfg, 0)
    assert.equal(form().form.presetId, 'sdxl-lightning', '预设来自作品')
    assert.equal(form().form.seed, '8', '无有效 seed 才随机；有则保留原图 seed')
    assert.equal('reference' in form().form, false, '主表单不再持有参考图字段')
    assert.equal('strength' in form().form, false, '主表单不再持有重绘强度字段')
    assert.equal(form().tuning && form().tuning.prompt, '测试用的荷花池塘', '面板应记录微调来源')
    assert.equal(form().dirty, false, '回填后仍是干净状态')
    assert.ok(latest.studio.ui.toast && latest.studio.ui.toast.text.includes('参数已回填'), '回填成功应给轻提示')
    // 新建创作：清提示词 / 固定 seed，负向层回到当前预设默认，保留模型与画幅。
    form().applyRatio('16:9')
    await client.rerenderRaw()
    assert.equal(form().form.width, 1368)
    form().newCreation()
    await client.rerenderRaw()
    assert.equal(form().form.prompt, '', '新建创作清空提示词')
    assert.equal(form().form.seed, '', '新建创作把种子恢复为随机')
    assert.equal('reference' in form().form, false, '新建创作不再处理参考图')
    assert.equal('strength' in form().form, false, '新建创作不再处理重绘强度')
    assert.equal(form().form.negative, '', 'CFG=0 的预设默认不启用负向词')
    assert.deepEqual(form().form.negativeLayers, { model: '', user: '' })
    assert.equal(form().form.presetId, 'sdxl-lightning', '保留当前模型预设')
    assert.equal(form().form.width, 1368, '保留当前画幅比例（宽）')
    assert.equal(form().form.height, 768, '保留当前画幅比例（高）')
    assert.equal(form().tuning, null, '清除微调来源标记')
    assert.equal(form().dirty, false, '新建创作后是干净状态')
    assert.ok(latest.studio.ui.toast && latest.studio.ui.toast.text.includes('已开始新的创作'), '新建创作应给轻提示')
  } finally {
    client.unmount()
  }
})
// 胶片条缩略图点击要交给组合层：换预览 + （表单干净时）回填参数；没有该动作时退回纯选图。
await check('渲染：胶片条缩略图点击交由组合层回填参数', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const picked = []
  const tree = await client.mountRaw(client.components.Filmstrip, {
    t: client.internals.i18n.fallbackTranslate('zh'),
    ui: { setView: () => {} },
    compute: { pendingJobs: [], sessionState: 'ready', startSession: () => {}, status: { stopped: false }, cancellingIds: [] },
    // 阶段十三：作品条按根树折叠，测试替身给原始历史条目（Filmstrip 会用 buildLineage 兜底建索引）。
    library: {
      items: [{
        jobId: 'job-thumb',
        dir: 'imagen-output/20261109-120000-job-thumb',
        prompt: '作品提示词',
        presetId: 'sdxl-lightning',
        finishedAt: at(-10),
        images: [{ path: 'imagen-output/a/01.png', file: '01.png', url: '/api/file?path=a', width: 1024, height: 1024 }],
      }],
      selected: null,
      selectImage: () => picked.push('selectImage'),
    },
    actions: { previewWork: (entry) => picked.push(entry.image.path) },
    now: NOW,
  })
  client.unmount()
  const thumb = findNodes(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes('ofs-thumb') )[0]
  assert.ok(thumb, '缺少胶卷缩略图按钮')
  thumb.props.onClick()
  assert.deepEqual(picked, ['imagen-output/a/01.png'], '有 previewWork 时应交给组合层（换预览 + 回填参数）')
})
// 意图纯函数：多轮历史裁剪、通用澄清与模型建议归一；不依赖 React，离线断言。
await check('渲染：意图纯函数（history / 澄清 / 模型建议归一）', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  try {
    const pure = client.PURE
    const messages = []
    for (let index = 0; index < 8; index += 1) {
      messages.push({ id: index * 2 + 1, role: 'user', text: `第 ${index} 句` })
      messages.push({
        id: index * 2 + 2,
        role: 'assistant',
        kind: 'intent',
        prompt: `prompt ${index}`,
        summary: `摘要 ${index}`,
      })
    }
    messages.push({ id: 99, role: 'assistant', kind: 'job', text: '正在生成…' })
    const history = pure.intentHistory(messages)
    assert.equal(history.length, LIMITS.intentHistory.maxMessages, 'history 只保留最近 12 条')
    assert.deepEqual(history[0], { role: 'user', content: '第 2 句' })
    assert.deepEqual(history.at(-1), { role: 'assistant', content: 'prompt 7' })
    assert.equal(history.some((item) => item.content.includes('正在生成')), false, '任务气泡不进上下文')
    // 表单提交同步记录（kind='form'）只是界面展示，不进入意图上下文。
    assert.deepEqual(
      pure.intentHistory([
        { role: 'user', text: '画一只橘猫' },
        { role: 'user', kind: 'form', text: '另一个题材的提示词', summary: { presetId: 'sdxl-lightning' } },
        { role: 'assistant', kind: 'intent', prompt: 'an orange cat' },
      ]),
      [
        { role: 'user', content: '画一只橘猫' },
        { role: 'assistant', content: 'an orange cat' },
      ],
      '表单提交同步记录不进意图上下文',
    )
    assert.deepEqual(
      pure.intentHistory([
        { role: 'user', text: '画一只橘猫' },
        {
          role: 'assistant',
          kind: 'intent',
          prompt: 'an orange cat',
          clarify: { question: '想要什么场景和光线？', options: ['窗边午后阳光', '雪夜霓虹'] },
        },
      ]),
      [
        { role: 'user', content: '画一只橘猫' },
        { role: 'assistant', content: 'an orange cat\n[Clarify] 想要什么场景和光线？' },
      ],
      '带澄清问题的意图卡会把问题保留进多轮历史',
    )
    assert.deepEqual(pure.intentHistory(null), [])
    // 澄清归一：2~4 个去重选项；不足 2 个或没有问题时整条丢弃。
    assert.deepEqual(pure.intentClarify({ question: ' 要横版吗？ ', options: [' 横版 ', '横版', '竖版'] }), { question: '要横版吗？', options: ['横版', '竖版'] }, '问题去空白、选项去重')
    assert.equal(pure.intentClarify({ question: '只有一个选项', options: ['横版'] }), null)
    assert.equal(pure.intentClarify({ question: '', options: ['横版', '竖版'] }), null)
    assert.equal(pure.intentClarify(null), null)
    assert.equal(pure.intentClarify({ question: '最多四个？', options: ['1', '2', '3', '4', '5'] }).options.length, 4)
    // 模型建议归一：预设必须真实存在、不能与当前预设相同、理由必填。
    assert.deepEqual(pure.intentModelHint({ presetId: 'flux2-klein-4b', reason: ' 轻量快速 ' }, 'sdxl-lightning'), { presetId: 'flux2-klein-4b', reason: '轻量快速' })
    assert.equal(pure.intentModelHint({ presetId: 'sdxl-lightning', reason: '同款' }, 'sdxl-lightning'), null)
    assert.equal(pure.intentModelHint({ presetId: 'not-a-model', reason: '未知' }, 'sdxl-lightning'), null)
    assert.equal(pure.intentModelHint({ presetId: 'flux2-klein-4b', reason: '  ' }, 'sdxl-lightning'), null)
    // 比例归一：只认契约比例。
    assert.equal(pure.intentRatio('16:9'), '16:9')
    assert.equal(pure.intentRatio('21:9'), '21:9')
  } finally {
    client.unmount()
  }
})

await check('渲染：中文提示词的英文软提示（不拦截生成）', async () => {
  const mountStudio = async (initialPrompt) => {
    const client = await createTestClient({ now: NOW, responses: studioResponses(readyState, { items: [historyItem] }), testBuild: true })
    const tree = await client.mountRaw(client.components.Studio, { initialPrompt })
    client.unmount()
    return tree
  }
  const tree = await mountStudio('雨夜街景，湿润地面')
  const text = collectText(tree).join(' | ')
  assert.ok(text.includes('中文描述可能出图偏差'), '[hint] 中文提示词应给英文软提示')
  assertStructure('cjk-hint', tree, { required: { 'ofs-prompt-lang-hint': 1 }, forbidden: [] })
  const generateButton = findNodes(tree, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.split(' ').includes('ofs-generate') )[0]
  assert.ok(generateButton, '[hint] 缺少生成按钮')
  assert.notEqual(generateButton.props.disabled, true, '软提示不应拦住生成')
  const english = await mountStudio('rainy night street, wet pavement')
  assertStructure('english-prompt', english, { required: {}, forbidden: ['ofs-prompt-lang-hint'] })
})

await check('渲染：润色大抽屉多选勾选、应用微调、对比弹窗与未配置引导气泡', async () => {
  const client = await createTestClient({ now: NOW, responses: studioResponses(readyState, { items: [] }), testBuild: true })
  const t = client.internals.i18n.fallbackTranslate('zh')
  const toggled = []
  let applied = 0
  let restored = 0
  let openedSettings = null
  let dismissed = 0

  let patchedPrompt = ''
  const tree = await client.mountRaw(client.components.Rail, {
    t,
    ui: {
      advancedOpen: false,
      setAdvancedOpen: () => {},
      negativeOpen: false,
      setNegativeOpen: () => {},
      panelMode: 'form',
      setPanelMode: () => {},
      openSettings: (_draft, tab) => { openedSettings = tab },
    },
    form: {
      form: { prompt: 'cyberpunk cat on wet asphalt', negative: '', presetId: 'sdxl-lightning', width: 1024, height: 1024, steps: 4, cfg: 0, seed: '', count: 1 },
      patchForm: (p) => { if (typeof p?.prompt === 'string') patchedPrompt = p.prompt },
      selectPreset: () => {},
      ratioId: '1:1',
      applyRatio: () => {},
      sizeTiers: [1024],
      selectedTier: 1024,
      applyTier: () => {},
      applyCustomSize: () => {},
      applyCfg: () => {},
      resetSeed: () => {},
      negativeActive: false,
      negativeHint: '',
      refineGroups: [
        {
          dimension: 'camera',
          label: '镜头视角',
          options: [
            { id: 'c1', text: 'low-angle shot', label: '低机位仰拍', selected: true, applied: false },
            { id: 'c2', text: 'close-up', label: '特写镜头', selected: false, applied: true },
          ],
        },
      ],
      refineOriginPrompt: '一只赛博猫',
      refineSelectedIds: ['c1'],
      refineNotice: { kind: 'unconfigured', anchor: 'enhance' },
      dismissRefineNotice: () => { dismissed += 1 },
      enhancing: false,
      mergingRefine: false,
      enhance: () => {},
      translating: false,
      translate: () => {},
      toggleRefineOption: (id) => toggled.push(id),
      clearRefineSelection: () => {},
      applyRefineTweaks: () => { applied += 1 },
      restoreRefineOrigin: () => { restored += 1 },
      useInspiration: () => {},
      englishPromptHint: false,
    },
    actions: { sending: false, generate: () => {} },
  })
  const text = collectText(tree).join(' | ')
  assert.ok(text.includes('镜头视角'), '[refine] 应显示动态维度中文标题')
  assert.ok(text.includes('低机位仰拍'), '[refine] 界面应显示中文 label')
  assert.ok(!text.includes('low-angle shot'), '[refine] 英文 text 只放 title，不直接当按钮文案')
  assert.ok(text.includes('尚未配置创作助手模型'), '[refine] 未配置模型时应显示气泡提醒')

  const goSettingsBtn = findNodes(
    tree,
    (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('ofs-enhance-popover-btn'),
  )[0]
  assert.ok(goSettingsBtn, '[refine] 气泡里缺少前往设置按钮')
  goSettingsBtn.props.onClick()
  assert.equal(openedSettings, 'assistant', '点击前往设置应直达 assistant 标签页')
  assert.equal(dismissed, 1, '跳转前关闭气泡')

  const chip = findNodes(tree, (node) => node.type === 'button' && node.props?.title === 'low-angle shot')[0]
  assert.ok(chip, '[refine] 缺少润色标签按钮')
  chip.props.onClick()
  assert.deepEqual(toggled, ['c1'], '点击胶囊应切换多选 id')

  const applyBtn = findNodes(
    tree,
    (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('ofs-refine-apply'),
  )[0]
  assert.ok(applyBtn, '[refine] 缺少应用微调按钮')
  assert.notEqual(applyBtn.props.disabled, true, '已选 1 项时应用微调按钮应可用')
  applyBtn.props.onClick()
  assert.equal(applied, 1, '点击应用微调应触发 applyRefineTweaks')

  const compareBtn = findNodes(
    tree,
    (node) => node.type === 'button' && collectText(node).join('').includes('对比'),
  )[0]
  assert.ok(compareBtn, '[refine] 有润色原文时应展示对比按钮')
  compareBtn.props.onClick()
  const afterCompare = await client.rerenderRaw()
  const compareText = collectText(afterCompare).join(' | ')
  assert.ok(compareText.includes('提示词对比与编辑'), '[refine] 点击对比应弹出双栏对比框')
  const compareEditable = findNodes(
    afterCompare,
    (node) => node.type === 'textarea' && typeof node.props?.className === 'string' && node.props.className.includes('ofs-prompt-compare-textarea') && !node.props.readOnly,
  )[0]
  assert.ok(compareEditable, '[refine] 对比框右栏应为可编辑 textarea')
  assert.equal(compareEditable.props.value, 'cyberpunk cat on wet asphalt')
  compareEditable.props.onChange({ target: { value: 'edited prompt' } })
  assert.equal(patchedPrompt, 'edited prompt', '对比框右栏编辑应同步回 patchForm')

  const restoreBtn = findNodes(
    afterCompare,
    (node) => node.type === 'button' && collectText(node).join('').includes('还原原文'),
  )[0]
  assert.ok(restoreBtn, '[refine] 应提供还原原文按钮')
  restoreBtn.props.onClick()
  assert.equal(restored, 1, '点击还原原文应触发 restoreRefineOrigin')

  // 同时验证 Studio 整页挂载时，对比弹窗是挂在 .ofs-root 顶层（不在 .ofs-panel 窄栏内）。
  const studioClient = await createTestClient({
    now: NOW,
    responses: studioResponses(readyState, { items: [] }, {
      '/api/enhance': {
        ok: true,
        source: 'model',
        prompt: 'cinematic cat under neon rain',
        groups: [
          { dimension: 'lighting', label: '光影', options: [{ id: 'l1', text: 'rim light', label: '轮廓光' }] },
        ],
      },
    }),
    testBuild: true,
  })
  let studioTree = await studioClient.mountRaw(studioClient.components.Studio, { initialPrompt: '雨夜猫' })
  const refineBtn = findNodes(
    studioTree,
    (node) => node.type === 'button' && collectText(node).join('').includes('润色'),
  )[0]
  assert.ok(refineBtn, '[Studio] 应渲染润色按钮')
  refineBtn.props.onClick()
  await studioClient.settle()
  studioTree = await studioClient.rerenderRaw()

  const studioCompareBtn = findNodes(
    studioTree,
    (node) => node.type === 'button' && collectText(node).join('').includes('对比'),
  )[0]
  assert.ok(studioCompareBtn, '[Studio] 润色后应显示对比按钮')
  studioCompareBtn.props.onClick()
  studioTree = await studioClient.rerenderRaw()

  const panelNode = findNodes(
    studioTree,
    (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-panel '),
  )[0]
  assert.equal(
    findNodes(panelNode, (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-prompt-compare-panel')).length,
    0,
    '[Studio] 双栏对比弹窗绝不能嵌套在左侧 .ofs-panel 内',
  )
  assert.equal(
    findNodes(studioTree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-prompt-compare-panel')).length,
    1,
    '[Studio] 双栏对比弹窗应挂载在 .ofs-root 顶层',
  )
  studioClient.unmount()

  client.unmount()
})

await check('渲染：单轨步骤时间线（思考折叠 / 工具胶囊 / 停止按钮）', async () => {
  let stopped = 0
  const { tree } = await mountChatPanel({
    chat: { streamingAgent: true, stopAgent: () => { stopped += 1 } },
    messages: [
      {
        id: 'agent-1',
        role: 'assistant',
        stage: 'running',
        text: '正在为你规划并生成',
        reasoning: '先查一下配方，再选模型。',
        tools: [
          { id: 'tc-1', name: 'imagen_recipes', status: 'done' },
          { id: 'tc-2', name: 'imagen_generate', status: 'running' },
        ],
      },
    ],
  })
  // 单轨后不再有模式切换控件。
  assert.equal(findNodes(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-chat-mode')).length, 0, '不应再渲染快速填卡 / Agent 模式开关')
  const steps = findNodes(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-chat-steps') && !node.props.className.includes('steps-'))
  assert.equal(steps.length, 1, '思考与工具应合并为一个折叠区')
  assert.equal(steps[0].props.open, true, '流式中应默认展开步骤区')
  const chips = findNodes(
    tree,
    (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-chat-tool-chip'),
  )
  assert.equal(chips.length, 2, '应渲染两条工具执行状态胶囊')
  assert.ok(collectText(chips[0]).join('').includes('查阅模型配方'), '工具名应展示创作者易懂的中文动作标签')
  assert.equal(chips[0].props['data-tool-name'], 'imagen_recipes')
  assert.ok(collectText(chips[1]).join('').includes('提交生图任务'))
  assert.equal(chips[1].props['data-tool-name'], 'imagen_generate')
  assert.ok(collectText(tree).join(' | ').includes('先查一下配方'), '思考过程应可在折叠区里读到')
  assert.ok(collectText(tree).join(' | ').includes('正在思考与调用工具'), '流式中摘要应是进行时文案')

  const stopBtn = findNodes(
    tree,
    (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('ofs-chat-stop'),
  )[0]
  assert.ok(stopBtn, 'streaming 期间应渲染停止按钮')
  stopBtn.props.onClick()
  assert.equal(stopped, 1, '点击停止按钮应触发 stopAgent')

  // 完成后：步骤区收起，摘要变成「已完成 N 个步骤」。
  const finished = await mountChatPanel({
    messages: [{
      id: 'agent-2',
      role: 'assistant',
      stage: 'done',
      text: '已经画好了。',
      tools: [
        { id: 'tc-1', name: 'imagen_recipes', status: 'done' },
        { id: 'tc-2', name: 'imagen_generate', status: 'done' },
      ],
    }],
  })
  const doneSteps = findNodes(finished.tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('ofs-chat-steps') && !node.props.className.includes('steps-'))[0]
  assert.equal(doneSteps.props.open, false, '完成后应折叠步骤区')
  assert.ok(collectText(finished.tree).join(' | ').includes('已完成 2 个步骤'))
})
// ── M2.7：助手显式参考图、跨后端提案卡与聚焦退出 ─────────────────

await check('渲染：助手输入区外露共用参考图条（本地选图 / 从作品 / 移除）', async () => {
  const reference = {
    path: 'outputs/2026/11/22/reference.png',
    url: '/api/file?path=reference',
    width: 512,
    height: 512,
    name: 'reference.png',
  }
  const work = {
    image: { path: 'outputs/2026/11/22/work.png', url: '/api/file?path=work', width: 1024, height: 1024 },
    item: { prompt: '一只橘猫' },
  }
  const mounted = await mountChatPanel({ references: [reference], gallery: [work] })
  try {
    const { tree, calls } = mounted
    assert.equal(findClass(tree, 'ofs-chat-refs').length, 1, '输入区上方应有参考图条')
    assert.ok(collectText(tree).join(' | ').includes('作为参考生新图'), '参考图应带轻角色标注，和舞台图区分')
    assert.equal(findClass(tree, 'ofs-chat-ref').length, 1, '已挂参考图应显示缩略图')
    assert.ok(findClass(tree, 'ofs-chat-refs-count').length > 0, '应显示槽位计数')
    findClass(tree, 'ofs-chat-ref-remove')[0].props.onClick()
    assert.deepEqual(calls.removedRefs, [reference.path], '点 × 应把路径交回 removeReference')

    // 本地选图：隐藏 input 走 uploadReferenceFiles。
    const fileInput = findNodes(tree, (node) => node.type === 'input' && node.props?.type === 'file')[0]
    assert.ok(fileInput, '参考图条应有隐藏文件输入')
    assert.equal(fileInput.props.accept, 'image/png,image/jpeg,image/webp')
    const file = { name: 'cat.png', type: 'image/png', size: 1024 }
    fileInput.props.onChange({ target: { files: [file] } })
    assert.equal(calls.uploadedRefs.length, 1, '本地选图应交给组合层导入落盘')

    // 从作品选择：底栏按钮展开抽屉列出已加载作品，点一张即入槽。
    const pickButton = findClass(tree, 'ofs-chat-ref-entry')
      .find((node) => node.props['aria-label'] === '从作品选择')
    assert.ok(pickButton, '缺少「从作品选择」入口')
    pickButton.props.onClick()
    const opened = await mounted.client.rerenderRaw()
    const workButton = findClass(opened, 'ofs-chat-refs-work')[0]
    assert.ok(workButton, '抽屉应列出画廊作品')
    workButton.props.onClick()
    assert.equal(calls.addedRefs.length, 1, '点作品应交给 addReference')
    assert.equal(calls.addedRefs[0].image.path, work.image.path)

    // 拖放：外部文件与站内作品都收进同一个参考图槽。
    const dock = findClass(tree, 'ofs-chat-dock')[0]
    assert.ok(dock, '缺少对话坞')
    const noop = () => {}
    dock.props.onDrop({
      preventDefault: noop,
      stopPropagation: noop,
      dataTransfer: { types: ['Files'], files: [file] },
    })
    assert.equal(calls.uploadedRefs.length, 2, '拖入图片文件应走同一导入链路')
    dock.props.onDrop({
      preventDefault: noop,
      stopPropagation: noop,
      dataTransfer: { types: ['application/x-aigc-work'], getData: () => work.image.path },
    })
    assert.equal(calls.addedRefs.length, 2, '拖入站内作品应引用原路径')
    assert.equal(calls.addedRefs[1], work.image.path)
  } finally {
    mounted.client.unmount()
  }
})

await check('渲染：参考图条空态入口与不支持参考时的切换引导', async () => {
  const videoWork = {
    image: { path: 'outputs/2026/11/22/clip.mp4', url: '/api/file?path=clip', mediaType: 'video', width: 1280, height: 720 },
    item: { prompt: '一段视频' },
  }
  const empty = await mountChatPanel({ gallery: [videoWork] })
  try {
    // 一体化输入坞：未挂图时顶部参考图托盘折叠为 0 高度，底栏保留两个入口按钮。
    assert.equal(findClass(empty.tree, 'ofs-chat-refs').length, 0, '空态顶部不常驻参考图大盒，把空间还给对话流')
    const entries = findClass(empty.tree, 'ofs-chat-ref-entry')
    assert.equal(entries.length, 2, '底栏应保留本地选图与从作品选择两个入口')
    assert.ok(entries.some((node) => node.props['aria-label'] === '本地选图'))
    const pickButton = entries.find((node) => node.props['aria-label'] === '从作品选择')
    assert.ok(pickButton, '底栏应有从作品选择按钮')
    // 从作品选择应过滤掉视频作品。
    pickButton.props.onClick()
    const opened = await empty.client.rerenderRaw()
    assert.equal(findClass(opened, 'ofs-chat-refs-work').length, 0, '视频作品不应出现在参考图选择器里')
    assert.equal(findClass(opened, 'ofs-chat-refs-picker-close').length, 1, '选择器应有显式收起按钮')
  } finally {
    empty.client.unmount()
  }
  const unsupported = await mountChatPanel({
    references: [{ path: 'outputs/2026/11/22/reference.png', url: '/api/file?path=reference' }],
    referenceSupported: false,
    referenceSwitchLabel: 'FLUX.2 Klein 4B',
  })
  try {
    const text = collectText(unsupported.tree).join(' | ')
    assert.ok(text.includes('当前模型不支持原生参考图'), '不支持时应说明原因')
    const switchButton = findClass(unsupported.tree, 'ofs-chat-refs-switch')[0]
    assert.ok(switchButton, '应给「切换到支持参考的模型」动作')
    assert.ok(collectText(switchButton).join('').includes('FLUX.2 Klein 4B'))
    switchButton.props.onClick()
    assert.deepEqual(unsupported.calls.switchedPresets, [true], '点击应交给 switchToReferencePreset')
  } finally {
    unsupported.client.unmount()
  }
})

await check('渲染：提案卡按钮按实时 provider 切换文案与跨后端提示', async () => {
  const message = {
    id: 7,
    role: 'assistant',
    kind: 'intent',
    proposal: true,
    prompt: 'a quiet cabin in the snow',
    summary: '雪地里的安静木屋',
    ratioId: '',
    negative: '',
    count: 1,
    seed: null,
    lockSeed: false,
    clarify: null,
    presetId: 'qwen-image-2.1',
    notes: '',
    source: 'agent',
  }
  const cross = await mountChatPanel({
    messages: [message],
    compute: { provider: 'kaggle', presets: publicPresets() },
  })
  try {
    const text = collectText(cross.tree).join(' | ')
    assert.ok(text.includes('切换到 Colab 并按此生成'), '跨后端时主按钮应写明切换目标')
    assert.ok(text.includes('关闭当前云端实例（如有）并重新冷启动'), '应说明切换代价')
    const goButton = findClass(cross.tree, 'ofs-intent-go')[0]
    goButton.props.onClick()
    assert.equal(cross.calls.generated.length, 1, '点击仍应把卡片交给 generateIntent（由 hook 执行切换）')
  } finally {
    cross.client.unmount()
  }

  // 已经在 Colab：同一张卡片的按钮变回「按此生成」，跨后端提示消失。
  const same = await mountChatPanel({
    messages: [message],
    compute: { provider: 'colab', presets: publicPresets() },
  })
  try {
    const text = collectText(same.tree).join(' | ')
    assert.ok(text.includes('按此生成'), '同后端应显示普通生成按钮')
    assert.ok(!text.includes('切换到 Colab'), '不需要切换时不应出现切换文案')
    assert.ok(!text.includes('冷启动'), '不需要切换时不应出现冷启动提示')
  } finally {
    same.client.unmount()
  }

  // 当前有热机实例：提示会先关闭它，而不只是笼统的冷启动说明。
  const hot = await mountChatPanel({
    messages: [message],
    compute: {
      provider: 'kaggle',
      presets: publicPresets(),
      session: { state: 'ready', provider: 'kaggle', device: 'T4' },
    },
  })
  try {
    const text = collectText(hot.tree).join(' | ')
    assert.ok(text.includes('当前 Kaggle 实例仍在运行'), '热机时应明确提示会先关闭当前实例')
    assert.ok(text.includes('冷启动 Colab'), '热机提示应说明目标后端')
  } finally {
    hot.client.unmount()
  }
})

await check('渲染：商业 API 提案卡用按量计费/无冷启动提示，不说关闭实例', async () => {
  const cloudId = 'cloud:siliconflow:black-forest-labs/FLUX.1-dev'
  const cloudPreset = presetById(cloudId)
  const presets = [...publicPresets(), cloudPreset]
  const message = {
    id: 9,
    role: 'assistant',
    kind: 'intent',
    proposal: true,
    prompt: 'a muscular Chinese man in an industrial gym, afternoon side light',
    summary: '工业健身房里的写实健身男性',
    ratioId: '',
    negative: '',
    count: 1,
    seed: null,
    lockSeed: false,
    clarify: null,
    presetId: cloudId,
    notes: '',
    source: 'agent',
  }

  // 本机 GPU 正在运行：商业 API 出图不影响它，提示里不能出现「关闭 / 冷启动」。
  const hot = await mountChatPanel({
    messages: [message],
    compute: {
      provider: 'local-gpu',
      presets,
      session: { state: 'ready', provider: 'local-gpu', device: 'Vulkan' },
    },
  })
  try {
    const text = collectText(hot.tree).join(' | ')
    assert.ok(text.includes('FLUX.1 dev'), '云端模型名胶囊应能解析（宿主预设列表含 cloud:*）')
    assert.ok(text.includes('切换到 商业 API 并按此生成'), '按钮应指向实时目标来源')
    assert.ok(text.includes('按量计费'), '应说明商业 API 按张计费')
    assert.ok(text.includes('无需冷启动'), '应说明商业 API 不需要冷启动')
    assert.ok(!text.includes('冷启动 商业'), '不得沿用 GPU 后端的冷启动文案')
    assert.ok(!text.includes('关闭当前云端实例'), '商业 API 不占用 GPU 会话，不能说要关闭它')
    findClass(hot.tree, 'ofs-intent-go')[0].props.onClick()
    assert.equal(hot.calls.generated.length, 1, '点击应交给 generateIntent（由 hook 切换来源并提交）')
  } finally {
    hot.client.unmount()
  }

  // 没有运行中的 GPU 实例：提示同样只讲计费与即时出图。
  const idle = await mountChatPanel({
    messages: [message],
    compute: { provider: 'local-gpu', presets },
  })
  try {
    const text = collectText(idle.tree).join(' | ')
    assert.ok(text.includes('按张计费'), '无实例时也应说明按张计费')
    assert.ok(text.includes('不会关闭或打断当前 GPU 实例'), '应明确不打断 GPU 实例')
    assert.ok(!text.includes('重新冷启动'), '商业 API 不存在冷启动代价')
  } finally {
    idle.client.unmount()
  }
})

await check('渲染：跨后端带入参数面板不覆盖 toast；已删图安全占位', async () => {
  const message = {
    id: 8,
    role: 'assistant',
    kind: 'intent',
    proposal: true,
    prompt: 'a lighthouse at dusk',
    summary: '',
    ratioId: '',
    negative: '',
    count: 1,
    seed: null,
    lockSeed: false,
    clarify: null,
    presetId: 'qwen-image-2.1',
    notes: '',
  }
  const mounted = await mountChatPanel({
    messages: [message],
    compute: { provider: 'kaggle', presets: publicPresets() },
    chat: { handoffIntent: () => 'cross' },
  })
  try {
    findClass(mounted.tree, 'ofs-intent-handoff')[0].props.onClick()
    assert.deepEqual(mounted.calls.modes, ['form'], '跨后端兜底仍应切回参数面板')
    assert.deepEqual(mounted.calls.toasts, [], '提示由组合层给出，ChatPanel 不应再覆盖成 handoffDone')
  } finally {
    mounted.client.unmount()
  }

  // 已删除图片：加载失败后显示占位，点击只提示，不再切舞台 / 进聚焦。
  const missing = await mountChatPanel({
    messages: [{
      id: 9,
      role: 'assistant',
      kind: 'job',
      jobId: 'job-x',
      stage: 'done',
      text: '',
      images: [{ path: 'outputs/gone/01.png', url: '/api/file?path=gone' }],
    }],
  })
  try {
    const img = findNodes(missing.tree, (node) => node.type === 'img')[0]
    assert.ok(img, '结果网格应有图片')
    img.props.onError()
    const broken = await missing.client.rerenderRaw()
    assert.equal(findClass(broken, 'ofs-chat-img-missing').length, 1, '裂图应降级为安全占位')
    const gridButton = findClass(broken, 'ofs-msg-grid-item')[0]
    gridButton.props.onClick()
    assert.deepEqual(missing.calls.opens, [], '已删图不应切到空路径')
    assert.deepEqual(missing.calls.focused, [], '已删图不应进入单图聚焦')
    assert.ok(missing.calls.toasts.some((text) => text.includes('已不在当前工作区')), '应提示图片已被删除')
  } finally {
    missing.client.unmount()
  }
})

await check('渲染：聚焦视图「继续涂抹」打开工具后退出聚焦', async () => {
  const focus = {
    path: 'outputs/2026/11/22/focus.png',
    url: '/api/file?path=focus',
    width: 1024,
    height: 1024,
    count: 1,
    seed: 7,
  }
  const mounted = await mountChatPanel({
    focus,
    gallery: [{ image: { path: focus.path, url: focus.url, width: 1024, height: 1024 }, item: { prompt: 'cat' } }],
  })
  try {
    const action = findClass(mounted.tree, 'ofs-chat-focus-action')
      .find((node) => collectText(node).join('').includes('继续涂抹'))
    assert.ok(action, '聚焦视图应有继续涂抹')
    action.props.onClick()
    assert.equal(mounted.calls.imageTools.length, 1, '应以聚焦图为底图打开涂抹工具')
    assert.equal(mounted.calls.imageTools[0].opts?.keepPanel, true, '从助手进入时应保留助手 Tab，进度卡才可见')
    assert.equal(mounted.calls.focusClears.length, 1, '工具打开后应退出聚焦，让线程里的进度卡可见')
  } finally {
    mounted.client.unmount()
  }
})

await check('M3.5 Phase C：探索方案卡渲染硬预算与「开始探索」授权', async () => {
  const message = {
    id: 91,
    role: 'assistant',
    kind: 'intent',
    stage: 'done',
    proposal: false,
    explore: {
      strategy: '第 1 轮测 4 种构图方向，挑最优 1 张后做 4 张细节变体',
      maxRounds: 2,
      maxImages: 8,
      estCost: '约 ¥0.3',
      presetId: 'sdxl-lightning',
      basePrompt: 'a cat on neon rooftop',
      notes: '建议先看构图再定光影',
      produced: 3,
    },
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    assertStructure('explore-card', mounted.tree, {
      required: { 'ofs-intent-explore': 1, 'ofs-explore-strategy': 1, 'ofs-explore-progress': 1, 'ofs-explore-go': 1 },
      forbidden: [],
    })
    const text = collectText(mounted.tree).join(' | ')
    assert.ok(text.includes('最多 2 轮'), '应展示轮数上限')
    assert.ok(text.includes('最多 8 张'), '应展示总张数硬预算')
    assert.ok(text.includes('约 ¥0.3'), '应展示预估费用')
    assert.ok(text.includes('已生成 3/8 张'), '应展示探索进度')
    assert.ok(text.includes('建议先看构图再定光影'), '应展示补充说明')
    // 授权按钮：把消息 id 交给 hook 的 startExplore（由 hook 下发硬预算并发起新一轮）。
    findClass(mounted.tree, 'ofs-explore-go')[0].props.onClick()
    assert.deepEqual(mounted.calls.startExplores, [91])
  } finally {
    mounted.client.unmount()
  }
})

await check('M3.5 Phase C：探索卡耗尽预算后按钮禁用并提示已结束', async () => {
  const message = {
    id: 92,
    role: 'assistant',
    kind: 'intent',
    stage: 'done',
    proposal: false,
    explore: {
      strategy: '两轮探索', maxRounds: 2, maxImages: 4, estCost: '', basePrompt: '', notes: '',
      produced: 4, exhausted: true,
    },
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    const go = findClass(mounted.tree, 'ofs-explore-go')[0]
    assert.equal(go.props.disabled, true, '预算耗尽后不得再点开始探索')
    assert.ok(collectText(go).join('').includes('探索已结束'))
  } finally {
    mounted.client.unmount()
  }
})

await check('M3.5 Phase C：多图结果可切换「并排对比」与变体回流', async () => {
  const images = [1, 2, 3].map((n) => ({
    path: `outputs/2026/11/23/batch/0${n}.png`,
    url: `/api/file?path=batch-0${n}`,
    width: 1024,
    height: 1024,
  }))
  const message = { id: 93, role: 'assistant', kind: 'agent', stage: 'done', text: '三张候选', images }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    assertStructure('multi-grid', mounted.tree, {
      required: { 'ofs-msg-grid': 1, 'ofs-msg-grid-item': 3, 'ofs-msg-grid-compare': 1 },
      forbidden: [],
    })
    assert.ok(!findClass(mounted.tree, 'ofs-msg-grid')[0].props.className.includes('is-compare'), '默认是 2 列网格')
    // 切换成并排对比（横向单行）。
    const toggle = findClass(mounted.tree, 'ofs-msg-grid-compare')[0]
    toggle.props.onClick()
    const compared = await mounted.client.rerenderRaw()
    assert.ok(findClass(compared, 'ofs-msg-grid')[0].props.className.includes('is-compare'), '切换后进入并排对比模式')
    assert.ok(collectText(compared).join('').includes('回到网格'))
  } finally {
    mounted.client.unmount()
  }
})

await check('M3.5 Phase C：聚焦视图「选这张继续做变体」带路径回流', async () => {
  const focus = {
    path: 'outputs/2026/11/23/batch/01.png',
    url: '/api/file?path=batch-01',
    width: 1024,
    height: 1024,
    count: 3,
    seed: 7,
  }
  const mounted = await mountChatPanel({
    focus,
    gallery: [{ image: { path: focus.path, url: focus.url, width: 1024, height: 1024 }, item: { prompt: 'cat' } }],
  })
  try {
    const action = findClass(mounted.tree, 'ofs-chat-focus-action')
      .find((node) => collectText(node).join('').includes('选这张继续做变体'))
    assert.ok(action, '聚焦视图应有变体回流入口')
    action.props.onClick()
    assert.equal(mounted.calls.interpreted.length, 1, '应发起新一轮对话')
    assert.ok(mounted.calls.interpreted[0].includes(focus.path), '回流指令应带上选中图路径')
    assert.equal(mounted.calls.focusClears.length, 1, '发起后应退出聚焦视图')
  } finally {
    mounted.client.unmount()
  }
})

await check('M3.5 Phase C：运行中/已完成探索助手气泡渲染 exploreProgress 进度条与结束标记', async () => {
  const message = {
    id: 94,
    role: 'assistant',
    kind: 'agent',
    stage: 'done',
    text: '两轮对比完毕',
    exploreProgress: { produced: 8, maxImages: 8, maxRounds: 2, exhausted: true },
    images: [],
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    assertStructure('explore-progress-bubble', mounted.tree, {
      required: { 'ofs-explore-progress': 1, 'ofs-explore-progress-label': 1 },
      forbidden: [],
    })
    const label = collectText(findClass(mounted.tree, 'ofs-explore-progress-label')[0]).join('')
    assert.ok(label.includes('已生成 8/8 张'), '应展示实时张数进度')
    assert.ok(label.includes('探索已结束'), '耗尽后应提示探索已结束')
  } finally {
    mounted.client.unmount()
  }
})

await check('助手 UI 2.0：Markdown 排版渲染（粗体 / 列表 / 行内代码 / 代码块）', async () => {
  const mdText = [
    '### 光影建议',
    '推荐 **黄昏逆光** 并搭配 `cinematic rim light`：',
    '- 增加空气透视',
    '- 压暗前景轮廓',
    '```prompt',
    'golden hour backlight, warm rim light',
    '```',
  ].join('\n')
  const mounted = await mountChatPanel({
    messages: [{ id: 101, role: 'assistant', kind: 'agent', stage: 'done', text: mdText }],
  })
  try {
    const { tree } = mounted
    assert.equal(findClass(tree, 'ofs-md').length, 1, '助手回复应走 Markdown 排版容器')
    assert.equal(findNodes(tree, (node) => node.type === 'strong').length, 1, '应解析粗体而不吐 ** 符号')
    assert.equal(findClass(tree, 'ofs-md-inline-code').length, 1, '应解析行内代码短语')
    assert.equal(findClass(tree, 'ofs-md-list').length, 1, '应解析无序列表')
    assert.equal(findClass(tree, 'ofs-md-code').length, 1, '应解析代码块并提供复制')
    assert.ok(!collectText(tree).join(' ').includes('**'), '不应将 ** 原始符号直接裸露给用户')
  } finally {
    mounted.client.unmount()
  }
})

await check('助手 UI 2.0：确认卡已提交态收敛与按需重新微调', async () => {
  const message = {
    id: 102,
    role: 'assistant',
    kind: 'intent',
    proposal: true,
    submitted: true,
    prompt: 'minimalist monochrome architecture, sharp shadows',
    summary: '极简黑白建筑摄影，锐利阴影',
    ratioId: '3:4',
    count: 2,
    presetId: 'flux2-klein-4b',
  }
  const mounted = await mountChatPanel({ messages: [message] })
  try {
    let { tree } = mounted
    assert.equal(findClass(tree, 'ofs-intent-submitted-badge').length, 1, '已提交提案卡应展示「已提交」徽标')
    assert.equal(findClass(tree, 'ofs-intent-prompt').length, 0, '已提交态默认收起编辑文本框')
    assert.equal(findClass(tree, 'ofs-intent-prompt-preview').length, 1, '已提交态应展示只读提示词预览')
    const goBtn = findClass(tree, 'ofs-intent-go')[0]
    assert.ok(goBtn.props.className.includes('is-quiet'), '已提交态按钮应降级为次级样式')
    assert.equal(collectText(goBtn).join(''), '再次生成')
    // 点「微调」重新展开编辑区。
    findClass(tree, 'ofs-intent-expand-btn')[0].props.onClick()
    tree = await mounted.client.rerenderRaw()
    assert.equal(findClass(tree, 'ofs-intent-prompt').length, 1, '点击微调后应展开提示词编辑框')
  } finally {
    mounted.client.unmount()
  }
})

await check('助手 UI 2.0：错误气泡语义化与一键重试上一条用户消息', async () => {
  const mounted = await mountChatPanel({
    messages: [
      { id: 1, role: 'user', text: '画一座雪山下的木屋' },
      { id: 2, role: 'assistant', kind: 'error', stage: 'failed', text: '请求超时' },
    ],
  })
  try {
    const { tree, calls } = mounted
    assert.equal(findClass(tree, 'ofs-msg-error-head').length, 1, '错误气泡应带错误标题头')
    const retryBtn = findClass(tree, 'ofs-chat-retry')[0]
    assert.ok(retryBtn, '错误气泡应提供一键重试按钮')
    retryBtn.props.onClick()
    assert.deepEqual(calls.interpreted, ['画一座雪山下的木屋'], '点击重试应重发上一条自然语言用户消息')
  } finally {
    mounted.client.unmount()
  }
})

await check('助手 UI 2.0：空态场景卡填草稿与剪贴板粘贴图片', async () => {
  const mounted = await mountChatPanel({ messages: [] })
  try {
    let { tree } = mounted
    assert.equal(findClass(tree, 'ofs-chat-starter').length, 3, '空态应展示 3 张场景快捷启动卡')
    assert.equal(findClass(tree, 'ofs-chat-stage-pill').length, 0, '底栏不再展示多余的当前画面胶囊')
    findClass(tree, 'ofs-chat-starter')[0].props.onClick()
    tree = await mounted.client.rerenderRaw()
    const composer = findNodes(tree, (node) => node.type === 'textarea')[0]
    assert.ok(composer.props.value.length > 0, '点场景启动卡应将引导词填入输入框')
    // 剪贴板粘贴图片应直接走 uploadReferenceFiles。
    let prevented = false
    const pastedFile = { name: 'paste.png', type: 'image/png', size: 2048 }
    composer.props.onPaste({
      preventDefault: () => { prevented = true },
      clipboardData: { files: [pastedFile] },
    })
    assert.equal(prevented, true, '粘贴图片应拦截默认文本粘贴')
    assert.equal(mounted.calls.uploadedRefs.length, 1, '粘贴图片应导入参考图槽')
  } finally {
    mounted.client.unmount()
  }
})

await check('清空对话可撤销，恢复完整线程与输入并串行写盘', async () => {
  const writes = []
  const client = await createTestClient({ now: NOW, testBuild: true, responses: {
    '/api/chat': request => { writes.push(request.body.messages); return { ok: true, messages: request.body.messages } },
  } })
  const latest = {}
  function Harness() {
    latest.chat = client.hooks.useChatThread({
      t: client.internals.i18n.fallbackTranslate('zh'), isEn: false,
      alive: async promise => promise, state: { workspace: { current: 'workspace-a' } },
      form: { form: {}, negativeActive: false }, generate: async () => false,
    })
    return client.react.createElement('div')
  }
  try {
    await client.mountRaw(Harness, {})
    latest.chat.pushMessages([{ role: 'user', text: '需要保留的方案' }, { role: 'assistant', kind: 'job', jobId: 'j-1', stage: 'pending' }])
    latest.chat.setDraft('尚未发送的细节')
    await client.rerenderRaw()
    latest.chat.newChat()
    await client.rerenderRaw()
    assert.equal(latest.chat.messages.length, 0)
    assert.equal(latest.chat.draft, '')
    assert.equal(latest.chat.canUndoClear, true)
    assert.equal(latest.chat.undoClear(), true)
    await client.settle()
    await client.rerenderRaw()
    assert.equal(latest.chat.messages.length, 2, '撤销保留任务气泡及其关联')
    assert.equal(latest.chat.draft, '尚未发送的细节')
    assert.equal(latest.chat.canUndoClear, false)
    const posts = client.requests.filter(request => request.path === '/api/chat' && request.method === 'POST')
    assert.deepEqual(posts.map(request => request.body.messages.length), [0, 1], '清空先写、恢复后写，持久化按现有规则过滤任务气泡')
    latest.chat.rebaseWorkspace({ current: 'workspace-b' })
    await client.rerenderRaw()
    assert.equal(latest.chat.draft, '')
    latest.chat.rebaseWorkspace({ current: 'workspace-a' })
    await client.rerenderRaw()
    assert.equal(latest.chat.draft, '尚未发送的细节', '输入按工作区隔离保留')
  } finally { client.unmount() }
})

await check('方案选项：中英说明、推荐标记与一键回传，完成后只保留选择记录', async () => {
  const message = {
    id: 501, role: 'assistant', kind: 'decision', stage: 'done', text: '',
    images: [{ path: 'outputs/cabin.png', url: '/api/file?path=cabin.png' }],
    decision: {
      question: '下一步想怎么调整？',
      options: [
        { label: '柔和光线', description: '保留构图，降低明暗反差。', value: 'soft light', recommended: true },
        { label: '更换构图', description: '重新探索主体的位置。', value: 'new composition' },
      ],
    },
  }
  for (const locale of ['zh', 'en']) {
    const { client, tree, calls } = await mountChatPanel({ locale, messages: [message] })
    try {
      const options = findClass(tree, 'ofs-decision-option')
      assert.equal(options.length, 2)
      assert.equal(findClass(tree, 'ofs-msg-grid').length, 1, '结果图与下一步选项必须同时可见')
      assert.equal(options[0].props.disabled, false)
      assert.ok(collectText(options[0]).join('').includes('保留构图'))
      assert.equal(collectText(findClass(tree, 'ofs-decision-recommended')[0]).join(''), locale === 'zh' ? '推荐' : 'Recommended')
      options[0].props.onClick()
      assert.deepEqual(calls.decisions, [{ id: 501, option: 'soft light' }])
      findClass(tree, 'ofs-msg-grid-item')[0].props.onClick()
      assert.deepEqual(calls.opens, ['outputs/cabin.png'], '决策卡内图片仍可打开')
    } finally { client.unmount() }
  }
  for (const state of [{ selected: 'soft light' }, { dismissed: true }]) {
    const { client, tree } = await mountChatPanel({ messages: [{ ...message, decision: { ...message.decision, ...state } }] })
    try {
      assert.equal(findClass(tree, 'ofs-decision-option').length, 0, '历史卡不允许重复作答')
      assert.equal(findClass(tree, 'ofs-decision-receipt').length, 1)
      assert.equal(findClass(tree, 'ofs-msg-grid').length, 1, '选择后仍保留结果图')
    } finally { client.unmount() }
  }
  const { client, tree } = await mountChatPanel({ messages: [message], interpreting: true })
  try { assert.ok(findClass(tree, 'ofs-decision-option').every(option => option.props.disabled)) }
  finally { client.unmount() }
})

summary()
