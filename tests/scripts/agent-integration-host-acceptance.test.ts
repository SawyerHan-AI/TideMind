import { databaseMigrationFixture } from '../fixtures/agent-integration/database-migration-fixture.js'
import { memoryClosureFixture } from '../fixtures/agent-integration/memory-closure-fixture.js'
import { historical094RequirementsPath, writeHistorical094HostManifest, historical095RequirementsPath, historical095ManifestPath, historical101RequirementsPath } from '../fixtures/agent-integration/historical-host-acceptance.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Ajv2020 from 'ajv/dist/2020.js'

// @ts-expect-error local plain-ESM release contract parser has no declaration file
import { portableArtifactFingerprint } from '../../scripts/agent-integration-release-contract.mjs'

// @ts-expect-error local plain-ESM release verifier has no declaration file
import {
  copyVerifiedAgentIntegrationHostAcceptance,
  distributionArtifactReceiptSha256,
  hostAcceptanceTargetIdentityDigest,
  hostAcceptanceStepOutcomeDigest,
  hostAcceptanceTargetMetadataExportHash,
  hostAcceptanceUpgradeOutcomeDigest,
  hostActivityLedgerEvidenceHash,
  hostActivityLedgerExportHash,
  loadAgentHostAcceptanceRequirements,
  requiredHostAcceptanceSteps,
  requiredRealHostAcceptanceSteps,
  realHostAcceptanceDeferral,
  deferredHostAcceptanceTarget,
  validateDeferredHostAcceptanceTarget,
  upgradeTargetIdentityDigest,
  verifyAgentIntegrationHostAcceptance,
} from '../../scripts/verify-agent-integration-host-acceptance.mjs'

const roots: string[] = []
const SOURCE_COMMIT = 'a'.repeat(40)
const GENERATED_AT = '2026-09-03T00:00:00.000Z'
const OBSERVED_AT = '2026-09-02T23:00:00.000Z'
const CAPTURE_CREATED_AT = '2026-09-02T22:00:00.000Z'
const contracts = new Map<string, { requirementsPath: string; releaseManifestPath: string }>()
const releaseTargetKey = (catalogId: string, architecture: string, distributionId = 'official:test-agent') => (
  `${catalogId}:${architecture}:${encodeURIComponent(distributionId)}`
)

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function testReleaseManifest(includeCodex = false): string {
  const artifactReceipt = (architecture: string, distributionId = 'official:test-agent') => {
    const proofNodes = [
      { role: 'npm_package_executable', relativePath: 'bin/test-agent.js', sha256: sha256(`executable:${architecture}`), sizeBytes: 101, executable: true, normalization: 'raw' },
      { role: 'package_manifest', relativePath: 'package.json', sha256: sha256(`manifest:${architecture}`), sizeBytes: 99, executable: false, normalization: 'raw' },
    ]
    const receipt = {
    distributionId,
    packageProvenance: 'npm_metadata:test-agent',
    version: '1.2.3',
    architecture,
    artifactSha256: sha256(`artifact:${architecture}`),
    artifactSizeBytes: 301,
    executableSha256: sha256(`executable:${architecture}`),
    executableSizeBytes: 101,
    distributionSha256: sha256(`distribution:${architecture}`),
    distributionSizeBytes: 201,
    portableFingerprintSchema: 'npm-owned-package-surface-v1',
    portableArtifactFingerprint: '',
    signedCode: null,
    npmPackage: {
      integrity: `sha512-${Buffer.from(`integrity:${architecture}`).toString('base64')}`,
      ownedPackageSha256: sha256(`owned-package:${architecture}:${distributionId}`),
      ownedEntryCount: proofNodes.length,
      ownedTotalBytes: proofNodes.reduce((sum, node) => sum + node.sizeBytes, 0),
      proofNodes,
    },
    }
    receipt.portableArtifactFingerprint = portableArtifactFingerprint(receipt)
    return receipt
  }
  const details = (components: string[], distributionIds = ['official:test-agent']) => JSON.stringify({
    components: components.map(componentKey => ({
      componentKey,
      disposition: 'managed',
      artifactTypes: componentKey === 'memory_tools' ? ['mcp'] : ['skill'],
      reload: 'new_session',
    })),
    officialDistributions: distributionIds.map(distributionId => ({
      channel: 'npm',
      distributionId,
      packageProvenance: 'npm_metadata:test-agent',
      supportedMacArchitectures: ['arm64', 'x64'],
    })),
    acceptedDistributionArtifacts: distributionIds.flatMap(distributionId => (
      ['arm64', 'x64'].map(architecture => artifactReceipt(architecture, distributionId))
    )),
    observedExactVersions: ['1.2.3'],
    releaseAcceptedExactVersions: ['1.2.3'],
    activation: { mode: 'managed', requiresUserConfirmation: false },
    requiredLifecycle: components.includes('lifecycle')
      ? { signals: ['session_start', 'pre_compact'], require: 'all' }
      : null,
    releaseMode: 'production',
  })
  return `
export const AGENT_INTEGRATION_RELEASE_MANIFEST_VERSION = '0.2.92'
export const AGENT_INTEGRATION_RELEASE_SCHEMA_VERSION = 3
const CUSTOM_CONFIG_ROOT_RELOCATABLE_CATALOG_IDS = Object.freeze(['cursor-desktop'])
const ALL_COMPONENTS = ['instruction', 'memory_tools', 'lifecycle']
const CORE_COMPONENTS = ['instruction', 'memory_tools']
function release(catalogId, disposition, targetCapability, requiredComponents, details) {
  return Object.freeze({ catalogId, disposition, targetCapability, requiredComponents, ...details, customConfigRoot: { supported: CUSTOM_CONFIG_ROOT_RELOCATABLE_CATALOG_IDS.includes(catalogId as never) }, enabledByDefault: details.releaseMode === 'production' })
}
function observeOnly(catalogId, notes, details) {
  return Object.freeze({ catalogId, disposition: 'observe_only', targetCapability: 0, requiredComponents: [], ...details, customConfigRoot: { supported: false }, enabledByDefault: false, notes })
}
const AGENT_INTEGRATION_RELEASE_ENTRIES = Object.freeze([
  release('claude-desktop-legacy', 'migration', 2, ['memory_tools'], ${details(['memory_tools'])}),
  release('opencode-v2-beta-cli', 'guided', 3, CORE_COMPONENTS, ${details(['instruction', 'memory_tools'])}),
  release('cursor-desktop', 'managed', 4, ALL_COMPONENTS, ${details(['instruction', 'memory_tools', 'lifecycle'])}),
  ${includeCodex ? `release('codex-desktop', 'managed', 4, ALL_COMPONENTS, ${details(['instruction','memory_tools','lifecycle'])}),` : ''}
  release('openclaw-local', 'managed', 4, ALL_COMPONENTS, ${details(
    ['instruction', 'memory_tools', 'lifecycle'],
    ['cli:openclaw-local:portable-wrapper', 'cli:openclaw-local:npm-global'],
  )}),
])
export const AGENT_INTEGRATION_RELEASE_MANIFEST = Object.freeze({
  schemaVersion: AGENT_INTEGRATION_RELEASE_SCHEMA_VERSION,
  appVersion: AGENT_INTEGRATION_RELEASE_MANIFEST_VERSION,
  features: Object.freeze({
    customLocalAgent: Object.freeze({
      enabledByDefault: true,
      modes: Object.freeze(['nonstandard_config_root', 'manual_mcp_client']),
    }),
  }),
  entries: AGENT_INTEGRATION_RELEASE_ENTRIES,
})
`
}

function writeTestContract(outer: string, releaseMacArchitectures = ['arm64', 'x64'], includeCodex = false) {
  const contractRoot = path.join(outer, 'contract')
  fs.mkdirSync(contractRoot)
  const releaseManifestPath = path.join(contractRoot, 'release-manifest.ts')
  fs.writeFileSync(releaseManifestPath, testReleaseManifest(includeCodex))
  const requirementsPath = path.join(contractRoot, 'requirements.json')
  fs.writeFileSync(requirementsPath, `${JSON.stringify({
    schemaVersion: 4,
    appVersion: '0.2.92',
    releaseMacArchitectures,
    upgradeFromAppVersions: ['0.2.89', '0.2.91'],
    stepPolicy: {
      base: ['connect'],
      byComponent: {
        instruction: ['instruction_loaded'],
        memory_tools: ['brain_prepare', 'memory_closure'],
        lifecycle: [],
      },
      byDisposition: {
        managed: ['recovery', 'conflict', 'pause_resume'],
        guided: [],
        migration: ['official_host_version', 'distribution_identity', 'legacy_selector_identity', 'read_back', 'restart_persistence', 'history_callable'],
      },
      byCatalog: {
        'openclaw-local': ['official_plugins_list', 'official_plugin_inspect', 'plugin_runtime'],
      },
    },
    customPaths: ['nonstandard_config_root', 'manual_mcp_client'],
    customGuidedTargets: [
      { schemaKind: 'standard_mcp_servers', selectorKey: 'tidemind' },
      { schemaKind: 'nested_mcp_servers', selectorKey: 'tidemind_nested' },
      { schemaKind: 'opencode_mcp', selectorKey: 'tidemind_opencode' },
    ],
  }, null, 2)}\n`)
  return { requirementsPath, releaseManifestPath }
}

