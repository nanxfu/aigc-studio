/** Version-requirement normalization shared by runtime plans and Worker code.
 *
 * Runtime plans describe a fixed container image with exact versions, while
 * dynamic hosts (Colab/Kaggle/local) may legitimately run a newer compatible
 * build.  Keep one matcher for both shapes:
 *   - `version`: exact normalized version (local build metadata is ignored);
 *   - `minVersion`: inclusive lower bound.
 *
 * The Python mirror is `worker/version_requirements.py`; keep both in sync.
 */

/** PEP-440-ish: an optional `v` prefix, a numeric release, then an optional
 * pre-release / local-build suffix.  `+` (local build metadata, i.e. the CUDA
 * tag in `2.6.0+cu124`) and `!` (epoch) must be accepted here — otherwise every
 * Kaggle/Colab torch version fails normalization and an exact pin can never be
 * satisfied, which silently turns "already installed" into a 3 GB reinstall on
 * every cold start.
 */
const VERSION_RE = /^\d+(?:\.\d+)*(?:[A-Za-z0-9.+!_-]*)?$/

/** Extract the numeric release portion of a PEP-440-ish version string.
 * Build metadata (`+cu124`), pre-release suffixes and a leading `v` are kept
 * separate from the numeric comparison so 2.6.0+cu124 still equals 2.6.0.
 */
export function normalizeVersion(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/^v/i, '')
  if (!text || !VERSION_RE.test(text)) return null
  const match = text.match(/^(\d+(?:\.\d+)*)/)
  if (!match) return null
  const release = match[1].split('.').map((part) => Number(part))
  const rest = text.slice(match[1].length)
  return { release, text, rest }
}

/** Compare normalized versions: negative / zero / positive. */
export function compareVersions(left, right) {
  const a = normalizeVersion(left)
  const b = normalizeVersion(right)
  if (!a || !b) return null
  const length = Math.max(a.release.length, b.release.length)
  for (let index = 0; index < length; index += 1) {
    const av = a.release[index] ?? 0
    const bv = b.release[index] ?? 0
    if (av !== bv) return av < bv ? -1 : 1
  }
  return 0
}

/** Does `actual` satisfy an exact `version` pin or a `minVersion` lower bound? */
export function versionSatisfies(actual, requirement = {}) {
  if (typeof requirement.version === 'string') {
    // 非语义化精确版本（如 sd.cpp 的 `master-1173-95bb623`）只能逐字比较；
    // 不能因为 normalizeVersion() 解析失败就判为不兼容。
    if (!normalizeVersion(requirement.version)) {
      return String(actual).trim() === String(requirement.version).trim()
    }
    if (!normalizeVersion(actual)) return false
    return compareVersions(actual, requirement.version) === 0
  }
  if (!normalizeVersion(actual)) return false
  if (typeof requirement.minVersion === 'string') {
    const order = compareVersions(actual, requirement.minVersion)
    return order !== null && order >= 0
  }
  return true
}

/** Normalize a plan requirement entry (plain string = exact, object = version/minVersion). */
export function versionRequirementOf(value) {
  if (typeof value === 'string') return { version: value.trim() }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const requirement = {}
    if (typeof value.version === 'string' && value.version.trim()) requirement.version = value.version.trim()
    if (typeof value.minVersion === 'string' && value.minVersion.trim()) requirement.minVersion = value.minVersion.trim()
    return requirement
  }
  return null
}
