import { useCallback, useEffect, useRef, useState } from 'react'
import { checkWrite } from '../useSettingsAutosave'
import type { InitPreview, InitReport } from './types'

interface CreateAndPreviewArgs {
  name: string
  toolType: string
  path: string
}

interface UseAddNoteSourceInitializationArgs {
  onInitStep: () => void
}

/**
 * Onboarding 创建笔记源 + 拉取初始化预览。
 *
 * **不**再管理 init 进度状态——init 进度由 useInitSession 接管。
 * 本 hook 只负责：
 *   1. 调 noteSources.create 创建笔记源行（拿到 sourceId）
 *   2. 调 noteSources.initPreview 拿预览数据
 *   3. 切到 step 2（init step）
 *
 * onboarding 关闭时（cleanupBeforeClose）：
 *   - 若 init 已启动 → **不**自动 abort（D1：会话不绑死 onboarding 生命周期）
 *   - 若 init 未启动且笔记源已创建 → rollback 删除空壳
 */
export function useAddNoteSourceInitialization({
  onInitStep,
}: UseAddNoteSourceInitializationArgs) {
  const [createdSourceId, setCreatedSourceId] = useState<string | null>(null)
  const [initPreview, setInitPreview] = useState<InitPreview | null>(null)
  const initStarted = useRef(false)
  const [previewError, setPreviewError] = useState(false)
  const [cleanupError, setCleanupError] = useState(false)
  const [closing, setClosing] = useState(false)
  const [initReport, setInitReport] = useState<InitReport | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState(false)
  const cancelledRef = useRef(false)
  // in-flight 互斥:setState 异步,光靠按钮 disabled 防不住极快双击,
  // 否则两次并发 create 会落库两条记录,前一条成为孤儿 uninitialized 源。
  const creatingRef = useRef(false)

  useEffect(() => {
    return () => {
      cancelledRef.current = true
    }
  }, [])

  const loadPreview = useCallback(async (sourceId: string) => {
    setPreviewError(false)
    try {
      const res = await window.api.noteSources.initPreview(sourceId)
      if (!res.success || !res.data) throw new Error('Preview failed')
      if (!cancelledRef.current) setInitPreview(res.data)
    } catch {
      if (!cancelledRef.current) setPreviewError(true)
    }
  }, [])

  const createAndPreview = useCallback(async ({
    name,
    toolType,
    path,
  }: CreateAndPreviewArgs) => {
    if (creatingRef.current) return
    creatingRef.current = true
    cancelledRef.current = false
    setInitPreview(null)
    initStarted.current = false
    setInitReport(null)
    setCreating(true)
    setCreateError(false)

    let source: { id: string }
    try {
      source = await window.api.noteSources.create({
        name: name.trim(),
        toolType,
        path,
      })
      if (!source?.id) throw new Error('Missing source ID')
    } catch {
      // create 失败(DB 错误等):透出错误条,留在 step 1,不切步骤。
      if (!cancelledRef.current) setCreateError(true)
      creatingRef.current = false
      setCreating(false)
      return
    }
    creatingRef.current = false
    setCreating(false)
    if (cancelledRef.current) return

    setCreatedSourceId(source.id)
    onInitStep()

    await loadPreview(source.id)
  }, [loadPreview, onInitStep])

  // The start request can outlive the wizard, even before the first running event.
  const markInitStarted = useCallback(() => {
    initStarted.current = true
    setCleanupError(false)
  }, [])

  /**
   * 接住会话终态：若是 done，写入 report 让 step 3 能展示。
   */
  const onSessionTerminal = useCallback((status: 'done' | 'aborted' | 'error', report: Record<string, unknown> | null | undefined) => {
    initStarted.current = true
    if (status === 'done' && report) {
      setInitReport(report as unknown as InitReport)
    }
  }, [])

  const cleanupBeforeClose = useCallback(async (): Promise<boolean> => {
    if (creatingRef.current || closing) return false
    if (createdSourceId && !initStarted.current) {
      setClosing(true)
      try {
        checkWrite(await window.api.noteSources.rollback(createdSourceId))
      } catch {
        setCleanupError(true)
        setClosing(false)
        return false
      }
    }
    cancelledRef.current = true
    return true
  }, [createdSourceId, closing])

  return {
    createdSourceId,
    initPreview,
    previewError,
    retryPreview: () => { if (createdSourceId) void loadPreview(createdSourceId) },
    cleanupError,
    closing,
    initReport,
    creating,
    createError,
    createAndPreview,
    markInitStarted,
    onSessionTerminal,
    cleanupBeforeClose,
  }
}