function fixture(
  evidenceClass: 'fixture' | 'real_host' = 'fixture',
  activityLedgerSource?: 'fixture' | 'real_profile',
  releaseMacArchitectures = ['arm64', 'x64'],
  codexDataOnly: false | 'valid' | 'missing-facts' | 'lost-agent' = false,
  manualMigrationDeferral: boolean | '0.2.95' = false,
) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-acceptance-'))
  roots.push(outer)
  const root = path.join(outer, 'bundle')
  fs.mkdirSync(root)
  const contract = writeTestContract(outer, releaseMacArchitectures, Boolean(codexDataOnly) || Boolean(manualMigrationDeferral))
  if(manualMigrationDeferral){
    const version = manualMigrationDeferral === '0.2.95' ? '0.2.95' : '0.2.94'
    const production=JSON.parse(fs.readFileSync(version === '0.2.94' ? historical094RequirementsPath : historical095RequirementsPath,'utf8'))
    const raw=JSON.parse(fs.readFileSync(contract.requirementsPath,'utf8'))
    Object.assign(raw,{appVersion:version,realHostPolicy:production.realHostPolicy,migrationAcceptanceDeferral:production.migrationAcceptanceDeferral})
    fs.writeFileSync(contract.requirementsPath,JSON.stringify(raw))
    fs.writeFileSync(contract.releaseManifestPath,fs.readFileSync(contract.releaseManifestPath,'utf8')
      .replace("VERSION = '0.2.92'",`VERSION = '${version}'`).replace("release('codex-desktop'","release('codex-cli'"))
  }
  const requirements = loadAgentHostAcceptanceRequirements(contract.requirementsPath, contract.releaseManifestPath)
  const files: Array<{ path: string; bytes: number; sha256: string }> = []
  const captureNonce = '9'.repeat(64)
  const candidateAppsByArchitecture = Object.fromEntries(requirements.releaseMacArchitectures.map((architecture: string) => [architecture, ({
    version: requirements.appVersion,
    sourceCommit: SOURCE_COMMIT,
    bundleSha256: sha256(`candidate-app-bundle:${architecture}`),
    executableSha256: sha256(`candidate-app-executable:${architecture}`),
    teamId: 'TIDEMINDTEAM',
    signingIdentity: 'Developer ID Application: Tide Mind',
    cdhash: `candidate-cdhash-${architecture}`,
  })])) as Record<'arm64' | 'x64', Record<string, string>>
  const target = (
    targetKey: string,
    targetId: string,
    architecture: 'arm64' | 'x64',
    disposition: 'managed' | 'guided' | 'migration' | 'custom',
    targetCapability: number,
    requiredComponents: string[],
    requiredLifecycle: { signals: string[]; require: 'all' } | null,
    policyDisposition: 'managed' | 'guided' | 'migration' = disposition === 'custom' ? 'guided' : disposition,
    sourceCatalogId: string | null = null,
    guidedDefinition?: { schemaKind: string; selectorKey: string },
  ) => {
    const userOwnedCustom = Boolean(guidedDefinition)
    const candidateApp = candidateAppsByArchitecture[architecture]
    const hostVersion = '1.2.3'
    const releaseTarget = requirements.targets.find((entry: { targetKey: string }) => entry.targetKey === targetKey)
    const artifactReceipt = releaseTarget?.acceptedDistributionArtifacts[0]
      ?? requirements.entries.find((entry: { catalogId: string }) => entry.catalogId === sourceCatalogId)
        ?.acceptedDistributionArtifacts.find((receipt: { architecture: string }) => receipt.architecture === architecture)
    const stepIds = requiredHostAcceptanceSteps(requirements, {
      targetId,
      catalogId: sourceCatalogId ?? targetId,
      disposition,
      policyDisposition,
      requiredComponents,
      requiredLifecycle,
      configurationOwnership: userOwnedCustom && targetId === 'manual_mcp_client' ? 'user' : undefined,
    })
    const distribution = {
      distributionId: artifactReceipt?.distributionId ?? 'official:test-agent',
      packageProvenance: artifactReceipt?.packageProvenance ?? 'npm_metadata:test-agent',
      artifactReceiptSha256: artifactReceipt ? distributionArtifactReceiptSha256(artifactReceipt) : null,
      portableArtifactFingerprint: artifactReceipt?.portableArtifactFingerprint ?? null,
      executableSha256: artifactReceipt?.executableSha256 ?? sha256('custom-manual-executable'),
      executableSizeBytes: artifactReceipt?.executableSizeBytes ?? 101,
      rawExecutableSha256: artifactReceipt?.executableSha256 ?? sha256('custom-manual-executable'),
      rawExecutableSizeBytes: artifactReceipt?.executableSizeBytes ?? 101,
      distributionSha256: artifactReceipt?.distributionSha256 ?? sha256('custom-manual-distribution'),
      distributionSizeBytes: artifactReceipt?.distributionSizeBytes ?? 201,
    }
    const environment = {
      platform: 'darwin',
      architecture,
      processArchitecture: architecture,
      hardwareArchitecture: architecture === 'x64' ? 'x86_64' : 'arm64',
      translationMode: 'not_translated',
      osVersion: '15.6.1',
      hostIdentitySha256: sha256(`host:${targetId}`),
    }
    const installationId = `installation-${targetId}`
    const agentId = `agent-${targetId}`
    const customBinding = disposition === 'custom' ? {
      kind: targetId,
      sourceInstallationId: targetId === 'nonstandard_config_root' ? 'installation-cursor-source' : null,
      sourceCatalogId: targetId === 'nonstandard_config_root' ? sourceCatalogId : null,
      configRootIdentitySha256: sha256(`custom-root:${targetId}`),
      configFileIdentitySha256: targetId === 'manual_mcp_client' ? sha256('custom-config-file') : null,
      selectorIdentitySha256: sha256(`custom-selector:${targetId}`),
      executableFingerprint: targetId === 'manual_mcp_client' ? sha256('custom-executable-fingerprint') : null,
      sourceLiveTrustProofSha256: targetId === 'nonstandard_config_root' ? sha256('custom-source-trust') : null,
      liveTrustProofSha256: sha256(`custom-live-trust:${targetId}`),
      readBackProofSha256: sha256(`custom-read-back:${targetId}`),
      ...(userOwnedCustom && targetId === 'manual_mcp_client' ? {
        configurationOwnership: 'user', configFileIdentitySha256: null, readBackProofSha256: null,
        activityBinding: {
          installationId, agentId, activationRunId: 'run-custom', generationSha256: sha256('generation'),
          connectorConfigurationSha256: sha256('configuration'), runtimeBindingSha256: sha256('runtime'),
          tideMindVersion: requirements.appVersion, adapterVersion: '1', projectionVersion: '1', hostVersion,
          schemaKind: guidedDefinition!.schemaKind, selectorKey: guidedDefinition!.selectorKey,
          evidence: ['brain_prepare', 'brain_recall', 'brain_digest'].map(signalName => ({
            id: `aha_${sha256(signalName).slice(0,24)}`, signalName, evidenceHash: sha256(signalName), observedAt: OBSERVED_AT,
          })),
        },
      } : {}),
    } : null
    const targetMetadata = {
      targetKey,
      targetId,
      sourceCatalogId,
      disposition,
      targetCapability,
      hostVersion,
      distribution,
      environment,
      installationId,
      agentId,
      customBinding,
    }
    const metadataBinding = {
      exporterVersion: 1,
      evidenceClass: 'real_host',
      candidateBundleSha256: candidateApp.bundleSha256,
      sourceCommit: SOURCE_COMMIT,
      releaseContractSha256: requirements.releaseContractSha256,
      targetMetadata: {
        targetKey,
        targetId,
        ...(sourceCatalogId ? { sourceCatalogId } : {}),
        hostVersion,
        distribution,
        environment,
        installationId,
        agentId,
        ...(customBinding ? { customBinding } : {}),
      },
      exportedAt: OBSERVED_AT,
    }
    return {
      ...targetMetadata,
      metadataExport: evidenceClass === 'real_host'
        ? { ...metadataBinding, exportHash: hostAcceptanceTargetMetadataExportHash(metadataBinding) }
        : null,
      steps: stepIds.map((id: string) => {
        const assertionRelative = `targets/${targetKey}/${id}.assertion.txt`
        const activityReceipt = id.startsWith('lifecycle_')
          ? {
              exporterVersion: 1,
              ledgerSource: activityLedgerSource ?? (evidenceClass === 'fixture' ? 'fixture' : 'real_profile'),
              captureNonce,
              targetKey,
              candidateBundleSha256: candidateApp.bundleSha256,
              sourceCommit: SOURCE_COMMIT,
              releaseContractSha256: requirements.releaseContractSha256,
              databaseSchemaVersion: 34,
              databaseSchemaSha256: sha256('activity ledger schema'),
              id: `aha_${sha256(`${targetKey}:${id}`).slice(0, 24)}`,
              installationId: `installation-${targetId}`,
              agentId: `agent-${targetId}`,
              hostVariant: sourceCatalogId ?? targetId,
              componentKey: 'lifecycle',
              signalName: id.slice('lifecycle_'.length),
              tideMindVersion: requirements.appVersion,
              adapterVersion: 'adapter-1',
              projectionVersion: 'projection-1',
              hostVersion,
              evidenceHash: '',
              observedAt: OBSERVED_AT,
              exportHash: '',
            }
          : null
        if (activityReceipt) {
          activityReceipt.evidenceHash = hostActivityLedgerEvidenceHash(activityReceipt)
          activityReceipt.exportHash = hostActivityLedgerExportHash(activityReceipt)
        }
        const closure = id === 'memory_closure' ? memoryClosureFixture({
          targetKey, installationId, agentId, sourceCommit: SOURCE_COMMIT,
          releaseContractSha256: requirements.releaseContractSha256,
          candidateBundleSha256: candidateApp.bundleSha256,
          hostVariant: sourceCatalogId ?? targetId, hostVersion,
        }, CAPTURE_CREATED_AT, OBSERVED_AT) : null
        const closureFiles = closure ? [...closure.files].map(([hash, bytes], fileIndex) => {
          const relative = `targets/${targetKey}/${id}.${fileIndex}.json`
          const absolute = path.join(root, ...relative.split('/'))
          fs.mkdirSync(path.dirname(absolute), { recursive: true })
          fs.writeFileSync(absolute, bytes)
          files.push({ path: relative, bytes: bytes.length, sha256: hash })
          return relative
        }) : []
        const assertionContent = `${JSON.stringify({
          schemaVersion: 2,
          targetKey,
          targetId,
          stepId: id,
          sourceCommit: SOURCE_COMMIT,
          releaseContractSha256: requirements.releaseContractSha256,
          candidateBundleSha256: candidateApp.bundleSha256,
          installationId: `installation-${targetId}`,
          agentId: `agent-${targetId}`,
          outcome: 'passed',
          assertionSource: 'human',
          assertedBy: `operator-${targetId}`,
          observedAt: OBSERVED_AT,
          assertions: [`${id} completed on the real host`],
          activityReceipt,
          ...(closure ? { memoryClosure: closure.receipt } : {}),
        })}\n`
        const assertionAbsolute = path.join(root, ...assertionRelative.split('/'))
        fs.mkdirSync(path.dirname(assertionAbsolute), { recursive: true })
        fs.writeFileSync(assertionAbsolute, assertionContent)
        files.push({
          path: assertionRelative,
          bytes: Buffer.byteLength(assertionContent),
          sha256: sha256(assertionContent),
        })
        const evidenceIds = [sha256(assertionContent), ...(closure ? [...closure.files.keys()] : [])]
        const assertions = [`${id} completed on the real host`]
        const receipt = {
          targetKey,
          targetId,
          stepId: id,
          appVersion: requirements.appVersion,
          sourceCommit: SOURCE_COMMIT,
          candidateBundleSha256: candidateApp.bundleSha256,
          releaseContractSha256: requirements.releaseContractSha256,
          hostVersion,
          installationId: `installation-${targetId}`,
          agentId: `agent-${targetId}`,
          evidenceIds,
          outcomeDigest: hostAcceptanceStepOutcomeDigest({
            targetKey,
            targetId,
            stepId: id,
            status: 'passed',
            observedAt: OBSERVED_AT,
            assertionSource: 'human',
            assertedBy: `operator-${targetId}`,
            assertions,
            installationId: `installation-${targetId}`,
            agentId: `agent-${targetId}`,
            sourceCommit: SOURCE_COMMIT,
            releaseContractSha256: requirements.releaseContractSha256,
            candidateBundleSha256: candidateApp.bundleSha256,
            activityEvidenceHash: activityReceipt?.evidenceHash ?? null,
            evidenceIds,
          }),
        }
        const relative = `targets/${targetKey}/${id}.receipt.json`
        const content = `${JSON.stringify(receipt)}\n`
        const absolute = path.join(root, ...relative.split('/'))
        fs.mkdirSync(path.dirname(absolute), { recursive: true })
        fs.writeFileSync(absolute, content)
        files.push({ path: relative, bytes: Buffer.byteLength(content), sha256: sha256(content) })
        return {
          id,
          ...(closure ? { memoryClosure: closure.receipt } : {}),
          status: 'passed',
          observedAt: OBSERVED_AT,
          assertionSource: 'human',
          assertedBy: `operator-${targetId}`,
          assertions,
          receipt,
          evidenceFiles: [relative, assertionRelative, ...closureFiles],
        }
      }),
    }
  }
  const acceptanceEntries = requirements.targets.map((entry: {
      targetKey: string
      architecture: 'arm64' | 'x64'
      catalogId: string
      disposition: 'managed' | 'guided' | 'migration'
      targetCapability: number
      requiredComponents: string[]
      requiredLifecycle: { signals: string[]; require: 'all' } | null
    }) => target(
      entry.targetKey,
      entry.catalogId,
      entry.architecture,
      entry.disposition,
      entry.targetCapability,
      [...entry.requiredComponents],
      entry.requiredLifecycle,
    ))
  const acceptanceCustom = requirements.customTargets.map((definition: { targetId: string; targetKey: string; configurationOwnership?: string; schemaKind: string; selectorKey: string }) => {
      const mode = definition.targetId
      if (mode === 'manual_mcp_client') {
        return target(definition.targetKey, mode, 'arm64', 'custom', 2, ['memory_tools'], null, 'guided', null,
          definition.configurationOwnership === 'user' ? definition : undefined)
      }
      const source = requirements.entries.find((entry: { catalogId: string }) => entry.catalogId === 'cursor-desktop')
      if (!source) throw new Error('test contract is missing cursor-desktop')
      return target(
        mode,
        mode,
        'arm64',
        'custom',
        source.targetCapability,
        [...source.requiredComponents],
        source.requiredLifecycle,
        source.disposition,
        source.catalogId,
      )
    })
  const recoveryFixture = databaseMigrationFixture(CAPTURE_CREATED_AT, OBSERVED_AT, 41)
  const recoveryAssertion = {
    id: 'observed_schema41', architecture: 'arm64', sourceCommit: SOURCE_COMMIT,
    candidateBundleSha256: candidateAppsByArchitecture.arm64.bundleSha256,
    releaseContractSha256: requirements.releaseContractSha256, observedAt: OBSERVED_AT,
    assertedBy: 'synthetic-recovery-operator', assertionSource: 'external',
    databaseMigration: recoveryFixture.receipt,
  }
  const recoveryFileInputs = [Buffer.from(JSON.stringify(recoveryAssertion)), ...recoveryFixture.files.values()]
  const recoveryFiles = recoveryFileInputs.map((bytes, fileIndex) => {
    const relative = `database-recovery/proof-${fileIndex}.json`
    fs.mkdirSync(path.join(root, 'database-recovery'), { recursive: true })
    fs.writeFileSync(path.join(root, relative), bytes)
    files.push({ path: relative, bytes: bytes.length, sha256: sha256(bytes) })
    return relative
  })
  const index = {
    schemaVersion: 4,
    acceptanceId: 'acceptance-fixture-1',
    evidenceClass,
    appVersion: requirements.appVersion,
    upgradeFromAppVersions: requirements.upgradeFromAppVersions,
    sourceCommit: SOURCE_COMMIT,
    captureCreatedAt: CAPTURE_CREATED_AT,
    captureNonce,
    generatedAt: GENERATED_AT,
    requirementsSha256: requirements.sha256,
    releaseContractSha256: requirements.releaseContractSha256,
    candidateAppsByArchitecture,
    entries: acceptanceEntries,
    customPaths: acceptanceCustom,
    upgradePaths: [...acceptanceEntries, ...acceptanceCustom]
      .flatMap(entry => requirements.upgradeFromAppVersions.map((fromAppVersion: string) => {
      const targetKey = entry.targetKey
      const targetId = entry.targetId
      const candidateApp = candidateAppsByArchitecture[entry.environment.architecture as 'arm64' | 'x64']
      const targetIdentitySha256 = hostAcceptanceTargetIdentityDigest(entry)
      const assertionRelative = `upgrades/${targetKey}/${fromAppVersion}.assertion.txt`
      const assertions = [`Upgrade from ${fromAppVersion} retained Agent identity, history, and statistics`]
      const installationId = targetId === 'codex-desktop' && codexDataOnly ? null : `upgrade-installation-${targetId}-${fromAppVersion}`
      const originalAgentId = `eb_upgrade_${targetId}_${fromAppVersion.replaceAll('.', '_')}`
      const migration = databaseMigrationFixture(CAPTURE_CREATED_AT, OBSERVED_AT)
      if (targetId === 'codex-desktop') {
        for (const observation of [migration.before, migration.after] as any[]) {
          observation.tables.agents.identities = [{id: originalAgentId,toolType:'codex'}]
          observation.tables.agent_installations = {present:true,identities:[{id:installationId,agentId:originalAgentId,hostVariant:'codex-desktop',desiredState:'managed'}]}
          observation.codexConfiguration = {schemaVersion:1,catalogId:'codex-desktop',invalid:false,legacySkillsObserved:true,
            files:['.codex/config.toml','.codex/hooks.json','.agents/skills/tidemind/SKILL.md'].map(p=>({path:p,state:'regular',sha256:'a'.repeat(64)})),
            bindings:[{selector:'tidemind-fixture',agentId:originalAgentId}],secondaryAgentIds:[originalAgentId],secondaryPresent:true}
        }
        if (codexDataOnly) {
          for (const observation of [migration.before,migration.after] as any[]) {
            observation.tables.agent_installations.identities = []
            observation.codexConfiguration.files.forEach((file:any)=>{file.state='absent';delete file.sha256})
            observation.codexConfiguration.bindings=[];observation.codexConfiguration.secondaryAgentIds=[];observation.codexConfiguration.secondaryPresent=false
            if (codexDataOnly==='missing-facts')delete observation.codexConfiguration
          }
          if (codexDataOnly==='lost-agent')(migration.after.tables.agents as any).identities=[]
        }
        migration.files.clear()
        migration.receipt.beforeEvidenceSha256 = migration.add(migration.before)
        migration.receipt.backupEvidenceSha256 = migration.receipt.beforeEvidenceSha256
        migration.receipt.afterEvidenceSha256 = migration.add(migration.after)
      }
      migration.receipt.batchId += ':' + fromAppVersion + (targetId === 'codex-desktop' ? ':' + targetKey : '')
      const migrationFiles = [...migration.files].map(([hash, bytes], fileIndex) => {
        const relative = `upgrades/${targetKey}/${fromAppVersion}.db-${fileIndex}.json`
        const absolute = path.join(root, ...relative.split('/'))
        fs.mkdirSync(path.dirname(absolute), { recursive: true }); fs.writeFileSync(absolute, bytes)
        files.push({ path: relative, bytes: bytes.length, sha256: hash })
        return relative
      })
      const assertionContent = `${JSON.stringify({
        schemaVersion: 2,
        targetKey,
        targetId,
        fromAppVersion,
        toAppVersion: requirements.appVersion,
        sourceCommit: SOURCE_COMMIT,
        releaseContractSha256: requirements.releaseContractSha256,
        candidateBundleSha256: candidateApp.bundleSha256,
        targetIdentitySha256,
        outcome: 'passed',
        assertionSource: 'human',
        assertedBy: `upgrade-operator-${targetId}-${fromAppVersion}`,
        observedAt: OBSERVED_AT,
        assertions,
        installationId,
        originalAgentId,
        migratedAgentId: originalAgentId,
        historyPreserved: true,
        statisticsPreserved: true,
        databaseMigration: migration.receipt,
      })}\n`
      const assertionAbsolute = path.join(root, ...assertionRelative.split('/'))
      fs.mkdirSync(path.dirname(assertionAbsolute), { recursive: true })
      fs.writeFileSync(assertionAbsolute, assertionContent)
      files.push({
        path: assertionRelative,
        bytes: Buffer.byteLength(assertionContent),
        sha256: sha256(assertionContent),
      })
      const evidenceIds = [sha256(assertionContent), ...migration.files.keys()]
      const digestInput = {
        targetKey,
        targetId,
        fromAppVersion,
        toAppVersion: requirements.appVersion,
        status: 'passed',
        observedAt: OBSERVED_AT,
        assertionSource: 'human',
        assertedBy: `upgrade-operator-${targetId}-${fromAppVersion}`,
        assertions,
        installationId,
        originalAgentId,
        migratedAgentId: originalAgentId,
        historyPreserved: true,
        statisticsPreserved: true,
        databaseMigration: migration.receipt,
        targetIdentitySha256,
        evidenceIds,
      }
      const receipt = {
        targetKey,
        targetId,
        fromAppVersion,
        toAppVersion: requirements.appVersion,
        sourceCommit: SOURCE_COMMIT,
        candidateBundleSha256: candidateApp.bundleSha256,
        releaseContractSha256: requirements.releaseContractSha256,
        targetIdentitySha256,
        installationId: digestInput.installationId,
        originalAgentId: digestInput.originalAgentId,
        migratedAgentId: digestInput.migratedAgentId,
        evidenceIds,
        outcomeDigest: hostAcceptanceUpgradeOutcomeDigest({
          ...digestInput,
          sourceCommit: SOURCE_COMMIT,
          releaseContractSha256: requirements.releaseContractSha256,
          candidateBundleSha256: candidateApp.bundleSha256,
        }),
      }
      const receiptRelative = `upgrades/${targetKey}/${fromAppVersion}.receipt.json`
      const receiptContent = `${JSON.stringify(receipt)}\n`
      fs.writeFileSync(path.join(root, ...receiptRelative.split('/')), receiptContent)
      files.push({
        path: receiptRelative,
        bytes: Buffer.byteLength(receiptContent),
        sha256: sha256(receiptContent),
      })
      const { evidenceIds: _evidenceIds, ...upgrade } = digestInput
      return { ...upgrade, receipt, evidenceFiles: [receiptRelative, assertionRelative, ...migrationFiles] }
    })),
    databaseRecoveryPaths: [{ ...recoveryAssertion, evidenceFiles: recoveryFiles }],
    files,
    review: null as null | {
      reviewer: string
      reviewedAt: string
      decision: string
      evidenceManifestSha256: string
      candidateAppsSha256: string
      releaseContractSha256: string
    },
  }
  if(manualMigrationDeferral){
    Object.assign(index,{migrationAcceptanceDeferral:requirements.migrationAcceptanceDeferral})
    index.entries=index.entries.map((entry:any)=>deferredHostAcceptanceTarget(requirements,entry)??entry)
    index.customPaths=index.customPaths.map((entry:any)=>deferredHostAcceptanceTarget(requirements,entry)??entry)
    index.upgradePaths=[];index.databaseRecoveryPaths=[]
    const used=new Set(index.entries.flatMap((entry:any)=>entry.steps?.flatMap((step:any)=>step.evidenceFiles)??[]))
    for(const file of [...files])if(!used.has(file.path)){
      fs.rmSync(path.join(root,file.path));files.splice(files.indexOf(file),1)
    }
  }
  index.review = {
    reviewer: 'independent-release-auditor',
    reviewedAt: OBSERVED_AT,
    decision: 'approved',
    evidenceManifestSha256: sha256(JSON.stringify(
      [...files].sort((left, right) => left.path.localeCompare(right.path)),
    )),
    candidateAppsSha256: sha256(JSON.stringify(candidateAppsByArchitecture)),
    releaseContractSha256: requirements.releaseContractSha256,
  }
  const indexPath = path.join(root, 'index.json')
  contracts.set(indexPath, contract)
  const write = () => fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
  write()
  return { root, indexPath, index, write, requirements }
}

