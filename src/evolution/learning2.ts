import type Database from 'better-sqlite3';
import { callLLM, LLMServiceError } from '../llm/client.js';
import { LEARNING2_SYSTEM } from '../llm/prompts.js';
import { getGateStatus } from '../db/stats.js';
import { getParamFeedback, getParamFeedbackByRange, logTimelineEvent } from '../db/log.js';
import { getConfig, isLlmConfigured } from '../config.js';
import { getParam, getPrompt, getLLMOptions, getStrategy, renderUserPrompt } from '../strategy/loader.js';
import { daysAgo, now } from '../utils/time.js';
import { createLogger } from '../utils/logger.js';
import { parseLLMJson } from '../llm/json-parse.js';
import { collectAllSignals, SIGNAL_PARAM_MAP } from './feedback-signals.js';
import fs from 'node:fs';
import path from 'node:path';

const log = createLogger('learning2');

/** 进化系统自身不参与自动优化 */
const EVOLUTION_BLACKLIST = new Set(['evolution-learning2', 'evolution-learning3']);

/** 触发、LLM 相关参数不参与自动优化（只优化业务参数） */
const PARAM_BLACKLIST = new Set([
  'interval_minutes', 'lookback_hours', 'llm_tier', 'thinking', 'thinking_budget',
  'max_tokens', 'content_budget', 'max_content_per_node', 'model',
]);

// 用作 SQLite LIMIT 或邻居数的参数必须始终为整数，连续两轮 ±10% 后也一样。
const COUNT_PARAMS = new Set([
  'batch_size', 'neighbor_count', 'frequent_tags_limit', 'max_links_per_run',
  'min_shared_neighbors', 'max_index_standard',
]);

/**
 * 业务侧阈值的合法 (min, max) 区间。
 *
 * Why: learning2 LLM 自调 ±10% 无 clamp,长期跑 dedup_threshold 可能从 0.92 漂到 0.4
 * 严重误合并(0.4 cosine 几乎随便两条都能合并)。每个参数从源码用法反推合理边界。
 * How to apply: updateStrategyParam 前调 clampParam,越界 → 钳回 + log.warn,LLM 仍按
 * 原算法计算 next value,只阻断越界生效。
 *
 * 整数参数用 [min, max] 闭区间,小数用 (min, max) 闭区间(都包含端点)。
 * 未列出的参数透传(允许自定义策略加参数不被钳)。
 */
export const PARAM_RANGES: Record<string, { min: number; max: number; integer?: boolean }> = {
  dedup_threshold: { min: 0.85, max: 0.98 },
  landing_link_threshold: { min: 0.60, max: 0.90 },
  pending_link_threshold: { min: 0.50, max: 0.80 },
  landing_link_top_k: { min: 1, max: 5, integer: true },
  decay_base: { min: 0.01, max: 0.15 },
  decay_damping: { min: 0.5, max: 0.95 },
  link_decay_base: { min: 0.01, max: 0.10 },
  link_delete_threshold: { min: 0.02, max: 0.15 },
  vector_similarity_threshold: { min: 0.45, max: 0.70 },
  // recall-rank 排序权重(maturity 打分 + hybrid 评分直接当线性系数读,未归一化)。
  // 不钳会被 Learning II ±10%/cycle 漂到 0(信号通道塌缩)或无上限放大(单通道独占)。
  heat_weight: { min: 0.05, max: 0.6 },
  refinement_weight: { min: 0.05, max: 0.6 },
  connectivity_weight: { min: 0.05, max: 0.6 },
  independence_weight: { min: 0.05, max: 0.6 },
  alpha: { min: 0.05, max: 0.8 },
  beta: { min: 0.05, max: 0.8 },
  gamma: { min: 0.02, max: 0.5 },
  delta: { min: 0.02, max: 0.5 },
};

/**
 * 把参数值钳到合法区间。
 * 未在 PARAM_RANGES 表中的 key 透传(不钳)。
 * 整数参数会先 Math.round 再钳位。
 */
