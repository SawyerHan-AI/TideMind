import type {
  AgentData,
  CloudStatusData,
  DashboardActivity,
  DashboardMetrics,
  DashboardTags,
  ExplorerFilter,
  GateStatus,
  GraphLinkData,
  GraphNodeData,
  LinkData,
  NodeData,
  OperationData,
  StructureHole,
  TimelineEvent,
  TokenUsageData,
  TokenUsageFilteredData,
  UsageData,
  VersionData,
} from './api'

export type PluginClientType = 'claude-code' | 'cowork' | 'cursor' | 'codex' | 'windsurf' | 'openclaw' | 'gemini' | 'kimi-code'

export type UpdaterState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'up-to-date'; version: string }
  | { status: 'available'; version: string; releaseNotes?: string; mandatory: boolean }
  | { status: 'downloading'; version: string; percent: number; transferred: number; total: number }
  | { status: 'downloaded'; version: string; releaseNotes?: string; mandatory: boolean }
  | { status: 'error'; message: string }
  | { status: 'signature-invalid'; version: string; releaseUrl?: string }
  | { status: 'staged-out'; version: string }
  /**
   * release-pending: cloud-server manifest 已经标了新版本(verifier 验签通过),
   * 但 electron-updater 在 GitHub Releases 那边还看不到对应 release(刚 publish
   * 的 release 在 CDN 全球同步、CI assets 还在上传等等)。
   *
   * 跟 signature-invalid 区分:不是供应链问题,只是"快了但没到位"。UX 文案
   * 用 "rolling out, check back later",不要红色危险标识。
   *
   * 跟 staged-out 区分:staged-out 是灰度算法判定当前用户不在批次(可能永远
   * 拿不到这一版),release-pending 是 GitHub 端还没就绪(几分钟到一两小时
   * 必到)。scheduler 4h 周期下次跑就能拿到。
   */
  | { status: 'release-pending'; version: string }

/**
 * 笔记源初始化会话快照（与主进程 InitSessionSnapshot 对齐）。
 * 不在主进程类型基础上 import，是因为 client/electron 与 client/src 的 tsconfig
 * 边界不同；保持文档一致即可。
 */
export type NoteSourceInitStatus = 'idle' | 'running' | 'aborting' | 'aborted' | 'error' | 'done'
export type NoteSourceInitAbortReason = 'user' | 'stuck' | 'navigation' | 'shutdown'
export interface CloudDeviceListData {
  devices: Array<{
    id: string
    name: string
    device_type: string | null
    app_version: string | null
    last_seen: string | null
    is_primary: boolean
    online: boolean
  }>
  thisDeviceId: string | null
  primaryDeviceId: string | null
  /** 云端尚未支持主设备：只读展示。 */
  cloudNotUpgraded: boolean
  /** 本机在云端的注册状态。device_limit = 账号的设备数已达上限，本机没有注册。 */
  registration: 'registered' | 'device_limit' | 'unavailable'
  /** 设备数上限；只在 device_limit 且云端给出数值时有值。 */
  deviceLimit: number | null
}

export interface NoteSourceInitSnapshot {
  sourceId: string
  toolType: 'logseq' | 'obsidian' | 'apple-notes' | 'notion'
  status: NoteSourceInitStatus
  progress: {
    phase: number
    phaseName: string
    current: number
    total: number
    startedAt: string | null
  }
  error: string | null
  abortReason: NoteSourceInitAbortReason | null
  report: Record<string, unknown> | null
  canStart: boolean
  canAbort: boolean
  canDiscard: boolean
}

/** Result of a CLI environment check / model catalog refresh (connections:check-environment). */
export interface CliEnvironmentCheckResult {
  status: string
  cliPath?: string
  cliVersion?: string
  authMethod?: string
  capabilityStatus?: string
  scopeState?: 'known' | 'unknown'
  scopeLabel?: string | null
  catalog?: {
    status: 'refreshed' | 'unsupported' | 'failed' | 'discarded'
    source: 'codex_app_server' | 'claude_aliases' | 'unsupported' | null
    count: number
    fetchedAt: string | null
    errorKind: string | null
  }
  checkedAt?: string
  error?: { kind: string; message: string; copyCommand?: string }
}

export type ResumeFutureCallsResult =
  | { status: 'untested'; resolvedInvocationCount: number }
  | { status: 'blocked'; reason: 'confirmation_required' | 'not_ambiguous'
      | 'operation_in_progress' | 'previous_work_active' | 'process_exit_unconfirmed' | 'environment_check_failed'
      | 'binding_unconfirmed' | 'binding_changed' | 'state_changed' | 'cancelled' | 'recovery_failed' }

export interface CatalogModelItem {
  id: string
  invocationId: string
  displayName: string
  kind: 'model' | 'alias'
  isDefault: boolean
  hidden: boolean
  upgrade: string | null
  retirementAt: number | null
  reasoningEfforts: string[]
}

export type ModelSelectionModeDto = 'follow_default' | 'alias' | 'pinned_id'

export interface ModelObservationDto {
  modelId: string
  scopeKey: string
  authEpoch: number
  selectionMode: ModelSelectionModeDto
  lastOutcome: 'success' | 'mismatch' | 'model_rejected' | 'temporary_failure'
    | 'connection_failure' | 'unclassified_failure' | 'ambiguous'
  errorKind: string | null
  errorMessage: string | null
  actualModel: string | null
  lastSource: 'business' | 'test'
  lastSuccessAt: string | null
  lastFailureAt: string | null
  backoffUntil: string | null
  updatedAt: string
}

export type ModelAdmissionDto =
  | { allowed: true; selectionMode: ModelSelectionModeDto; firstCall: boolean }
  | {
      allowed: false
      selectionMode: ModelSelectionModeDto
      reason: 'connection_busy' | 'connection_unavailable' | 'ambiguous_outcome' | 'scope_unknown'
        | 'invalid_model_id' | 'model_rejected' | 'model_mismatch' | 'backoff'
      retryAt?: string
    }

/** connections:models — catalog, auth binding, observations and in-use routes. */
export interface ConnectionModelsView {
  connectionId: string
  providerType: string
  binding: {
    scopeState: 'known' | 'unknown'
    authEpoch: number
    observedAt: string
    epochStartedAt: string
    epochReason: string | null
  } | null
  catalog: {
    source: 'codex_app_server' | 'claude_aliases' | 'unsupported'
    revision: number
    items: CatalogModelItem[]
    defaultModelId: string | null
    fetchedAt: string
    lastAttemptAt: string | null
    lastAttemptErrorKind: string | null
    lastAttemptError: string | null
  } | null
  catalogAgeMs: number | null
  catalogStale: boolean
  catalogOutdated: boolean
  observations: ModelObservationDto[]
  history: ModelObservationDto[]
  inUse: Array<{
    tier: 'light' | 'standard' | 'heavy'
    modelId: string
    selectionMode: ModelSelectionModeDto
    admission: ModelAdmissionDto
    observation: ModelObservationDto | null
  }>
}