function verify(indexPath: string, allowFixture = true) {
  const contract = contracts.get(indexPath)
  if (!contract) throw new Error(`missing test contract for ${indexPath}`)
  return verifyAgentIntegrationHostAcceptance({
    indexPath,
    expectedAppVersion: '0.2.92',
    expectedSourceCommit: SOURCE_COMMIT,
    requirementsPath: contract.requirementsPath,
    releaseManifestPath: contract.releaseManifestPath,
    allowFixture,
  })
}

describe('real-host Agent Integration acceptance verifier', () => {
  it('verifies the Apple Silicon release with only its arm64 candidate and complete arm64 evidence', () => {
    const built = fixture('fixture', undefined, ['arm64'])
    expect(Object.keys(built.index.candidateAppsByArchitecture)).toEqual(['arm64'])
    expect(built.requirements.targets.every((target: { architecture: string }) => target.architecture === 'arm64')).toBe(true)
    expect(verify(built.indexPath).status).toBe('passed')
    delete built.index.candidateAppsByArchitecture.arm64
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/exact release candidate apps: arm64/)
  })

  it('freezes the historical 0.2.95 release to Apple Silicon without deleting host distribution architecture metadata', () => {
    const requirements = loadAgentHostAcceptanceRequirements(historical095RequirementsPath, historical095ManifestPath)
    expect(requirements.appVersion).toBe('0.2.95')
    expect(requirements.releaseMacArchitectures).toEqual(['arm64'])
    expect(requirements.targets.length).toBeGreaterThan(0)
    expect(requirements.targets.every((target: { architecture: string }) => target.architecture === 'arm64')).toBe(true)
    expect(requirements.entries.some((entry: { officialDistributions: Array<{ supportedMacArchitectures: string[] }> }) =>
      entry.officialDistributions.some(distribution => distribution.supportedMacArchitectures.includes('x64')))).toBe(true)
  })
  it('accepts Codex database-only null association only from matching before/after facts',()=>{
    const built=fixture('fixture',undefined,['arm64'],'valid')
    expect(verify(built.indexPath).status).toBe('passed')
    const upgrades=built.index.upgradePaths.filter((item:any)=>item.targetId==='codex-desktop')
    expect(upgrades.length).toBeGreaterThan(0);expect(upgrades.every((item:any)=>item.installationId===null)).toBe(true)
  })
  it.each(['missing-facts','lost-agent'] as const)('rejects formal Codex null with %s',mode=>{
    const built=fixture('fixture',undefined,['arm64'],mode)
    expect(()=>verify(built.indexPath)).toThrow(/Codex upgrade baseline/)
  })
  it('accepts a complete version/source-bound fixture only in unit-test mode', () => {
    const built = fixture()
    expect(verify(built.indexPath)).toMatchObject({
      status: 'passed',
      appVersion: '0.2.92',
      sourceCommit: SOURCE_COMMIT,
      entryCount: built.requirements.targets.length,
      customPathCount: 5,
      upgradePathCount: (built.requirements.targets.length + built.requirements.customTargets.length) * built.requirements.upgradeFromAppVersions.length,
      evidenceFileCount: built.index.files.length,
    })
    expect(() => verify(built.indexPath, false)).toThrow(/requires real_host evidence/)
  })

  it('rejects label-only real-host evidence without the physical signed candidate app', () => {
    const built = fixture('real_host')
    expect(() => verify(built.indexPath, false)).toThrow(/requires an absolute --candidate-app-arm64 path/)
  })

  it('rejects a missing release variant', () => {
    const missingEntry = fixture()
    missingEntry.index.entries.pop()
    missingEntry.write()
    expect(() => verify(missingEntry.indexPath)).toThrow(/entry count mismatch/)
  })

  it('fails closed when an architecture target is missing, duplicated, or mislabeled', () => {
    const missing = fixture()
    missing.index.entries = missing.index.entries.filter((entry: { targetKey: string }) => (
      entry.targetKey !== releaseTargetKey('cursor-desktop', 'x64')
    ))
    missing.write()
    expect(() => verify(missing.indexPath)).toThrow(/entry count mismatch/)

    const duplicate = fixture()
    duplicate.index.entries[1].targetKey = duplicate.index.entries[0].targetKey
    duplicate.write()
    expect(() => verify(duplicate.indexPath)).toThrow(/contain duplicates/)

    const swapped = fixture()
    const x64 = swapped.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    x64.environment.architecture = 'arm64'
    swapped.write()
    expect(() => verify(swapped.indexPath)).toThrow(/architectures differ|architecture mismatch/)
  })

  it('rejects Rosetta evidence even when the candidate process and target both report x64', () => {
    const translated = fixture()
    const x64 = translated.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    x64.environment.hardwareArchitecture = 'arm64'
    x64.environment.translationMode = 'rosetta'
    translated.write()
    expect(() => verify(translated.indexPath)).toThrow(/Rosetta is compatibility preflight only/)
  })

  it('binds physical hardware and translation mode into the upgrade target identity', () => {
    const built = fixture()
    const x64 = built.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    const nativeIdentity = hostAcceptanceTargetIdentityDigest(x64)
    const translated = structuredClone(x64)
    translated.environment.hardwareArchitecture = 'arm64'
    translated.environment.translationMode = 'rosetta'
    expect(hostAcceptanceTargetIdentityDigest(translated)).not.toBe(nativeIdentity)
  })

  it('requires independent evidence for every OpenClaw architecture and distribution topology', () => {
    const built = fixture()
    const targets = built.index.entries.filter((entry: { targetId: string }) => entry.targetId === 'openclaw-local')
    expect(targets.map((entry: { targetKey: string }) => entry.targetKey).sort()).toEqual([
      releaseTargetKey('openclaw-local', 'arm64', 'cli:openclaw-local:npm-global'),
      releaseTargetKey('openclaw-local', 'arm64', 'cli:openclaw-local:portable-wrapper'),
      releaseTargetKey('openclaw-local', 'x64', 'cli:openclaw-local:npm-global'),
      releaseTargetKey('openclaw-local', 'x64', 'cli:openclaw-local:portable-wrapper'),
    ].sort())
    for (const target of targets) {
      expect(target.steps.map((step: { id: string }) => step.id)).toEqual(expect.arrayContaining([
        'official_plugins_list', 'official_plugin_inspect', 'plugin_runtime',
      ]))
    }

    const missing = fixture()
    const missingKey = releaseTargetKey('openclaw-local', 'x64', 'cli:openclaw-local:npm-global')
    missing.index.entries = missing.index.entries.filter((entry: { targetKey: string }) => entry.targetKey !== missingKey)
    missing.write()
    expect(() => verify(missing.indexPath)).toThrow(/release entry count mismatch/)
  })

  it('requires the real OpenClaw matrix to prove plugin discovery, inspection, runtime, restart, and lifecycle', () => {
    const requirements = loadAgentHostAcceptanceRequirements(historical095RequirementsPath, historical095ManifestPath)
    const targets = requirements.targets.filter((target: { catalogId: string }) => target.catalogId === 'openclaw-local')
    expect(targets).toHaveLength(2)
    expect(targets.every((target: { architecture: string }) => target.architecture === 'arm64')).toBe(true)
    for (const target of targets) {
      expect(requiredHostAcceptanceSteps(requirements, target)).toEqual(expect.arrayContaining([
        'official_host_version', 'official_plugins_list', 'official_plugin_inspect', 'plugin_runtime',
        'read_back', 'restart_persistence',
        'lifecycle_session_start', 'lifecycle_pre_compact', 'lifecycle_post_compact', 'lifecycle_session_end',
      ]))
    }
  })

  it('rejects OpenClaw evidence spliced across distribution topologies', () => {
    const built = fixture()
    const portable = built.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('openclaw-local', 'arm64', 'cli:openclaw-local:portable-wrapper')
    ))
    const npmGlobal = built.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('openclaw-local', 'arm64', 'cli:openclaw-local:npm-global')
    ))
    portable.distribution = structuredClone(npmGlobal.distribution)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/distribution is not accepted|immutable artifact receipt/)
  })

  it('binds every architecture target and upgrade to its corresponding candidate bundle', () => {
    const built = fixture()
    const x64 = built.index.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    x64.steps[0].receipt.candidateBundleSha256 = built.index.candidateAppsByArchitecture.arm64.bundleSha256
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/candidateBundleSha256 mismatch/)

    const upgrade = fixture()
    const x64Upgrade = upgrade.index.upgradePaths.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    x64Upgrade.receipt.candidateBundleSha256 = upgrade.index.candidateAppsByArchitecture.arm64.bundleSha256
    upgrade.write()
    expect(() => verify(upgrade.indexPath)).toThrow(/candidateBundleSha256 mismatch/)
  })

  it('rejects a missing required target step', () => {
    const missingStep = fixture()
    missingStep.index.entries[0].steps.pop()
    missingStep.write()
    expect(() => verify(missingStep.indexPath)).toThrow(/exact required step set/)
  })

  it('rejects a missing Custom path', () => {
    const missingCustom = fixture()
    missingCustom.index.customPaths.pop()
    missingCustom.write()
    expect(() => verify(missingCustom.indexPath)).toThrow(/Custom path count mismatch/)
  })

  it.each([
    'nonstandard_config_root', 'manual_mcp_client',
    'manual_mcp_client:standard_mcp_servers:tidemind',
    'manual_mcp_client:nested_mcp_servers:tidemind_nested',
    'manual_mcp_client:opencode_mcp:tidemind_opencode',
  ])('requires distinct upgrade evidence for Custom %s', targetKey => {
    const built = fixture()
    const upgrades = built.index.upgradePaths.filter(upgrade => upgrade.targetKey === targetKey)
    expect(upgrades.map(upgrade => upgrade.fromAppVersion)).toEqual(built.requirements.upgradeFromAppVersions)
    built.index.upgradePaths = built.index.upgradePaths.filter(upgrade => upgrade !== upgrades[0])
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/upgrade path count mismatch/)
  })

  it('requires independent schema41 recovery in addition to all host upgrades', () => {
    const built = fixture()
    built.index.databaseRecoveryPaths = []
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/independent observed schema41 recovery/)
  })

  it('rejects a v3 receipt even if its app version is relabeled 0.2.94', () => {
    const built = fixture()
    built.index.schemaVersion = 3
    built.index.appVersion = '0.2.94'
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/acceptance schema version mismatch/)
  })

  it('rejects a missing required upgrade baseline', () => {
    const missingUpgrade = fixture()
    missingUpgrade.index.upgradePaths.pop()
    missingUpgrade.write()
    expect(() => verify(missingUpgrade.indexPath)).toThrow(/upgrade path count mismatch/)
  })

  it('requires only the steps promised by each capability and management mode', () => {
    const built = fixture()
    const migration = built.index.entries.find((entry: { targetId: string }) => (
      entry.targetId === 'claude-desktop-legacy'
    ))
    expect(migration.steps.map((step: { id: string }) => step.id)).toEqual([
      'brain_prepare',
      'memory_closure',
      'official_host_version',
      'distribution_identity',
      'legacy_selector_identity',
      'read_back',
      'restart_persistence',
      'history_callable',
    ])
    expect(migration.steps.map((step: { id: string }) => step.id)).not.toEqual(expect.arrayContaining(['connect', 'disconnect']))
    expect(built.index.upgradePaths.filter((upgrade: { targetKey: string }) => (
      upgrade.targetKey === migration.targetKey
    )).map((upgrade: { fromAppVersion: string }) => upgrade.fromAppVersion).sort()).toEqual(['0.2.89', '0.2.91'])
    const guided = built.index.entries.find((entry: { targetId: string }) => (
      entry.targetId === 'opencode-v2-beta-cli'
    ))
    expect(guided.steps.map((step: { id: string }) => step.id)).not.toContain('lifecycle')
    expect(guided.steps.map((step: { id: string }) => step.id)).not.toContain('recovery')
    const managed = built.index.entries.find((entry: { targetId: string }) => (
      entry.targetId === 'cursor-desktop'
    ))
    expect(managed.steps.map((step: { id: string }) => step.id)).toEqual(expect.arrayContaining([
      'instruction_loaded', 'lifecycle_session_start', 'lifecycle_pre_compact',
      'recovery', 'conflict', 'pause_resume',
    ]))
    expect(managed.steps.map((step: { id: string }) => step.id)).not.toContain('lifecycle')
  })

  it('rejects a generic lifecycle result in place of every required signal', () => {
    const built = fixture()
    const managed = built.index.entries.find((entry: { targetId: string }) => entry.targetId === 'cursor-desktop')
    managed.steps = managed.steps
      .filter((step: { id: string }) => !step.id.startsWith('lifecycle_'))
      .concat({ ...managed.steps[0], id: 'lifecycle' })
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/exact required step set/)
  })

  it('binds Custom paths to their real capability and released source variant', () => {
    const built = fixture()
    const manual = built.index.customPaths.find((entry: { targetId: string }) => entry.targetId === 'manual_mcp_client')
    expect(manual).toMatchObject({ sourceCatalogId: null, targetCapability: 2 })
    expect(manual.steps.map((step: { id: string }) => step.id)).not.toContain('instruction_loaded')

    const nonstandard = built.index.customPaths.find((entry: { targetId: string }) => (
      entry.targetId === 'nonstandard_config_root'
    ))
    expect(nonstandard).toMatchObject({ sourceCatalogId: 'cursor-desktop', targetCapability: 4 })
    expect(nonstandard.steps.map((step: { id: string }) => step.id)).toEqual(expect.arrayContaining([
      'lifecycle_session_start', 'lifecycle_pre_compact',
    ]))

    manual.targetCapability = 3
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/targetCapability mismatch/)
  })

  it('rejects a Custom nonstandard path not bound to a released source variant', () => {
    const built = fixture()
    const nonstandard = built.index.customPaths.find((entry: { targetId: string }) => (
      entry.targetId === 'nonstandard_config_root'
    ))
    nonstandard.sourceCatalogId = 'unreleased-agent'
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/not a released host/)
  })

  it('binds formal Custom evidence to its physical selector and current Adapter read-back', () => {
    const built = fixture('real_host')
    expect(() => verify(built.indexPath)).not.toThrow()
    const manual = built.index.customPaths.find((entry: { targetId: string }) => (
      entry.targetId === 'manual_mcp_client'
    ))
    manual.customBinding.readBackProofSha256 = sha256('spliced-read-back')
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/does not bind the frozen candidate|differs from its signed candidate metadata export/)
  })

  it('accepts user-owned formal Custom activity without claiming file read-back or recovery', () => {
    const built = fixture('real_host', 'real_profile')
    expect(() => verify(built.indexPath)).not.toThrow()
    const manual = built.index.customPaths.find((entry: { targetKey: string }) => entry.targetKey === 'manual_mcp_client:standard_mcp_servers:tidemind')
    expect(manual.customBinding).toMatchObject({ configurationOwnership: 'user', configFileIdentitySha256: null, readBackProofSha256: null })
    expect(manual.steps.map((step: { id: string }) => step.id)).not.toEqual(expect.arrayContaining(['read_back']))
    expect(manual.steps.map((step: { id: string }) => step.id)).not.toContain('recovery')
    expect(manual.steps.map((step: { id: string }) => step.id)).toEqual(expect.arrayContaining(['scan_persistence','restart_persistence','pause_resume']))
    manual.customBinding.activityBinding.agentId = 'another-agent'
    manual.metadataExport.targetMetadata.customBinding = manual.customBinding
    manual.metadataExport.exportHash = hostAcceptanceTargetMetadataExportHash(manual.metadataExport)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/agentId mismatch/)
  })

  it('publishes a v4 schema that requires all five Custom matrix receipts', () => {
    const built = fixture('real_host')
    const schema = JSON.parse(fs.readFileSync(new URL('../../scripts/agent-integration-host-acceptance-v4.schema.json', import.meta.url), 'utf8'))
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
    expect(validate(built.index), JSON.stringify(validate.errors)).toBe(true)
    const translated = structuredClone(built.index)
    const x64 = translated.entries.find((entry: { targetKey: string }) => (
      entry.targetKey === releaseTargetKey('cursor-desktop', 'x64')
    ))
    x64.environment.hardwareArchitecture = 'arm64'
    x64.environment.translationMode = 'rosetta'
    expect(validate(translated)).toBe(false)
    built.index.customPaths.pop()
    expect(validate(built.index)).toBe(false)
  })

  it.each(['schema','selector','brain_prepare','pause_resume','scan_persistence'])('rejects a folded or incomplete guided Custom matrix: %s', defect => {
    const built = fixture('real_host')
    const manual = built.index.customPaths.find((entry: { targetKey: string }) => entry.targetKey === 'manual_mcp_client:nested_mcp_servers:tidemind_nested')
    if (defect === 'schema') manual.customBinding.activityBinding.schemaKind = 'standard_mcp_servers'
    else if (defect === 'selector') manual.customBinding.activityBinding.selectorKey = 'tidemind'
    else manual.steps = manual.steps.filter((step: { id: string }) => step.id !== defect)
    manual.metadataExport.targetMetadata.customBinding = manual.customBinding
    manual.metadataExport.exportHash = hostAcceptanceTargetMetadataExportHash(manual.metadataExport)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/schema\/selector targetKey mismatch|exact required step set/)
  })

  it.each(['readback','incomplete'])('rejects user-owned Custom %s claims', kind => {
    const built = fixture('real_host', 'real_profile')
    const manual = built.index.customPaths.find((entry: { targetKey: string }) => entry.targetKey === 'manual_mcp_client:standard_mcp_servers:tidemind')
    if (kind === 'readback') manual.customBinding.readBackProofSha256 = sha256('invented-read-back')
    else manual.customBinding.activityBinding.evidence = manual.customBinding.activityBinding.evidence.filter((event: { signalName: string }) => event.signalName !== 'brain_prepare')
    manual.metadataExport.targetMetadata.customBinding = manual.customBinding
    manual.metadataExport.exportHash = hostAcceptanceTargetMetadataExportHash(manual.metadataExport)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/user-owned Custom binding|requires prepare, recall and digest/)
  })

  it('rejects a formal Custom binding with the wrong physical proof shape', () => {
    const built = fixture('real_host')
    const nonstandard = built.index.customPaths.find((entry: { targetId: string }) => (
      entry.targetId === 'nonstandard_config_root'
    ))
    nonstandard.customBinding.sourceLiveTrustProofSha256 = null
    nonstandard.metadataExport.targetMetadata.customBinding.sourceLiveTrustProofSha256 = null
    nonstandard.metadataExport.exportHash = hostAcceptanceTargetMetadataExportHash(nonstandard.metadataExport)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/nonstandard Custom binding is invalid/)
  })

  it('rejects source commit drift', () => {
    const source = fixture()
    const sourceContract = contracts.get(source.indexPath)!
    expect(() => verifyAgentIntegrationHostAcceptance({
      indexPath: source.indexPath,
      expectedAppVersion: '0.2.92',
      expectedSourceCommit: 'b'.repeat(40),
      requirementsPath: sourceContract.requirementsPath,
      releaseManifestPath: sourceContract.releaseManifestPath,
      allowFixture: true,
    })).toThrow(/source commit mismatch/)
  })

  it('rejects app version drift', () => {
    const version = fixture()
    version.index.appVersion = '0.2.91'
    version.write()
    expect(() => verify(version.indexPath)).toThrow(/app version mismatch/)
  })

  it('rejects missing official host metadata', () => {
    const host = fixture()
    host.index.entries[0].hostVersion = ''
    host.write()
    expect(() => verify(host.indexPath)).toThrow(/official host version/)
  })

  it('rejects a host version absent from releaseAcceptedExactVersions', () => {
    const unaccepted = fixture('real_host')
    unaccepted.index.entries[0].hostVersion = '9.9.9'
    unaccepted.write()
    expect(() => verify(unaccepted.indexPath))
      .toThrow(/host version is not accepted by the frozen release contract/)
  })

  it('rejects host bytes or portable proof spliced away from the immutable version-and-architecture receipt', () => {
    const bytes = fixture()
    bytes.index.entries[0].distribution.executableSha256 = sha256('different executable')
    bytes.index.entries[0].distribution.rawExecutableSha256 = sha256('different executable')
    bytes.write()
    expect(() => verify(bytes.indexPath)).toThrow(/does not match its immutable artifact receipt/)

    const proof = fixture()
    proof.index.entries[0].distribution.portableArtifactFingerprint = sha256('different proof')
    proof.write()
    expect(() => verify(proof.indexPath)).toThrow(/does not match its immutable artifact receipt/)
  })

  it('rejects the old single-upgrade v1 shape instead of silently accepting incomplete migration evidence', () => {
    const built = fixture()
    const legacy = built.index as unknown as Record<string, unknown>
    legacy.schemaVersion = 1
    legacy.upgradeFromAppVersion = '0.2.91'
    delete legacy.upgradeFromAppVersions
    delete legacy.upgradePaths
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/fields|schema version|upgrade/i)
  })

  it('requires an upgrade to preserve the original Agent ID', () => {
    const identity = fixture()
    identity.index.upgradePaths[0].migratedAgentId = 'eb_changed'
    identity.write()
    expect(() => verify(identity.indexPath)).toThrow(/preserve Agent ID/)
  })

  it('requires an upgrade to preserve history and statistics', () => {
    const history = fixture()
    history.index.upgradePaths[0].historyPreserved = false
    history.write()
    expect(() => verify(history.indexPath)).toThrow(/history and statistics/)
  })

  it('requires both frozen upgrade source versions', () => {
    const wrongBaseline = fixture()
    wrongBaseline.index.upgradeFromAppVersions = ['0.2.91']
    wrongBaseline.write()
    expect(() => verify(wrongBaseline.indexPath)).toThrow(/upgrade source versions mismatch/)
  })

  it('rejects evidence content drift', () => {
    const drift = fixture()
    fs.appendFileSync(path.join(drift.root, drift.index.files[0].path), 'tampered\n')
    expect(() => verify(drift.indexPath)).toThrow(/size changed|content changed/)
  })

  it('rejects an unindexed file in the bundle', () => {
    const extra = fixture()
    fs.writeFileSync(path.join(extra.root, 'extra.txt'), 'not indexed\n')
    expect(() => verify(extra.indexPath)).toThrow(/file set differs/)
  })

  it('keeps the workflow candidate-transfer receipt outside the frozen acceptance bundle', () => {
    const built = fixture('real_host')
    const misplaced = path.join(built.root, 'candidate-transfer.json')
    fs.writeFileSync(misplaced, '{"schemaVersion":1}\n')
    expect(() => verify(built.indexPath)).toThrow(/file set differs/)
    fs.unlinkSync(misplaced)
    const externalDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-integration-host-candidate-transfer-'))
    roots.push(externalDirectory)
    fs.writeFileSync(path.join(externalDirectory, '0.2.92.json'), '{"schemaVersion":1}\n')
    expect(verify(built.indexPath).status).toBe('passed')
  })

  it('rejects an indexed but unreferenced evidence file', () => {
    const unreferenced = fixture()
    const orphan = 'targets/orphan.json'
    const content = 'orphan\n'
    fs.writeFileSync(path.join(unreferenced.root, orphan), content)
    unreferenced.index.files.push({ path: orphan, bytes: Buffer.byteLength(content), sha256: sha256(content) })
    unreferenced.index.review!.evidenceManifestSha256 = sha256(JSON.stringify(
      [...unreferenced.index.files].sort((left, right) => left.path.localeCompare(right.path)),
    ))
    unreferenced.write()
    expect(() => verify(unreferenced.indexPath)).toThrow(/unreferenced evidence/)
  })

  it('rejects a forged structured receipt', () => {
    const forged = fixture('real_host')
    forged.index.entries[0].steps[0].receipt.targetId = 'another-agent'
    forged.write()
    expect(() => verify(forged.indexPath)).toThrow(/receipt targetId mismatch/)
  })

  it('rejects fixture ledger exports in a formal real-host bundle', () => {
    const built = fixture('real_host', 'fixture')
    expect(() => verify(built.indexPath)).toThrow(/ledgerSource mismatch/)
  })

  it('rejects a lifecycle export replayed under another capture nonce', () => {
    const built = fixture('real_host')
    built.index.captureNonce = '8'.repeat(64)
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/captureNonce mismatch/)
  })

  it('detects lifecycle event-id replacement through the full export hash', () => {
    const built = fixture('real_host')
    const target = built.index.entries.find(entry => entry.steps.some(step => step.id.startsWith('lifecycle_')))!
    const step = target.steps.find(entry => entry.id.startsWith('lifecycle_'))!
    const assertionFile = step.evidenceFiles.find(relative => relative.endsWith('.assertion.txt'))!
    const assertionPath = path.join(built.root, assertionFile)
    const assertion = JSON.parse(fs.readFileSync(assertionPath, 'utf8'))
    assertion.activityReceipt.id = `aha_${'f'.repeat(24)}`
    const content = `${JSON.stringify(assertion)}\n`
    fs.writeFileSync(assertionPath, content)
    const descriptor = built.index.files.find(file => file.path === assertionFile)!
    descriptor.bytes = Buffer.byteLength(content)
    descriptor.sha256 = sha256(content)
    built.index.review!.evidenceManifestSha256 = sha256(JSON.stringify(
      [...built.index.files].sort((left, right) => left.path.localeCompare(right.path)),
    ))
    built.write()
    expect(() => verify(built.indexPath)).toThrow(/export hash mismatch/)
  })

  it('rejects receipt reuse across steps', () => {
    const reused = fixture('real_host')
    reused.index.entries[0].steps[1].evidenceFiles = [
      reused.index.entries[0].steps[0].evidenceFiles[0],
      reused.index.entries[0].steps[0].evidenceFiles[1],
    ]
    reused.write()
    expect(() => verify(reused.indexPath)).toThrow(/reuses a receipt file across steps/)
  })

  it('rejects steps spliced from a different Installation or Agent', () => {
    const spliced = fixture('real_host')
    spliced.index.entries[0].steps[0].receipt.installationId = 'another-installation'
    spliced.index.entries[0].steps[0].receipt.agentId = 'another-agent'
    spliced.write()
    expect(() => verify(spliced.indexPath)).toThrow(/different Installation or Agent/)
  })

  it('rejects an unreviewed evidence manifest', () => {
    const unreviewed = fixture('real_host')
    unreviewed.index.review!.decision = 'pending'
    unreviewed.write()
    expect(() => verify(unreviewed.indexPath)).toThrow(/not independently approved/)
  })

  it('rejects a synthetic outcome digest derived from command success', () => {
    const synthetic = fixture('real_host')
    synthetic.index.entries[0].steps[0].receipt.outcomeDigest = sha256('exit-code-zero')
    const receiptFile = synthetic.index.entries[0].steps[0].evidenceFiles[0]
    const receiptContent = `${JSON.stringify(synthetic.index.entries[0].steps[0].receipt)}\n`
    fs.writeFileSync(path.join(synthetic.root, receiptFile), receiptContent)
    const receiptDescriptor = synthetic.index.files.find(file => file.path === receiptFile)!
    receiptDescriptor.bytes = Buffer.byteLength(receiptContent)
    receiptDescriptor.sha256 = sha256(receiptContent)
    synthetic.index.review!.evidenceManifestSha256 = sha256(JSON.stringify(
      [...synthetic.index.files].sort((left, right) => left.path.localeCompare(right.path)),
    ))
    synthetic.write()
    expect(() => verify(synthetic.indexPath)).toThrow(/outcome digest mismatch/)
  })

  it('rejects evidence hash substitution', () => {
    const substituted = fixture('real_host')
    substituted.index.entries[0].steps[0].receipt.evidenceIds = [sha256('different evidence')]
    substituted.write()
    expect(() => verify(substituted.indexPath)).toThrow(/receipt file|evidence IDs do not match/)
  })

  it('rejects a reviewer who also asserted a step', () => {
    const sameReviewer = fixture('real_host')
    sameReviewer.index.review!.reviewer = sameReviewer.index.entries[0].steps[0].assertedBy
    sameReviewer.write()
    expect(() => verify(sameReviewer.indexPath)).toThrow(/reviewer must be independent/)
  })

  it('copies only a verified real-host bundle and verifies the copied bytes', () => {
    const source = fixture('real_host')
    const sourceContract = contracts.get(source.indexPath)!
    const destination = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-host-copy-parent-')), '0.2.92')
    roots.push(path.dirname(destination))
    expect(copyVerifiedAgentIntegrationHostAcceptance({
      sourceIndexPath: source.indexPath,
      destinationDirectory: destination,
      expectedAppVersion: '0.2.92',
      expectedSourceCommit: SOURCE_COMMIT,
      requirementsPath: sourceContract.requirementsPath,
      releaseManifestPath: sourceContract.releaseManifestPath,
      allowFixture: true,
    })).toMatchObject({ status: 'passed', sourceCommit: SOURCE_COMMIT })
    contracts.set(path.join(destination, 'index.json'), sourceContract)
    expect(verify(path.join(destination, 'index.json')).status).toBe('passed')
  })
})


