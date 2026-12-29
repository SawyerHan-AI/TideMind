import type {
  ManagedAccessLevel,
  ManagedComponentKey,
  ManagedComponentStatus,
  ManagedInstallationDto,
  ManagedProductFamilyDto,
  ManagedSnapshotDto,
  ManagedStatusGroup,
} from './types'
import type {
  AgentIntegrationApplyResultDto,
  AgentIntegrationComponentDto,
  AgentIntegrationRequiredUserActionDto,
  AgentIntegrationSupportProductDto,
} from '../../../lib/api-contract'
import { installationsForFamily } from './types'

/** Explicit recovery remains available after either Codex host becomes stale. */
export function canReconnectManagedInstallation(installation: ManagedInstallationDto): boolean {
  return installation.manageable && installation.desiredState === 'managed'
    && installation.statusGroup === 'needs_attention'
    && (!installation.automaticConnectionEnabled || installation.statusReason === 'conflict'
      || (['codex-cli', 'codex-desktop'].includes(installation.hostVariant)
        && installation.statusReason === 'verification_failed'))
}

export interface PresentationToken {
  labelKey: string
  tone: 'green' | 'amber' | 'red' | 'blue' | 'gray' | 'violet'
}

const STATUS_TOKENS: Readonly<Record<ManagedStatusGroup, PresentationToken>> = {
  available: { labelKey: 'agent.managed.status.available', tone: 'green' },
  limited: { labelKey: 'agent.managed.status.limited', tone: 'amber' },
  awaiting_connection: { labelKey: 'agent.managed.status.awaitingConnection', tone: 'gray' },
  awaiting_verification: { labelKey: 'agent.managed.status.awaitingVerification', tone: 'blue' },
  processing: { labelKey: 'agent.managed.status.processing', tone: 'blue' },
  needs_attention: { labelKey: 'agent.managed.status.needsAttention', tone: 'amber' },
  paused: { labelKey: 'agent.managed.status.paused', tone: 'gray' },
  disconnected: { labelKey: 'agent.managed.status.disconnected', tone: 'gray' },
}

const REASON_KEY_BY_VALUE: Readonly<Record<string, string>> = {
  verified: 'verified', legacy_callable_unmanaged: 'legacyCallableUnmanaged',
  instruction_only: 'instructionOnly', capability_ceiling: 'capabilityCeiling',
  awaiting_consent: 'awaitingConsent', incompatible: 'incompatible', unverified: 'unverified',
  verification_stale: 'verificationStale', connecting: 'connecting', verifying: 'verifying',
  repairing: 'repairing', disconnecting: 'disconnecting', new_session: 'newSession',
  host_confirmation: 'hostConfirmation', conflict: 'conflict', permission: 'permission',
  legacy_confirmation_required: 'legacyConfirmationRequired',
  verification_failed: 'verificationFailed', automatic_configuration_failed: 'automaticConfigurationFailed', native_permission_required: 'nativePermissionRequired', authentication_required: 'authenticationRequired', disconnect_incomplete: 'disconnectIncomplete',
  shared_visibility_remaining: 'sharedVisibilityRemaining', user_disabled: 'userDisabled',
  circuit_breaker: 'circuitBreaker', disconnect_verified: 'disconnectVerified',
  host_uninstalled: 'hostUninstalled', detect_only: 'detectOnly',
  executable_proof_too_large: 'executableProofTooLarge',
  executable_metadata_unavailable: 'executableMetadataUnavailable',
  release_entry_missing: 'releaseEntryMissing',
  release_mode_detect_only: 'releaseModeDetectOnly',
  release_distribution_not_accepted: 'releaseDistributionNotAccepted',
  release_version_unverified: 'releaseVersionUnverified',
  release_version_not_accepted: 'releaseVersionNotAccepted',
  release_artifact_not_accepted: 'releaseArtifactNotAccepted',
  source_verification_pending: 'sourceVerificationPending',
  source_not_official: 'sourceNotOfficial',
  source_confirmation_required: 'sourceConfirmationRequired',
  custom_config_owned_by_discovered_host: 'customConfigOwnedByDiscoveredHost',
}