export interface LLMHealthSnapshot {
  /** 'closed' = LLM 工作正常; 'open' = 熔断中（冷却到期前跳过 LLM 任务）; 'half-open' = 冷却到期，准备放探测任务 */
  circuitState: 'closed' | 'open' | 'half-open'
  /** 当前累计连续失败次数（成功后清零） */
  failures: number
  /** 熔断器打开时间戳（ms）；未打开时为 0 */
  openedAt: number
  /** 当前熔断器冷却时长（ms） */
  cooldownMs: number
  /** 上次 LLM 调用成功的时间戳（ms）；从未成功过为 0 */
  lastTestSuccessAt?: number
  lastSuccessAt: number
  /** 上次失败错误消息（截断 500 字符）；从未失败为 null */
  lastError: string | null
  /** 上次失败时间戳（ms）；从未失败为 0 */
  lastErrorAt: number
  availableCount?: number
  needsAttentionCount?: number
  errors?: Array<{
    connectionId: string
    connectionName?: string
    providerType: string
    kind: string
    message: string
    needsUserAction: boolean
    occurredAt: number
    retryAt?: number | null
    circuitState?: 'closed' | 'open' | 'half-open'
    openedAt?: number | null
    cooldownMs?: number
    affectedTiers?: Array<'light' | 'standard' | 'heavy'>
  }>
  routeFaults?: Array<{
    tier: 'light' | 'standard' | 'heavy'
    connectionId: string
    connectionName: string
    modelId: string
    reason: string
    retryAt: string | null
    observedAt: string | null
    message: string | null
  }>
  activeTask?: { taskId: string; tier: string; connectionId: string } | null
  metabolismWorkerDegradedReason?: string | null
}

export interface PluginStatusResult {
  exists: boolean
  clientType?: PluginClientType
  pluginDir?: string
  tools?: string[]
  skillFile?: string
  generatedAt?: string
  skillOutdated?: boolean
  skillOutputPath?: string
  skillOutputExists?: boolean
  desktopConfigWritten?: boolean
  cursorConfigWritten?: boolean
  codexConfigWritten?: boolean
  windsurfConfigWritten?: boolean
  openclawConfigWritten?: boolean
  kimiConfigWritten?: boolean
  hooksConfigured?: boolean
  skillDirWritten?: boolean
  stagingExists?: boolean
  installedExists?: boolean
  registered?: boolean | null
}

export type AgentIntegrationAccessLevel = 'complete' | 'basic' | 'partial' | 'unconnected'
export type AgentIntegrationStatusGroup =
  | 'available'
  | 'limited'
  | 'awaiting_connection'
  | 'awaiting_verification'
  | 'processing'
  | 'needs_attention'
  | 'paused'
  | 'disconnected'
export type AgentIntegrationComponentKey = 'instruction' | 'memory_tools' | 'lifecycle'
export type AgentIntegrationComponentState =
  | 'verified'
  | 'configured'
  | 'verification_stale'
  | 'new_session'
  | 'confirmation_required'
  | 'missing'
  | 'conflict'
  | 'unsupported'
  | 'unconnected'

export interface AgentIntegrationComponentDto {
  key: AgentIntegrationComponentKey
  state: AgentIntegrationComponentState
  implementationTypes: string[]
  targetLabel: string | null
  lastVerifiedAt: string | null
  /** Shared configuration activity does not identify an individual consuming host. */
  evidenceScope?: 'configuration_domain' | 'host'
  /** Only the lifecycle behavior declared by the released host contract. */
  supportedSignals?: string[]
  /** Configuration and host recognition are separate from complete runtime activity. */
  configurationFingerprint?: string
  configurationVerified?: boolean
  /** Configuration readback is not a real tool-call or individual host receipt. */
  configurationCheck?: { kind: 'semantic'; observedAt: string }
  configurationAppliedAt?: string | null
  hostRecognitionVerified?: boolean
  hostRecognitionRejected?: boolean
  hostRecognitionObservedAt?: string | null
}

export interface AgentIntegrationAuthenticationDto {
  status: 'not_checked' | 'checking' | 'authenticated' | 'explicitly_unauthenticated' | 'unsupported' | 'unavailable' | 'cancelled'
  billing: 'confirmed_subscription' | 'metered' | 'unknown'
  reason: string
  checkedAt: string | null
}

export interface AgentIntegrationDiagnosticDto {
  lastTestAt?: string | null
  status: 'checking' | 'passed' | 'waiting' | 'uncertain' | 'cancelled'
  reason: string
  runId: string | null
}

export interface AgentIntegrationInstallationDto {
  diagnostic?: AgentIntegrationDiagnosticDto
  authentication?: AgentIntegrationAuthenticationDto
  automaticConnectionEnabled?: boolean
  id: string
  familyId: string
  hostVariant: string
  variantLabel: string
  displayName: string
  profileLabel: string | null
  version: string | null
  desiredState: 'unmanaged' | 'managed' | 'disabled' | 'removed'
  /** True only when the production composition has an enabled, writable adapter for this host. */
  manageable: boolean
  /**
   * True when a disconnect is available even though the host is not manageable:
   * its source is not (or no longer) trusted but Tide Mind owns something to revoke
   * (design §3.5). Such a disconnect never runs the host's programs.
   */
  disconnectable?: boolean
  statusGroup: AgentIntegrationStatusGroup
  statusReason: string
  accessLevel: AgentIntegrationAccessLevel
  accessIsHistorical: boolean
  components: AgentIntegrationComponentDto[]
  unreadEventCount: number
  lastDetectedAt: string | null
  lastVerifiedAt: string | null
  lastRepairedAt: string | null
  /** Latest still-valid runtime evidence bound to this exact managed Installation. */
  lastRealUseAt: string | null
  /** Another Installation whose managed configuration this entry point reads (e.g. a CLI next to its desktop app). */
  configurationOwnerId?: string
  /** Shared carrier activity is not exact per-host verification. */
  sharedConnection?: {
    memberCount: number
    status: 'waiting_for_call' | 'call_observed' | 'inactive'
    evidenceAt: string | null
  }
  /**
   * Three independent deactivation facts (design §3.5): pausing maintenance,
   * stopping the Tide Mind bridge, and the host-side component state. Only a
   * read-back plus a host reload marks host components as deactivated.
   */
  deactivation?: AgentIntegrationDeactivationDto
  /** Source evidence is separate from configuration, host loading and real calls. */
  sourceVerification?: {
    state: 'trusted' | 'pending' | 'confirmation_required' | 'rejected' | 'user_managed'
    evidence: 'tested_sample' | 'signed_identity' | 'npm_registry' | 'npm_registry_cache' | 'none'
    checkedAt: string | null
    task?: {
      state: 'queued' | 'checking' | 'verified' | 'mismatch' | 'unavailable' | 'unsupported' | 'stopped'
      reason?: string
      retryAt?: string
    }
  }
}

