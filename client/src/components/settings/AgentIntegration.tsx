import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  History,
  Plus,
  RefreshCw,
  Search,
  ServerOff,
  Sparkles,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import type {
  AgentIntegrationFamilyDto,
  AgentIntegrationInstallationDto,
  AgentIntegrationScanResultDto,
  AgentIntegrationSnapshotDto,
  AgentIntegrationSupportProductDto,
  AgentIntegrationClaudeCoworkPreflightDto,
} from '../../lib/api-contract'
import { useIPC } from '../../hooks/useIPC'
import { useFormatters } from '../../hooks/useFormatters'
import { acquireModalInert } from '../../lib/modal-inert'
import { BatchConnectDialog } from './agent-integration-managed/BatchConnectDialog'
import { CustomLocalAgentDialog } from './agent-integration-managed/CustomLocalAgentDialog'
import { ManagedAgentDetail } from './agent-integration-managed/ManagedAgentDetail'
import { ManagedFamilyList } from './agent-integration-managed/ManagedFamilyList'
import {
  matchesSupportQuery,
  summarizeSnapshot,
} from './agent-integration-managed/presentation'
import { agentIntegrationsApi, connectionFamilies, connectionIdForInstallation } from './agent-integration-managed/types'

function InitialSkeleton() {
  return (
    <div className="space-y-2 rounded-xl border border-white/[0.07] p-4" aria-hidden>
      {[0, 1, 2, 3].map(index => (
        <div key={index} className="grid grid-cols-[1.2fr_.8fr_.8fr_1.4fr] gap-3">
          {[0, 1, 2, 3].map(cell => <div key={cell} className="h-10 animate-pulse rounded bg-white/[0.04]" />)}
        </div>
      ))}
    </div>
  )
}

function AgentOverviewMetric({
  label,
  value,
  warning = false,
}: {
  label: string
  value: string
  warning?: boolean
}) {
  return (
    <div className="rounded-lg border border-white/5 bg-white/[0.025] px-3 py-2">
      <p className="text-[10px] text-gray-500">{label}</p>
      <p className={`mt-1 text-sm font-medium ${warning ? 'text-amber-300' : 'text-gray-200'}`}>{value}</p>
    </div>
  )
}

type AgentIntegrationReleasePolicyMode = NonNullable<
  AgentIntegrationSnapshotDto['releasePolicy']
>['mode']