export function clampParam(paramName: string, value: number): number {
  const range = PARAM_RANGES[paramName];
  if (!range) return value;

  const rounded = range.integer ? Math.round(value) : value;
  const clamped = Math.max(range.min, Math.min(range.max, rounded));

  if (clamped !== value) {
    log.warn(
      `参数 ${paramName} 越界,钳回 [${range.min}, ${range.max}]: ${value} → ${clamped}`,
    );
  }
  return clamped;
}

// ── 进化日志 ──────────────────────────────────────────────────

interface EvolutionLogEntry {
  timestamp: string;
  strategy: string;
  action: 'param_adjusted' | 'param_rolled_back' | 'param_confirmed' | 'signals_collected';
  param_name?: string;
  old_value?: number;
  new_value?: number;
  reason: string;
  metrics?: Record<string, number>;
}

function appendEvolutionLog(logPath: string, entry: EvolutionLogEntry): void {
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
}

// ── 门控 ──────────────────────────────────────────────────────

export function canRunLearning2(db: Database.Database): boolean {
  const gates = getGateStatus(db);
  const config = getConfig();
  const minNodes = config.gates.learning_2_min_nodes ?? 500;
  const minRecallOps = config.gates.learning_2_min_recall_ops ?? 200;
  return gates.node_count >= minNodes && gates.recall_count >= minRecallOps;
}

// ── 主流程 ────────────────────────────────────────────────────

/**
 * Learning II — 参数趋势调优
 *
 * 机制：采集行为指标 → 分析趋势 → 单参数调整 → 监控回滚
 * 门控：500+ 节点 AND 200+ recall 记录
 */
