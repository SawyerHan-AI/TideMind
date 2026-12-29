import { InitAbortError } from '../shared/init-session.js';

// 同一来源的初始化、扫描和单独删除检查只能有一个写入者。
// 直到队列补偿和 finally 真正完成才释放，不能用 UI 的终态代替排空。
const operations = new Map<string, { controller: AbortController; work: Promise<unknown> }>();

export function activeNotionSources(): IterableIterator<string> {
  return operations.keys();
}

export function currentNotionWork(sourceId: string): Promise<unknown> | undefined {
  return operations.get(sourceId)?.work;
}

export function cancelNotionWork(sourceId: string): Promise<unknown> | undefined {
  const operation = operations.get(sourceId);
  operation?.controller.abort(new InitAbortError('user'));
  return operation?.work;
}

export function runNotionWork<T>(sourceId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (operations.has(sourceId)) throw new Error('Sync in progress, cannot start another Notion operation');
  const controller = new AbortController();
  // 先登记，再进入可能触发停止的业务回调。
  const work = Promise.resolve().then(() => {
    controller.signal.throwIfAborted();
    return run(controller.signal);
  }).finally(() => { operations.delete(sourceId); });
  operations.set(sourceId, { controller, work });
  return work;
}