const EVENT_TITLES: Readonly<Record<string, { key: string; fallback: string }>> = {
  auto_repair_circuit_reset: {
    key: 'agent.managed.event.autoRepairCircuitReset',
    fallback: 'Automatic repair was re-enabled',
  },
  automatic_connection_completed: {
    key: 'agent.managed.event.automaticConnectionCompleted',
    fallback: 'Connected automatically; disconnect it in the details if you do not want it',
  },
  connection_auto_recovered: {
    key: 'agent.managed.event.connectionAutoRecovered',
    fallback: 'The connection was recovered automatically; start a new session to use it',
  },
  artifact_auto_restored: {
    key: 'agent.managed.event.artifactAutoRestored',
    fallback: 'A deleted configuration was automatically restored',
  },
  host_probe_uncertain: {
    key: 'agent.managed.event.hostProbeUncertain',
    fallback: 'The Agent could not be checked reliably',
  },
  legacy_connection_adopted: {
    key: 'agent.managed.event.legacyConnectionAdopted',
    fallback: 'An existing Tide Mind connection was recognized',
  },
  legacy_connection_needs_confirmation: {
    key: 'agent.managed.event.legacyConnectionNeedsConfirmation',
    fallback: 'An existing connection needs confirmation',
  },
  legacy_adoption_scan_failed: {
    key: 'agent.managed.event.legacyAdoptionScanFailed',
    fallback: 'Existing connections could not be checked',
  },
  user_confirmed_guided_removal: {
    key: 'agent.managed.event.userConfirmedGuidedRemoval',
    fallback: 'A guided removal was confirmed by the user',
  },
}

const ACCESS_KEYS: Readonly<Record<ManagedAccessLevel, string>> = {
  complete: 'agent.managed.access.complete',
  basic: 'agent.managed.access.basic',
  partial: 'agent.managed.access.partial',
  unconnected: 'agent.managed.access.unconnected',
}

const ACCESS_INFO_KEYS: Readonly<Record<ManagedAccessLevel, string>> = {
  complete: 'agent.managed.accessInfo.complete',
  basic: 'agent.managed.accessInfo.basic',
  partial: 'agent.managed.accessInfo.partial',
  unconnected: 'agent.managed.accessInfo.unconnected',
}

const COMPONENT_KEYS: Readonly<Record<ManagedComponentKey, string>> = {
  instruction: 'agent.managed.component.instruction',
  memory_tools: 'agent.managed.component.memoryTools',
  lifecycle: 'agent.managed.component.lifecycle',
}

const COMPONENT_STATUS: Readonly<Record<ManagedComponentStatus, PresentationToken>> = {
  verified: { labelKey: 'agent.managed.componentStatus.verified', tone: 'green' },
  configured: { labelKey: 'agent.managed.componentStatus.configured', tone: 'blue' },
  verification_stale: { labelKey: 'agent.managed.componentStatus.stale', tone: 'gray' },
  new_session: { labelKey: 'agent.managed.componentStatus.needsSession', tone: 'amber' },
  confirmation_required: { labelKey: 'agent.managed.componentStatus.needsConfirmation', tone: 'amber' },
  missing: { labelKey: 'agent.managed.componentStatus.missing', tone: 'red' },
  conflict: { labelKey: 'agent.managed.componentStatus.conflict', tone: 'red' },
  unsupported: { labelKey: 'agent.managed.componentStatus.unsupported', tone: 'gray' },
  unconnected: { labelKey: 'agent.managed.componentStatus.unconnected', tone: 'gray' },
}

export const STATUS_SORT_PRIORITY: Readonly<Record<ManagedStatusGroup, number>> = {
  needs_attention: 0,
  awaiting_connection: 1,
  awaiting_verification: 2,
  processing: 3,
  limited: 4,
  paused: 5,
  available: 6,
  disconnected: 7,
}

