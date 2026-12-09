import { create } from 'zustand'

export interface StyleLoraSelection {
  id: string
  label?: string
  repo?: string
  weight?: string
  scale?: number
  trigger?: string
  source?: string
  assetId?: string
  downloadUrl?: string
  name?: string
  family?: string
  compatibleModes?: string[]
  [key: string]: unknown
}

export interface ReferenceSlot {
  id?: string
  path?: string
  url?: string
  dataUrl?: string
  width?: number
  height?: number
  name?: string
  weight?: number
  role?: string
  [key: string]: unknown
}

export interface NegativeLayers {
  model: string
  user: string
}

export interface VideoLorasState {
  highNoise: Record<string, unknown>[]
  lowNoise: Record<string, unknown>[]
}

export interface VideoCheckpointsState {
  highNoise: string
  lowNoise: string
}

export interface VideoAudioState {
  enabled: boolean
  prompt: string
  checkpoint: string
}

export interface Mesh3dCutoutPreview {
  dataUrl: string
  sourcePath: string
  summary: {
    width: number
    height: number
    transparent: boolean
    visible: boolean
    ok: boolean
    coverage: number
  }
}

export interface FormValues {
  prompt: string
  negative: string
  negativeLayers: NegativeLayers
  presetId: string
  variantId: string
  qualitySteps: number | null
  qualityCfg: number | null
  precisionPreference: string
  qualityTier?: string
  width: number
  height: number
  steps: number
  cfg: number
  seed: string
  count: number
  mediaType: string
  ratio: string
  duration: number | null
  resolution: string
  videoMode: string
  videoLoras: VideoLorasState
  videoCheckpoints: VideoCheckpointsState
  videoAudio: VideoAudioState
  mesh3dModel: string
  mesh3dResolution: number | null
  mesh3dSeed: string
  mesh3dAutoCutout: boolean
  mesh3dViews: Array<{ view: string; path: string; url: string; name: string }>
  references: ReferenceSlot[]
  control: Record<string, unknown> | null
  hiresFix: Record<string, unknown> | null
  styleLora: StyleLoraSelection | null
  styleLocked: boolean
}

export interface FormOrigin {
  path: string
  prompt: string
  patch: Record<string, unknown>
}

export interface FormDraftEntry {
  source?: FormOrigin | null
  form: FormValues
  baseline: string
  editing?: boolean
  changed?: { prompt: boolean; params: boolean }
  lastTouchedAt?: number
}

export interface FormSessionSlice {
  form: FormValues
  cleanBaseline: string
  origin: FormOrigin | null
  workFormDrafts: Record<string, FormDraftEntry>
  blankDraft: FormDraftEntry | null
  previousBlankDrafts: FormDraftEntry[]
}

export interface FormStoreState extends FormSessionSlice {
  ratioId: string
  /** 仅存内存的 3D 去背预览：供左栏表单与中央光桌同步呈现，不写入会话草稿快照。 */
  mesh3dCutoutPreview: Mesh3dCutoutPreview | null
  setMesh3dCutoutPreview: (preview: Mesh3dCutoutPreview | null) => void
  hydrateSession: (slice: Partial<FormSessionSlice>) => void
  commitSession: (patch: Partial<FormSessionSlice>) => void
  updateForm: (updater: (prev: FormValues) => FormValues) => FormValues
  snapshotSession: () => FormSessionSlice
  patchForm: (patch: Partial<FormValues>) => void
  setRatioId: (ratioId: string, dimensions?: { width: number; height: number }) => void
  setPreset: (
    presetId: string,
    defaults?: Partial<Pick<FormValues, 'width' | 'height' | 'steps' | 'cfg'>>,
  ) => void
  setReferences: (references: ReferenceSlot[]) => void
  addReference: (slot: ReferenceSlot, maxSlots?: number) => void
  removeReference: (id: string) => void
  setStyleLora: (lora: StyleLoraSelection | null, locked?: boolean) => void
  resetSeed: () => void
  newCreation: () => void
  reset: () => void
}

export const INITIAL_FORM_VALUES: FormValues = {
  prompt: '',
  negative: '',
  negativeLayers: { model: '', user: '' },
  presetId: '',
  variantId: '',
  qualitySteps: null,
  qualityCfg: null,
  precisionPreference: '',
  qualityTier: 'balanced',
  width: 1024,
  height: 1024,
  steps: 4,
  cfg: 0,
  seed: '',
  count: 1,
  mediaType: 'image',
  ratio: '',
  duration: null,
  resolution: '',
  videoMode: '',
  videoLoras: { highNoise: [], lowNoise: [] },
  videoCheckpoints: { highNoise: '', lowNoise: '' },
  videoAudio: { enabled: false, prompt: '', checkpoint: '' },
  mesh3dModel: '',
  mesh3dResolution: null,
  mesh3dSeed: '',
  mesh3dAutoCutout: true,
  mesh3dViews: [],
  references: [],
  control: null,
  hiresFix: null,
  styleLora: null,
  styleLocked: false,
}

