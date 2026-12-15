/** Normalize a chat message for persistence, retaining completed local image jobs. */
export function storedChatMessage(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  if (item.role !== 'user' && item.role !== 'assistant') return null

  if (item.kind === 'job') {
    if (item.stage !== 'done' || !Array.isArray(item.images)) return null
    const images = item.images
      .filter((image) => image && typeof image === 'object' && typeof image.path === 'string' && image.path.trim())
      .slice(0, 4)
      .map((image) => ({
        path: image.path.trim(),
        ...(typeof image.url === 'string' && image.url.trim() ? { url: image.url.trim() } : {}),
        ...(image.mediaType === 'video' ? { mediaType: 'video' } : {}),
        ...(Number.isFinite(Number(image.width)) && Number(image.width) > 0 ? { width: Math.round(Number(image.width)) } : {}),
        ...(Number.isFinite(Number(image.height)) && Number(image.height) > 0 ? { height: Math.round(Number(image.height)) } : {}),
        ...(image.seed !== null && image.seed !== undefined && Number.isFinite(Number(image.seed)) ? { seed: Number(image.seed) } : {}),
        ...(image.seconds !== null && image.seconds !== undefined && Number.isFinite(Number(image.seconds)) ? { seconds: Number(image.seconds) } : {}),
        ...(image.duration !== null && image.duration !== undefined && Number.isFinite(Number(image.duration)) ? { duration: Number(image.duration) } : {}),
        ...(typeof image.presetId === 'string' && image.presetId.trim() ? { presetId: image.presetId.trim() } : {}),
      }))
    if (images.length === 0) return null
    return {
      id: item.id,
      role: 'assistant',
      kind: 'job',
      jobId: typeof item.jobId === 'string' ? item.jobId : '',
      stage: 'done',
      text: typeof item.text === 'string' ? item.text : '',
      ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}),
      ...(typeof item.presetId === 'string' ? { presetId: item.presetId } : {}),
      images,
      image: typeof item.image === 'string' ? item.image : images[0].url,
      imagePath: typeof item.imagePath === 'string' ? item.imagePath : images[0].path,
      ...(typeof item.meta === 'string' ? { meta: item.meta } : {}),
    }
  }

  const next = { ...item }
  if (Array.isArray(next.tools)) next.tools = next.tools.map(tool => {
    if (tool.status !== 'running') return tool
    const shown = (tool.name === 'ui_propose_generation' && item.proposal)
      || (tool.name === 'ui_ask_clarify' && item.clarify)
      || (tool.name === 'ui_offer_choices' && item.decision)
      || (tool.name === 'ui_propose_explore' && item.explore)
      || (tool.name === 'ui_propose_pipeline' && item.pipeline)
    return { ...tool, status: shown ? 'done' : 'interrupted' }
  })
  if (next.stage === 'running' || next.stage === 'pending') next.stage = 'done'
  return next
}