export function statusPresentation(status: ManagedStatusGroup): PresentationToken {
  return STATUS_TOKENS[status]
}

export function statusReasonKey(reason: string): string {
  const suffix = REASON_KEY_BY_VALUE[reason]
  return suffix ? `agent.managed.reason.${suffix}` : 'agent.managed.reason.unknown'
}

/**
 * Service/IPC failures carry stable reason codes inside their message (IPC wraps
 * the original Error text). Returns the first known status reason, if any.
 */
export function knownReasonCodeIn(message: string): string | null {
  const match = message.match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/g) ?? []
  return match.find(token => Object.hasOwn(REASON_KEY_BY_VALUE, token)) ?? null
}

/**
 * Honest host-side deactivation wording: a stopped bridge or read-back absence
 * never claims that an already running host has unloaded Tide Mind components.
 */
export function deactivationNoticeKey(installation: Pick<ManagedInstallationDto, 'deactivation'>): string | null {
  const deactivation = installation.deactivation
  if (!deactivation) return null
  if (deactivation.hostComponents === 'deactivated_verified') return 'agent.managed.deactivation.deactivatedVerified'
  if (deactivation.hostComponents === 'awaiting_reload') return 'agent.managed.deactivation.awaitingReload'
  if (deactivation.bridge === 'stopped') return 'agent.managed.deactivation.bridgeStopped'
  return null
}

/** Write eligibility can be temporarily withheld without undoing connection facts. */
export function isTemporaryManagementBlock(reason: string): boolean {
  return ['source_verification_pending', 'executable_metadata_unavailable'].includes(reason)
}

const CONNECTED_TOKEN: PresentationToken = { labelKey: 'agent.managed.status.connected', tone: 'green' }

/**
 * What the user needs to know is whether memory is being served. Limited
 * capability, a pending first use and a user-paused maintenance all still serve
 * it; an open repair circuit needs the user.
 */
export function connectionStatusPresentation(group: ManagedStatusGroup, reason: string, bridgeStopped = false): PresentationToken {
  // A Skill alone serves no memory, and neither does a stopped bridge.
  if (bridgeStopped || reason === 'instruction_only') return statusPresentation(group)
  if (group === 'available' || group === 'limited' || group === 'awaiting_verification') return CONNECTED_TOKEN
  if (group === 'paused' && reason === 'user_disabled') return CONNECTED_TOKEN
  if (group === 'paused' && reason === 'circuit_breaker') return STATUS_TOKENS.needs_attention
  return statusPresentation(group)
}

export function managementStatusPresentation(group: ManagedStatusGroup, reason: string, detectOnly: boolean, bridgeStopped = false): PresentationToken {
  if (!detectOnly || group === 'needs_attention') return connectionStatusPresentation(group, reason, bridgeStopped)
  if (!isTemporaryManagementBlock(reason)) return { labelKey: 'agent.managed.supportMode.detectable', tone: 'gray' }
  if (['available', 'awaiting_verification', 'processing', 'paused'].includes(group)) return connectionStatusPresentation(group, reason, bridgeStopped)
  return { labelKey: 'agent.managed.checkPending', tone: 'blue' }
}

/** The one-line note under a connection: when it was last used, or why it has not been. */
export function connectionSubtitleKey(group: ManagedStatusGroup, reason: string, hasActivity: boolean, bridgeStopped = false): string | null {
  if (bridgeStopped || reason === 'instruction_only') return null
  if (group === 'paused' && reason === 'user_disabled') return 'agent.managed.maintenancePaused'
  if (!hasActivity && (group === 'available' || group === 'limited' || group === 'awaiting_verification')) return 'agent.managed.awaitingFirstUse'
  return null
}