export interface AgentIntegrationDeactivationDto {
  maintenance: 'active' | 'paused'
  bridge: 'serving' | 'stopped'
  hostComponents: 'loaded_unknown' | 'awaiting_reload' | 'deactivated_verified'
}

export interface AgentIntegrationConnectionDto {
  diagnostic?: AgentIntegrationDiagnosticDto
  id: string
  familyId: string
  displayName: string
  installationIds: string[]
  shared: boolean
  bindingGeneration: number | null
  configurationRevision: string
  statusGroup: AgentIntegrationStatusGroup
  statusReason: string
  components: AgentIntegrationComponentDto[]
  /** Successful read call + accepted write request; not a storage/semantic-quality claim. */
  memoryCallsVerified: boolean
  maintenance: 'active' | 'paused' | 'unmanaged'
  intentRevision: number
  intentState: 'active' | 'paused' | 'disconnected'
  actionInstallationIds: string[]
  attentionReason: string | null
  issue: { eventId: string; reason: string; dismissed: boolean } | null
  lastRealUseAt: string | null
}

export interface AgentIntegrationFamilyDto {
  id: string
  displayName: string
  installationIds: string[]
  statusGroup: AgentIntegrationStatusGroup
  accessLevels: AgentIntegrationAccessLevel[]
  needsAttentionCount: number
  unreadEventCount: number
}

export interface AgentIntegrationSnapshotDto {
  automaticConnectionsEnabled?: boolean
  /** Present only in the hermetic visual-audit harness; never a host verification claim. */
  fixtureMode?: 'isolated_ui_audit'
  /** Signed-build integration policy; emergency/invalid modes are user-visible. */
  releasePolicy?: {
    manifestVersion: string
    mode: 'active' | 'emergency_read_only' | 'invalid_manifest'
    customLocalAgentEnabled: boolean
    diagnostics: string[]
  }
  /** Confirmed-uninstalled Installations retained for read-only audit/history views. */
  historyInstallations: AgentIntegrationInstallationDto[]
  families: AgentIntegrationFamilyDto[]
  connections: AgentIntegrationConnectionDto[]
  installations: AgentIntegrationInstallationDto[]
  summary: {
    familyCount: number
    installationCount: number
    availableCount: number
    needsAttentionCount: number
    awaitingConnectionCount: number
  }
  lastScanAt: string | null
  scanProgress?: {
    phase: 'idle' | 'discovery' | 'maintenance' | 'failed'
    startedAt: string | null
    completedAt: string | null
  }
}

export interface AgentIntegrationSourceRetryDto {
  status: 'started' | 'in_progress' | 'throttled' | 'unsupported' | 'not_needed' | 'stopped' | 'unavailable'
  retryAt?: string
}

export interface AgentIntegrationScanResultDto {
  snapshot: AgentIntegrationSnapshotDto
  detectedCount: number
  newlyDiscoveredCount: number
  unresolved: Array<{ hostVariants: string[]; reason: string; summary: string }>
}

export interface AgentIntegrationPlanTargetDto {
  componentKey: AgentIntegrationComponentKey
  action: 'create' | 'update' | 'remove' | 'detach' | 'invoke'
  scope: 'user' | 'project' | 'system' | 'other'
  targetLabel: string | null
  risk: 'read_only' | 'low' | 'elevated' | 'high'
  commandCategory: 'none' | 'file_write' | 'host_cli' | 'plugin_install' | 'host_trust' | 'admin'
  reversible: boolean
  selector?: string
  executableLabel?: string
  args?: string[]
  commands?: Array<{
    commandCategory: 'host_cli' | 'plugin_install' | 'host_trust' | 'admin'
    executableLabel: string
    args: string[]
  }>
  sharedImpact?: {
    outcome: 'consumer_detach_only'
    remainsVisibleForCurrentInstallation: boolean
    consumers: Array<{
      installationId: string
      displayName: string
      variantLabel: string
      profileLabel: string | null
      componentKey: AgentIntegrationComponentKey
    }>
  }
}

export interface AgentIntegrationPlanInstallationDto {
  nativePermissions?: Array<'gemini_extension' | 'openclaw_capabilities'>
  nativePlugin?: { name: string; version: string; sourceLabel: string }
  hostVersion?: string | null
  installationId: string
  displayName: string
  desiredCapability: 0 | 1 | 2 | 3 | 4
  componentKeys: AgentIntegrationComponentKey[]
  targets: AgentIntegrationPlanTargetDto[]
  requiredUserActions: string[]
  requiredUserActionDetails?: AgentIntegrationRequiredUserActionDto[]
  diagnostics: string[]
  /** Only these components may be deselected without invalidating the remaining projection. */
  optionalComponentKeys?: AgentIntegrationComponentKey[]
}

export type AgentIntegrationRequiredUserActionDto = AgentIntegrationCodexTrustActionDto
  | AgentIntegrationClaudeCoworkActionDto
  | AgentIntegrationQwenWorkMcpActionDto
  | (Omit<AgentIntegrationQwenWorkMcpActionDto, 'kind'> & { kind: 'custom_mcp_import'; usageGuide: string })
  | AgentIntegrationMcpActivationActionDto
  | AgentIntegrationManualFileRemovalActionDto
  | AgentIntegrationKimiInstructionConflictActionDto
  | AgentIntegrationManualHostRemovalActionDto

export interface AgentIntegrationCodexTrustActionDto {
  kind: 'codex_hook_trust'
  componentKey: 'lifecycle'
  instruction: string
  sourceLabel: string
  hookKeyHash: string
  ownedFragmentHash: string
  hostCurrentHash: string
}

export interface AgentIntegrationClaudeCoworkActionDto {
  kind: 'claude_cowork_plugin_upload'
  componentKey: 'memory_tools'
  operation: 'connect' | 'disconnect'
  instruction: string
  packageLabel: string
  packageName: string
  packageHash: string
  steps: string[]
}

