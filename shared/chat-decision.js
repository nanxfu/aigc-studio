/** Shared contract for the assistant's clickable proposals, including restored history. */
export const DECISION_LIMITS = Object.freeze({ options: 4, question: 180, label: 60, description: 180, value: 800 })

const textOf = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''

export function chatDecisionOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const question = textOf(raw.question, DECISION_LIMITS.question)
  const options = []
  for (const item of Array.isArray(raw.options) ? raw.options : []) {
    const label = textOf(item?.label, DECISION_LIMITS.label)
    const value = textOf(item?.value, DECISION_LIMITS.value) || label
    if (!label || options.some(option => option.value === value || option.label === label)) continue
    options.push({
      label,
      value,
      description: textOf(item.description, DECISION_LIMITS.description),
      recommended: item.recommended === true && !options.some(option => option.recommended),
    })
    if (options.length === DECISION_LIMITS.options) break
  }
  return question && options.length >= 2 ? { question, options } : null
}