export function managementUnavailableHelpKey(reason: string): string {
  return reason === 'executable_proof_too_large'
    || reason === 'executable_metadata_unavailable'
    || reason === 'release_entry_missing'
    || reason === 'release_mode_detect_only'
    || reason === 'release_distribution_not_accepted'
    || reason === 'release_version_unverified'
    || reason === 'release_version_not_accepted'
    || reason === 'release_artifact_not_accepted'
    || reason === 'source_verification_pending'
    || reason === 'source_not_official'
    || reason === 'source_confirmation_required'
    ? statusReasonKey(reason)
    : 'agent.managed.supportMode.detectableHelp'
}

export function eventTitle(eventKind: string): { key: string; fallback: string } {
  return EVENT_TITLES[eventKind] ?? {
    key: 'agent.managed.event.activity',
    fallback: 'Agent connection activity',
  }
}

export function accessLabelKey(level: ManagedAccessLevel, historical: boolean): string {
  return historical ? `agent.managed.accessHistorical.${level}` : ACCESS_KEYS[level]
}

export function accessInfoKey(level: ManagedAccessLevel): string {
  return ACCESS_INFO_KEYS[level]
}

export function componentLabelKey(key: ManagedComponentKey): string {
  return COMPONENT_KEYS[key]
}

export function componentStatusPresentation(status: ManagedComponentStatus): PresentationToken {
  return COMPONENT_STATUS[status]
}

/** List rows show four states only: effective, configured, needs action, unsupported. */
export function componentSummaryPresentation(status: ManagedComponentStatus, maintenancePaused = false): PresentationToken {
  // While the user has paused maintenance an unmaintained part is their choice, not a fault.
  if (status === 'configured' || status === 'verification_stale' || status === 'new_session' || (maintenancePaused && status === 'missing')) {
    return { labelKey: 'agent.managed.componentStatus.configured', tone: 'gray' }
  }
  if (status === 'confirmation_required' || status === 'missing' || status === 'conflict') {
    return { labelKey: 'agent.managed.componentStatus.needsAction', tone: 'amber' }
  }
  return COMPONENT_STATUS[status]
}

export interface RequiredUserActionPresentation {
  labelKey: string
  count?: number
  componentKey?: ManagedComponentKey
}

export function requiredUserActionPresentation(action: string): RequiredUserActionPresentation {
  const [kind, detail] = action.split(':', 2)
  const count = Number.parseInt(detail ?? '', 10)
  if (kind === 'confirm_enable_existing_zcode_hooks') {
    return {
      labelKey: 'agent.managed.userAction.enableExistingZcodeHooks',
      count: Number.isFinite(count) ? count : 1,
    }
  }
  if (kind === 'confirm_disable_shared_zcode_hooks') {
    return {
      labelKey: 'agent.managed.userAction.disableSharedZcodeHooks',
      count: Number.isFinite(count) ? count : 1,
    }
  }
  const exact: Readonly<Record<string, string>> = {
    qwenwork_mcp_gui_connect_required: 'agent.managed.userAction.qwenWorkConnect',
    qwenwork_mcp_gui_disconnect_required: 'agent.managed.userAction.qwenWorkDisconnect',
    claude_cowork_plugin_upload_required: 'agent.managed.userAction.claudeCoworkUpload',
    claude_cowork_plugin_remove_required: 'agent.managed.userAction.claudeCoworkRemove',
    codex_hook_trust_required: 'agent.managed.userAction.codexHookTrust',
    codex_hook_trust_binding_unavailable: 'agent.managed.userAction.codexHookTrustUnavailable',
    codex_hook_trust_verification_unavailable: 'agent.managed.userAction.codexHookTrustUnavailable',
    manually_remove_owned_document: 'agent.managed.userAction.manualDocumentRemoval',
    host_manual_removal_required: 'agent.managed.userAction.hostManualRemoval',
    review_antigravity_mcp_disabled: 'agent.managed.userAction.antigravityMcpDisabled',
    review_antigravity_tool_filter: 'agent.managed.userAction.antigravityToolFilter',
    review_antigravity_hook_disabled: 'agent.managed.userAction.antigravityHookDisabled',
  }
  const exactLabelKey = Object.hasOwn(exact, kind) ? exact[kind] : undefined
  if (exactLabelKey) return { labelKey: exactLabelKey }
  if (kind === 'component_requires_other_projection') {
    const componentKey = detail === 'instruction' || detail === 'memory_tools' || detail === 'lifecycle'
      ? detail
      : undefined
    return {
      labelKey: componentKey
        ? 'agent.managed.userAction.componentRequiresOtherProjection'
        : 'agent.managed.userAction.manualReview',
      ...(componentKey ? { componentKey } : {}),
    }
  }
  return { labelKey: 'agent.managed.userAction.manualReview' }
}