describe('0.2.105 ordinary-use acceptance', () => {
  const archive = 'tests/fixtures/agent-integration'
  const archivedPolicy = path.join(archive, 'host-acceptance-requirements-0.2.105.json')
  const policy = fs.existsSync(archivedPolicy) ? archivedPolicy : 'scripts/agent-integration-host-acceptance-requirements.json'
  const manifest = fs.existsSync(archivedPolicy) ? path.join(archive, 'release-manifest-0.2.105.ts.txt') : undefined

  it('keeps every target and upgrade source, with explicit disclosure and no full-host pass', () => {
    const requirements = loadAgentHostAcceptanceRequirements(policy, manifest)
    expect(requirements.appVersion).toBe('0.2.105')
    expect(requirements.upgradeFromAppVersions).toEqual(['0.2.104'])
    expect(requirements.realHostPolicy.reason).toContain('one M4')
    expect(requirements.realHostPolicy.desktopAcceptance.releaseNotesDisclosureRequired).toBe(true)
    expect(requirements.migrationAcceptanceDeferral).toMatchObject({
      policyId: '0.2.105-single-user-manual-migration', scopes: ['upgrade_matrix', 'observed_schema41'],
    })
    expect(requirements.targets).toHaveLength(23)
    expect(requirements.customTargets).toHaveLength(5)
    for (const target of [...requirements.targets, ...requirements.customTargets]) {
      const deferred = deferredHostAcceptanceTarget(requirements, target)
      expect(deferred.realHostDeferral).toMatchObject({ status: 'deferred', policyId: '0.2.105-ordinary-use-only' })
      expect(upgradeTargetIdentityDigest(deferred, requirements.releaseContractSha256)).toMatch(/^[a-f0-9]{64}$/)
    }
  })

  it('rejects a copied approval for a subsequent release or an undisclosed desktop deferral', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-'))
    roots.push(root)
    const file = path.join(root, 'requirements.json')
    const data = JSON.parse(fs.readFileSync(policy, 'utf8'))
    data.realHostPolicy.desktopAcceptance.releaseNotesDisclosureRequired = false
    fs.writeFileSync(file, JSON.stringify(data))
    expect(() => loadAgentHostAcceptanceRequirements(file, manifest)).toThrow(/approved disclosure/)
    fs.writeFileSync(file, fs.readFileSync(policy, 'utf8').replaceAll('0.2.105', '0.2.106'))
    expect(() => loadAgentHostAcceptanceRequirements(file, manifest)).toThrow(/acceptance requirements/)
  })
})

