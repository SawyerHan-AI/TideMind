import { withApplyGuard } from '../../../src/db/sync-guard.js'
import { captureVectorParentSync } from '@server/db/vector-parent-sync.js'
import type Database from 'better-sqlite3'
import { manifestCausalSeq, normalizeTs } from './reconciler-utils.js'

export type CloudTable = 'nodes' | 'links'

// Only the fixed SQL templates below are cached. Bind every incoming value.
const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>()
function statement(db: Database.Database, sql: string): Database.Statement {
  let cache = statements.get(db)
  if (!cache) {
    cache = new Map()
    statements.set(db, cache)
  }
  let stmt = cache.get(sql)
  if (!stmt) {
    stmt = db.prepare(sql)
    cache.set(sql, stmt)
  }
  return stmt
}

function hasTable(db: Database.Database, name: string): boolean {
  return !!statement(db, "SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name)
}

function toBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

function jsonArrayText(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value)
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? JSON.stringify(parsed) : '[]'
    } catch {
      return '[]'
    }
  }
  return '[]'
}

function deleteVectorIfPresent(db: Database.Database, nodeId: string): void {
  try {
    statement(db, 'DELETE FROM metadata WHERE key=?').run(`vector.projection_checksum:${nodeId}`)
    const segments = statement(db,
      'SELECT segment_id FROM node_segments WHERE node_id = ?',
    ).all(nodeId) as Array<{ segment_id: string }>
    try {
      const deleteVec = statement(db, 'DELETE FROM nodes_vec WHERE id = ?')
      for (const segment of segments) deleteVec.run(segment.segment_id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/no such (table|module):/i.test(msg)) throw err
    }
    statement(db, 'DELETE FROM node_segments WHERE node_id = ?').run(nodeId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!/no such (table|module):/i.test(msg)) throw err
  }
}

/** ISO `updated` 时间戳比较:a >= b。null/无效当最旧(epoch),两者皆无效时返回 true(取云端,与历史无条件覆盖一致)。 */
function updatedGte(a: unknown, b: unknown): boolean {
  if (a === b) return true // 相同的无效值也都按 -Infinity 比较。
  const parse = (value: unknown) => typeof value === 'string' ? normalizeTs(value, -Infinity) : -Infinity
  return parse(a) >= parse(b)
}

/**
 * 内容方向与清单、上传一致。旧节点缺少正 edit_seq 时使用正文 version，
 * 链接没有 version。同序再比 updated。归档与恢复单独比较真实 edit_seq。
 */
function contentTakesCloud(
  cloud: { edit_seq?: unknown; updated?: unknown },
  local: { edit_seq?: number; updated?: string; version?: number },
  nodeVersion?: number,
): boolean {
  const ce = manifestCausalSeq({ edit_seq: Number(cloud.edit_seq), version: nodeVersion })
  // 双方均无可比较的编辑序号时沿用旧协议按时间判断。不能把插入时的
  // version 默认值 1 当作云端发送的编辑序号，覆盖本地明确的 edit_seq。
  const le = ce === 0 ? Number(local.edit_seq ?? 0) : manifestCausalSeq(local)
  if (ce !== le) return ce > le
  return updatedGte(cloud.updated, local.updated)
}

/** 下行版本防护开关:metadata['cloud.downlink_guard']。默认开;显式设为 'off' 时回退到无条件覆盖(逃生舱)。 */
function downlinkGuardEnabled(db: Database.Database): boolean {
  try {
    const row = statement(db, `SELECT value FROM metadata WHERE key = 'cloud.downlink_guard'`)
      .get() as { value?: string } | undefined
    return row?.value !== 'off'
  } catch {
    return true
  }
}

const nodeColumns = 'id type content title heat refinement connectivity independence specificity subjectivity actuality is_crystal is_tag is_meta source_tool source_session source_stream source_timestamp tags created last_reconsolidated version archived is_keystone is_superseded source_device maturity_score updated edit_seq decay_gen'.split(' ')
const linkColumns = 'id from_id to_id relation strength note auto status created updated edit_seq deleted'.split(' ')