export function requiredUserActionDetailKey(action: AgentIntegrationRequiredUserActionDto): string {
  switch (action.kind) {
    case 'codex_hook_trust':
      return `${action.kind}:${action.hookKeyHash}`
    case 'claude_cowork_plugin_upload':
      return `${action.kind}:${action.operation}:${action.packageHash}`
    case 'qwenwork_mcp_gui':
    case 'custom_mcp_import':
      return `${action.kind}:${action.operation}:${action.connectorConfigurationHash}`
    case 'mcp_activation':
      return `${action.kind}:${action.hostVariant}:${action.serverName}:${action.reason}`
    case 'manual_file_removal':
      return `${action.kind}:${action.componentKey}:${action.ownedFragmentHash}`
    case 'kimi_instruction_conflict':
      return `${action.kind}:${action.reason}:${action.sourceLabel}:${action.targetLabel}`
    case 'manual_host_removal':
      return `${action.kind}:${action.componentKeys.join(',')}:${action.ownershipKey}`
  }
}

export type CustomApplyOutcome = 'committed' | 'awaiting_verification' | 'needs_recovery' | 'failed'

export function customApplyOutcome(result: AgentIntegrationApplyResultDto): CustomApplyOutcome {
  if (result.results.some(item => item.status === 'needs_recovery')) return 'needs_recovery'
  if (result.results.length === 0 || result.results.some(item => (
    item.status === 'failed'
    || item.status === 'interrupted'
    || item.status === 'paused'
    || item.status === 'awaiting_consent'
    || item.status === 'superseded'
  ))) return 'failed'
  if (result.results.some(item => item.status === 'awaiting_verification')) return 'awaiting_verification'
  return 'committed'
}

export function isValidCustomSelectorKey(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value)
    && value !== '__proto__'
    && value !== 'prototype'
    && value !== 'constructor'
}

export function primaryInstallation(
  family: ManagedProductFamilyDto,
  snapshot: ManagedSnapshotDto,
): ManagedInstallationDto {
  return primaryMember(installationsForFamily(family, snapshot))
}

export function primaryMember(members: readonly ManagedInstallationDto[]): ManagedInstallationDto {
  return [...members].sort((left, right) =>
    STATUS_SORT_PRIORITY[left.statusGroup] - STATUS_SORT_PRIORITY[right.statusGroup]
      || (left.profileLabel ?? '').localeCompare(right.profileLabel ?? ''),
  )[0]
}

export function sortProductFamilies(
  products: readonly ManagedProductFamilyDto[],
  snapshot: ManagedSnapshotDto,
): ManagedProductFamilyDto[] {
  return [...products].sort((left, right) => {
    const leftInstallation = primaryInstallation(left, snapshot)
    const rightInstallation = primaryInstallation(right, snapshot)
    return STATUS_SORT_PRIORITY[leftInstallation.statusGroup] - STATUS_SORT_PRIORITY[rightInstallation.statusGroup]
      || left.displayName.localeCompare(right.displayName)
  })
}