describe('0.2.94 authorized Codex real-host policy', () => {
  it('keeps full catalog and migration matrix while requiring only Codex runtime steps', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-')); roots.push(root)
    const requirements = loadAgentHostAcceptanceRequirements(historical094RequirementsPath, writeHistorical094HostManifest(root))
    expect(requirements.entries).toHaveLength(19)
    expect(requirements.customTargets).toHaveLength(5)
    expect(requirements.upgradeFromAppVersions).toEqual(['0.2.89','0.2.90','0.2.91','0.2.92','0.2.93'])
    for (const target of requirements.targets) {
      if (target.catalogId === 'codex-cli') {
        expect(realHostAcceptanceDeferral(requirements, target)).toBeNull()
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toEqual(requiredHostAcceptanceSteps(requirements, target))
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toContain('lifecycle_session_end')
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toContain('codex_context_restore_auto')
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toContain('memory_closure')
      } else {
        expect(realHostAcceptanceDeferral(requirements, target)).toMatchObject({status:'deferred',policyId:'0.2.94-codex-only'})
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toEqual([])
        if (target.catalogId === 'codex-desktop') expect(realHostAcceptanceDeferral(requirements, target).releaseNotesDisclosureRequired).toBe(false)
        expect(requiredHostAcceptanceSteps(requirements, target).length).toBeGreaterThan(0)
      }
    }
    for (const target of requirements.customTargets) {
      expect(realHostAcceptanceDeferral(requirements, {...target, disposition:'custom', catalogId:'codex-cli'})).toMatchObject({status:'deferred'})
    }
  })
  it.each(['missing-policy','require-desktop','add-claude','mark-passed','old-exception','omit-desktop-policy','claim-desktop-passed'] as const)('rejects altered scope: %s', mutation => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-')); roots.push(root)
    const requirements = JSON.parse(fs.readFileSync(historical094RequirementsPath,'utf8'))
    if (mutation === 'missing-policy') delete requirements.realHostPolicy
    if (mutation === 'require-desktop') requirements.realHostPolicy.requiredCatalogIds = ['codex-cli','codex-desktop']
    if (mutation === 'add-claude') requirements.realHostPolicy.requiredCatalogIds.push('claude-code-cli')
    if (mutation === 'mark-passed') requirements.realHostPolicy.otherCatalogs = 'passed'
    if (mutation === 'old-exception') requirements.realHostPolicy.id = 'partial-auth-runtime-0.2.93'
    if (mutation === 'omit-desktop-policy') delete requirements.realHostPolicy.desktopAcceptance
    if (mutation === 'claim-desktop-passed') requirements.realHostPolicy.desktopAcceptance.status = 'passed'
    const file = path.join(root, 'requirements.json'); fs.writeFileSync(file,JSON.stringify(requirements))
    expect(() => loadAgentHostAcceptanceRequirements(file, writeHistorical094HostManifest(root))).toThrow()
  })
})