export interface AgentIntegrationQwenWorkMcpActionDto {
  kind: 'qwenwork_mcp_gui'
  componentKey: 'memory_tools'
  operation: 'connect' | 'disconnect'
  instruction: string
  connectorName: string
  serverType: 'STDIO'
  command: string
  args: string[]
  environment: Record<'EB_AGENT_ID' | 'EB_HOST_VARIANT', string>
  configurationJson: string
  connectorConfigurationHash: string
  steps: string[]
}

export interface AgentIntegrationMcpActivationActionDto {
  kind: 'mcp_activation'
  componentKey: 'memory_tools'
  operation: 'connect'
  instruction: string
  hostVariant: 'qwen-code-cli' | 'omp-cli'
  serverName: string
  configLabel: string
  reason: 'excluded' | 'not_allowed' | 'invalid_policy'
}

export interface AgentIntegrationManualFileRemovalActionDto {
  kind: 'manual_file_removal'
  componentKey: AgentIntegrationComponentKey
  operation: 'disconnect'
  instruction: string
  physicalTargetLabel: string
  ownedFragmentHash: string
}

/**
 * Ownership-only disconnect of a host-command carrier (plugin/extension manager)
 * while the host source is not trusted: Tide Mind never runs that host program, so
 * the user removes the component in the host; Tide Mind only stops its bridge.
 */
export interface AgentIntegrationManualHostRemovalActionDto {
  kind: 'manual_host_removal'
  componentKey: AgentIntegrationComponentKey
  componentKeys: AgentIntegrationComponentKey[]
  operation: 'disconnect'
  instruction: string
  hostLabel: string
  targetLabel: string
  ownershipKey: string
}

export interface AgentIntegrationKimiInstructionConflictActionDto {
  kind: 'kimi_instruction_conflict'
  componentKey: 'instruction'
  operation: 'connect'
  reason: 'legacy_unowned' | 'legacy_not_exact' | 'legacy_changed' | 'target_occupied'
  instruction: string
  sourceLabel: string
  targetLabel: string
  steps: string[]
}

export interface AgentIntegrationCodexTrustReviewDto {
  installationId: string
  status: 'action_required' | 'already_recorded'
  actionHash: string | null
  instruction: string | null
  sourceLabel: string | null
  hookKeyHash: string | null
  ownedFragmentHash: string | null
  hostCurrentHash: string | null
  expiresAt: string | null
}

export interface AgentIntegrationCodexTrustResultDto {
  installationId: string
  status: 'trust_recorded' | 'not_trusted'
  receiptId: string | null
  hostCurrentHash: string
}

export interface AgentIntegrationGuidedRemovalReviewDto {
  installationId: string
  status: 'action_required'
  actionHash: string
  runId: string
  connectorName: string
  instruction: string
  expiresAt: string
}

export interface AgentIntegrationGuidedRemovalResultDto {
  installationId: string
  runId: string
  status: 'removal_confirmed' | 'not_ready'
  receiptId: string | null
}

export interface AgentIntegrationPlanPreviewDto {
  connectionId?: string
  legacySelection?: {selectedAgentId:string;removedAgentIds:string[]}

  planHash: string
  operation: 'connect' | 'disconnect'
  installations: AgentIntegrationPlanInstallationDto[]
  expiresAt: string
}

export interface AgentIntegrationApplyItemDto {
  installationId: string
  status: 'awaiting_consent' | 'awaiting_verification' | 'paused' | 'committed' | 'superseded' | 'needs_recovery' | 'failed' | 'interrupted'
  completion?: 'disconnected' | 'detached_shared_visible'
  runId?: string
  reason?: string
  /** Persisted, coordinator-bound steps still required before verification can complete. */
  requiredUserActionDetails?: AgentIntegrationRequiredUserActionDto[]
}

export interface AgentIntegrationApplyResultDto {
  planHash: string
  results: AgentIntegrationApplyItemDto[]
}

export interface AgentIntegrationConnectOptionsDto {
  /** Valid only when the preview advertises lifecycle as optional for that Installation. */
  withoutLifecycleInstallationIds?: string[]
}

export interface AgentIntegrationApplyTaskDto {
  id: string
  planHash: string
  installationIds: string[]
  pendingInstallationIds: string[]
  results: AgentIntegrationApplyItemDto[]
  state: 'running' | 'completed'
  startedAt: string
  completedAt: string | null
  /** Stable feed identity; task:<id> or run:<coordinator-run-id>. */
  feedKey?: string
}

export interface AgentIntegrationApplyTaskPageRequestDto {
  limit?: number
  cursor?: string
}

export interface AgentIntegrationApplyTaskPageDto {
  tasks: AgentIntegrationApplyTaskDto[]
  attentionCount: number
  activeCount: number
  totalCount: number
  startIndex: number
  hasMore: boolean
  hasPrevious: boolean
  nextCursor: string | null
  previousCursor: string | null
}

export interface AgentIntegrationInboxDto {
  unreadCount: number
  actionableUnreadCount: number
  startupUnreadCount: number
  events: AgentIntegrationEventDto[]
  /** Events whose durable notification policy requires a startup fallback. */
  startupEvents: AgentIntegrationEventDto[]
}

export interface AgentIntegrationUserNotificationDto {
  title: string
  body: string
  level: 'info' | 'warning' | 'error'
  eventId: string
  installationId: string | null
}

export interface AgentIntegrationCircuitResetPreviewDto {
  planHash: string
  initiatingInstallationId: string
  artifactCount: number
  hasSharedArtifacts: boolean
  affectedInstallations: Array<{
    installationId: string
    displayName: string
    variantLabel: string
    profileLabel: string | null
    componentKeys: AgentIntegrationComponentKey[]
  }>
  expiresAt: string
}

export interface AgentIntegrationEventDto {
  id: string
  installationId: string | null
  componentKey: AgentIntegrationComponentKey | null
  kind: string
  severity: 'info' | 'warning' | 'error'
  state: 'unread' | 'read' | 'archived'
  createdAt: string
  readAt: string | null
}

export interface AgentIntegrationDetailDto {
  installation: AgentIntegrationInstallationDto
  configRootLabel: string | null
  events: AgentIntegrationEventDto[]
  /** Current pending steps reconstructed from the latest authoritative coordinator run. */
  requiredUserActionDetails?: AgentIntegrationRequiredUserActionDto[]
  technical?: {
    agentId: string | null
    installKey: string
    distributionId: string | null
    reconcileState: string
    latestRun: {
      planHash: string
      state: string
      adapterVersion: string
      catalogVersion: string
      projectionVersion: string
      selectorSchemaVersion: string
    } | null
    components: Array<{
      componentKey: AgentIntegrationComponentKey
      targetLabel: string | null
      ownershipSelector: string | null
      projectionVersion: string | null
      selectorSchemaVersion: string | null
      artifactState: string | null
      ownedHash: string | null
      observedHash: string | null
      lastAppliedAt: string | null
      lastReadAt: string | null
    }>
  }
}

