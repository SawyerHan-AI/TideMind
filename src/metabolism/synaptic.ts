import type Database from 'better-sqlite3';
import { getParam } from '../strategy/loader.js';
import { logTimelineEvent } from '../db/log.js';
import { createLogger } from '../utils/logger.js';
import { now } from '../utils/time.js';

const log = createLogger('synaptic');

/**
 * Cooperative decay commits node batches independently. Once any batch has
 * committed, retrying the whole task would apply the decay twice to that
 * prefix. The scheduler therefore retains the daily claim for this explicit
 * outcome and lets the next normal cadence reconcile the remaining rows.
 */
export class SynapticPartialEffectError extends Error {
  readonly code = 'partial_task_effect';

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`synaptic decay stopped after a committed batch: ${detail}`, { cause });
    this.name = 'SynapticPartialEffectError';
  }
}

/**
 * 每日突触衰减 + 归档判定
 *
 * 衰减公式: decay_rate = 1 - base × (1 - damping × min(connectivity, 1))
 * 其中 base=0.05, damping=0.8
 * 效果: connectivity=0 → ×0.950（衰减5%）, connectivity=0.5 → ×0.970, connectivity=1.0 → ×0.990
 * 所有节点严格衰减（decay_rate 恒 < 1.0），连通度高的节点衰减更慢但不会增长。
 */