describe('deferred targets are contract declarations, not host observations', () => {
  it('rejects fabricated metadata, steps, omission and changed contract fields', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-policy-')); roots.push(root)
    const requirements = loadAgentHostAcceptanceRequirements(historical094RequirementsPath, writeHistorical094HostManifest(root))
    const entry = requirements.targets.find((target: {catalogId:string}) => target.catalogId === 'cursor-desktop')
    const target = deferredHostAcceptanceTarget(requirements, entry)
    expect(() => validateDeferredHostAcceptanceTarget(target, target)).not.toThrow()
    for (const key of ['hostVersion','environment','installationId','agentId','metadataExport','customBinding','steps']) {
      expect(() => validateDeferredHostAcceptanceTarget({...target,[key]: key === 'steps' ? [] : 'invented'},target)).toThrow()
    }
    const missing = {...target}; delete missing.realHostDeferral
    expect(() => validateDeferredHostAcceptanceTarget(missing,target)).toThrow()
    expect(() => validateDeferredHostAcceptanceTarget({...target,realHostDeferral:{...target.realHostDeferral,status:'passed'}},target)).toThrow()
    expect(upgradeTargetIdentityDigest(target,requirements.releaseContractSha256)).not.toBe(upgradeTargetIdentityDigest({...target,targetKey:'other'},requirements.releaseContractSha256))
    expect(upgradeTargetIdentityDigest(target,requirements.releaseContractSha256)).not.toBe(upgradeTargetIdentityDigest(target,'0'.repeat(64)))
  })
})


