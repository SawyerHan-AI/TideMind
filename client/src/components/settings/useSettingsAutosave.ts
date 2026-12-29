import { useCallback, useEffect, useRef, useState } from 'react'
import { useMountedRef } from '../../hooks/useMountedRef'

// Legacy IPC commands may resolve void on success and return a validation failure.
export function checkWrite(result: unknown) {
  if (result && typeof result === 'object' && 'success' in result && result.success === false) {
    throw new Error('Settings update failed')
  }
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'
type Write<T> = (value: T) => Promise<unknown>
const replace = <T>(_: T, next: T): T => next

// Schedule only explicit edits. A new input replaces its previous value, while
// config patches combine independent edits made within one debounce window.
export function useSettingsAutosave<T>(
  write: Write<T>,
  delayMs: number,
  merge: (previous: T, next: T) => T = replace,
) {
  const mounted = useMountedRef()
  const [status, setStatus] = useState<SaveStatus>('idle')
  const pending = useRef<{ value: T; write: Write<T> } | null>(null)
  const writing = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(async function flush() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (writing.current || !pending.current) return
    const batch = pending.current
    pending.current = null
    writing.current = true
    if (mounted.current) setStatus('saving')
    let ok = false
    try {
      checkWrite(await batch.write(batch.value))
      ok = true
    } catch { /* retain the failed changes for retry */ }
    writing.current = false

    const next = pending.current as typeof batch | null
    if (next) {
      if (!ok) next.value = merge(batch.value, next.value)
      // Another edit arrived during the write. Only report the latest outcome.
      if (!timer.current) void flush()
    } else if (mounted.current) {
      if (!ok) pending.current = batch
      setStatus(ok ? 'saved' : 'error')
    }
  }, [merge, mounted])

  const schedule = (value: T) => {
    pending.current = { value: pending.current ? merge(pending.current.value, value) : value, write }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(flush, delayMs)
    setStatus('saving')
  }

  useEffect(() => () => {
    if (timer.current) void flush()
  }, [flush])

  useEffect(() => {
    if (status !== 'saved') return
    const timeout = setTimeout(() => setStatus('idle'), 2000)
    return () => clearTimeout(timeout)
  }, [status])

  return { schedule, status, retry: flush }
}

type ConfigPatch = Record<string, Record<string, string | number>>

function mergeConfig(previous: ConfigPatch, next: ConfigPatch): ConfigPatch {
  const combined = { ...previous }
  for (const [section, changes] of Object.entries(next)) {
    combined[section] = { ...previous[section], ...changes }
  }
  return combined
}

export function useConfigAutosave(delayMs: number) {
  const [edits, setEdits] = useState<ConfigPatch>({})
  const { schedule, status, retry } = useSettingsAutosave(
    (patch: ConfigPatch) => window.api.config.update(patch), delayMs, mergeConfig,
  )
  const edit = (patch: ConfigPatch) => {
    setEdits(previous => mergeConfig(previous, patch))
    schedule(patch)
  }
  return { edits, edit, status, retry }
}