function* runSynapticScalingBatches(db: Database.Database, testHooks?: {
  beforeFirstLinkBatch?: () => void;
  beforeTimelineEvent?: () => void;
  nodeBatchDurationMs?: () => number;
  linkBatchDurationMs?: () => number;
}): Generator<'node' | 'node_slow' | 'link' | 'link_slow', {
  decayed: number;
}, void> {
  // 首次同步完成后由云端维护节点和链接。每个短写事务都要重查游标，避免
  // 批间让出期间同步接管后再衰减一次。读取失败时不能当作未同步继续写。
  const synced = db.prepare("SELECT 1 FROM metadata WHERE key = 'cloud_last_synced_version'");
  if (synced.get()) return { decayed: 0 };
  const applyLocalBatch = db.transaction((apply: () => void) => {
    if (synced.get()) return false;
    apply();
    return true;
  });

  let decayed = 0;

  // 只处理 heat > 0.01 的节点（极低 heat 的自然沉底，不浪费计算）
  // archived/superseded 节点不参与 heat decay,它们已被冰冻在 0.02
  const nodeIds = db.prepare(`
    SELECT n.id
    FROM nodes n WHERE n.heat > 0.01 AND n.archived = 0 AND n.is_superseded = 0
    ORDER BY n.rowid
  `).pluck().all() as string[];

  // maturity_score 权重，与 graph/maturity.ts 一致（动态加载策略参数）
  const wH = getParam('recall-rank', 'heat_weight', 0.2);
  const wR = getParam('recall-rank', 'refinement_weight', 0.3);
  const wC = getParam('recall-rank', 'connectivity_weight', 0.3);
  const wI = getParam('recall-rank', 'independence_weight', 0.2);
  // 衰减因子传入 SQL并作用于当前heat，
  // 避免跨进程读-改-写覆盖:A 读 heat=0.3 → 期间 B bumpHeat 到 0.9 → A 写回
  // 0.285 这种"衰减覆盖提热"场景。
  //
  // ⚠️ SET 子句顺序坑：SQLite 把 SET 表达式右侧统一按"行的旧值"求值，
  // 所以 `maturity_score = ... MIN(heat * decayRate, 1.0) ...` 里的 heat 仍是
  // 衰减前的值，等价于 maturity 永远晚 heat 一个周期。修法是把 heat 衰减
  // 后的乘积直接当 WHERE 子句外的常量传进来，不要在 SET 里再去乘一次。
  // maturity显式使用同一rate，让它与赋值后的heat基于同一旧行快照。
  const decayBase = getParam('metabolism-params', 'decay_base', 0.05);
  const decayDamping = getParam('metabolism-params', 'decay_damping', 0.8);

  // 每批只执行一条基于当前行快照的 UPDATE。旧实现为了 cooperative yield 后的
  // 并发安全，对每个节点 point-read + UPDATE；10k 节点因此产生约 20k 次 SQL
  // 往返。这里仍在每个短事务内读取当前 connectivity/active 状态，但由 SQLite
  // 对整批集合完成，避免旧快照覆盖的同时把往返降到约 100 次。显式使用主键
  // index；否则planner会为每个200-node批次扫描整个active-heat index。
  const updateBatch = db.prepare(`
    UPDATE nodes INDEXED BY sqlite_autoindex_nodes_1 SET
      heat = heat * (
        1 - @base * (1 - @damping * MIN(COALESCE(connectivity, 0), 1.0))
      ),
      maturity_score = @wH * MIN(
          heat * (1 - @base * (1 - @damping * MIN(COALESCE(connectivity, 0), 1.0))),
          1.0
        )
        + @wR * refinement + @wC * connectivity + @wI * independence,
      updated = @ts
    WHERE id IN (SELECT value FROM json_each(@ids))
      AND heat > 0.01 AND archived = 0 AND is_superseded = 0
  `);

  // 按页局部性遍历，避免把相隔很远的记录反复写入 WAL。文件库沿用每批
  // 200 条的锁交接策略。私有内存库没有文件提交开销，可以更频繁地让出事件循环。
  const BATCH_SIZE = db.memory ? 100 : 200;
  for (let i = 0; i < nodeIds.length; i += BATCH_SIZE) {
    const batch = nodeIds.slice(i, i + BATCH_SIZE);
    const batchStartedAt = Date.now();
    const applied = applyLocalBatch.immediate(() => {
      decayed += updateBatch.run({
        ids: JSON.stringify(batch),
        base: decayBase,
        damping: decayDamping,
        wH,
        wR,
        wC,
        wI,
        ts: now(),
      }).changes;
      // 不再归档 — heat 自然衰减到极低值即可，recall 按 heat 排序自然沉底
    });
    if (!applied) break;
    const batchDurationMs = testHooks?.nodeBatchDurationMs?.() ?? (Date.now() - batchStartedAt);
    if (batchDurationMs > 50) log.warn(`node decay batch transaction took ${batchDurationMs}ms`);
    yield batchDurationMs > 10 ? 'node_slow' : 'node';
  }

  // --- 链接衰减（赫布学习）---
  // 连接强度取决于两端的共同激活频率
  const linkDecayBase = getParam('metabolism-params', 'link_decay_base', 0.03);
  const linkDeleteThreshold = getParam('metabolism-params', 'link_delete_threshold', 0.05);
  let linkDecayed = 0;
  let linkDeleted = 0;

  // 链接按清册分批，但每批必须按事务内current row重算。不能在yield前读取
  // strength/relation/status后再写回，否则会覆盖前台编辑。清册只决定“本轮最多
  // 看哪些id”；每批WHERE与computed都重新检查当前状态，新建链接留到下个周期。
  // 这把20k links的百毫秒级单writer事务拆成短事务，同时保持并发安全。
  if (testHooks?.beforeFirstLinkBatch) testHooks.beforeFirstLinkBatch();
  const LINK_BATCH_SIZE = 200;
  const linkIds = synced.get() ? [] : db.prepare(
    "SELECT id FROM links WHERE status = 'confirmed' AND deleted = 0 ORDER BY id",
  ).pluck().all() as string[];
  // 清册 id 唯一，CROSS JOIN 从小页按主键查当前行，省去 IN 的临时索引。
  // 标签边在 SQL 内过滤，单条关系直接取 type，多条仍查整个数组。
  // 先处理已到删除阈值的链接，标签边也不例外。
  const readLinkBatch = db.prepare(`
    SELECT l.rowid,
      CASE
        WHEN l.strength <= @threshold THEN @threshold
        WHEN l.strength > @threshold THEN MIN(1.0, l.strength * (1 - @base * (1 - SQRT(
          COALESCE((SELECT heat FROM nodes WHERE id = l.from_id), 0) *
          COALESCE((SELECT heat FROM nodes WHERE id = l.to_id), 0)
        ))))
      END AS next_strength
    FROM json_each(@ids) AS batch
    CROSS JOIN links l INDEXED BY sqlite_autoindex_links_1 ON l.id = batch.value
    WHERE l.status='confirmed' AND l.deleted=0
      AND CASE
        WHEN l.strength <= @threshold OR NOT json_valid(l.relation) THEN 1
        WHEN json_array_length(l.relation) <= 1 THEN json_extract(l.relation, '$[0].type') IS NOT 'tagged'
        ELSE NOT EXISTS (
          SELECT 1 FROM json_each(l.relation) AS item
          WHERE CASE WHEN item.type='object' THEN json_extract(item.value, '$.type')='tagged' ELSE 0 END
        )
      END
  `).raw().safeIntegers();
  // rowid 以 bigint 无损传递，只在同一写事务内复用，避免再查一次文本主键。
  // 普通衰减不改 deleted，避免维护相关索引。
  const updateStrength = db.prepare('UPDATE links SET strength=?, updated=? WHERE rowid=?');
  const purge = db.prepare('UPDATE links SET deleted=1, edit_seq=edit_seq+1, updated=? WHERE rowid=?');
  // 按实际写入数而非清册长度限制短事务。标签边通常只读不写，最多多读
  // 三小页来填满本批，5ms 后不再取下一页。每次提交后仍让出锁和前台窗口。
  let index = 0;
  const applyLinkBatch = () => {
    const started = Date.now();
    const ts = now();
    let remaining = LINK_BATCH_SIZE;
    for (let page = 0; page < 4 && remaining > 0 && index < linkIds.length; page++) {
      if (page > 0 && Date.now() - started >= 5) break;
      const batch = linkIds.slice(index, index + remaining);
      index += batch.length;
      const rows = readLinkBatch.all({
        ids: JSON.stringify(batch), base: linkDecayBase, threshold: linkDeleteThreshold,
      }) as Array<[bigint, number | null]>;
      for (const [rowid, strength] of rows) {
        if (strength === null) continue;
        if (strength <= linkDeleteThreshold) {
          linkDeleted += purge.run(ts, rowid).changes;
        } else {
          linkDecayed += updateStrength.run(strength, ts, rowid).changes;
        }
        remaining--;
      }
    }
  };
  while (index < linkIds.length) {
    const batchStartedAt = Date.now();
    if (!applyLocalBatch.immediate(applyLinkBatch)) break;
    const batchDurationMs = testHooks?.linkBatchDurationMs?.() ?? (Date.now() - batchStartedAt);
    if (batchDurationMs > 50) log.warn(`link decay batch transaction took ${batchDurationMs}ms`);
    yield batchDurationMs > 10 ? 'link_slow' : 'link';
  }

  if (decayed > 0 || linkDecayed > 0) {
    db.transaction(() => {
      testHooks?.beforeTimelineEvent?.();
      logTimelineEvent(db, {
        type: 'memory',
        subtype: 'synaptic_scaling',
        title: JSON.stringify({ key: 'synaptic_decayed', params: { nodes: decayed, links: linkDecayed } }),
        detail: { decayed, linkDecayed, linkDeleted },
        important: 0,
      });
    })();
  }

  log.info(`衰减 ${decayed} 节点, 链接衰减 ${linkDecayed} 条, 删除 ${linkDeleted} 条`);

  return { decayed };
}

