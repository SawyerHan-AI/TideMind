import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Archive,
  Check,
  FolderOpen,
  Loader2,
  Pencil,
  RefreshCw,
  X,
} from 'lucide-react'
import { checkWrite, useSettingsAutosave } from '../useSettingsAutosave'
import { NumberField } from '../shared'
import type { NoteSource, NoteSourceTestResult } from './types'

interface DetailProps {
  source: NoteSource
  onRefetch: () => void
}

export function NoteSourceDetailPanel(props: DetailProps) {
  return <SourceDetails key={props.source.id} {...props} />
}

function SourceDetails({ source, onRefetch }: DetailProps) {
  const { t } = useTranslation('settings')
  const [editing, setEditing] = useState(false)
  const [newName, setNewName] = useState(source.name)
  const [pollInterval, setPollInterval] = useState<number | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<(NoteSourceTestResult & { path: string }) | null>(null)
  const [importing, setImporting] = useState(false)
  const [actionError, setActionError] = useState(false)
  const { schedule, status, retry } = useSettingsAutosave(async (pollInterval: number) => {
    checkWrite(await window.api.noteSources.update(source.id, { pollInterval }))
    onRefetch()
  }, 500)

  const apply = async (action: () => Promise<unknown>) => {
    setActionError(false)
    try {
      checkWrite(await action())
      onRefetch()
      return true
    } catch {
      setActionError(true)
      return false
    }
  }

  const handleRename = async () => {
    const name = newName.trim()
    if (name && name !== source.name && !await apply(() => window.api.noteSources.update(source.id, { name }))) return
    setEditing(false)
  }

  const handleChangePath = async () => {
    try {
      const path = await window.api.config.selectFolder()
      if (path) await apply(() => window.api.noteSources.update(source.id, { path }))
    } catch {
      setActionError(true)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await window.api.noteSources.test(source.tool_type, source.path)
      setTestResult({ ...result, path: source.path })
    } catch {
      setTestResult({ accessible: false, fileCount: 0, path: source.path })
    }
    setTesting(false)
  }

  const handleRescan = async () => {
    setImporting(true)
    await apply(() => window.api.noteSources.triggerImport(source.id))
    setImporting(false)
  }

  return (
    <div className="ml-6 mr-3 mb-3 p-3 bg-white/[0.02] rounded-lg border border-white/5 space-y-3">
      {/* 名称编辑 */}
      <div className="flex items-center gap-2">
        {editing ? (
          <div className="flex items-center gap-2 flex-1">
            <input
              value={newName}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleRename(); if (e.key === 'Escape') setEditing(false) }}
              autoFocus
              className="flex-1 px-2 py-1 text-xs bg-white/[0.06] border border-white/[0.1] rounded text-gray-200 focus:outline-none focus:border-blue-500/50"
            />
            <button onClick={handleRename} className="text-emerald-400 hover:text-emerald-300"><Check size={12} /></button>
            <button onClick={() => setEditing(false)} className="text-gray-500 hover:text-gray-300"><X size={12} /></button>
          </div>
        ) : (
          <button onClick={() => { setNewName(source.name); setEditing(true) }} className="flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-200 transition-colors">
            <Pencil size={10} />
            {t('noteSync.detail.rename')}
          </button>
        )}
      </div>

      {/* 路径 */}
      <div>
        <label className="text-[10px] text-gray-500 mb-1 block">{t('noteSync.detail.watchPath')}</label>
        <div className="flex gap-2">
          <div className="flex-1 px-3 py-2 rounded-lg text-xs text-gray-300 bg-white/[0.04] border border-white/[0.06] truncate">
            {source.tool_type === 'apple-notes'
              ? source.path.split('?')[0]
              : source.tool_type === 'notion'
                ? `ntn_${'*'.repeat(8)}`
                : source.path}
          </div>
          {source.tool_type !== 'apple-notes' && source.tool_type !== 'notion' && (
            <button
              onClick={handleChangePath}
              className="flex items-center gap-1.5 px-3 py-2 text-xs bg-white/[0.06] hover:bg-white/[0.10] border border-white/[0.08] rounded-lg text-gray-300 transition-colors whitespace-nowrap"
            >
              <FolderOpen size={12} />
              {t('noteSync.detail.changePath')}
            </button>
          )}
        </div>
      </div>

      {/* 轮询间隔 */}
      <NumberField
        label={t('noteSync.detail.pollInterval')}
        tip={t('noteSync.detail.pollIntervalTip')}
        value={pollInterval ?? source.poll_interval}
        onChange={value => { setPollInterval(value); schedule(value) }}
        unit={t('noteSync.detail.seconds')}
        step={10}
      />

      {status === 'error' && (
        <div role="alert" className="flex items-center gap-2 text-xs text-red-400">
          {t('external.saveFailed')}
          <button onClick={retry} className="underline">{t('common:errors.retry')}</button>
        </div>
      )}
      {actionError && <p role="alert" className="text-xs text-red-400">{t('common:errors.unexpectedError')}</p>}

      {/* 操作按钮 */}
      <div className="flex items-center gap-3 pt-1">
        <button
          onClick={handleTest}
          disabled={testing}
          className="flex items-center gap-2 px-3 py-1.5 text-xs bg-white/5 hover:bg-white/10 rounded-lg text-gray-300 transition-colors disabled:opacity-50"
        >
          {testing && <Loader2 size={12} className="animate-spin" />}
          {t('noteSync.detail.testConnection')}
        </button>

        <button
          onClick={handleRescan}
          disabled={importing}
          className="flex items-center gap-2 px-3 py-1.5 text-xs bg-white/5 hover:bg-white/10 rounded-lg text-gray-300 transition-colors disabled:opacity-50"
        >
          {importing ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          {t('noteSync.detail.rescan')}
        </button>

        {testResult?.path === source.path && (
          <span className={`text-[11px] ${testResult.accessible ? 'text-emerald-400' : 'text-red-400'}`}>
            {testResult.accessible
              ? t('noteSync.detail.testAccessible', { count: testResult.fileCount })
              : t('noteSync.detail.testInaccessible')}
          </span>
        )}
      </div>

      {/* 归档 */}
      <div className="pt-2 border-t border-white/5">
        <button
          onClick={() => apply(() => window.api.noteSources.archive(source.id))}
          className="flex items-center gap-1.5 text-[10px] text-gray-500 hover:text-yellow-400 transition-colors"
        >
          <Archive size={10} />
          {t('noteSync.detail.archive')}
        </button>
      </div>
    </div>
  )
}