export interface AgentIntegrationSupportProductDto {
  id: string
  displayName: string
  searchTerms?: string[]
  variants: Array<{
    id: string
    displayName: string
    hostKind: string
    maturity: 'detectable' | 'guided' | 'managed'
    maximumAccessLevel: AgentIntegrationAccessLevel
  }>
}

export interface AgentIntegrationClaudeCoworkPreflightDto {
  preflightHash: string
  displayName: string
  appLabel: string
  hostVersion: string
  componentKeys: ['instruction', 'memory_tools']
  warnings: string[]
  expiresAt: string
}

export interface AgentIntegrationClaudeCoworkPreparedDto {
  installationId: string
}

export type AgentIntegrationCustomMode = 'nonstandard_config_root' | 'manual_mcp_client'
export type AgentIntegrationCustomMcpSchema =
  | 'standard_mcp_servers'
  | 'nested_mcp_servers'
  | 'opencode_mcp'

export type AgentIntegrationCustomRequestDto =
  | {
      mode: 'nonstandard_config_root'
      displayName: string
      sourceInstallationId: string
      configRoot: string
    }
  | {
      mode: 'manual_mcp_client'
      displayName: string
      /** A user-owned import never grants configuration-file ownership. */
      configurationOwnership?: 'user' | 'tidemind'
      /** Reuse a previously imported identity-only legacy Custom Installation. */
      legacyInstallationId?: string
      clientExecutablePath: string
      configFilePath: string
      schemaKind: AgentIntegrationCustomMcpSchema
      selectorKey: string
    }

/**
 * Read-only preflight. Local paths and generated configuration remain in the
 * main process; the renderer receives only redacted labels and an opaque hash.
 */
export interface AgentIntegrationCustomPreflightDto {
  preflightHash: string
  mode: AgentIntegrationCustomMode
  displayName: string
  targetLabel: string
  hostLabel: string
  schemaKind: AgentIntegrationCustomMcpSchema | null
  selectorKey: string | null
  agentId: string
  reusedLegacyInstallationId: string | null
  componentKeys: AgentIntegrationComponentKey[]
  warnings: string[]
  expiresAt: string
}