// Replays are common after interrupted pulls. Test all persisted fields with
// SQLite's NULL-safe equality before touching FTS, tag and graph indexes.
function rowUpdater(table: CloudTable, fields: string[]) {
  const sql = `UPDATE ${table} SET ${fields.map(col => col + '=?').join(',')} WHERE id=?
    AND (${fields.join(',')}) IS NOT (${fields.map(() => '?').join(',')})`
  return (db: Database.Database, id: unknown, values: unknown[]) => {
    statement(db, sql).run(...values, id, ...values)
  }
}

function rowWriter(table: CloudTable, columns: string[]) {
  const update = rowUpdater(table, columns.slice(1))
  const insert = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
  return (db: Database.Database, exists: boolean, values: unknown[]) => {
    if (!exists) {
      statement(db, insert).run(...values)
      return
    }
    update(db, values[0], values.slice(1))
  }
}
const writeNode = rowWriter('nodes', nodeColumns)
const writeLink = rowWriter('links', linkColumns)
const updateNodeDerived = rowUpdater('nodes', [
  'heat', 'connectivity', 'independence', 'maturity_score', 'is_keystone', 'is_superseded', 'decay_gen',
])
const updateLinkStrength = rowUpdater('links', ['strength'])

/** 无条件整行写入(新节点 / 云端归档 / 关闭防护 / 云端较新时用)。
 *  localSuperseded:调用方传入的本地 is_superseded 态,与云端值 OR 合并(单调粘滞)。 */
function insertFullNodeRow(db: Database.Database, row: Record<string, unknown>, exists: boolean, localSuperseded = false): void {
  // 纵深防御(2026-06-18 supersede-heat-cloud-roundtrip):退休(superseded)节点的派生字段
  // 必须落地板。即便服务端因旧版本/部署 skew 仍下发高 heat/connectivity/maturity,本地镜像
  // 也强制 heat=0.01/connectivity=0/maturity_score=0,杜绝旧版本在图谱里以高热/大节点复活。
  //
  // sup = 本地||云端(单调,退休只增不减)。HIGH-B 修复(2026-06-18 三轮审计):情形2(contentTakesCloud)
  // 传 localSuperseded → 多设备并发下"另一端陈旧 active 但 edit_seq 更高的行"经情形2 整行写时,
  // 本地已退休则 sup=true、强制落地板 + is_superseded 保持 1,不被翻回 active+高热(与情形3/服务端
  // 两路 upsert 对称)。情形1(新节点无本地态 / 归档 tombstone / guard-off 逃生舱)默认 false:guard-off
  // 语义就是"放弃下行防护、无条件覆盖"(同 backlog 已记的 guard-off 复活已删 link),不单独保单调。
  // REPLACE deletes the parent row and cascades durable bundles/upload work.
  // Update in place so a score-only sync cannot erase locally preserved data.
  const sup = localSuperseded || toBool(row.is_superseded)
  const values = [
    row.id,
    row.type ?? 'fact',
    row.content ?? '',
    row.title ?? null,
    sup ? 0.01 : Number(row.heat ?? 1.0),
    Number(row.refinement ?? 0.0),
    sup ? 0 : Number(row.connectivity ?? 0.0),
    Number(row.independence ?? 0.0),
    Number(row.specificity ?? 0.5),
    Number(row.subjectivity ?? 0.5),
    Number(row.actuality ?? 0.5),
    toBool(row.is_crystal) ? 1 : 0,
    toBool(row.is_tag) ? 1 : 0,
    toBool(row.is_meta) ? 1 : 0,
    row.source_tool ?? null,
    row.source_session ?? null,
    row.source_stream ?? null,
    row.source_timestamp ?? null,
    jsonArrayText(row.tags),
    row.created ?? new Date().toISOString(),
    row.last_reconsolidated ?? null,
    Number(row.version ?? 1),
    toBool(row.archived) ? 1 : 0,
    toBool(row.is_keystone) ? 1 : 0,
    sup ? 1 : 0,
    row.source_device ?? 'cloud',
    sup ? 0 : Number(row.maturity_score ?? 0.0),
    row.updated ?? row.created ?? new Date().toISOString(),
    Number(row.edit_seq ?? 0),
    Number(row.decay_gen ?? 0),
  ]
  // Explicit UPDATE/INSERT preserves children and the conflict policy of existing
  // dirty/tag triggers (SQLite UPSERT can override trigger OR REPLACE handling).
  writeNode(db, exists, values)
  captureVectorParentSync(db)?.([row])
}