export interface SnapshotSummary {
  productCount: number
  installationCount: number
  availableCount: number
  pendingCount: number
  attentionCount: number
}

/** Current actionable state only: historical events and optional hosts are not incidents. */
export function installationNeedsAction(installation: ManagedInstallationDto): boolean {
  if (installation.statusGroup === 'needs_attention') return true
  return installation.desiredState === 'managed' && installation.components.some(component =>
    ['missing', 'conflict', 'verification_stale', 'new_session', 'confirmation_required'].includes(component.state),
  )
}

export function installationNoticeKey(installation: ManagedInstallationDto): string {
  return JSON.stringify([installation.id, installation.version, installation.statusGroup,
    installation.statusReason, installation.components.map(component => [component.key, component.state])])
}

export function summarizeSnapshot(snapshot: ManagedSnapshotDto): SnapshotSummary {
  return {
    productCount: snapshot.summary.familyCount,
    installationCount: snapshot.summary.installationCount,
    availableCount: snapshot.summary.availableCount,
    // Detect-only catalog entries remain visible, but must never advertise a
    // connect flow which production has deliberately gated off.
    pendingCount: snapshot.summary.awaitingConnectionCount,
    attentionCount: snapshot.summary.needsAttentionCount,
  }
}

export interface AggregatedAccess {
  kind: 'uniform' | 'mixed'
  level?: ManagedAccessLevel
  historical: boolean
  counts: Partial<Record<ManagedAccessLevel, number>>
}

export function aggregateAccess(installations: readonly ManagedInstallationDto[]): AggregatedAccess {
  const counts: Partial<Record<ManagedAccessLevel, number>> = {}
  for (const installation of installations) {
    counts[installation.accessLevel] = (counts[installation.accessLevel] ?? 0) + 1
  }
  const levels = Object.keys(counts) as ManagedAccessLevel[]
  const historical = installations.some(installation => installation.accessIsHistorical)
  if (levels.length === 1 && installations.every(item => item.accessIsHistorical === historical)) {
    return { kind: 'uniform', level: levels[0], historical, counts }
  }
  return { kind: 'mixed', historical, counts }
}

export interface AggregatedComponent {
  key: ManagedComponentKey
  kind: 'uniform' | 'mixed'
  status?: ManagedComponentStatus
  counts: Partial<Record<ManagedComponentStatus, number>>
}

export function aggregateComponents(
  installations: readonly ManagedInstallationDto[],
): AggregatedComponent[] {
  return (['instruction', 'memory_tools', 'lifecycle'] as const).map(key => {
    const counts: Partial<Record<ManagedComponentStatus, number>> = {}
    for (const installation of installations) {
      const state = installation.components.find(component => component.key === key)?.state ?? 'unsupported'
      counts[state] = (counts[state] ?? 0) + 1
    }
    const states = Object.keys(counts) as ManagedComponentStatus[]
    return states.length === 1
      ? { key, kind: 'uniform', status: states[0], counts }
      : { key, kind: 'mixed', counts }
  })
}

