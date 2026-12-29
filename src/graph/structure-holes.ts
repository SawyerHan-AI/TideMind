/**
 * 结构洞计算与缓存(perf-optimization-2026-05-17 P2-1)
 *
 * 结构洞 = "共享 2+ 邻居但无直接链接的节点对",在万节点 vault 下原本
 * IPC handler 同步跑 2-5s,严重阻塞主进程。
 *
 * 改造:
 * - daemon 后台 5 分钟跑一次,结果存 structure_holes_cache 单行表
 * - IPC 直接读缓存。冷启首次访问异步触发 Worker，完成后通知界面刷新。
 * - 缓存超过 STALE_AFTER_MS 后仍可读(显示 "computed N min ago"),
 *   但下次 daemon tick 会重算
 */
import type Database from 'better-sqlite3';
import { createLogger } from '../utils/logger.js';

const log = createLogger('structure-holes');

/** 预计算的目标上限(覆盖各 IPC 调用方的最大 limit) */
const PRECOMPUTE_LIMIT = 50;

/** 缓存读取的"陈旧"阈值:超过此时间触发后台重算(IPC 仍能读缓存) */
export const STALE_AFTER_MS = 5 * 60 * 1000;

export interface StructureHole {
  nodeA: string;
  nodeB: string;
  sharedCount: number;
  nodeAPreview: string;
  nodeBPreview: string;
}

export interface StructureHolesCache {
  holes: StructureHole[];
  computedAt: string; // ISO 8601
}

interface Pair {
  a: number;
  b: number;
  shared: number;
}

// id 的序号来自 SQLite BINARY 排序，保留旧 GROUP BY 在同分和 LIMIT 处的顺序。
function comparePairs(x: Pair, y: Pair): number {
  return y.shared - x.shared || x.a - y.a || x.b - y.b;
}

/**
 * 每次只统计一个起点的两跳路径。每条边都保留两个方向和重数，和原 UNION ALL
 * 自连接相同。无需把热门标签下数百万个中间节点对写入 SQLite 排序表。
 */
function topPairs(neighbors: number[][], limit: number): Pair[] {
  const counts = new Float64Array(neighbors.length);
  const norms = new Float64Array(neighbors.length);
  const order: number[] = [];
  for (let i = 0; i < neighbors.length; i++) {
    const adjacent = neighbors[i];
    if (!adjacent.length) continue;
    // 邻接矩阵的行向量平方范数。重边从 n 次变成 n+1 次时平方增加 2n+1。
    for (const j of adjacent) {
      // 只有一个端点的邻居不能被两个不同起点共享，不计入点积上界。
      if (neighbors[j].length > 1) norms[i] += 2 * counts[j]++ + 1;
    }
    for (const j of adjacent) counts[j] = 0;
    order.push(i);
  }
  order.sort((a, b) => norms[b] - norms[a] || a - b);

  const done = new Uint8Array(neighbors.length);
  const direct = new Uint32Array(neighbors.length);
  const touched: number[] = [];
  const best: Pair[] = [];
  let threshold = 2;
  let cutoff: Pair | undefined;
  for (const a of order) {
    // shared 是两行的点积。余下行范数都不大于本行，故点积 <= norms[a]。
    // 上界等于门槛时，只有两个等范数的行能追平。等范数按 id 升序处理，
    // 因此余下能追平的节点对的较小 id 均 >= a。只有严格落后才可结束。
    if (norms[a] < threshold || (norms[a] === threshold && cutoff && a > cutoff.a)) break;
    done[a] = 1;
    for (const v of neighbors[a]) direct[v] = a + 1;
    for (const v of neighbors[a]) {
      for (const b of neighbors[v]) {
        if (done[b] || direct[b] === a + 1) continue;
        if (counts[b]++ === 0) touched.push(b);
      }
    }
    for (const b of touched) {
      const shared = counts[b];
      counts[b] = 0;
      if (shared < threshold) continue;
      const first = Math.min(a, b);
      const second = Math.max(a, b);
      if (shared === threshold && cutoff
        && (first > cutoff.a || (first === cutoff.a && second >= cutoff.b))) continue;
      best.push({ a: first, b: second, shared });
      if (best.length >= 2 * limit) {
        best.sort(comparePairs);
        best.length = limit;
        cutoff = best[limit - 1];
        threshold = cutoff.shared;
      }
    }
    touched.length = 0;
  }
  return best.sort(comparePairs).slice(0, limit);
}