/**
 * 和上传、清单仲裁一致，归档状态不同时先比 edit_seq，同序保留归档。
 * 旧版省略 edit_seq 的归档仍生效。较旧的归档时间不能覆盖较新的正文。
 * 单独调用时，从读取本地版本到更新行及清理向量都在同一写事务中。
 */
export function applyCloudNodeRow(db: Database.Database, row: Record<string, unknown>): void {
  if (!db.inTransaction) return db.transaction(() => applyCloudNodeRow(db, row)).immediate()
  const id = row.id
  if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid cloud node id')
  const cloudArchived = toBool(row.archived)
  const local = statement(db, 'SELECT edit_seq, version, updated, archived, is_superseded, content, title FROM nodes WHERE id = ?')
    .get(id) as { edit_seq: number; version: number; updated: string; archived: number; is_superseded: number; content: string; title: string | null } | undefined

  if (!local || !downlinkGuardEnabled(db)) {
    insertFullNodeRow(db, row, !!local)
    if (cloudArchived || (local && (local.content !== row.content || (local.title ?? null) !== (row.title ?? null)))) deleteVectorIfPresent(db, id)
    return
  }

  const cloudSeq = Number(row.edit_seq ?? 0)
  const localArchived = local.archived === 1
  if (cloudArchived !== localArchived) {
    if (cloudArchived && row.edit_seq != null && cloudSeq < local.edit_seq) return
    if (localArchived && cloudSeq <= local.edit_seq) return
    if (cloudArchived && !updatedGte(row.updated, local.updated)) {
      const retired = local.is_superseded === 1 || toBool(row.is_superseded)
      statement(db, `UPDATE nodes SET archived=1, edit_seq=MAX(edit_seq, ?), is_superseded=?,
        heat=CASE WHEN ? THEN 0.01 ELSE heat END, connectivity=CASE WHEN ? THEN 0 ELSE connectivity END,
        maturity_score=CASE WHEN ? THEN 0 ELSE maturity_score END WHERE id=?`)
        .run(cloudSeq, Number(retired), Number(retired), Number(retired), Number(retired), id)
      deleteVectorIfPresent(db, id)
      return
    }
  }

  // 情形 2:云端内容不旧于本地((edit_seq, updated) 字典序)→ 整行取云端。
  // HIGH-B 修复:传本地 is_superseded 做 OR 合并 —— 多设备并发下,另一端陈旧 active 但 edit_seq 更高
  // 的行会经 contentTakesCloud 走到这里,不能把本地刚退休节点翻回 active(supersede 单调)。
  if (cloudArchived !== localArchived || contentTakesCloud(row, local, Number(row.version))) {
    if (cloudArchived || local.content !== row.content || (local.title ?? null) !== (row.title ?? null)) deleteVectorIfPresent(db, id)
    insertFullNodeRow(db, row, true, local.is_superseded === 1)
    return
  }

  // 情形 3:本地内容版本胜出 → 保留内容及其分类/提炼结果。云端分类属于旧内容版本，
  // 不能清除本地 is_tag/is_meta/is_crystal 或把 refinement 重置为待注释。
  // last_reconsolidated 同属该提炼结果；仅运行派生字段(含 decay_gen)继续同步云端。
  // 此保护只限本地胜出分支，较新云版本仍可正常取消分类/重新提炼。
  // 纵深防御(2026-06-18 supersede-heat-cloud-roundtrip):同 insertFullNodeRow,退休节点的
  // heat/connectivity/maturity 强制落地板,不被云端旧高值污染。
  //
  // CRITICAL 修复(C1,2026-06-18 审计):is_superseded 在情形 3 **单调粘滞**——本地已退休(=1)时,
  // 不被云端**滞后的** is_superseded=0 翻回 active。情形 3 的前提是"本地 edit_seq 更高=本地权威",
  // 而本地刚 supersede(bump 了 edit_seq)、其 uplink 尚未落地时,一个陈旧云端 active 行下行恰好
  // 走到这里;若把 is_superseded 当普通派生字段无条件取云端,会把刚退休节点改回 active+高热,且
  // 下一次 uplink 用实时行(SELECT *)把污染推回服务端、永不自愈。全仓无任何合法 un-supersede 路径
  // (is_superseded 只增不减),故 OR 合并(本地||云端)安全:只要任一端认定退休即保持退休。
  // supEffective 据合并值判定 → 本地已退休时强制三字段落地板。
  const localSuperseded = (local.is_superseded ?? 0) === 1
  const supEffective = localSuperseded || toBool(row.is_superseded)
  updateNodeDerived(db, id, [
    supEffective ? 0.01 : Number(row.heat ?? 1.0),
    supEffective ? 0 : Number(row.connectivity ?? 0.0),
    Number(row.independence ?? 0.0),
    supEffective ? 0 : Number(row.maturity_score ?? 0.0),
    toBool(row.is_keystone) ? 1 : 0,
    supEffective ? 1 : 0,
    Number(row.decay_gen ?? 0),
  ])
}