export async function runLearning2(db: Database.Database): Promise<{
  signals_collected: boolean;
  adjustments: string[];
  rollbacks: string[];
  confirmations: string[];
}> {
  const result = { signals_collected: false, adjustments: [] as string[], rollbacks: [] as string[], confirmations: [] as string[] };

  if (!canRunLearning2(db)) {
    return result;
  }

  const config = getConfig();
  const dataDir = config.general.data_dir;
  const strategiesDir = path.join(dataDir, 'strategies');
  const evolutionLogPath = path.join(strategiesDir, 'evolution-log.jsonl');

  // 首次运行时清理旧 A/B 测试残留
  cleanupLegacyABTest(db, strategiesDir);

  // Step 1: 采集回溯式信号
  collectAllSignals(db);
  result.signals_collected = true;

  appendEvolutionLog(evolutionLogPath, {
    timestamp: now(),
    strategy: '*',
    action: 'signals_collected',
    reason: '回溯式信号采集完成',
  });

  // Step 2: 检查监控窗口到期的调整
  const { rollbacks, confirmations } = checkMonitoringWindows(db, strategiesDir, evolutionLogPath);
  result.rollbacks = rollbacks;
  result.confirmations = confirmations;

  // Step 3: 分析趋势并调整参数
  // 需要 LLM 决定调整方向;未配置时到此为止(Step 1 信号采集 / Step 2 监控窗口
  // 是纯 SQL/文件操作,不依赖 LLM,照常执行)。与其他 LLM 任务的前置检查约定一致。
  if (!isLlmConfigured()) {
    return result;
  }

  const cooldownDays = getParam('evolution-learning2', 'cooldown_days', 14);
  const minSamples = getParam('evolution-learning2', 'min_feedback_samples', 20);
  const trendThreshold = getParam('evolution-learning2', 'trend_decline_threshold', -0.1);
  const maxAdjustmentPct = getParam('evolution-learning2', 'max_adjustment_pct', 0.10);
  const monitoringDays = getParam('evolution-learning2', 'monitoring_days', 7);

  // 按信号类型分组分析
  for (const [signalType, mappings] of Object.entries(SIGNAL_PARAM_MAP)) {
    for (const { strategy, params } of mappings) {
      if (EVOLUTION_BLACKLIST.has(strategy)) continue;

      // 冷却期检查：该策略最近是否有调整
      const recentAdjustment = db.prepare(`
        SELECT created FROM param_adjustments
        WHERE strategy_name = ? AND status IN ('active', 'confirmed')
        ORDER BY created DESC LIMIT 1
      `).get(strategy) as { created: string } | undefined;

      if (recentAdjustment) {
        const daysSince = daysAgo(recentAdjustment.created);
        if (daysSince < cooldownDays) continue;
      }

      // 获取 30 天反馈
      const feedback = getParamFeedback(db, strategy, signalType, 30);
      if (feedback.length < minSamples) continue;

      // 计算趋势：前 15 天 vs 后 15 天
      const earlyHalf: typeof feedback = [];
      const lateHalf: typeof feedback = [];
      for (const sample of feedback) {
        const age = daysAgo(sample.created);
        if (Number.isFinite(age)) (age > 15 ? earlyHalf : lateHalf).push(sample);
      }

      if (earlyHalf.length < 5 || lateHalf.length < 5) continue;

      const earlyAvg = earlyHalf.reduce((s, f) => s + f.signal_value, 0) / earlyHalf.length;
      const lateAvg = lateHalf.reduce((s, f) => s + f.signal_value, 0) / lateHalf.length;
      const trend = lateAvg - earlyAvg;

      // 只在明显下降时干预
      if (trend >= trendThreshold) continue;

      // 从可调参数中选一个（取第一个存在于策略文件中的）
      const strategyData = getStrategy(strategy);
      if (!strategyData) continue;

      const adjustableParam = params.find(p =>
        !PARAM_BLACKLIST.has(p) && typeof strategyData.params[p] === 'number'
      );
      if (!adjustableParam) continue;

      const currentValue = strategyData.params[adjustableParam] as number;

      // 调用 LLM 决定调整方向
      try {
        const fallbackL2Prompt = [
            `参数: ${adjustableParam}`,
            `当前值: ${currentValue}`,
            `所属策略: ${strategy}`,
            `信号类型: ${signalType}`,
            `趋势: 前15天平均=${earlyAvg.toFixed(3)}, 后15天平均=${lateAvg.toFixed(3)}, 变化=${trend.toFixed(3)}`,
            `样本量: ${feedback.length}（前半${earlyHalf.length}，后半${lateHalf.length}）`,
          ].join('\n');
        const llmResponse = await callLLM({
          system: getPrompt('evolution-learning2', LEARNING2_SYSTEM),
          prompt: renderUserPrompt('evolution-learning2', {
            param: adjustableParam,
            current_value: String(currentValue),
            strategy,
            signal_type: signalType,
            early_avg: earlyAvg.toFixed(3),
            late_avg: lateAvg.toFixed(3),
            trend: trend.toFixed(3),
            sample_count: String(feedback.length),
            early_half: String(earlyHalf.length),
            late_half: String(lateHalf.length),
          }, fallbackL2Prompt),
          ...getLLMOptions('evolution-learning2'),
          maxTokens: 256,
          operationName: 'learning2',
        });

        const parsed = parseLLMJson<{ direction: string; reason?: string }>(llmResponse);
        if (parsed?.direction !== 'increase' && parsed?.direction !== 'decrease') continue;
        const reason = typeof parsed.reason === 'string' ? parsed.reason : `trend=${trend.toFixed(3)}`;

        // 计算新值（±maxAdjustmentPct）
        const direction = parsed.direction === 'increase' ? 1 : -1;
        // 乘法调整；currentValue=0 时回退到绝对偏移 0.01
        const rawNewValue = currentValue !== 0
          ? currentValue * (1 + direction * maxAdjustmentPct)
          : direction * 0.01;

        // 钳到合法区间(防 LLM 长期推到 dedup_threshold=0.4 等灾难值)
        const adjusted = clampParam(adjustableParam, rawNewValue);
        const newValue = COUNT_PARAMS.has(adjustableParam) ? Math.round(adjusted) : roundAdjustment(adjusted);
        if (!Number.isFinite(newValue)) continue;

        // 钳后值与当前值相等说明已在边界 → 跳过本次调整,避免重复无效记录
        if (newValue === currentValue) {
          log.info(`参数 ${strategy}.${adjustableParam} 已在 clamp 边界,跳过调整 (raw=${rawNewValue})`);
          continue;
        }

        // 记录调整前的平均反馈作为 pre_avg
        const preAvg = feedback.reduce((s, f) => s + f.signal_value, 0) / feedback.length;

        // 原子写入：参数调整记录 + 策略版本
        const updated = updateStrategyParam(db, strategiesDir, {
          strategy, param: adjustableParam, expected: [currentValue], value: newValue,
          reason: `Learning II 参数调整: ${adjustableParam} ${currentValue} → ${newValue.toFixed(4)} (${reason})`,
        }, () => {
          db.prepare(`
            INSERT INTO param_adjustments (strategy_name, param_name, signal_type, old_value, new_value, reason, status, pre_avg, monitoring_start, monitoring_end, created)
            VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
          `).run(
            strategy, adjustableParam, signalType, currentValue, newValue,
            reason,
            preAvg,
            now(),
            new Date(Date.now() + monitoringDays * 24 * 60 * 60 * 1000).toISOString(),
            now(),
          );
        });
        if (!updated) continue;

        appendEvolutionLog(evolutionLogPath, {
          timestamp: now(),
          strategy,
          action: 'param_adjusted',
          param_name: adjustableParam,
          old_value: currentValue,
          new_value: newValue,
          reason,
          metrics: { trend, earlyAvg, lateAvg, samples: feedback.length },
        });

        logTimelineEvent(db, {
          type: 'evolution',
          subtype: 'learning2',
          title: JSON.stringify({ key: 'param_adjusted', params: { strategy, param: adjustableParam } }),
          detail: {
            action: 'param_adjusted',
            strategy, param: adjustableParam,
            old_value: currentValue, new_value: newValue,
            trend, reason,
          },
          important: 1,
        });

        result.adjustments.push(`${strategy}.${adjustableParam}: ${currentValue} → ${newValue.toFixed(4)}`);
        log.info(`参数调整: ${strategy}.${adjustableParam} ${currentValue} → ${newValue.toFixed(4)}`);

        // 每个信号类型每个策略最多调一个参数
        break;
      } catch (err) {
        // LLMServiceError 必须向上抛,让 scheduler 记失败 + 熔断生效(与 annotate /
        // link-evaluate 等任务一致);否则 LLM 全挂时整张 SIGNAL_PARAM_MAP 的每个
        // mapping 都白撞一次,熔断器收不到任何信号且任务伪成功。
        if (err instanceof LLMServiceError) throw err;
        log.error(`参数调整失败 (${strategy}.${adjustableParam}):`, (err as Error).message);
      }
    }
  }

  // 记录维护时间
  db.prepare(
    "INSERT OR REPLACE INTO metadata (key, value) VALUES ('last_learning2_run', ?)"
  ).run(now());

  return result;
}