/**
 * 保留原同步 API，供不承载 Electron UI 的调用方和既有测试使用。
 */
export function runSynapticScaling(db: Database.Database): { decayed: number } {
  const batches = runSynapticScalingBatches(db);
  let step = batches.next();
  while (!step.done) step = batches.next();
  return step.value;
}

const yieldToImmediate = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * scheduler 使用的协作式入口。节点和链接都在current-row短事务批次后
 * 让出事件循环；链接不复用yield前读取的strength/relation快照。
 */
export async function runSynapticScalingCooperatively(
  db: Database.Database,
  yieldBetweenBatches: () => Promise<void> = yieldToImmediate,
  options?: {
    beforeFirstLinkBatch?: () => void;
    beforeTimelineEvent?: () => void;
    nodeBatchDurationMs?: () => number;
    linkBatchDurationMs?: () => number;
    pauseForFairness?: (delayMs: number) => Promise<void>;
    shouldPauseForFairness?: () => boolean;
  },
): Promise<{ decayed: number }> {
  const batches = runSynapticScalingBatches(db, options);
  let committedEffectBatch = false;
  const FOREGROUND_FAIRNESS_PAUSE_MS = 5;
  const pauseForFairness = options?.pauseForFairness
    ?? ((delayMs: number) => new Promise<void>(resolve => setTimeout(resolve, delayMs)));
  // 私有内存库没有跨连接的写锁竞争。显式前台信号优先，文件库默认继续保护前台。
  const shouldPauseForFairness = options?.shouldPauseForFairness ?? (() => !db.memory);
  try {
    let step = batches.next();
    while (!step.done) {
      // Reaching a yield means the generator has committed one node or link batch.
      committedEffectBatch = true;
      // The transaction has ended before this cooperative yield. setImmediate
      // keeps background Worker throughput high. In foreground mode every
      // committed batch also gets a bounded timer pause: a less frequent pause
      // still allowed the Worker to repeatedly reacquire SQLite's single-writer
      // lock and form 200-390ms lock convoys on Electron main. Five milliseconds
      // gives a waiting renderer/note/cloud writer an OS scheduling window while
      // only slowing the daily maintenance pass when the user is actively using
      // the app. Background execution pays no timer cost.
      await yieldBetweenBatches();
      if (shouldPauseForFairness()) await pauseForFairness(FOREGROUND_FAIRNESS_PAUSE_MS);
      step = batches.next();
    }
    return step.value;
  } catch (error) {
    if (committedEffectBatch) throw new SynapticPartialEffectError(error);
    throw error;
  }
}


// claimMaintenance 已移除 — 调度职责 2026-03-31 迁移到 scheduler.ts::tryClaimTask,
// 新统一 key 是 `last_task_{id}` (毫秒数字字符串),而非 `last_{daily|weekly}_maintenance`
// (ISO 字符串)。旧函数保留半年后确认无 caller,且格式与 scheduler 冲突
// (scheduler 用 CAST(value AS INTEGER) 对比, ISO 字符串 CAST 得到前导数字,
// 导致 needsWeeklyMaintenance 等读方恒误判),故 2026-04-21 彻底删除。
// 需要新任务的并发声明请直接用 scheduler.ts::tryClaimTask。