/** Renderer receives redacted labels; this is a final accidental-secret guard. */
export function safeDisplayTarget(value: string | null | undefined): string {
  if (!value) return '—'
  return value
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, '$1•••@')
    .replace(/([?&](?:token|key|secret|password)=)[^&#\s]+/giu, '$1•••')
}

export function canShowGreenAvailability(installation: ManagedInstallationDto): boolean {
  if (installation.statusGroup !== 'available' || installation.accessIsHistorical) return false
  const memoryTools = installation.components.find(component => component.key === 'memory_tools')
  return memoryTools?.state === 'verified'
}

export function matchesSupportQuery(product: AgentIntegrationSupportProductDto, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase()
  if (!normalizedQuery) return true
  return [product.displayName, ...(product.searchTerms ?? []), ...product.variants.map(variant => variant.displayName)]
    .some(label => label.toLocaleLowerCase().includes(normalizedQuery))
}

/** Domain evidence stays in the shared summary; it must not turn into host evidence. */
export function canReuseSharedComponentVerification(
  component: AgentIntegrationComponentDto | undefined,
  shared: AgentIntegrationComponentDto | undefined,
): boolean {
  return Boolean(component && shared && component.key === shared.key
    && component.key !== 'lifecycle'
    && component.evidenceScope !== 'configuration_domain'
    && shared.evidenceScope !== 'configuration_domain'
    && component.configurationVerified
    && ['configured', 'verification_stale', 'verified'].includes(component.state)
    && component.configurationFingerprint
    && component.configurationFingerprint === shared.configurationFingerprint
    && shared.state === 'verified')
}

export function isStartupOnlyComponent(component: AgentIntegrationComponentDto | undefined): boolean {
  return component?.key === 'lifecycle' && component.supportedSignals?.length === 1
    && component.supportedSignals[0] === 'session_start'
}

export function antigravityUsageKey(hostVariant: string): string {
  return hostVariant === 'antigravity-app'
    ? 'agent.managed.antigravity.appUsage'
    : 'agent.managed.antigravity.usage'
}

export function hasHostRecognition(component: AgentIntegrationComponentDto | undefined): boolean {
  return Boolean(component?.evidenceScope !== 'configuration_domain'
    && component?.hostRecognitionVerified && !component.hostRecognitionRejected)
}

export function canReuseSharedHostRecognition(
  component: AgentIntegrationComponentDto | undefined,
  shared: AgentIntegrationComponentDto | undefined,
): boolean {
  return Boolean(component?.evidenceScope !== 'configuration_domain'
    && hasHostRecognition(shared) && shared?.configurationFingerprint
    && shared.configurationFingerprint === component?.configurationFingerprint)
}

export interface ExecutionSummary {
  total: number
  committed: number
  awaitingVerification: number
  superseded: number
  failed: number
  needsRecovery: number
  interrupted: number
  otherAttention: number
  needsAttention: number
}

export function summarizeExecutionResults(results: AgentIntegrationApplyResultDto['results']): ExecutionSummary {
  const failed = results.filter(item => item.status === 'failed').length
  const needsRecovery = results.filter(item => item.status === 'needs_recovery').length
  const interrupted = results.filter(item => item.status === 'interrupted').length
  const otherAttention = results.filter(item => (
    item.status !== 'committed'
    && item.status !== 'awaiting_verification'
    && item.status !== 'superseded'
    && item.status !== 'failed'
    && item.status !== 'needs_recovery'
    && item.status !== 'interrupted'
  )).length
  return {
    total: results.length,
    committed: results.filter(item => item.status === 'committed').length,
    awaitingVerification: results.filter(item => item.status === 'awaiting_verification').length,
    superseded: results.filter(item => item.status === 'superseded').length,
    failed,
    needsRecovery,
    interrupted,
    otherAttention,
    needsAttention: failed + needsRecovery + interrupted + otherAttention,
  }
}

export function executionInstallationIds(
  results: AgentIntegrationApplyResultDto['results'],
  status: AgentIntegrationApplyResultDto['results'][number]['status'],
): string[] {
  return results.filter(item => item.status === status).map(item => item.installationId)
}

export function canCloseBatchDialog(loading: boolean): boolean {
  return !loading
}

export function nextRovingTabIndex(current: number, total: number, key: string): number | null {
  if (total <= 0) return null
  if (key === 'ArrowRight' || key === 'ArrowDown') return (current + 1) % total
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (current - 1 + total) % total
  if (key === 'Home') return 0
  if (key === 'End') return total - 1
  return null
}

export function detailFocusDestination(
  pendingInstallationId: string | null,
  currentInstallationId: string,
  outcome: 'success' | 'failure',
): 'tab' | 'retry' | null {
  if (!pendingInstallationId || pendingInstallationId !== currentInstallationId) return null
  return outcome === 'success' ? 'tab' : 'retry'
}