// ── 监控窗口检查 ──────────────────────────────────────────────

/**
 * 检查到期的参数调整：确认或回滚
 */
export function checkMonitoringWindows(
  db: Database.Database,
  strategiesDir: string,
  evolutionLogPath: string,
): { rollbacks: string[]; confirmations: string[] } {
  const rollbacks: string[] = [];
  const confirmations: string[] = [];

  const expiredAdjustments = db.prepare(`
    SELECT * FROM param_adjustments
    WHERE status = 'active' AND julianday(monitoring_end) < julianday(?)
  `).all(now()) as Array<{
    id: number; strategy_name: string; param_name: string; signal_type: string | null;
    old_value: number; new_value: number; reason: string;
    pre_avg: number; monitoring_start: string; monitoring_end: string;
  }>;

  for (const adj of expiredAdjustments) {
    // 历史数据里可能存在 signal_type 为 NULL 的调整记录。传 undefined 会让
    // getParamFeedbackByRange 退化成"不按 signal_type 过滤",post_avg 变成跨信号
    // 类型的平均,和基于单一信号算出来的 pre_avg 做阈值比较会导致跨类误判回滚/确认。
    // 保守处理:跳过并记录告警,让人工/后续重构决定怎么清理。
    if (!adj.signal_type) {
      log.warn(`跳过监控窗口检查: adj.id=${adj.id} ${adj.strategy_name}.${adj.param_name} signal_type 为 NULL`);
      continue;
    }

    // 获取监控窗口期间的同类型反馈（用精确时间范围，不用"最近 N 天"）
    const postFeedback = getParamFeedbackByRange(
      db, adj.strategy_name, adj.signal_type,
      adj.monitoring_start, adj.monitoring_end,
    );

    // 监控窗口数据不足时延长观察，不做判断
    if (postFeedback.length < 5) {
      // 延长监控窗口 7 天
      const extendedEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare("UPDATE param_adjustments SET monitoring_end = ? WHERE id = ?").run(extendedEnd, adj.id);
      log.info(`监控窗口数据不足 (${postFeedback.length}条)，延长 ${adj.strategy_name}.${adj.param_name}`);
      continue;
    }

    const postAvg = postFeedback.reduce((s, f) => s + f.signal_value, 0) / postFeedback.length;
    const preAvg = adj.pre_avg ?? postAvg; // pre_avg 缺失时以 postAvg 为基准（不触发回滚）

    if (postAvg < preAvg - 0.05) {
      // 调整后更差 → 回滚
      const rolled = updateStrategyParam(db, strategiesDir, {
        strategy: adj.strategy_name, param: adj.param_name, value: adj.old_value,
        // 旧版记录里存的是舍入前的值，文件存的是 4 位小数。
        expected: [adj.new_value, roundAdjustment(adj.new_value)],
        reason: `Learning II 回滚: ${adj.param_name} ${adj.new_value} → ${adj.old_value} (post_avg=${postAvg.toFixed(3)} < pre_avg=${preAvg.toFixed(3)})`,
      }, () => {
        db.prepare(
          "UPDATE param_adjustments SET status = 'rolled_back', post_avg = ? WHERE id = ?"
        ).run(postAvg, adj.id);
      });
      if (rolled) {
        appendEvolutionLog(evolutionLogPath, {
          timestamp: now(),
          strategy: adj.strategy_name,
          action: 'param_rolled_back',
          param_name: adj.param_name,
          old_value: adj.new_value,
          new_value: adj.old_value,
          reason: `post_avg=${postAvg.toFixed(3)} < pre_avg=${preAvg.toFixed(3)}`,
        });

        logTimelineEvent(db, {
          type: 'evolution',
          subtype: 'learning2',
          title: JSON.stringify({ key: 'param_rolled_back', params: { strategy: adj.strategy_name, param: adj.param_name } }),
          detail: { action: 'rolled_back', strategy: adj.strategy_name, param: adj.param_name, old_value: adj.new_value, new_value: adj.old_value },
          important: 1,
        });

        rollbacks.push(`${adj.strategy_name}.${adj.param_name}`);
        log.info(`参数回滚: ${adj.strategy_name}.${adj.param_name} ${adj.new_value} → ${adj.old_value}`);
      }
    } else {
      // 持平或更好 → 确认
      db.prepare(
        "UPDATE param_adjustments SET status = 'confirmed', post_avg = ? WHERE id = ?"
      ).run(postAvg, adj.id);

      appendEvolutionLog(evolutionLogPath, {
        timestamp: now(),
        strategy: adj.strategy_name,
        action: 'param_confirmed',
        param_name: adj.param_name,
        reason: `post_avg=${postAvg.toFixed(3)} >= pre_avg=${preAvg.toFixed(3)}`,
      });

      confirmations.push(`${adj.strategy_name}.${adj.param_name}`);
      log.info(`参数确认: ${adj.strategy_name}.${adj.param_name}`);
    }
  }

  return { rollbacks, confirmations };
}