export function computeStructureHoles(db: Database.Database, limit: number = PRECOMPUTE_LIMIT): StructureHole[] {
  if (!Number.isInteger(limit)) throw new RangeError('structure holes limit must be an integer');
  if (limit === 0) return [];
  // 节点状态、边和预览必须来自同一个只读快照。
  return db.transaction(() => {
    // 按主键原序读节点，免去先按热度回表再重排。全图统计需要遍历全部
    // 有效边，按入边索引逐条回表会让同一数据页被反复读取。
    const ids = db.prepare(
      'SELECT id FROM nodes WHERE +archived = 0 AND +is_superseded = 0 ORDER BY id',
    ).pluck().all() as string[];
    const index = new Map(ids.map((id, i) => [id, i]));
    const neighbors: number[][] = ids.map(() => []);
    // 分批从 SQLite 读取，减少逐条 iterate 的跨语言开销，避免一次性保留全表的原始行。
    // -Infinity 包含负 rowid，后续用 bigint 保留完整 64 位游标。
    const batchSize = 1024;
    const readEdges = db.prepare(`
      SELECT from_id, to_id, rowid FROM links NOT INDEXED
      WHERE rowid > ? AND status != 'rejected_by_user' AND deleted = 0
      ORDER BY rowid LIMIT ?
    `).raw().safeIntegers();
    let cursor: number | bigint = -Infinity;
    for (;;) {
      const edges = readEdges.all(cursor, batchSize) as Array<[string, string, bigint]>;
      for (const [from, to] of edges) {
        const a = index.get(from);
        const b = index.get(to);
        if (a === undefined || b === undefined) continue;
        neighbors[a].push(b);
        neighbors[b].push(a);
      }
      if (edges.length < batchSize) break;
      cursor = edges[edges.length - 1][2];
    }

    const pairs = topPairs(neighbors, limit < 0 ? Infinity : limit);
    if (!pairs.length) return [];
    const previewIds = [...new Set(pairs.flatMap(({ a, b }) => [ids[a], ids[b]]))];
    const rows = db.prepare(
      'SELECT id, content FROM nodes WHERE id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(previewIds)) as Array<{ id: string; content: string | null }>;
    const preview = new Map(rows.map(r => [r.id, (r.content ?? '').slice(0, 80)]));
    return pairs.map(({ a, b, shared }) => ({
      nodeA: ids[a],
      nodeB: ids[b],
      sharedCount: shared,
      nodeAPreview: preview.get(ids[a]) ?? '',
      nodeBPreview: preview.get(ids[b]) ?? '',
    }));
  })();
}

/**
 * 读 cache。返回 null 表示首次启动从未计算过。
 */
export function readStructureHolesCache(db: Database.Database): StructureHolesCache | null {
  const row = db.prepare('SELECT payload, computed_at FROM structure_holes_cache WHERE id = 1').get() as { payload: string; computed_at: string } | undefined;
  if (!row) return null;
  try {
    const holes: unknown = JSON.parse(row.payload);
    if (!Array.isArray(holes) || !holes.every(h => h && typeof h.nodeA === 'string'
      && typeof h.nodeB === 'string' && Number.isSafeInteger(h.sharedCount)
      && typeof h.nodeAPreview === 'string' && typeof h.nodeBPreview === 'string')) return null;
    return { holes, computedAt: row.computed_at };
  } catch {
    return null;
  }
}

/**
 * 写 cache(UPSERT 单行 id=1)。
 */
export function writeStructureHolesCache(db: Database.Database, holes: StructureHole[]): void {
  db.prepare(`
    INSERT INTO structure_holes_cache (id, payload, computed_at)
    VALUES (1, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, computed_at = excluded.computed_at
  `).run(JSON.stringify(holes));
}

/**
 * 可注入的"计算 runner"(2026-05-21 v0.2.74 CRITICAL #1)。
 *
 * 旧版 CTE 自连接在万节点 vault 跑 50-200s。better-sqlite3
 * 是同步 API,在 Electron 主线程跑会把 UI 完全冻死(实测 107s)。Electron daemon 启动时
 * 注入一个把计算搬到 worker_threads 的 runner(见 client/electron/workers/),主线程只做
 * 轻量的单行 UPSERT 写缓存。CLI daemon 不注入(无 UI,内联同步可接受),保持零行为变化。
 */
export type StructureHolesRunner = (db: Database.Database) => Promise<StructureHole[]>;

let structureHolesRunner: StructureHolesRunner | null = null;

export function setStructureHolesRunner(fn: StructureHolesRunner | null): void {
  structureHolesRunner = fn;
}

/**
 * 后台任务入口:计算 + 写入缓存。失败不抛(daemon 会 swallow,日志记录)。
 *
 * 计算走注入的 runner(Electron=worker thread)或内联同步(CLI)。写缓存(单行 UPSERT)
 * 永远在调用线程做——很轻,不会阻塞。
 */
export async function runStructureHolesPrecompute(db: Database.Database): Promise<void> {
  const started = Date.now();
  try {
    const holes = structureHolesRunner
      ? await structureHolesRunner(db)
      : computeStructureHoles(db, PRECOMPUTE_LIMIT);
    writeStructureHolesCache(db, holes);
    log.info(`structure_holes precompute done: ${holes.length} pairs in ${Date.now() - started}ms`);
  } catch (err) {
    log.error('structure_holes precompute failed:', err instanceof Error ? err.stack : String(err));
  }
}