function freshInitialForm(): FormValues {
  return {
    ...INITIAL_FORM_VALUES,
    negativeLayers: { ...INITIAL_FORM_VALUES.negativeLayers },
    videoLoras: { highNoise: [], lowNoise: [] },
    videoCheckpoints: { highNoise: '', lowNoise: '' },
    videoAudio: { enabled: false, prompt: '', checkpoint: '' },
    references: [],
  }
}

export const useFormStore = create<FormStoreState>((set, get) => ({
  form: freshInitialForm(),
  cleanBaseline: '',
  origin: null,
  workFormDrafts: {},
  blankDraft: null,
  previousBlankDrafts: [],
  ratioId: '1:1',
  mesh3dCutoutPreview: null,
  setMesh3dCutoutPreview: (mesh3dCutoutPreview) => set({ mesh3dCutoutPreview }),

  hydrateSession: (slice) =>
    set({
      form: slice.form ? { ...freshInitialForm(), ...slice.form } : freshInitialForm(),
      cleanBaseline: typeof slice.cleanBaseline === 'string' ? slice.cleanBaseline : '',
      origin: slice.origin ?? null,
      workFormDrafts: slice.workFormDrafts ?? {},
      blankDraft: slice.blankDraft ?? null,
      previousBlankDrafts: Array.isArray(slice.previousBlankDrafts)
        ? slice.previousBlankDrafts
        : [],
    }),

  commitSession: (patch) =>
    set((state) => {
      const next: Partial<FormStoreState> = {}
      let changed = false
      if (patch.form !== undefined && patch.form !== state.form) {
        next.form = patch.form
        changed = true
      }
      if (patch.cleanBaseline !== undefined && patch.cleanBaseline !== state.cleanBaseline) {
        next.cleanBaseline = patch.cleanBaseline
        changed = true
      }
      if (patch.origin !== undefined && patch.origin !== state.origin) {
        next.origin = patch.origin
        changed = true
      }
      if (patch.workFormDrafts !== undefined && patch.workFormDrafts !== state.workFormDrafts) {
        next.workFormDrafts = patch.workFormDrafts
        changed = true
      }
      if (patch.blankDraft !== undefined && patch.blankDraft !== state.blankDraft) {
        next.blankDraft = patch.blankDraft
        changed = true
      }
      if (
        patch.previousBlankDrafts !== undefined &&
        patch.previousBlankDrafts !== state.previousBlankDrafts
      ) {
        next.previousBlankDrafts = patch.previousBlankDrafts
        changed = true
      }
      return changed ? next : state
    }),

  updateForm: (updater) => {
    let result = get().form
    set((state) => {
      const next = updater(state.form)
      result = next
      return next === state.form ? state : { form: next }
    })
    return result
  },

  snapshotSession: () => {
    const state = get()
    return {
      form: state.form,
      cleanBaseline: state.cleanBaseline,
      origin: state.origin,
      workFormDrafts: state.workFormDrafts,
      blankDraft: state.blankDraft,
      previousBlankDrafts: state.previousBlankDrafts,
    }
  },

  patchForm: (patch) =>
    set((state) => ({
      form: { ...state.form, ...patch },
    })),

  setRatioId: (ratioId, dimensions) =>
    set((state) => ({
      ratioId,
      form: dimensions
        ? { ...state.form, width: dimensions.width, height: dimensions.height }
        : state.form,
    })),

  setPreset: (presetId, defaults) =>
    set((state) => ({
      form: {
        ...state.form,
        presetId,
        ...(defaults ?? {}),
      },
    })),

  setReferences: (references) =>
    set((state) => ({
      form: { ...state.form, references: [...references] },
    })),

  addReference: (slot, maxSlots = 4) =>
    set((state) => {
      if (state.form.references.length >= maxSlots) return state
      if (state.form.references.some((item) => item.id === slot.id)) return state
      return {
        form: { ...state.form, references: [...state.form.references, slot] },
      }
    }),

  removeReference: (id) =>
    set((state) => ({
      form: {
        ...state.form,
        references: state.form.references.filter((item) => item.id !== id),
      },
    })),

  setStyleLora: (styleLora, locked) =>
    set((state) => ({
      form: {
        ...state.form,
        styleLora,
        styleLocked: locked !== undefined ? locked : state.form.styleLocked,
      },
    })),

  resetSeed: () =>
    set((state) => ({
      form: { ...state.form, seed: '' },
    })),

  newCreation: () =>
    set((state) => ({
      mesh3dCutoutPreview: null,
      form: {
        ...state.form,
        prompt: '',
        negative: '',
        seed: '',
        references: [],
        control: null,
        hiresFix: null,
        videoLoras: { highNoise: [], lowNoise: [] },
        videoCheckpoints: { highNoise: '', lowNoise: '' },
        videoAudio: { enabled: false, prompt: '', checkpoint: '' },
        styleLora: state.form.styleLocked ? state.form.styleLora : null,
      },
    })),

  reset: () =>
    set({
      form: freshInitialForm(),
      cleanBaseline: '',
      origin: null,
      workFormDrafts: {},
      blankDraft: null,
      previousBlankDrafts: [],
      ratioId: '1:1',
      mesh3dCutoutPreview: null,
    }),
}))