export function applyCloudLinkRow(db: Database.Database, row: Record<string, unknown>): void {
  if (!db.inTransaction) return db.transaction(() => applyCloudLinkRow(db, row)).immediate()
  const id = row.id
  if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid cloud link id')
  // M10 + links 下行防护(审计 HIGH):本地 link 若 (edit_seq, updated) 更新(有未上行的编辑/软删)
  // → 不被云端旧版本盲覆盖。否则本地软删(deleted=1、edit_seq 已 bump)会被云端 deleted=0 下行
  // 复活,或本地 link 编辑被云端 strength decay 的旧版本覆盖丢失(对齐 nodes 的 contentTakesCloud)。
  const local = statement(db, 'SELECT edit_seq, updated FROM links WHERE id = ?')
    .get(id) as { edit_seq?: number; updated?: string } | undefined
  if (local && downlinkGuardEnabled(db) && !contentTakesCloud(row, local)) {
    // Cloud strength is derived; preserve newer local semantic edits.
    updateLinkStrength(db, id, [Number(row.strength ?? 0.5)])
    return
  }
  writeLink(db, !!local, [
    row.id,
    row.from_id,
    row.to_id,
    jsonArrayText(row.relation),
    Number(row.strength ?? 0.5),
    row.note ?? null,
    toBool(row.auto) ? 1 : 0,
    row.status ?? 'confirmed',
    row.created ?? new Date().toISOString(),
    row.updated ?? row.created ?? new Date().toISOString(),
    Number(row.edit_seq ?? 0),
    toBool(row.deleted) ? 1 : 0,
  ])
}

export { withApplyGuard }

export function parseCloudSyncVersion(raw: unknown): number | null {
  const version = typeof raw === 'number' ? raw
    : typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN
  return Number.isSafeInteger(version) && version >= 0 ? version : null
}

// Cache statements per connection, never the result of the legacy schema check.
export function prepareDeadLetterAck(db: Database.Database): Database.Statement | null {
  return hasTable(db, 'cloud_sync_dead_letters')
    ? statement(db, 'DELETE FROM cloud_sync_dead_letters WHERE resource_table = ? AND resource_id = ? AND sync_version <= ?')
    : null
}

export function applyCloudRows(
  db: Database.Database,
  table: CloudTable,
  rows: Array<Record<string, unknown>>,
): void {
  if (rows.length === 0) return
  const acknowledge = prepareDeadLetterAck(db)
  withApplyGuard(db, () => {
    for (const row of rows) {
      if (table === 'nodes') applyCloudNodeRow(db, row)
      else applyCloudLinkRow(db, row)
      // Reconcile is also a delivery path. Acknowledge only the version actually
      // fetched, in the same transaction; never consume a newer failed change.
      const version = parseCloudSyncVersion(row.sync_version)
      if (acknowledge && typeof row.id === 'string' && version !== null) {
        acknowledge.run(table, row.id, version)
      }
    }
  })
}
