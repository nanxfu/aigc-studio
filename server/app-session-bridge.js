/**
 * Explicit session facade for the two GPU lanes.
 *
 * The app exposes one `session` to routes / tools / queue callers, while the
 * selected manager follows the saved provider. Getters keep that selection live
 * without a Proxy, and every member is enumerated so an access before init
 * fails loudly instead of silently returning undefined.
 */

const SESSION_METHODS = [
  'abandonActiveSession',
  'capabilities',
  'cleanupPendingSession',
  'connection',
  'discardStaleKernel',
  'dispose',
  'ensureReady',
  'markWorkshopUse',
  'needsReplacementFor',
  'queuePolicy',
  'restore',
  'snapshot',
  'stop',
]

const SESSION_PROPERTIES = [
  'executionEnvironment',
  'startedByJob',
  'startedByWorkshopJob',
]

/**
 * @param {{ getRemote: () => object, getLocal: () => object, selectedSession: () => object }} deps
 */
export function createSessionBridge({ getRemote, getLocal, selectedSession }) {
  const initialized = () => {
    const remote = getRemote()
    const local = getLocal()
    if (!remote || !local) throw new Error('session bridge accessed before initialization')
    return { remote, local }
  }
  const activeManager = () => {
    initialized()
    return selectedSession()
  }
  const ownManager = () => {
    const { remote } = initialized()
    return remote
  }
  const bridge = {
    get isActive() {
      const { remote, local } = initialized()
      return remote.isActive || local.isActive
    },
    get isReady() {
      return activeManager().isReady
    },
    get provider() {
      return activeManager().provider
    },
    get ctx() {
      return activeManager().ctx
    },
    get stoppedByUser() {
      return activeManager().stoppedByUser
    },
    start(presetId, options = {}) {
      const { remote, local } = initialized()
      const manager = options.provider === 'local-gpu'
        || (!options.provider && selectedSession() === local)
        ? local
        : remote
      return manager.start(presetId, options)
    },
  }
  for (const name of SESSION_METHODS) {
    bridge[name] = (...args) => {
      const manager = activeManager()
      const member = manager[name]
      if (member === undefined) throw new Error(`session bridge member not available: ${name}`)
      if (typeof member !== 'function') throw new Error(`session bridge member is not callable: ${name}`)
      return member.apply(manager, args)
    }
  }
  for (const name of SESSION_PROPERTIES) {
    Object.defineProperty(bridge, name, {
      enumerable: true,
      get() {
        const manager = activeManager()
        if (!(name in manager)) throw new Error(`session bridge member not available: ${name}`)
        return manager[name]
      },
    })
  }
  // Capabilities have always been read from / injected into the remote manager,
  // even while local GPU is the selected execution lane.
  Object.defineProperty(bridge, 'remoteCapabilities', {
    enumerable: true,
    get() {
      return ownManager().remoteCapabilities
    },
    set(value) {
      ownManager().remoteCapabilities = value
    },
  })
  return bridge
}