describe('single-user 0.2.94 migration deferral', () => {
  it.each(['future-version','multiple-users','passed','extra-scope'] as const)('rejects unauthorized policy %s', mode => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'migration-deferral-'));roots.push(root)
    const raw=JSON.parse(fs.readFileSync(historical094RequirementsPath,'utf8'))
    if(mode==='future-version')raw.appVersion='0.2.95'
    if(mode==='multiple-users')raw.migrationAcceptanceDeferral.audience='public'
    if(mode==='passed')raw.migrationAcceptanceDeferral.status='passed'
    if(mode==='extra-scope')raw.migrationAcceptanceDeferral.scopes.push('codex_runtime')
    const file=path.join(root,'requirements.json');fs.writeFileSync(file,JSON.stringify(raw))
    expect(()=>loadAgentHostAcceptanceRequirements(file, writeHistorical094HostManifest(root))).toThrow()
  })
  it('requires explicit index deferral, preserves version list and signed candidate checks',()=>{
    const built=fixture('fixture',undefined,['arm64'],false,true)
    const contract=contracts.get(built.indexPath)!
    const requirements=built.requirements
    const index:any=built.index
    const check=()=>{built.write();return verifyAgentIntegrationHostAcceptance({indexPath:built.indexPath,expectedAppVersion:'0.2.94',expectedSourceCommit:SOURCE_COMMIT,...contract,allowFixture:true})}
    expect(check()).toMatchObject({status:'passed',migrationAcceptanceDeferral:{status:'deferred_to_installation',execution:'manual_after_release'},upgradePathCount:0})
    expect(index.upgradeFromAppVersions).toEqual(['0.2.89','0.2.91'])
    delete index.migrationAcceptanceDeferral
    expect(check).toThrow(/migration deferral/)
    index.migrationAcceptanceDeferral=requirements.migrationAcceptanceDeferral
    const cli=index.entries.find((entry:any)=>entry.targetId==='codex-cli')
    const saved=cli.steps;cli.steps=[]
    expect(check).toThrow(/required step/)
    cli.steps=saved
    delete index.candidateAppsByArchitecture.arm64
    expect(check).toThrow(/candidate/)
  })
})

