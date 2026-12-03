/**
 * 判断值是否为普通对象：排除 null、数组、Date/Map/Set 及类实例。
 *
 * 允许 `Object.create(null)`，便于接收无原型字典（JSON 解析与部分 Node API）。
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