export interface AppApi {
  onDataChanged: (callback: (payload: { scopes: string[] }) => void) => () => void
  nodes: {
    list: (filter: ExplorerFilter) => Promise<{ nodes: NodeData[]; total: number }>
    get: (id: string) => Promise<{ node: NodeData; links: LinkData[]; versions: VersionData[] } | null>
    search: (query: string, limit?: number) => Promise<{ nodes: NodeData[]; total: number }>
    tags: () => Promise<Array<{ tag: string; count: number; isCore: boolean }>>
    promoteTag: (tag: string) => Promise<void>
    demoteTag: (tag: string) => Promise<void>
    graph: (filter: ExplorerFilter) => Promise<{ nodes: GraphNodeData[]; links: GraphLinkData[] }>
    path: (fromId: string, toId: string) => Promise<{ path: string[] }>
    structureHoles: (limit?: number) => Promise<StructureHole[]>
  }
  links: {
    rejectTag: (linkId: string) => Promise<{ success: boolean; tagName: string }>
    undoRejectTag: (linkId: string) => Promise<{ success: boolean }>
  }
  stats: {
    overview: () => Promise<{
      totalNodes: number
      byType: Array<{ type: string; cnt: number }>
      byTag: Array<{ tag: string; cnt: number }>
      linkCount: number
      recallCount: number
      recentCounts: Array<{ date: string; count: number }>
      linksByRelation: Array<{ relation: string; cnt: number }>
      linksByStatus: { confirmed: number; pending: number }
      reconsolidateCount: number
      avgVersion: number
    }>
    gates: () => Promise<GateStatus>
    maintenance: () => Promise<{
      lastDaily: string | null
      lastWeekly: string | null
      lastLearning2: string | null
      lastLearning3: string | null
      lastL3ReportId: string | null
    }>
    evolution: () => Promise<{
      learning2_ready: boolean
      learning3_ready: boolean
      nodeCount: number
      recallCount: number
      feedbackCount: number
      feedbackByStrategy: Array<{ strategy: string; avg_signal: number; cnt: number }>
      activeTests: Array<{
        strategy: string
        status: string
        variant_id: string
        testing_operations: number
      }>
    }>
    // perf-optimization-2026-05-17 P1-3:dashboard 切片化(3 个并发 IPC)
    dashboardMetrics: () => Promise<DashboardMetrics>
    dashboardActivity: () => Promise<DashboardActivity>
    dashboardTags: () => Promise<DashboardTags>
    usage: () => Promise<UsageData>
    tokenUsage: () => Promise<TokenUsageData>
    tokenUsageFiltered: (filter: { after?: string; before?: string; limit?: number; offset?: number }) => Promise<TokenUsageFilteredData>
  }
  operations: {
    list: (filter: { limit?: number; offset?: number; operation?: string }) => Promise<{ operations: OperationData[]; total: number }>
    get: (id: number) => Promise<{ operation: OperationData; nodes: NodeData[] } | null>
  }
  stream: {
    dates: () => Promise<string[]>
    get: (date: string) => Promise<string>
  }
  config: {
    get: () => Promise<Record<string, unknown>>
    update: (patch: Record<string, unknown>) => Promise<{ success: boolean; error?: string }>
    strategies: () => Promise<Array<{ name: string; path: string }>>
    strategyContent: (name: string) => Promise<string>
    strategyUpdate: (name: string, content: string, reason?: string) => Promise<void>
    strategyParams: (name: string) => Promise<Record<string, number | string | boolean>>
    strategyParamUpdate: (name: string, key: string, value: string) => Promise<void>
    strategyVersions: (name: string) => Promise<Array<{ version: number; content: string; change_reason: string | null; changed_by: string; created: string }>>
    strategyRollback: (name: string, version: number) => Promise<void>
    userPromptContent: (name: string) => Promise<string>
    userPromptUpdate: (name: string, content: string, reason?: string) => Promise<void>
    userPromptVersions: (name: string) => Promise<Array<{ version: number; content: string; change_reason: string | null; changed_by: string; created: string }>>
    userPromptRollback: (name: string, version: number) => Promise<void>
    mcpCommand: () => Promise<string>
    mcpDescriptions: () => Promise<Record<string, string>>
    mcpDescriptionsUpdate: (descriptions: Record<string, string>, changedTool?: string) => Promise<void>
    mcpDescriptionVersions: (toolName: string) => Promise<Array<{ version: number; content: string; change_reason: string | null; changed_by: string; created: string }>>
    mcpDescriptionRollback: (toolName: string, version: number) => Promise<void>
    skills: () => Promise<Array<{ name: string; path: string }>>
    skillContent: (name: string) => Promise<string>
    skillUpdate: (name: string, content: string, reason?: string) => Promise<void>
    skillVersions: (name: string) => Promise<Array<{ version: number; content: string; change_reason: string | null; changed_by: string; created: string }>>
    skillRollback: (name: string, version: number) => Promise<void>
    selectFolder: () => Promise<string | null>
  }
  health: {
    ollama: () => Promise<{ online: boolean; models?: string[] }>
    anthropic: () => Promise<{ configured: boolean }>
    anthropicModels: () => Promise<{ models: string[]; error?: string }>
    vertex: () => Promise<{ configured: boolean; projectId: string; region: string; hasCredentials: boolean }>
    vertexModels: () => Promise<{ models: string[]; error?: string }>
    logseq: () => Promise<{ accessible: boolean; fileCount: number; path: string }>
    obsidian: () => Promise<{ accessible: boolean; fileCount: number; path: string }>
    geminiEmbedding: () => Promise<{ online: boolean; error?: string }>
    geminiModels: () => Promise<{ models: string[]; error?: string }>
    storage: () => Promise<{ path: string; dbSize: number; streamFiles: number }>
  }
  credentials: {
    pickVertexFile: () => Promise<{ success: boolean; projectId?: string; error?: string }>
    vertexStatus: () => Promise<{ configured: boolean; projectId?: string }>
  }
  embedding: {
    reembedStatus: () => Promise<{ needed: boolean; running: boolean; done: number; total: number; canRebuild: boolean; coverage: {mode: 'ready' | 'waiting_sync' | 'waiting_generation' | 'error' | 'initializing'; eligible: number; ready: number; missing: number; failed: number; queued: number; uploadFailed: number} }>
    triggerReembed: () => Promise<{ success: boolean; error?: string }>
  }
  write: {
    editNode: (nodeId: string, newContent: string, newTitle: string | null, reason: string, version?: number, editSeq?: number) => Promise<{ success: boolean; newVersion?: number; newNodeId?: string; error?: string }>
    archiveNode: (nodeId: string) => Promise<{ success: boolean }>
    deleteLink: (linkId: string) => Promise<{ success: boolean }>
    submitFeedback: (strategyName: string, signal: number) => Promise<{ success: boolean }>
    listArchived: (opts?: { limit?: number; offset?: number }) => Promise<{ nodes: NodeData[]; total: number }>
    unarchiveNode: (nodeId: string) => Promise<{ success: boolean }>
    reArchiveNode: (nodeId: string) => Promise<{ success: boolean }>
  }
  timeline: {
    list: (filter: { types?: string[]; actors?: string[]; limit?: number; offset?: number; after?: string; before?: string }) => Promise<{ events: TimelineEvent[]; total: number }>
    get: (id: number, source: string) => Promise<unknown>
    resolveNodes: (nodeIds: string[]) => Promise<Record<string, NodeData>>
  }
  export: {
    markdown: (scope: { tag?: string; after?: string; before?: string }) => Promise<string>
    json: (scope: { tag?: string; after?: string; before?: string }) => Promise<unknown>
    saveFile: (content: string, defaultName: string) => Promise<{ saved: boolean; path?: string }>
  }
  connections: {
    list: (includeArchived?: boolean) => Promise<Array<{
      id: string; name: string; provider_type: string; credentials: string
      status: string; available_models: string | null; last_checked: string | null
      cli_model_count: number | null; cli_catalog_outdated: boolean
      source_type?: 'cloud_service' | 'local_subscription' | 'local_model'
      candidate_models?: string | null; status_reason?: string | null
      cli_path?: string | null; cli_version?: string | null; auth_method?: string | null
      environment_checked_at?: string | null; model_validation_json?: string | null
      last_tested_at?: string | null; last_test_summary?: string | null
      archived: number; created: string
    }>>
    get: (id: string) => Promise<{
      id: string; name: string; provider_type: string; credentials: string
      status: string; available_models: string | null; last_checked: string | null
      source_type?: 'cloud_service' | 'local_subscription' | 'local_model'
      candidate_models?: string | null; status_reason?: string | null
      cli_path?: string | null; cli_version?: string | null; auth_method?: string | null
      environment_checked_at?: string | null; model_validation_json?: string | null
      last_tested_at?: string | null; last_test_summary?: string | null
      archived: number; created: string
    } | null>
    getCredentials: (id: string) => Promise<Record<string, string>>
    create: (params: { name: string; provider_type: string; credentials?: Record<string, unknown> }) => Promise<{
      id: string; name: string; provider_type: string; credentials: string
      status: string; available_models: string | null; last_checked: string | null
      source_type?: 'cloud_service' | 'local_subscription' | 'local_model'
      candidate_models?: string | null; status_reason?: string | null
      cli_path?: string | null; cli_version?: string | null; auth_method?: string | null
      environment_checked_at?: string | null; model_validation_json?: string | null
      last_tested_at?: string | null; last_test_summary?: string | null
      archived: number; created: string
    }>
    update: (id: string, params: { name?: string; credentials?: Record<string, unknown> }) => Promise<void>
    archive: (id: string) => Promise<void>
    unarchive: (id: string) => Promise<void>
    delete: (id: string) => Promise<void>
    resumeFutureCalls: (connectionId: string, confirmed: true) => Promise<ResumeFutureCallsResult>
    test: (connectionId: string, formOverride?: Record<string, string>, options?: { models?: string[] }) => Promise<{
      online: boolean
      models: string[]
      error?: string
      errorKind?: string
      region?: string
      successCount?: number
      totalCount?: number
      cancelled?: boolean
      scopeState?: 'known' | 'unknown'
      attributionUnconfirmed?: boolean
      inUseModels?: string[]
      results?: Array<{
        model: string
        success: boolean
        actualModel?: string | null
        mismatch?: boolean
        error?: string
        errorKind?: string
      }>
    }>
    models: (connectionId: string) => Promise<ConnectionModelsView>
    refreshModels: (connectionId: string) => Promise<CliEnvironmentCheckResult>
    providerCatalog: () => Promise<Array<{
      id: string
      labelKey: string
      sourceType: 'cloud_service' | 'local_subscription' | 'local_model'
      billingMode: 'api' | 'account_cli' | 'local_compute'
      transport: string
      supportsLlm: boolean
      supportsEmbedding: boolean
    }>>
    checkEnvironment: (connectionId: string) => Promise<CliEnvironmentCheckResult>
    cancelTest: (connectionId: string) => Promise<{ cancelled: boolean }>
    onTestProgress: (cb: (progress: {
      connectionId: string
      currentModel: string
      completed: number
      total: number
    }) => void) => () => void
    pickVertexFile: (connectionId: string) => Promise<{ success: boolean; projectId?: string; error?: string }>
    vertexCredStatus: (connectionId: string) => Promise<{ configured: boolean; projectId?: string }>
  }
  noteSources: {
    list: (includeArchived?: boolean) => Promise<Array<{
      id: string; name: string; tool_type: string; path: string
      poll_interval: number; archived: number; initialized: number
      created: string; last_synced: string | null
    }>>
    create: (params: { name: string; toolType: string; path: string; pollInterval?: number }) => Promise<{ id: string }>
    update: (id: string, updates: { name?: string; path?: string; pollInterval?: number }) => Promise<void>
    archive: (id: string) => Promise<void>
    unarchive: (id: string) => Promise<void>
    test: (toolType: string, path: string) => Promise<{ accessible: boolean; fileCount: number }>
    stats: (id: string) => Promise<{ fileCount: number; nodeCount: number; lastSynced: string | null; syncing?: boolean; accessible?: boolean }>
    initPreview: (id: string) => Promise<{ success: boolean; data?: {
      totalFiles?: number
      breakdown?: Array<{ label: string; count: number }>
      estimatedNodes?: number
      estimatedCost?: { total: number }
    }; error?: string }>
    initStart: (id: string) => Promise<{ success: boolean; data?: {
      nodesCreated?: number
      linksCreated?: number
      crystalsCreated?: number
      totalFiles?: number
      durationMs?: number
      totalCost?: number
    }; error?: string }>
    /** 完整初始化会话快照。logseq 走 SessionManager 真实快照；其他 tool 由旧 progress 转换。 */
    initSnapshot: (id: string) => Promise<NoteSourceInitSnapshot | null>
    initAbort: (id: string) => Promise<{ success: boolean; snapshot?: NoteSourceInitSnapshot }>
    /**
     * 订阅会话状态变化（每次 transition / progress 都会推送）。
     * snapshot 参数类型为 unknown，调用方需断言为 NoteSourceInitSnapshot。
     * 这是 IPC 边界的常见模式：preload 接收来自主进程的任意 payload，
     * 编译期无法保证形状一致。
     */
    onSessionEvent: (cb: (snapshot: unknown) => void) => () => void
    rollback: (id: string) => Promise<void>
    importStatus: (id: string) => Promise<unknown>
    triggerImport: (id: string) => Promise<{ success: boolean; error?: string }>
    appleNotesCheckPermission: () => Promise<{ accessible: boolean; path: string; error?: string }>
    appleNotesListAccounts: () => Promise<Array<{ zpk: number; name: string; uuid: string; userRecordName: string | null; noteCount: number }>>
  }
  cloud: {
    login: (email: string, password: string) => Promise<{ success: boolean; error?: string }>
    logout: () => Promise<void>
    status: () => Promise<CloudStatusData>
    setSyncEnabled: (enabled: boolean) => Promise<{ success: boolean; error?: string; errorDetail?: string }>
    forceReconcile: () => Promise<{ success: boolean; error?: string }>
    abortReconcile: () => Promise<{ success: boolean; error?: string }>
    triggerSync: () => Promise<{ success: boolean; error?: string; errorDetail?: string }>
    onReconcileProgress: (cb: (progress: unknown) => void) => () => void
    /** Audit-3 F14: null 表示查询失败(DB 关 / 异常),UI 应显示 "—" 而非 0。 */
    outboxCount: () => Promise<number | null>
    memoryUsage: (source?: 'resume') => Promise<{ used: number; limit: number; plan: 'free' | 'pro' | 'pro_plus' }>
    loginUrl: () => Promise<string>
    registerUrl: () => Promise<string>
    billingPortalUrl: () => Promise<string>
    billingCheckoutUrl: (plan: 'pro', interval: 'yearly' | 'monthly') => Promise<string>
    /** 账号下的设备与主设备（主设备负责后台记忆整理）。 */
    devices: (source?: 'automatic' | 'resume') => Promise<{ success: boolean; data?: CloudDeviceListData; error?: string }>
    setPrimaryDevice: (deviceId: string) => Promise<{ success: boolean; error?: string }>
  }
  app: {
    getVersion: () => Promise<string>
    openExternal: (url: string) => Promise<void>
    setLanguage: (language: string) => Promise<{ success: boolean; language?: string; error?: string }>
  }
  updater: {
    getState: () => Promise<UpdaterState>
    /**
     * 触发一次更新检查。
     * @param options.autoDownload  默认 true(自动下载)。设 false 表示"手动检查",
     *                              找到新版后停在 'available' 状态等用户调 downloadNow()。
     *                              mandatory=true 时无论该参数都会立即自动下载。
     */
    checkNow: (options?: { autoDownload?: boolean }) => Promise<void>
    /** 仅在 'available' 状态下生效:用户手动触发下载,推进到 'downloading' 状态 */
    downloadNow: () => Promise<void>
    install: () => Promise<void>
    getChannel: () => Promise<'stable' | 'beta'>
    setChannel: (channel: 'stable' | 'beta') => Promise<void>
    onStateChanged: (cb: (state: UpdaterState) => void) => () => void
  }
  llm: {
    getHealth: () => Promise<LLMHealthSnapshot>
    onHealthChanged: (cb: (h: LLMHealthSnapshot) => void) => () => void
    /**
     * 重置熔断器 + 清 LLM client cache + 立即触发一次 scheduler tick。
     * 用户在 UI 上点「立即重试」按钮时调用。返回新的 health snapshot。
     */
    resetAndRetry: (connectionId?: string) => Promise<LLMHealthSnapshot>
  }
  agents: {
    list: (includeArchived?: boolean) => Promise<AgentData[]>
    create: (params: { name: string; tool_type: string }) => Promise<AgentData>
    update: (id: string, params: { name?: string; tool_type?: string }) => Promise<void>
    archive: (id: string) => Promise<void>
    delete: (id: string) => Promise<void>
    unarchive: (id: string) => Promise<void>
    stats: () => Promise<Array<{ id: string; digest_count: number; recall_count: number; prepare_count: number }>>
    mcpSnippet: (agentId: string) => Promise<string>
    generatePlugin: (params: { agentId: string; agentName: string; clientType?: string }) => Promise<{ success: boolean; pluginDir: string; pluginName: string; marketplaceRegistered: boolean; pluginsDir?: string; error?: string }>
    checkCli: (cli: string) => Promise<{ available: boolean; path?: string; version?: string }>
    installPlugin: (pluginName: string) => Promise<{ success: boolean; error?: string }>
    pluginPath: (agentId: string, toolType?: string) => Promise<string | null>
    uninstallPlugin: (agentId: string, toolType?: string) => Promise<{ success: boolean; error?: string }>
    pluginStatus: (agentId: string, toolType?: string) => Promise<PluginStatusResult>
    /**
     * 手动复制类 agent (cursor / windsurf / cowork) 用户点 "我已复制 Skill" 按钮时调用。
     * 把当前 source skill md 的 hash 记到 ~/.tidemind/skill-copy-state.json，
     * 用于后续 outdated 检测。
     * 设计 doc: docs/design/brain-recall-redesign-2026-05.md §8.4
     */
    markSkillCopied: (agentId: string, toolType?: string) => Promise<{ success: boolean; error?: string }>
  }
  agentIntegrations: {
    reviewCodexLegacySelection: (installationId:string)=>Promise<{candidates:{agentId:string;name:string}[];installationIds:string[]}>
    previewCodexLegacySelection: (installationId:string,selectedAgentId:string)=>Promise<AgentIntegrationPlanPreviewDto>

    onOpenInstallation: (callback: (installationId: string) => void) => () => void
    onTaskProgress: (callback: (task: AgentIntegrationApplyTaskDto) => void) => () => void
    /** Read a snapshot first; main sends only an invalidation, never credentials or tool output. */
    onStateChanged: (callback: () => void) => () => void
    onNotification: (callback: (notification: AgentIntegrationUserNotificationDto) => void) => () => void
    snapshot: () => Promise<AgentIntegrationSnapshotDto>
    scan: () => Promise<AgentIntegrationScanResultDto>
    recheckAuthentication: (installationId: string) => Promise<AgentIntegrationAuthenticationDto>
    recheckDiagnostic: (installationId: string) => Promise<AgentIntegrationDiagnosticDto>
    retrySourceCheck: (installationId: string) => Promise<AgentIntegrationSourceRetryDto>
    previewConnect: (
      installationIds: string[],
      includeTechnicalDetails?: boolean,
      frozenPlanHash?: string,
      options?: AgentIntegrationConnectOptionsDto,
    ) => Promise<AgentIntegrationPlanPreviewDto>
    applyConnect: (planHash: string, installationIds: string[]) => Promise<AgentIntegrationApplyResultDto>
    startApplyConnect: (planHash: string, installationIds: string[]) => Promise<AgentIntegrationApplyTaskDto>
    getApplyTask: (taskId: string) => Promise<AgentIntegrationApplyTaskDto>
    listApplyTasks: (request?: AgentIntegrationApplyTaskPageRequestDto) => Promise<AgentIntegrationApplyTaskPageDto>
    inbox: (limit?: number) => Promise<AgentIntegrationInboxDto>
    previewConnectionDisconnect: (connectionId: string) => Promise<AgentIntegrationPlanPreviewDto>
    disconnectConnection: (planHash: string, connectionId: string) => Promise<AgentIntegrationApplyResultDto>
    reconnectAutomaticInstallation: (installationId: string) => Promise<AgentIntegrationApplyTaskDto | null>
    retryAutomaticConnection: (connectionId: string) => Promise<AgentIntegrationApplyTaskDto | null>
    pauseConnection: (connectionId: string) => Promise<AgentIntegrationSnapshotDto>
    resumeConnection: (connectionId: string) => Promise<AgentIntegrationSnapshotDto>
    pause: (installationId: string) => Promise<AgentIntegrationInstallationDto>
    resume: (installationId: string) => Promise<AgentIntegrationInstallationDto>
    previewResetAutoRestore: (installationId: string) => Promise<AgentIntegrationCircuitResetPreviewDto>
    resetAutoRestore: (planHash: string, installationId: string) => Promise<AgentIntegrationInstallationDto>
    previewDisconnect: (installationId: string, includeTechnicalDetails?: boolean) => Promise<AgentIntegrationPlanPreviewDto>
    disconnect: (planHash: string, installationId: string) => Promise<AgentIntegrationApplyResultDto>
    detail: (installationId: string, includeTechnicalDetails?: boolean) => Promise<AgentIntegrationDetailDto>
    listEvents: (installationId: string, state?: 'unread' | 'read' | 'archived', limit?: number) => Promise<AgentIntegrationEventDto[]>
    markEventRead: (eventId: string) => Promise<boolean>
    markInstallationEventsRead: (installationId: string) => Promise<number>
    copyComponentPath: (installationId: string, componentKey: AgentIntegrationComponentKey) => Promise<boolean>
    revealComponentPath: (installationId: string, componentKey: AgentIntegrationComponentKey) => Promise<boolean>
    supportCatalog: () => Promise<AgentIntegrationSupportProductDto[]>
    previewClaudeCoworkSetup: () => Promise<AgentIntegrationClaudeCoworkPreflightDto>
    prepareClaudeCoworkSetup: (preflightHash: string) => Promise<AgentIntegrationClaudeCoworkPreparedDto>
    pickCustomPath: (kind: 'config_root' | 'config_file' | 'client_executable') => Promise<string | null>
    previewCustomInstallation: (request: AgentIntegrationCustomRequestDto) => Promise<AgentIntegrationCustomPreflightDto>
    prepareCustomConnect: (preflightHash: string, includeTechnicalDetails?: boolean) => Promise<AgentIntegrationPlanPreviewDto>
    copyCustomMcpConfiguration: (preflightHash: string) => Promise<boolean>
    reviewCodexHookTrust: (installationId: string) => Promise<AgentIntegrationCodexTrustReviewDto>
    confirmCodexHookTrust: (actionHash: string) => Promise<AgentIntegrationCodexTrustResultDto>
    reviewGuidedRemoval: (installationId: string) => Promise<AgentIntegrationGuidedRemovalReviewDto>
    confirmGuidedRemoval: (actionHash: string) => Promise<AgentIntegrationGuidedRemovalResultDto>
  }
}
