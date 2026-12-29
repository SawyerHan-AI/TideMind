import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Plus, X } from 'lucide-react'
import { useIPC } from '../../../hooks/useIPC'
import { useSettingsAutosave } from '../useSettingsAutosave'

// ============================================================
// ProfileFieldsEditor
// ============================================================

interface ProfileField {
  id: string
  name: string
  description: string
}

export function ProfileFieldsEditor({ strategyName }: { strategyName: string }) {
  const { t } = useTranslation('settings')
  const read = useCallback(async () => {
    const { profile_fields } = await window.api.config.strategyParams(strategyName)
    // A malformed table cell is not an empty profile. Do not let an edit
    // replace unreadable data with a new list.
    if (typeof profile_fields !== 'string') throw new Error('Missing profile fields')
    const parsed: unknown = JSON.parse(profile_fields)
    if (!Array.isArray(parsed)) throw new Error('Invalid profile fields')
    return parsed.map((field): ProfileField => {
      if (!field || typeof field !== 'object' || Array.isArray(field)) throw new Error('Invalid profile field')
      return { ...field, id: field.id ?? crypto.randomUUID(), name: field.name ?? '', description: field.description ?? '' }
    })
  }, [strategyName])
  const { data, error, refetch } = useIPC(read)
  const [draft, setDraft] = useState<ProfileField[] | null>(null)
  const { schedule, status, retry } = useSettingsAutosave(
    (updated: ProfileField[]) => window.api.config.strategyParamUpdate(strategyName, 'profile_fields', JSON.stringify(updated)),
    500,
  )
  if (error) {
    return (
      <div role="alert" className="flex items-center gap-2 text-xs text-red-400">
        {t('common:errors.unexpectedError')}
        <button className="underline" onClick={refetch}>{t('common:errors.retry')}</button>
      </div>
    )
  }
  if (!data) return null

  const fields = draft ?? data
  const save = (updated: ProfileField[]) => {
    setDraft(updated)
    schedule(updated)
  }

  const updateField = (index: number, key: keyof ProfileField, value: string) => {
    const updated = [...fields]
    updated[index] = { ...updated[index], [key]: value }
    save(updated)
  }

  const addField = () => {
    const updated = [...fields, { id: crypto.randomUUID(), name: '', description: '' }]
    save(updated)
  }

  const removeField = (index: number) => {
    const updated = fields.filter((_, i) => i !== index)
    save(updated)
  }

  return (
    <div className="mb-3 space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-xs text-gray-400">{t('strategy.nodes.profileSynthesize.fieldsTitle')}</span>
        {status === 'saving' && <Loader2 size={10} className="animate-spin text-indigo-400" />}
      </div>
      {status === 'error' && (
        <div role="alert" className="flex items-center gap-2 text-xs text-red-400">
          {t('strategy.saveFailed')}
          <button className="underline" onClick={retry}>{t('common:errors.retry')}</button>
        </div>
      )}
      {fields.map((field, i) => (
        <div key={field.id} className="flex items-start gap-2">
          <input
            type="text"
            value={field.name}
            placeholder={t('strategy.nodes.profileSynthesize.fieldName')}
            onChange={e => updateField(i, 'name', e.target.value)}
            className="w-28 px-2 py-1.5 bg-white/5 border border-white/10 rounded-lg text-xs text-gray-200 font-mono focus:outline-none focus:border-indigo-400/50"
          />
          <input
            type="text"
            value={field.description}
            placeholder={t('strategy.nodes.profileSynthesize.fieldDesc')}
            onChange={e => updateField(i, 'description', e.target.value)}
            className="flex-1 px-2 py-1.5 bg-white/5 border border-white/10 rounded-lg text-xs text-gray-200 focus:outline-none focus:border-indigo-400/50"
          />
          <button
            onClick={() => removeField(i)}
            className="p-1.5 text-gray-500 hover:text-red-400 transition-colors"
          >
            <X size={12} />
          </button>
        </div>
      ))}
      <button
        onClick={addField}
        className="flex items-center gap-1 text-xs text-indigo-400 hover:text-indigo-300 transition-colors"
      >
        <Plus size={12} />
        {t('strategy.nodes.profileSynthesize.addField')}
      </button>
    </div>
  )
}
