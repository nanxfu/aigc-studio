/** Recognize explicit model commands in user history; never infer a preference from assistant text. */
export function requestedModelOf(messages, presets) {
  for (const message of [...(messages || [])].reverse()) {
    if (message?.role !== 'user') continue
    const text = typeof message.content === 'string' ? message.content : ''
    if (/(?:模型(?:由你|你来|随你)选|不指定模型|重新选模型|choose (?:the |a )?model|any model)/i.test(text)) return ''
    const matches = []
    for (const preset of presets || []) {
      const names = [...new Set([preset.id, preset.label, preset.short].filter(Boolean))].sort((a, b) => b.length - a.length)
      for (const name of names) {
        if (text.trim().toLowerCase() === name.toLowerCase()) return preset.id
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = new RegExp(`(?:使用|改用|换成|换用|切换到|选择|选用|用|\\buse\\s+|\\bswitch\\s+to\\s+)(?:本机|本地|已下载的|模型|这个|这款|\\s|[「“"']){0,8}${escaped}(?![a-z0-9])`, 'gi')
        for (const match of text.matchAll(pattern)) {
          const before = text.slice(Math.max(0, match.index - 12), match.index)
          if (/(?:不|别|不要|不用|而非|not|don't)\s*$/i.test(before)) continue
          matches.push({ id: preset.id, index: match.index })
        }
      }
    }
    if (matches.length) return matches.sort((a, b) => b.index - a.index)[0].id
  }
  return ''
}