describe('0.2.95 explicitly authorized personal beta', () => {
  it('refuses to reuse historical 0.2.95 requirements for the current manifest', () => {
    expect(() => loadAgentHostAcceptanceRequirements(historical095RequirementsPath)).toThrow('acceptance requirements app version differs from release manifest')
  })

  it('requires every Codex CLI runtime step and explicitly records all deferred targets', () => {
    const requirements = loadAgentHostAcceptanceRequirements(historical095RequirementsPath, historical095ManifestPath)
    expect(requirements.upgradeFromAppVersions).toEqual(['0.2.89','0.2.90','0.2.91','0.2.92','0.2.93','0.2.94'])
    expect(requirements.entries).toHaveLength(19)
    expect(requirements.customTargets).toHaveLength(5)
    for (const target of [...requirements.targets, ...requirements.customTargets.map((item: any) => ({ ...item, disposition: 'custom' }))]) {
      if (target.catalogId === 'codex-cli') {
        expect(realHostAcceptanceDeferral(requirements, target)).toBeNull()
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toEqual(requiredHostAcceptanceSteps(requirements, target))
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toContain('memory_closure')
        expect(requiredRealHostAcceptanceSteps(requirements, target)).toContain('codex_context_restore_auto')
      } else {
        expect(realHostAcceptanceDeferral(requirements, target)).toMatchObject({ status: 'deferred', policyId: '0.2.95-codex-only' })
      }
    }
    const desktop = requirements.targets.find((target: any) => target.catalogId === 'codex-desktop')
    expect(realHostAcceptanceDeferral(requirements, desktop)).toMatchObject({ releaseNotesDisclosureRequired: true })
    expect(requirements.migrationAcceptanceDeferral).toMatchObject({ status: 'deferred_to_installation', appVersion: '0.2.95' })
  })

  it.each(['old-policy','future-version','desktop-passed','hidden-desktop','wrong-migration-version','migration-passed'] as const)('rejects policy drift %s', mutation => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-beta-policy-')); roots.push(root)
    const raw = JSON.parse(fs.readFileSync(historical095RequirementsPath, 'utf8'))
    if (mutation === 'old-policy') raw.realHostPolicy.id = '0.2.94-codex-only'
    if (mutation === 'future-version') raw.appVersion = '0.2.96'
    if (mutation === 'desktop-passed') raw.realHostPolicy.desktopAcceptance.status = 'passed'
    if (mutation === 'hidden-desktop') raw.realHostPolicy.desktopAcceptance.releaseNotesDisclosureRequired = false
    if (mutation === 'wrong-migration-version') raw.migrationAcceptanceDeferral.appVersion = '0.2.94'
    if (mutation === 'migration-passed') raw.migrationAcceptanceDeferral.status = 'passed'
    const file = path.join(root, 'requirements.json')
    fs.writeFileSync(file, JSON.stringify(raw))
    expect(() => loadAgentHostAcceptanceRequirements(file, historical095ManifestPath)).toThrow()
  })

  it('preserves signed candidate binding and mandatory Codex evidence while migrations are explicitly deferred', () => {
    const built = fixture('fixture', undefined, ['arm64'], false, '0.2.95')
    const schema = JSON.parse(fs.readFileSync('scripts/agent-integration-host-acceptance-v4.schema.json', 'utf8'))
    const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema)
    expect(validate({ ...built.index, evidenceClass: 'real_host' }), JSON.stringify(validate.errors)).toBe(true)
    expect(validate({ ...built.index, evidenceClass: 'real_host', migrationAcceptanceDeferral: {
      ...built.index.migrationAcceptanceDeferral, policyId: '0.2.94-single-user-manual-migration',
    } })).toBe(false)
    const check = () => {
      built.write()
      return verifyAgentIntegrationHostAcceptance({ indexPath: built.indexPath, expectedAppVersion: '0.2.95',
        expectedSourceCommit: SOURCE_COMMIT, ...contracts.get(built.indexPath)!, allowFixture: true })
    }
    expect(check()).toMatchObject({ status: 'passed', upgradePathCount: 0, migrationAcceptanceDeferral: { status: 'deferred_to_installation' } })
    const cli = built.index.entries.find((entry: any) => entry.targetId === 'codex-cli')
    const original = cli.steps
    cli.steps = []
    expect(check).toThrow(/required step/)
    cli.steps = original
    delete built.index.candidateAppsByArchitecture.arm64
    expect(check).toThrow(/candidate/)
  })
})

describe('0.2.101 Antigravity release acceptance scope', () => {
  function contract(mutate?: (value: any) => void) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-release-policy-')); roots.push(root)
    const requirementsPath = path.join(root, 'requirements.json')
    const manifestPath = path.join(root, 'manifest.ts')
    const raw = JSON.parse(fs.readFileSync(historical101RequirementsPath, 'utf8'))
    mutate?.(raw)
    fs.writeFileSync(requirementsPath, JSON.stringify(raw))
    let manifest = testReleaseManifest(true).replace("VERSION = '0.2.92'", "VERSION = '0.2.101'")
    const template = manifest.match(/^  release\('cursor-desktop'.*$/m)![0]
    const extra = ['codex-cli','antigravity-app','antigravity-cli'].map(id => template.replace("'cursor-desktop'", `'${id}'`)
      .replace("'managed', 4", `'managed', ${id === 'codex-cli' ? 4 : 3}`)
      .replace('"signals":["session_start","pre_compact"]', id === 'codex-cli' ? '"signals":["session_start","pre_compact"]' : '"signals":["session_start"]'))
    manifest = manifest.replace(template, [template, ...extra].join('\n'))
    fs.writeFileSync(manifestPath, manifest)
    return () => loadAgentHostAcceptanceRequirements(requirementsPath, manifestPath)
  }

  it('requires both Antigravity surfaces and defers complete Codex lifecycle acceptance', () => {
    const requirements = contract()()
    expect(requirements.appVersion).toBe('0.2.101')
    expect(requirements.upgradeFromAppVersions).toEqual(['0.2.100'])
    expect(requirements.realHostPolicy.requiredCatalogIds).toEqual(['antigravity-app','antigravity-cli'])
    for (const id of ['antigravity-app','antigravity-cli']) {
      const target = requirements.targets.find((item: any) => item.catalogId === id)
      expect(realHostAcceptanceDeferral(requirements, target)).toBeNull()
      expect(target.targetCapability).toBe(3)
      const steps = requiredRealHostAcceptanceSteps(requirements, target)
      expect(steps).toContain('instruction_loaded')
      expect(steps).toContain('memory_closure')
      expect(steps).toContain('lifecycle_session_start')
      expect(steps).not.toContain('lifecycle_pre_compact')
      expect(steps).not.toContain('lifecycle_session_end')
    }
    for (const id of ['codex-cli','codex-desktop']) {
      const codex = requirements.targets.find((item: any) => item.catalogId === id)
      expect(realHostAcceptanceDeferral(requirements, codex)).toMatchObject({status:'deferred',policyId:'0.2.101-antigravity-only'})
      expect(requiredRealHostAcceptanceSteps(requirements, codex)).toEqual([])
      expect(requiredHostAcceptanceSteps(requirements, codex)).toContain('lifecycle_pre_compact')
    }
    const deferred = requirements.targets.find((item: any) => item.catalogId === 'cursor-desktop')
    const expected = deferredHostAcceptanceTarget(requirements, deferred)
    expect(expected.realHostDeferral.policyId).toBe('0.2.101-antigravity-only')
    expect(upgradeTargetIdentityDigest(expected, requirements.releaseContractSha256)).toBe(sha256(JSON.stringify([
      '0.2.101-deferred-upgrade-contract', requirements.releaseContractSha256,
      expected.targetKey, expected.targetId, null, expected.disposition, expected.targetCapability,
      expected.architecture, expected.realHostDeferral,
    ])))
    expect(requirements.migrationAcceptanceDeferral.appVersion).toBe('0.2.101')
  })

  it.each(['omit-app','omit-cli','prior-101-policy','old-policy','future-version','claim-others-passed','claim-desktop-passed'] as const)('rejects scope widening or missing mandatory host: %s', mutation => {
    const read = contract(raw => {
      if (mutation === 'omit-app') raw.realHostPolicy.requiredCatalogIds = ['antigravity-cli']
      if (mutation === 'omit-cli') raw.realHostPolicy.requiredCatalogIds = ['antigravity-app']
      if (mutation === 'prior-101-policy') raw.realHostPolicy.id = '0.2.101-antigravity-codex'
      if (mutation === 'old-policy') raw.realHostPolicy.id = '0.2.95-codex-only'
      if (mutation === 'future-version') raw.appVersion = '0.2.102'
      if (mutation === 'claim-others-passed') raw.realHostPolicy.otherCatalogs = 'passed'
      if (mutation === 'claim-desktop-passed') raw.realHostPolicy.desktopAcceptance.status = 'passed'
    })
    expect(read).toThrow()
  })

  it('rejects unknown policy IDs when deriving deferred identity', () => {
    expect(() => upgradeTargetIdentityDigest({ realHostDeferral: { policyId: 'any-future-version' } }, 'a'.repeat(64))).toThrow('unknown deferred upgrade policy')
  })
})
