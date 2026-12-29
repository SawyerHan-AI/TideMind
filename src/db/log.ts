import type Database from 'better-sqlite3';
import type { OperationLogEntry } from '../types.js';
import { now } from '../utils/time.js';

type ParamFeedbackRow = {
  id: number;
  param_name: string | null;
  signal_type: string;
  signal_value: number;
  created: string;
};

export function logOperation(
  db: Database.Database,
  params: {
    operation: string;
    input_summary?: string;
    context?: string;
    output_node_ids?: string[];
    tool?: string;
    session?: string;
    agent_id?: string;
    // v0.2.77 brain_recall 新字段（设计 doc §7.5）
    exact_count?: number;
    related_count?: number;
    fallback_chain?: string;
    vector_unavailable?: boolean;
  },
): number {
  const result = db.prepare(`
    INSERT INTO operation_log (
      operation, input_summary, context, output_node_ids, tool, session, agent_id, created,
      exact_count, related_count, fallback_chain, vector_unavailable
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.operation,
    params.input_summary ?? null,
    params.context ?? null,
    params.output_node_ids ? JSON.stringify(params.output_node_ids) : null,
    params.tool ?? null,
    params.session ?? null,
    params.agent_id ?? null,
    now(),
    params.exact_count ?? null,
    params.related_count ?? null,
    params.fallback_chain ?? null,
    params.vector_unavailable === undefined ? null : (params.vector_unavailable ? 1 : 0),
  );
  return result.lastInsertRowid as number;
}

export function getRecallCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) as cnt FROM operation_log WHERE operation = 'recall'").get() as { cnt: number }).cnt;
}

export function getRecentOperations(db: Database.Database, limit: number = 20): OperationLogEntry[] {
  return db.prepare(
    'SELECT * FROM operation_log ORDER BY created DESC LIMIT ?',
  ).all(limit) as OperationLogEntry[];
}

export function logStrategyFeedback(
  db: Database.Database,
  params: {
    strategy_name: string;
    operation_id?: number;
    node_id?: string;
    was_used?: boolean;
    feedback_signal?: number;
  },
): void {
  db.prepare(`
    INSERT INTO strategy_feedback (strategy_name, operation_id, node_id, was_used, feedback_signal, created)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    params.strategy_name,
    params.operation_id ?? null,
    params.node_id ?? null,
    params.was_used !== undefined ? (params.was_used ? 1 : 0) : null,
    params.feedback_signal ?? null,
    now(),
  );
}

export function logTimelineEvent(
  db: Database.Database,
  params: {
    type: string;
    subtype: string;
    title: string;
    detail?: Record<string, unknown>;
    node_ids?: string[];
    important?: number;
    actor?: 'user' | 'agent' | 'brain';
  },
): number {
  const result = db.prepare(`
    INSERT INTO timeline_events (type, subtype, title, detail, node_ids, important, actor, created)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.type,
    params.subtype,
    params.title,
    params.detail ? JSON.stringify(params.detail) : null,
    params.node_ids ? JSON.stringify(params.node_ids) : null,
    params.important ?? 0,
    params.actor ?? 'brain',
    now(),
  );
  return result.lastInsertRowid as number;
}

// --- Learning II 参数反馈 ---

export function logParamFeedback(
  db: Database.Database,
  params: {
    strategy_name: string;
    param_name?: string;
    signal_type: string;
    signal_value: number;
    context?: string;
  },
): void {
  db.prepare(`
    INSERT INTO param_feedback (strategy_name, param_name, signal_type, signal_value, context, created)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    params.strategy_name,
    params.param_name ?? null,
    params.signal_type,
    params.signal_value,
    params.context ?? null,
    now(),
  );
}

export function getParamFeedback(
  db: Database.Database,
  strategyName: string,
  signalType?: string,
  days: number = 30,
): ParamFeedbackRow[] {
  // created 有 ISO、带偏移量及 SQLite 空格分隔格式。先用索引按日期粗筛，
  // 预留跨时区的一天，再按真实 UTC 时间精确比较，保留毫秒和返回的原值。
  return db.prepare(`
    SELECT * FROM param_feedback
    WHERE strategy_name = @strategyName AND (@signalType IS NULL OR signal_type = @signalType)
      AND created >= date('now', @offset, '-1 day')
      AND julianday(created) > julianday('now', @offset)
    ORDER BY julianday(created) DESC, id DESC
  `).all({ strategyName, signalType: signalType || null, offset: `-${days} days` }) as ParamFeedbackRow[];
}

export function getParamFeedbackByRange(
  db: Database.Database,
  strategyName: string,
  signalType: string | undefined,
  startDate: string,
  endDate: string,
): ParamFeedbackRow[] {
  return db.prepare(`
    SELECT * FROM param_feedback
    WHERE strategy_name = @strategyName AND (@signalType IS NULL OR signal_type = @signalType)
      AND created >= date(@startDate, '-1 day') AND created < date(@endDate, '+2 days')
      AND julianday(created) BETWEEN julianday(@startDate) AND julianday(@endDate)
    ORDER BY julianday(created) DESC, id DESC
  `).all({ strategyName, signalType: signalType || null, startDate, endDate }) as ParamFeedbackRow[];
}

export function getStrategyFeedback(
  db: Database.Database,
  strategyName: string,
  limit: number = 100,
): Array<{ id: number; operation_id: number | null; node_id: string | null; was_used: number | null; feedback_signal: number | null; created: string }> {
  return db.prepare(
    'SELECT * FROM strategy_feedback WHERE strategy_name = ? ORDER BY created DESC LIMIT ?'
  ).all(strategyName, limit) as Array<{ id: number; operation_id: number | null; node_id: string | null; was_used: number | null; feedback_signal: number | null; created: string }>;
}
