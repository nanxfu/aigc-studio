import { create } from 'zustand'

export interface StyleLoraSelection {
  id: string
  label?: string
  repo?: string
  weight?: string
  scale?: number
}

export interface ReferenceSlot {
  id: string
  path?: string
  dataUrl?: string
  weight?: number
  role?: string
}

export interface FormValues {
  prompt: string
  negative: string
  presetId: string
  variantId: string
  qualityTier: string
  width: number
  height: number
  steps: number
  cfg: number
  seed: string
  count: number
  references: ReferenceSlot[]
  styleLora: StyleLoraSelection | null
  styleLocked: boolean
}

export interface FormStoreState {
  form: FormValues
  ratioId: string
  patchForm: (patch: Partial<FormValues>) => void
  setRatioId: (ratioId: string, dimensions?: { width: number; height: number }) => void
  setPreset: (presetId: string, defaults?: Partial<Pick<FormValues, 'width' | 'height' | 'steps' | 'cfg'>>) => void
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
  presetId: '',
  variantId: 'auto',
  qualityTier: 'balanced',
  width: 1024,
  height: 1024,
  steps: 4,
  cfg: 1,
  seed: '',
  count: 1,
  references: [],
  styleLora: null,
  styleLocked: false,
}

export const useFormStore = create<FormStoreState>((set) => ({
  form: { ...INITIAL_FORM_VALUES },
  ratioId: '1:1',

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
      form: {
        ...state.form,
        prompt: '',
        negative: '',
        seed: '',
        references: [],
        styleLora: state.form.styleLocked ? state.form.styleLora : null,
      },
    })),

  reset: () => set({ form: { ...INITIAL_FORM_VALUES }, ratioId: '1:1' }),
}))
