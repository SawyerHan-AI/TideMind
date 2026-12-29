import { useCallback, useEffect, useRef, useState } from 'react'
import { checkWrite } from '../useSettingsAutosave'
import type { NoteSourceInitSnapshot } from '../../../lib/api-contract'

/**
 * 与主进程 InitSessionManager 对齐的客户端 hook。
 *
 * UI 状态完全由 snapshot.status 派生——不再像旧 hook 那样硬编码 'interrupted'
 * 初值与后端真实状态脱节。
 *
 * 使用方式：
 *   const { snapshot, uiState, start, abort, discard } = useInitSession(source.id)
 *   if (uiState === 'running') { /* 显示进度条 *\/ }
 */
export type InitUiState =
  | 'loading'    // mount 后第一次 fetch 中
  | 'idle'       // 没有 session，可以启动
  | 'running'
  | 'aborting'
  | 'aborted'
  | 'error'
  | 'done'

interface UseInitSessionOptions {
  /** 状态进入终态时回调（用于关掉 modal、refetch 列表等） */
  onTerminal?: (snapshot: NoteSourceInitSnapshot) => void
  /**
   * 轮询间隔，毫秒。设 0 禁用轮询。
   * 默认 5000——主要靠 onSessionEvent 推送实时更新；轮询只作为兜底，
   * 防止丢失事件（窗口刚 mount 时、推送通道意外断开等场景）。
   */
  pollIntervalMs?: number
}

export function useInitSession(
  sourceId: string | null,
  options: UseInitSessionOptions = {},
) {
  const { onTerminal, pollIntervalMs = 5000 } = options
  const [snapshot, setSnapshot] = useState<NoteSourceInitSnapshot | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [starting, setStarting] = useState(false)
  const [aborting, setAborting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [actionError, setActionError] = useState<'start' | 'operation' | null>(null)
  const [loadError, setLoadError] = useState(false)
  const onTerminalRef = useRef(onTerminal)
  onTerminalRef.current = onTerminal
  const lastTerminalKey = useRef<string | null>(null)
  const revision = useRef(0)
  const lifetime = useRef(0)

  // Push, poll and command refreshes must all pass through the same transition.
  // An accepted push invalidates any older reads, even for the same source.
  const applySnapshot = useCallback((snap: NoteSourceInitSnapshot | null) => {
    if (snap && snap.sourceId !== sourceId) return
    revision.current++
    setSnapshot(snap)
    setLoaded(true)
    setLoadError(false)
    if (snap && (snap.status === 'done' || snap.status === 'aborted' || snap.status === 'error')) {
      const key = `${snap.sourceId}:${snap.status}:${snap.progress.startedAt ?? ''}`
      if (lastTerminalKey.current !== key) {
        lastTerminalKey.current = key
        onTerminalRef.current?.(snap)
      }
    } else {
      lastTerminalKey.current = null
    }
  }, [sourceId])

  const refresh = useCallback(async () => {
    if (!sourceId) return null
    const request = ++revision.current
    try {
      const snap = await window.api.noteSources.initSnapshot(sourceId)
      if (request !== revision.current) return null
      if (snap && snap.sourceId !== sourceId) throw new Error('Invalid session snapshot')
      applySnapshot(snap)
      return snap
    } catch {
      // A failed lookup cannot establish that the session is idle.
      if (request === revision.current) setLoadError(true)
      return null
    }
  }, [applySnapshot, sourceId])

  useEffect(() => {
    setSnapshot(null)
    setLoaded(!sourceId)
    setLoadError(false)
    setActionError(null)
    setStarting(false)
    setAborting(false)
    setDiscarding(false)
    lastTerminalKey.current = null
    if (!sourceId) return
    const unsubscribe = window.api.noteSources.onSessionEvent(value => {
      const snap = value as NoteSourceInitSnapshot | null
      if (snap?.sourceId === sourceId) applySnapshot(snap)
    })
    void refresh()
    const timer = pollIntervalMs > 0 ? setInterval(refresh, pollIntervalMs) : null
    return () => {
      lifetime.current++
      revision.current++
      if (timer) clearInterval(timer)
      unsubscribe()
    }
  }, [applySnapshot, pollIntervalMs, refresh, sourceId])

  const uiState: InitUiState = loaded ? snapshot?.status ?? 'idle' : 'loading'
  const available = !!sourceId && loaded && !starting && !discarding && !aborting
  const canStart = available && (snapshot?.canStart ?? true)
  const canDiscard = available && (snapshot?.canDiscard ?? true)

  // initStart resolves at the end of the run. Do not block abort while it runs.
  const start = () => {
    if (!sourceId || !canStart) return false
    const owner = lifetime.current
    setStarting(true)
    setActionError(null)
    void window.api.noteSources.initStart(sourceId)
      .then(checkWrite)
      .catch(() => { if (owner === lifetime.current) setActionError('start') })
      .finally(() => {
        if (owner !== lifetime.current) return
        setStarting(false)
        void refresh()
      })
    void refresh()
    return true
  }

  const abort = async () => {
    if (!sourceId || aborting || !snapshot?.canAbort) return
    const owner = lifetime.current
    setAborting(true)
    setActionError(null)
    try {
      checkWrite(await window.api.noteSources.initAbort(sourceId))
      if (owner === lifetime.current) await refresh()
    } catch {
      if (owner === lifetime.current) setActionError('operation')
    } finally {
      if (owner === lifetime.current) setAborting(false)
    }
  }

  const discard = async () => {
    if (!sourceId || !canDiscard) return false
    const owner = lifetime.current
    setDiscarding(true)
    setActionError(null)
    try {
      checkWrite(await window.api.noteSources.rollback(sourceId))
      return owner === lifetime.current
    } catch {
      if (owner === lifetime.current) setActionError('operation')
      return false
    } finally {
      if (owner === lifetime.current) setDiscarding(false)
    }
  }

  return {
    snapshot,
    uiState,
    starting,
    aborting,
    discarding,
    canStart,
    canDiscard,
    loadError,
    // A terminal abort or error is already represented by the session itself.
    actionError: actionError === 'operation' || (actionError === 'start' && uiState === 'idle'),
    start,
    abort,
    discard,
    refresh,
  }
}