export function AgentIntegrationReleasePolicyBanner({
  mode,
  title,
  description,
}: {
  mode: AgentIntegrationReleasePolicyMode | undefined
  title: string
  description: string
}) {
  if (!mode || mode === 'active') return null

  const invalidManifest = mode === 'invalid_manifest'
  const titleId = `agent-release-policy-${mode}-title`
  const descriptionId = `agent-release-policy-${mode}-description`

  return (
    <div
      data-agent-release-policy={mode}
      className="glass-card mt-4 rounded-xl"
      role={invalidManifest ? 'alert' : 'status'}
      aria-live={invalidManifest ? 'assertive' : 'polite'}
      aria-atomic="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className={`flex items-start gap-3 border-l-4 px-4 py-3 ${invalidManifest
        ? 'border-red-400/30 bg-red-400/[0.06]'
        : 'border-amber-400/30 bg-amber-400/[0.06]'}`}
      >
        {invalidManifest ? (
          <AlertTriangle size={17} className="mt-0.5 shrink-0 text-red-400" aria-hidden />
        ) : (
          <ServerOff size={17} className="mt-0.5 shrink-0 text-amber-400" aria-hidden />
        )}
        <div className="min-w-0">
          <h3 id={titleId} className="text-xs font-semibold text-gray-100">{title}</h3>
          <p id={descriptionId} className="mt-1 text-xs leading-relaxed text-gray-300">{description}</p>
        </div>
      </div>
    </div>
  )
}

function historyFamily(installation: AgentIntegrationInstallationDto): AgentIntegrationFamilyDto {
  return {
    id: `history:${installation.id}`,
    displayName: installation.displayName,
    installationIds: [installation.id],
    statusGroup: installation.statusGroup,
    accessLevels: [installation.accessLevel],
    needsAttentionCount: 0,
    unreadEventCount: installation.unreadEventCount,
  }
}

function historyDetailSnapshot(
  snapshot: AgentIntegrationSnapshotDto,
  installation: AgentIntegrationInstallationDto,
): AgentIntegrationSnapshotDto {
  return {
    ...snapshot,
    families: [historyFamily(installation)],
    installations: [installation],
  }
}

export function SupportCatalogDialog({
  open,
  onClose,
  onCoworkPrepared,
}: {
  open: boolean
  onClose: () => void
  onCoworkPrepared: (installationId: string) => void
}) {
  const { t } = useTranslation('settings')
  const [products, setProducts] = useState<AgentIntegrationSupportProductDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [coworkPreflight, setCoworkPreflight] = useState<AgentIntegrationClaudeCoworkPreflightDto | null>(null)
  const [coworkBusy, setCoworkBusy] = useState(false)
  const [coworkError, setCoworkError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const coworkReviewRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const openRef = useRef(open)
  const coworkSessionSequence = useRef(0)
  const coworkRequestSequence = useRef(0)
  openRef.current = open

  const resetCoworkFlow = useCallback(() => {
    coworkSessionSequence.current += 1
    coworkRequestSequence.current += 1
    setCoworkPreflight(null)
    setCoworkBusy(false)
    setCoworkError(null)
  }, [])

  const close = useCallback(() => {
    resetCoworkFlow()
    onClose()
  }, [onClose, resetCoworkFlow])

  const load = useCallback(async () => {
    setError(null)
    try {
      setProducts(await agentIntegrationsApi().supportCatalog())
    } catch (catalogError) {
      setError(catalogError instanceof Error ? catalogError.message : t('agent.managed.unknownError'))
    }
  }, [t])

  useEffect(() => {
    if (open && products === null && error === null) void load()
  }, [error, load, open, products])

  useEffect(() => {
    if (!open) return
    resetCoworkFlow()
    const releaseInert = acquireModalInert(document.getElementById('root'))
    return () => {
      coworkSessionSequence.current += 1
      coworkRequestSequence.current += 1
      releaseInert()
    }
  }, [open, resetCoworkFlow])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      )
      if (!focusable?.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [close, open])

  useEffect(() => {
    if (!open || !coworkPreflight) return
    requestAnimationFrame(() => coworkReviewRef.current?.focus())
  }, [coworkPreflight, open])

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      requestAnimationFrame(() => closeRef.current?.focus())
      return
    }
    previousFocusRef.current?.focus()
    previousFocusRef.current = null
  }, [open])

  if (!open) return null
  const previewCowork = async () => {
    const session = coworkSessionSequence.current
    const request = ++coworkRequestSequence.current
    const isCurrent = () => openRef.current
      && coworkSessionSequence.current === session
      && coworkRequestSequence.current === request
    setCoworkBusy(true)
    setCoworkError(null)
    try {
      const preflight = await agentIntegrationsApi().previewClaudeCoworkSetup()
      if (isCurrent()) setCoworkPreflight(preflight)
    } catch (previewError) {
      if (isCurrent()) setCoworkError(previewError instanceof Error ? previewError.message : t('agent.managed.unknownError'))
    } finally {
      if (isCurrent()) setCoworkBusy(false)
    }
  }
  const prepareCowork = async () => {
    if (!coworkPreflight) return
    const session = coworkSessionSequence.current
    const request = ++coworkRequestSequence.current
    const isCurrent = () => openRef.current
      && coworkSessionSequence.current === session
      && coworkRequestSequence.current === request
    setCoworkBusy(true)
    setCoworkError(null)
    try {
      const prepared = await agentIntegrationsApi().prepareClaudeCoworkSetup(coworkPreflight.preflightHash)
      if (!isCurrent()) return
      setCoworkPreflight(null)
      onCoworkPrepared(prepared.installationId)
    } catch (prepareError) {
      if (isCurrent()) setCoworkError(prepareError instanceof Error ? prepareError.message : t('agent.managed.unknownError'))
    } finally {
      if (isCurrent()) setCoworkBusy(false)
    }
  }
  const filtered = (products ?? []).filter(product => matchesSupportQuery(product, query))
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="theme-modal-overlay absolute inset-0 backdrop-blur-sm" onClick={close} aria-hidden />
      <div ref={dialogRef} data-support-catalog-dialog role="dialog" aria-modal="true" aria-labelledby="support-catalog-title" className="theme-popup-surface relative flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border">
        <header className="flex items-start justify-between border-b border-white/[0.07] p-4">
          <div>
            <h3 id="support-catalog-title" className="text-sm font-semibold text-gray-100">{t('agent.managed.supportCatalog')}</h3>
            <p className="mt-1 text-xs text-gray-400">{t('agent.managed.supportCatalogDescription')}</p>
          </div>
          <button ref={closeRef} type="button" onClick={close} aria-label={t('agent.managed.close')} className="rounded p-1 text-gray-500 hover:bg-white/5 hover:text-gray-200"><X size={16} aria-hidden /></button>
        </header>
        <div className="border-b border-white/[0.06] p-4">
          <label className="flex items-center gap-2 rounded-lg border border-white/[0.07] bg-white/[0.03] px-3 py-2">
            <Search size={13} className="text-gray-500" aria-hidden />
            <span className="sr-only">{t('agent.managed.searchSupport')}</span>
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder={t('agent.managed.searchSupport')} className="min-w-0 flex-1 bg-transparent text-xs text-gray-200 outline-none placeholder:text-gray-600" />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {coworkPreflight && (
            <section
              ref={coworkReviewRef}
              data-cowork-guided-review
              className="mb-3 rounded-xl border border-indigo-400/20 bg-indigo-400/[0.07] p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
              aria-labelledby="cowork-guided-title"
              aria-live="polite"
              role="status"
              tabIndex={-1}
            >
              <h4 id="cowork-guided-title" className="text-xs font-semibold text-gray-100">{t('agent.managed.coworkGuided.title')}</h4>
              <p className="mt-1 text-xs text-gray-300">{t('agent.managed.coworkGuided.summary', { version: coworkPreflight.hostVersion })}</p>
              <ul className="mt-2 space-y-1 text-xs text-gray-400">
                <li>{t('agent.managed.coworkGuided.noDesktopWrite')}</li>
                <li>{t('agent.managed.coworkGuided.manualUpload')}</li>
                <li>{t('agent.managed.coworkGuided.runtimeProof')}</li>
              </ul>
              {coworkError && <p className="mt-2 text-xs text-red-300" role="alert">{coworkError}</p>}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" disabled={coworkBusy} onClick={() => setCoworkPreflight(null)} className="rounded-lg border border-white/[0.08] px-3 py-1.5 text-xs text-gray-300 disabled:opacity-50">{t('agent.managed.back')}</button>
                <button data-cowork-guided-confirm type="button" disabled={coworkBusy} onClick={() => void prepareCowork()} className="theme-confirm-primary rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50">{coworkBusy ? t('agent.managed.loadingPlan') : t('agent.managed.coworkGuided.confirm')}</button>
              </div>
            </section>
          )}
          {!coworkPreflight && coworkError && <p className="mb-3 text-xs text-red-300" role="alert">{coworkError}</p>}
          {error ? (
            <div className="text-xs text-red-300" role="alert">
              <p>{error}</p>
              <button type="button" onClick={() => void load()} className="mt-2 text-indigo-300 hover:text-indigo-200">
                {t('agent.managed.retry')}
              </button>
            </div>
          ) : products === null ? (
            <div className="h-24 animate-pulse rounded-lg bg-white/[0.04]" />
          ) : filtered.length === 0 ? (
            <p className="py-8 text-center text-xs text-gray-400">{t('agent.managed.noSupportMatch')}</p>
          ) : (
            <div className="space-y-2">
              {filtered.map(product => (
                <section key={product.id} className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                  <h4 className="text-xs font-medium text-gray-200">{product.displayName}</h4>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {product.variants.map(variant => variant.id === 'claude-cowork-local' ? (
                      <div key={variant.id} className="flex w-full items-center justify-between gap-3 rounded-lg bg-white/[0.04] px-2 py-1.5">
                        <span className="text-xs text-gray-400">{variant.displayName} · {t(`agent.managed.maturity.${variant.maturity}`)}</span>
                        <button data-cowork-guided-start type="button" disabled={coworkBusy} onClick={() => void previewCowork()} className="shrink-0 rounded-md border border-indigo-400/20 bg-indigo-400/10 px-2 py-1 text-xs text-indigo-200 hover:bg-indigo-400/15 disabled:opacity-50">{t('agent.managed.coworkGuided.start')}</button>
                      </div>
                    ) : (
                      <span key={variant.id} className="rounded-md bg-white/[0.04] px-2 py-1 text-xs text-gray-400">
                        {variant.displayName} · {t(`agent.managed.maturity.${variant.maturity}`)}
                      </span>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function AgentIntegration() {
  const { t } = useTranslation('settings')
  const { timeAgo } = useFormatters()
  const [searchParams, setSearchParams] = useSearchParams()
  const fetchSnapshot = useCallback(() => agentIntegrationsApi().snapshot(), [])
  // React batches the page and dialog notifications for a single task update.
  const [snapshotRevision, refetch] = useReducer((revision: number) => revision + 1, 0)
  const { data: snapshot, loading, error } = useIPC(fetchSnapshot, snapshotRevision)
  const [scanning, setScanning] = useState(false)
  const [scanAnnouncement, setScanAnnouncement] = useState('')
  const [scanError, setScanError] = useState<string | null>(null)
  const [scanReport, setScanReport] = useState<Pick<AgentIntegrationScanResultDto, 'detectedCount' | 'newlyDiscoveredCount' | 'unresolved'> | null>(null)
  const [selectedFamilyId, setSelectedFamilyId] = useState<string | null>(null)
  const [selectedInstallationId, setSelectedInstallationId] = useState<string | null>(null)
  const [batchOpen, setBatchOpen] = useState(false)
  const [requestedInstallationIds, setRequestedInstallationIds] = useState<readonly string[] | undefined>()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [customAgentOpen, setCustomAgentOpen] = useState(false)
  const [customLegacyInstallationId, setCustomLegacyInstallationId] = useState<string | null>(null)
  const [selectedHistoryInstallationId, setSelectedHistoryInstallationId] = useState<string | null>(null)
  const [supportOpen, setSupportOpen] = useState(false)
  const [pendingCoworkInstallationId, setPendingCoworkInstallationId] = useState<string | null>(null)
  const [wideDetailLayout, setWideDetailLayout] = useState(false)
  const layoutRef = useRef<HTMLDivElement>(null)
  const initialScanStartedRef = useRef(false)
  const scanInFlightRef = useRef(false)
  const detailTriggerRef = useRef<{ familyId: string; element: HTMLButtonElement } | null>(null)
  const historyTriggerRef = useRef<{ installationId: string; element: HTMLButtonElement } | null>(null)
  const restoreDetailFocusRef = useRef(false)
  const restoreHistoryFocusRef = useRef(false)
  const localAgentsHeadingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const element = layoutRef.current
    if (!element) return
    const update = (width: number) => setWideDetailLayout(width >= 900)
    update(element.getBoundingClientRect().width)
    const observer = new ResizeObserver(entries => update(entries[0]?.contentRect.width ?? 0))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const stopState = agentIntegrationsApi().onStateChanged(refetch)
    const stopProgress = agentIntegrationsApi().onTaskProgress(() => refetch())
    return () => { stopState(); stopProgress() }
  }, [refetch])

  useEffect(() => {
    if (!scanning && snapshot?.scanProgress?.phase !== 'discovery' && snapshot?.scanProgress?.phase !== 'maintenance') return
    const timer = window.setTimeout(refetch, 2_000)
    return () => window.clearTimeout(timer)
  }, [scanning, snapshot, refetch])

  const scanRunning = scanning || snapshot?.scanProgress?.phase === 'discovery' || snapshot?.scanProgress?.phase === 'maintenance'
  const summary = snapshot ? summarizeSnapshot(snapshot) : null
  const selectedFamily = useMemo(() => {
    // A custom recovery can be selected before its connection reaches the page.
    if (!snapshot || (!selectedFamilyId && !selectedInstallationId)) return null
    const families = connectionFamilies(snapshot)
    return families.find(family => family.id === selectedFamilyId)
      ?? (selectedInstallationId ? families.find(family => family.installationIds.includes(selectedInstallationId)) : null)
      ?? null
  }, [snapshot, selectedFamilyId, selectedInstallationId])
  useEffect(() => {
    if (!selectedFamily || selectedFamily.id === selectedFamilyId) return
    setSelectedFamilyId(selectedFamily.id)
    if (detailTriggerRef.current) detailTriggerRef.current.familyId = selectedFamily.id
  }, [selectedFamily, selectedFamilyId])
  const selectedHistoryInstallation = snapshot?.historyInstallations.find(
    installation => installation.id === selectedHistoryInstallationId,
  ) ?? null
  const customSourceInstallations = useMemo(() => snapshot?.installations.filter(installation => (
    installation.familyId !== 'custom-local-agent'
    && installation.hostVariant !== 'custom-local-mcp'
    && installation.manageable
    && installation.statusGroup !== 'disconnected'
  )) ?? [], [snapshot])

  useEffect(() => {
    const installationId = searchParams.get('installation')
    if (!snapshot || !installationId) return
    const target = snapshot.installations.find(item => item.id === installationId)
    const historyTarget = snapshot.historyInstallations.find(item => item.id === installationId)
    if (!target && !historyTarget) return
    if (target) {
      setSelectedHistoryInstallationId(null)
      setSelectedFamilyId(connectionIdForInstallation(snapshot, target.id))
      setSelectedInstallationId(target.id)
    } else if (historyTarget) {
      setSelectedFamilyId(null)
      setSelectedInstallationId(null)
      setAdvancedOpen(true)
      setSelectedHistoryInstallationId(historyTarget.id)
    }
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      next.delete('installation')
      return next
    }, { replace: true })
  }, [searchParams, setSearchParams, snapshot])

  useLayoutEffect(() => {
    if (selectedFamilyId !== null || !restoreDetailFocusRef.current) return
    restoreDetailFocusRef.current = false
    const trigger = detailTriggerRef.current
    const liveTrigger = trigger?.element.isConnected
      ? trigger.element
      : [...document.querySelectorAll<HTMLButtonElement>('[data-agent-family-trigger]')]
        .find(candidate => candidate.dataset.agentConnectionTrigger === trigger?.familyId)
    liveTrigger?.focus()
  }, [selectedFamilyId])

  useLayoutEffect(() => {
    if (selectedHistoryInstallationId !== null || !restoreHistoryFocusRef.current) return
    restoreHistoryFocusRef.current = false
    const trigger = historyTriggerRef.current
    const liveTrigger = trigger?.element.isConnected
      ? trigger.element
      : [...document.querySelectorAll<HTMLButtonElement>('[data-agent-history-trigger]')]
        .find(candidate => candidate.dataset.agentHistoryTrigger === trigger?.installationId)
    liveTrigger?.focus()
  }, [selectedHistoryInstallationId])

  const scan = useCallback(async () => {
    if (scanInFlightRef.current) return
    scanInFlightRef.current = true
    setScanning(true)
    setScanError(null)
    setScanReport(null)
    setScanAnnouncement(t('agent.managed.scanning'))
    try {
      const result = await agentIntegrationsApi().scan()
      setScanReport({
        detectedCount: result.detectedCount,
        newlyDiscoveredCount: result.newlyDiscoveredCount,
        unresolved: result.unresolved,
      })
      refetch()
      setScanAnnouncement(t('agent.managed.scanComplete', {
        detected: result.detectedCount,
        newCount: result.newlyDiscoveredCount,
        failed: result.unresolved.length,
      }))
    } catch (scanFailure) {
      const message = scanFailure instanceof Error ? scanFailure.message : t('agent.managed.unknownError')
      setScanError(message)
      setScanAnnouncement(t('agent.managed.scanFailed'))
    } finally {
      scanInFlightRef.current = false
      setScanning(false)
    }
  }, [refetch, t])

  useEffect(() => {
    if (initialScanStartedRef.current) return
    initialScanStartedRef.current = true
    void scan()
  }, [scan])

  const openBatch = (ids?: readonly string[]) => {
    setRequestedInstallationIds(ids)
    setBatchOpen(true)
  }

  useEffect(() => {
    if (!pendingCoworkInstallationId
      || !snapshot?.installations.some(item => item.id === pendingCoworkInstallationId)) return
    setRequestedInstallationIds([pendingCoworkInstallationId])
    setBatchOpen(true)
    setPendingCoworkInstallationId(null)
  }, [pendingCoworkInstallationId, snapshot])

  return (
    <div ref={layoutRef} className="w-full max-w-[1280px] space-y-5">
      <section className="glass-card rounded-xl p-5" aria-labelledby="managed-overview-title">
        <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 id="managed-overview-title" className="text-base font-semibold text-gray-100">{t('agent.managed.title')}</h2>
            <p className="mt-1 text-xs text-gray-400">{t('agent.managed.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={() => void scan()}
            disabled={scanRunning || loading}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-indigo-400/20 bg-indigo-400/10 px-3 py-2 text-xs font-medium text-indigo-200 transition-colors hover:bg-indigo-400/15 disabled:cursor-wait disabled:opacity-50"
          >
            <RefreshCw size={13} className={scanRunning ? 'animate-spin' : ''} aria-hidden />
            {scanning || snapshot?.scanProgress?.phase === 'discovery' || snapshot?.scanProgress?.phase === 'maintenance'
              ? t(snapshot?.scanProgress?.phase === 'maintenance' ? 'agent.managed.checkingConnections' : 'agent.managed.checkingSources')
              : t('agent.managed.recheck')}
          </button>
        </header>

        <AgentIntegrationReleasePolicyBanner
          mode={snapshot?.releasePolicy?.mode}
          title={t(snapshot?.releasePolicy?.mode === 'invalid_manifest'
            ? 'agent.managed.releasePolicy.invalidManifestTitle'
            : 'agent.managed.releasePolicy.emergencyReadOnlyTitle')}
          description={t(snapshot?.releasePolicy?.mode === 'invalid_manifest'
            ? 'agent.managed.releasePolicy.invalidManifestDescription'
            : 'agent.managed.releasePolicy.emergencyReadOnlyDescription')}
        />

        {summary && (
          <>
            <div className="mt-4 grid grid-cols-1 gap-2 min-[560px]:grid-cols-4">
              <AgentOverviewMetric label={t('agent.managed.memoryVerified')} value={String(snapshot?.connections.filter(item => item.memoryCallsVerified).length ?? 0)} />
              <AgentOverviewMetric
                label={t('agent.managed.fullyVerified')}
                value={String(snapshot?.connections.filter(item => item.memoryCallsVerified && item.components.every(component => ['verified', 'unsupported'].includes(component.state))).length ?? 0)}
              />
              <AgentOverviewMetric
                label={t('agent.managed.needsAttention')}
                value={String(summary.attentionCount)}
                warning={summary.attentionCount > 0}
              />
              <AgentOverviewMetric
                label={t('agent.managed.lastChecked', { time: '' }).replace(/[：:]\s*$/, '').trim()}
                value={snapshot?.lastScanAt ? timeAgo(snapshot.lastScanAt) : t('agent.managed.notCheckedYet')}
              />
            </div>
            <p className="mt-3 text-xs text-gray-400">
              {t('agent.managed.summary', {
                products: summary.productCount,
                installations: summary.installationCount,
                available: summary.availableCount,
              })}
            </p>
          </>
        )}

        <div className="sr-only" aria-live="polite">{scanAnnouncement}</div>
        <div className="mt-4 space-y-3">

        {snapshot?.fixtureMode === 'isolated_ui_audit' && (
        <div className="rounded-xl border border-sky-400/15 bg-sky-400/[0.06] px-4 py-3 text-xs text-sky-200" role="note">
          UI Audit Fixture · 合成审计数据，仅用于界面验收，不代表真实宿主验证。
        </div>
        )}

        {(error || scanError) && (
        <div className="flex items-start gap-3 rounded-xl border border-red-400/15 bg-red-400/[0.06] p-4" role="alert">
          <ServerOff size={16} className="mt-0.5 shrink-0 text-red-300" aria-hidden />
          <div className="min-w-0 flex-1">
            <h3 className="text-xs font-medium text-red-200">{t('agent.managed.serviceUnavailable')}</h3>
            <p className="mt-1 break-words text-xs text-red-300/80">{scanError ?? error}</p>
          </div>
          <button
            type="button"
            onClick={() => scanError ? void scan() : refetch()}
            disabled={scanning}
            className="text-xs text-red-200 hover:text-white disabled:cursor-wait disabled:opacity-50"
          >
            {t('agent.managed.retry')}
          </button>
        </div>
        )}


        </div>
      </section>

      <section aria-labelledby="managed-local-agents-title">
        <div className="mb-2 flex items-center justify-between">
          <h3 ref={localAgentsHeadingRef} id="managed-local-agents-title" tabIndex={-1} className="text-sm font-medium text-gray-300 focus:outline-none">{t('agent.managed.localAgents')}</h3>
          <div className="flex items-center gap-3">
            {snapshot?.installations.some(item => item.manageable && !item.automaticConnectionEnabled && item.statusGroup === 'awaiting_connection') && <button type="button" onClick={() => openBatch()} className="text-xs text-indigo-300 hover:text-indigo-200">{t('agent.managed.reviewAndConnect')}</button>}
          <button type="button" onClick={() => setSupportOpen(true)} className="text-xs text-gray-400 hover:text-indigo-300">{t('agent.managed.viewSupport')}</button>
          </div>
        </div>

        {((loading && !snapshot) || (scanning && snapshot?.lastScanAt === null && snapshot.families.length === 0)) ? <InitialSkeleton /> : snapshot && snapshot.families.length === 0 ? (
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-6 py-12 text-center">
            <Sparkles size={20} className="mx-auto text-gray-600" aria-hidden />
            <h4 className="mt-3 text-xs font-medium text-gray-300">{t('agent.managed.emptyTitle')}</h4>
            <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-gray-400">{t('agent.managed.emptyDescription')}</p>
            <div className="mt-4 flex justify-center gap-3">
              <button type="button" onClick={() => void scan()} className="text-xs text-indigo-300 hover:text-indigo-200">{t('agent.managed.recheck')}</button>
              <button type="button" onClick={() => setSupportOpen(true)} className="text-xs text-gray-400 hover:text-gray-300">{t('agent.managed.viewSupport')}</button>
            </div>
          </div>
        ) : snapshot ? (
          <div className={`grid gap-3 ${selectedFamily && wideDetailLayout ? 'grid-cols-[minmax(0,1.55fr)_minmax(340px,.95fr)]' : ''}`}>
            <div className={selectedFamily && !wideDetailLayout ? 'hidden' : 'block'}>
              <ManagedFamilyList snapshot={snapshot} selectedFamilyId={selectedFamilyId} onSelect={(familyId, trigger) => {
                detailTriggerRef.current = { familyId, element: trigger }
                setSelectedHistoryInstallationId(null)
                setSelectedFamilyId(familyId)
                const target = connectionFamilies(snapshot).find(family => family.id === familyId)
                setSelectedInstallationId(target?.connection?.actionInstallationIds[0] ?? target?.installationIds[0] ?? null)
              }} />
            </div>
            {selectedFamily && (
              <div data-agent-detail-pane className="glass-card overflow-hidden rounded-xl">
                <ManagedAgentDetail
                  key={selectedFamily.id}
                  family={selectedFamily}
                  snapshot={snapshot}
                  selectedInstallationId={selectedInstallationId}
                  onSelectInstallation={setSelectedInstallationId}
                  onCloseMobile={() => {
                    restoreDetailFocusRef.current = true
                    setSelectedFamilyId(null)
                    setSelectedInstallationId(null)
                  }}
                  onChanged={refetch}
                  onReconnect={installationId => openBatch([installationId])}
                  showBackButton
                  focusBackButton={!wideDetailLayout}
                />
              </div>
            )}
          </div>
        ) : null}
      </section>

      <section className="border-t border-white/[0.05] pt-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen(value => !value)}
          aria-expanded={advancedOpen}
          aria-controls="agent-advanced-connections"
          className="flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-300"
        >
          {advancedOpen ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
          {t('agent.managed.advanced')}
        </button>
        {advancedOpen && (
          <div id="agent-advanced-connections" className="mt-2 space-y-3">
            {Boolean(scanReport?.unresolved.length) && (
              <details className="p-3 text-xs text-gray-400">
                <summary className="cursor-pointer">{t('agent.managed.scanComplete', { detected: scanReport?.detectedCount, newCount: scanReport?.newlyDiscoveredCount, failed: scanReport?.unresolved.length })}</summary>
                <ul className="mt-2 space-y-2">{scanReport?.unresolved.map((item, index) => <li key={index}>{item.hostVariants.join(' / ')} · {item.summary}</li>)}</ul>
              </details>
            )}
            <div className="glass-card rounded-xl p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h4 className="text-xs font-medium text-gray-200">{t('agent.managed.customAgent')}</h4>
                  <p className="mt-1 max-w-2xl text-xs leading-relaxed text-gray-400">{t('agent.managed.customAgentDescription')}</p>
                  <p className="mt-2 text-[11px] text-gray-500">{t('agent.managed.customAgentBoundary')}</p>
                </div>
                <button
                  data-custom-agent-open
                  type="button"
                  onClick={() => { setCustomLegacyInstallationId(null); setCustomAgentOpen(true) }}
                  disabled={Boolean(snapshot?.releasePolicy
                    && (snapshot.releasePolicy.mode !== 'active' || !snapshot.releasePolicy.customLocalAgentEnabled))}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-indigo-400/25 bg-indigo-400/10 px-3 py-2 text-xs font-medium text-indigo-200 hover:bg-indigo-400/15 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Plus size={13} aria-hidden />
                  {t('agent.managed.customAgentAdd')}
                </button>
              </div>
              {snapshot?.installations.filter(item => item.familyId === 'custom-local-agent'
                && item.hostVariant === 'custom-local-mcp' && item.version === null
                && item.desiredState === 'unmanaged').map(item => (
                <button key={item.id} type="button" onClick={() => { setCustomLegacyInstallationId(item.id); setCustomAgentOpen(true) }} className="mt-3 rounded-lg border border-indigo-400/20 bg-indigo-400/[0.06] px-3 py-2 text-xs text-indigo-200 hover:bg-indigo-400/10">
                  {t('agent.managed.custom.continueLegacy', { name: item.displayName })}
                </button>
              ))}
              {snapshot?.releasePolicy && (snapshot.releasePolicy.mode !== 'active' || !snapshot.releasePolicy.customLocalAgentEnabled) && (
                <p className="mt-3 rounded-lg border border-amber-400/15 bg-amber-400/[0.06] px-3 py-2 text-xs text-amber-200" role="status">
                  {t('agent.managed.customAgentReadOnly')}
                </p>
              )}
            </div>
            <section className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-4" aria-labelledby="agent-connection-history-title">
              <div className="flex items-start gap-2">
                <History size={14} className="mt-0.5 shrink-0 text-gray-400" aria-hidden />
                <div>
                  <h4 id="agent-connection-history-title" className="text-xs font-medium text-gray-300">
                    {t('agent.managed.connectionHistory')}
                  </h4>
                  <p className="mt-1 text-xs leading-relaxed text-gray-400">
                    {t('agent.managed.connectionHistoryDescription')}
                  </p>
                </div>
              </div>
              {snapshot?.historyInstallations.length ? (
                <div className="mt-3 space-y-2">
                  {snapshot.historyInstallations.map(installation => (
                    <button
                      key={installation.id}
                      type="button"
                      data-agent-history-trigger={installation.id}
                      onClick={event => {
                        historyTriggerRef.current = { installationId: installation.id, element: event.currentTarget }
                        setSelectedHistoryInstallationId(installation.id)
                      }}
                      aria-label={t('agent.managed.viewHistoryFor', { name: installation.displayName })}
                      className="flex w-full items-center justify-between gap-3 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-left hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-xs font-medium text-gray-300">{installation.displayName}</span>
                        <span className="mt-0.5 block truncate text-xs text-gray-400">
                          {installation.variantLabel} · {installation.profileLabel ?? t('agent.managed.defaultProfile')}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-gray-400">{t('agent.managed.historyRecord')}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-xs text-gray-400">{t('agent.managed.connectionHistoryEmpty')}</p>
              )}
              {selectedHistoryInstallation && snapshot && (
                <div className="glass-card mt-3 overflow-hidden rounded-xl">
                  <ManagedAgentDetail
                    key={`history:${selectedHistoryInstallation.id}`}
                    family={historyFamily(selectedHistoryInstallation)}
                    snapshot={historyDetailSnapshot(snapshot, selectedHistoryInstallation)}
                    selectedInstallationId={selectedHistoryInstallation.id}
                    onSelectInstallation={() => {}}
                    onCloseMobile={() => {
                      restoreHistoryFocusRef.current = true
                      setSelectedHistoryInstallationId(null)
                    }}
                    onChanged={refetch}
                    onReconnect={() => {}}
                    historyOnly
                    showBackButton
                  />
                </div>
              )}
            </section>
          </div>
        )}
      </section>

      {snapshot && (
        <BatchConnectDialog
          open={batchOpen}
          snapshot={snapshot}
          requestedInstallationIds={requestedInstallationIds}
          onClose={() => setBatchOpen(false)}
          onComplete={refetch}
          onTaskUpdate={refetch}
          fallbackFocusRef={localAgentsHeadingRef}
        />
      )}
      <SupportCatalogDialog
        open={supportOpen}
        onClose={() => setSupportOpen(false)}
        onCoworkPrepared={installationId => {
          setSupportOpen(false)
          setPendingCoworkInstallationId(installationId)
          refetch()
        }}
      />
      {snapshot && (
        <CustomLocalAgentDialog
          open={customAgentOpen}
          sourceInstallations={customSourceInstallations}
          legacyCustomInstallations={snapshot.installations.filter(item => item.familyId === 'custom-local-agent'
            && item.hostVariant === 'custom-local-mcp' && item.version === null
            && item.desiredState === 'unmanaged')}
          initialLegacyInstallationId={customLegacyInstallationId}
          onClose={() => setCustomAgentOpen(false)}
          onComplete={refetch}
          onReviewResult={installationId => {
            setCustomAgentOpen(false)
            setSelectedHistoryInstallationId(null)
            setSelectedFamilyId(connectionIdForInstallation(snapshot, installationId))
            setSelectedInstallationId(installationId)
            requestAnimationFrame(() => localAgentsHeadingRef.current?.focus())
          }}
        />
      )}
    </div>
  )
}