// ── 策略文件参数更新 ──────────────────────────────────────────

/**
 * 原子写入文本文件:tmp 文件 fsync 落盘 → rename → 目录 fsync,
 * 保证 power-loss 后要么还是旧内容,要么是完整的新内容,不会半截。
 *
 * 为什么要显式 fsync:writeFileSync 只是走到 OS page cache,crash 时可能
 * 丢尾部。rename 也只是更新目录项,目录本身未 fsync 时崩溃后重启可能
 * 看不到新文件名。fsync 目录才能保证 rename 真的持久化。
 */
function atomicWriteFileSync(targetPath: string, content: string): void {
  const tmpPath = targetPath + '.tmp.' + Date.now();
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
  // 目录 fsync:确保 rename 元数据落盘。darwin/linux 支持对目录 fd fsync;
  // 某些平台会 EISDIR,这里静默忽略——最差情况下退化到"数据安全、目录项
  // 可能需要等自然刷盘",不至于因兼容性打断调用者。
  try {
    const dirFd = fs.openSync(path.dirname(targetPath), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    // ignore — fsync on dir not supported on this platform
  }
}

/** 只舍入新建议，回滚要还原用户原先的精度。极小的非零值不能舍入成 0。 */
function roundAdjustment(value: number): number {
  return Number(value.toFixed(4)) || value;
}

/**
 * 优先改独立参数表，再找 system 内嵌参数。等待模型或监控窗口期间，用户可能
 * 已经自行编辑，必须核对磁盘上的现值。版本名与 loader 一致，避免参数表混入
 * 系统提示词的回滚历史。先执行 SQL 再换文件，写文件失败则撤回本次 SQL。
 */
function updateStrategyParam(
  db: Database.Database,
  strategiesDir: string,
  change: { strategy: string; param: string; expected: number[]; value: number; reason: string },
  recordAdjustment: () => void,
): boolean {
  const { strategy, param, expected, value, reason } = change;
  const escaped = param.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^(\\|[ \\t]*${escaped}[ \\t]*\\|[ \\t]*)([^|\\r\\n]+?)([ \\t]*\\|)`, 'm');
  return db.transaction(() => {
    for (const variant of ['params', 'system']) {
      const file = path.join(strategiesDir, `${strategy}.${variant}.md`);
      if (!fs.existsSync(file)) continue;
      const original = fs.readFileSync(file, 'utf8');
      const match = pattern.exec(original);
      if (!match) continue;
      if (!match[2].trim() || !expected.includes(Number(match[2]))) {
        log.info(`参数 ${strategy}.${param} 已由其他操作修改，跳过写回`);
        return false;
      }

      // loader 只接受十进制数字字面量，不接受科学计数法。
      const formatted = value.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 17 });
      const content = original.replace(pattern, (_row, head, _old, tail) => head + formatted + tail);
      const name = variant === 'params' ? `${strategy}.params` : strategy;
      recordAdjustment();
      db.prepare(`
        INSERT INTO strategy_versions (strategy_name, version, content, change_reason, changed_by, created)
        SELECT ?, COALESCE(MAX(version), 0) + 1, ?, ?, 'learning2', datetime('now')
        FROM strategy_versions WHERE strategy_name = ?
      `).run(name, content, reason, name);
      atomicWriteFileSync(fs.realpathSync(file), content);
      return true;
    }
    log.warn(`参数 ${param} 在策略 ${strategy} 中未找到`);
    return false;
  }).immediate();
}

// ── 旧 A/B 测试清理 ──────────────────────────────────────────

function cleanupLegacyABTest(db: Database.Database, strategiesDir: string): void {
  const cleaned = db.prepare(
    "SELECT value FROM metadata WHERE key = 'learning2_legacy_cleaned'"
  ).get() as { value: string } | undefined;

  if (cleaned) return;

  const legacyStrategies = new Set(db.prepare(
    "SELECT substr(key, length('learning2:variant:') + 1) FROM metadata WHERE key LIKE 'learning2:variant:%'"
  ).pluck().all());

  // 删除 .variant-*.md 和 .backup-*.md 文件
  if (fs.existsSync(strategiesDir)) {
    for (const file of fs.readdirSync(strategiesDir)) {
      const match = /^(.+)\.(?:variant|backup)-[\w-]+(?:\.system)?\.md$/.exec(file);
      if (match && legacyStrategies.has(match[1])) {
        try {
          fs.unlinkSync(path.join(strategiesDir, file));
          log.info(`清理旧文件: ${file}`);
        } catch { /* ignore */ }
      }
    }
  }

  db.prepare("DELETE FROM metadata WHERE key LIKE 'learning2:variant:%'").run();
  db.prepare(
    "INSERT OR REPLACE INTO metadata (key, value) VALUES ('learning2_legacy_cleaned', ?)"
  ).run(now());

  log.info('旧 A/B 测试残留清理完成');
}

