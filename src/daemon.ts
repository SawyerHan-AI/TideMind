#!/usr/bin/env node
/**
 * 外脑心跳守护进程
 *
 * 独立于 MCP Server 运行，负责调度所有代谢任务。
 * 每分钟 tick 一次，每个任务独立判断是否到期执行。
 *
 * 通过 WAL 模式 + busy_timeout 安全地与 MCP Server 共享 SQLite 数据库。
 */

import { loadConfig, ensureDataDirs, getDataDir, backfillSyncHashes, syncStrategiesFromSource } from './config.js';
import { checkFileWatchers, reloadStrategies } from './strategy/loader.js';
import { getDb, closeDb, initVec } from './db/connection.js';
import { createLogger } from './utils/logger.js';
import { logTimelineEvent } from './db/log.js';
import { runSchedulerTick, noteSuccessfulLLMCall, setLLMFailureHook, recordLLMFailureForHook, recordEmbeddingSuccess, recordEmbeddingFailure } from './metabolism/scheduler.js';
import { ALL_TASKS } from './metabolism/tasks.js';
import { LLM_SHUTDOWN_GRACE_MS, setLLMSuccessHook, shutdownLLMClient } from './llm/client.js';
import { reconcileCliRuntimeState } from './llm/cli/invocation-state.js';
import { cleanupStaleCliRuntimeDirectories } from './llm/cli/runtime-dir.js';
import { setEmbeddingSuccessHook, setEmbeddingFailureHook } from './llm/embedding.js';
import { migrateDataDirIfNeeded } from './utils/migrate-data-dir.js';
import { migrateConfigIfNeeded } from './utils/config-migrate.js';

const log = createLogger('daemon');
const migrationLog = createLogger('migrate');
import { startAllNoteSources, stopAllNoteSourcesAsync } from './integrations/shared/note-sources.js';
import { loadProModules } from './plugin-loader.js';
import { backfillLlmLastSuccessAt } from './metabolism/llm-success-backfill.js';
import { waitForBackgroundWork } from './utils/background-work.js';

// 提前安装顶层错误处理器，确保 main() 初始化阶段抛错也能被记录而非静默退出
//
// 2026-05-21 audit F10:旧实现 uncaughtException 是 immediate exit(1),
// unhandledRejection 完全不退出。两者行为不一致,后者会让 daemon 留在僵尸态
// 继续 tick 但内部状态可能已坏。统一为"log.error 后等 1s 让日志 flush 再 exit(1)"。
// 1s 是经验值:足够 stderr / file logger 把异步队列 drain 完,又不至于让运维等太久。
process.on('uncaughtException', (err) => {
  log.error('uncaughtException:', err instanceof Error ? err.stack : String(err));
  setTimeout(() => process.exit(1), 1000);
});
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection:', reason instanceof Error ? reason.stack : String(reason));
  setTimeout(() => process.exit(1), 1000);
});

const TICK_INTERVAL_MS = 60 * 1000; // 每分钟检查一次

// 2026-05-21 audit F9:daemon 主循环 setInterval 句柄,shutdown 时必须
// clearInterval。老实现没有 clear,主循环会继续触发(每 60s)直到 process.exit
// 真正生效——若 stop 阶段卡在 10s,期间还会有一次 tick 启 LLM/DB 调用,
// 跟 closeDb 竞争产生 cryptic error。即便 exit(0) 同步到来,挂在 timer
// 队列里的 callback 也是噪声。改成持有句柄 + shutdown 先 clearInterval。
let tickHandle: NodeJS.Timeout | null = null;
let activeTickPromise: Promise<unknown> | null = null;
// Provider shutdown closes admission permanently, even when cleanup must be retried.
let shutdownRequested = false;
let shutdownInProgress = false;
let noteSourcesStartupPromise: Promise<void> | null = null;
let noteSourcesDrain: Promise<void> | null = null;

/**
 * 优雅退出
 *
 * 之前 shutdown 是同步函数：调 stopAllNoteSources()（内部是 detached promise）
 * 后立刻 process.exit(0)，导致笔记源 watcher / DB checkpoint 还没收尾进程就消失。
 * 改为 async：等 stop 完成（最多 10s），再 closeDb，最后 exit。
 */
async function shutdown(): Promise<void> {
  if (shutdownInProgress) {
    // Second quit signal: stop waiting for committed CLI invocations.
    void shutdownLLMClient({ graceMs: 0 }).catch(() => undefined);
    return;
  }
  shutdownRequested = true;
  shutdownInProgress = true;
  log.info('shutdown 开始');
  // F9:第一时间停掉主 tick,避免 shutdown 期间再启动新 tick 触发 LLM/DB
  // 调用与 closeDb 竞争。clearInterval 后,即便 finally 中的回调还在,
  // 也不会再有新的 setInterval 触发。
  if (tickHandle !== null) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
  try {
    // 先关闭 LLM 准入并中止所有活动 provider，再排空 watcher。否则 note-source
    // drain 失败会让本次退出返回，却留下仍在执行的 LLM 调用。
    await shutdownLLMClient({ graceMs: LLM_SHUTDOWN_GRACE_MS });

    const pendingNoteSourceStartup = noteSourcesStartupPromise;
    if (pendingNoteSourceStartup) await pendingNoteSourceStartup;

    let drainTimeout: NodeJS.Timeout | null = null;
    try {
      // Sources unregister before draining file work. A retry after timeout
      // must still wait for the original drain, even if the registry is empty.
      noteSourcesDrain ??= stopAllNoteSourcesAsync().finally(() => { noteSourcesDrain = null; });
      await Promise.race([
        noteSourcesDrain,
        new Promise<never>((_, reject) => {
          drainTimeout = setTimeout(
            () => reject(new Error('note source shutdown timed out after 10s')),
            10_000,
          );
        }),
      ]);
    } finally {
      if (drainTimeout) clearTimeout(drainTimeout);
    }
  } catch (err) {
    shutdownInProgress = false;
    log.error('shutdown stop 阶段失败，保留数据库并取消退出', err instanceof Error ? err.stack : String(err));
    return;
  }
  if (activeTickPromise) {
    await activeTickPromise;
  }
  await waitForBackgroundWork();
  try {
    closeDb();
  } catch (err) {
    log.warn('closeDb 出错', err instanceof Error ? err.stack : String(err));
  }
  process.exit(0);
}

async function main(): Promise<void> {
  // 初始化
  // 数据目录一次性迁移必须是第一步（在 loadConfig / 打开 DB 之前）
  migrateDataDirIfNeeded(migrationLog);
  // 检查 config 内已停用的模型 ID,自动替换为可用版本(必须在 loadConfig 之前)
  migrateConfigIfNeeded(migrationLog);
  loadConfig();
  ensureDataDirs();
  cleanupStaleCliRuntimeDirectories(getDataDir(), { olderThanMs: 24 * 60 * 60 * 1000 });

  // 调度器在认领任务前重读本机整理角色，旧库回退到 background_enabled。
  // 云同步开关不决定本机能否整理。写入重试和结构洞预计算有各自的条件。
  const reconciliation = reconcileCliRuntimeState(getDb());
  if (reconciliation.definiteFailures.length > 0 || reconciliation.ambiguousInvocations.length > 0) {
    log.warn(
      `CLI runtime 冷启动恢复: definite_failures=${reconciliation.definiteFailures.length}, ` +
      `ambiguous_invocations=${reconciliation.ambiguousInvocations.length}`,
    );
  }
  backfillSyncHashes(); // DB 初始化后补填同步哈希
  await initVec();

  // 注入 LLM 成功 hook(2026-05-20 Audit A-1/A-2 修复):
  // callLLM 拿到 2xx response 时主动调本回调,只对真实 LLM 成功记录健康度信号。
  // 之前 scheduler 在 task.execute() 完成后无条件调 recordLLMSuccess,导致 LLM
  // 全挂 7 天期间 digest-retry 等任务内部吞 LLMServiceError 后仍 "正常 return",
  // scheduler 误写 llm_last_success_at 并重置熔断器,使整个 resilience 防御失效。
  // hook 走 try/catch 兜底,失败永远不影响 LLM 调用主流程。
  const dbForHook = getDb();
  setLLMSuccessHook(() => noteSuccessfulLLMCall(dbForHook));

  // 修复 F3(2026-05-21): 注入 LLM 失败 hook —
  // link-revalidate / reconsolidate 在 recall 路径 fire-and-forget 调用,
  // 内部 catch LLMServiceError 只 log.warn,不走 scheduler 的 recordLLMFailure。
  // 通过 hook,这些路径的 LLM 失败也能累积熔断计数。
  setLLMFailureHook(err => recordLLMFailureForHook(dbForHook, err.message));

  // B-3 (2026-05-21): 注入 Embedding 健康度 hook —
  // getEmbedding 拿到合法向量 → recordEmbeddingSuccess 清零熔断器。
  // getEmbedding 拿到 null / 抛错 → recordEmbeddingFailure 累积失败。
  // requiresEmbedding 任务在熔断器 open 时被跳过,避免持续浪费 quota。
  setEmbeddingSuccessHook(() => recordEmbeddingSuccess(dbForHook));
  setEmbeddingFailureHook(err => recordEmbeddingFailure(dbForHook, err.message));

  // 冷启 backfill llm_last_success_at(实现见 backfillLlmLastSuccessAt,白名单过滤
  // 防 daemon_start 等非 LLM 事件污染)。
  backfillLlmLastSuccessAt(dbForHook);

  // 加载 Pro 模块（不存在则跳过）
  await loadProModules({ db: getDb() });

  // 启动过程本身也是 shutdown barrier。信号处理器必须在 await 之前安装：
  // 若 source start 尚未完成就收到 SIGTERM，shutdown 会先等它结束，再 stop，
  // 不允许出现 stop 已完成后旧 start 又恢复创建 watcher 的顺序反转。
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  const noteSourceStart = startAllNoteSources(getDb())
    .catch(err => {
      log.error('笔记源启动失败:', err instanceof Error ? err.stack : String(err));
    })
    .finally(() => {
      if (noteSourcesStartupPromise === noteSourceStart) noteSourcesStartupPromise = null;
    });
  noteSourcesStartupPromise = noteSourceStart;
  await noteSourceStart;
  if (shutdownRequested) return;

  // 定时调度：每分钟 tick，每个任务独立判断是否到期
  // 防重入：上一轮未完成时跳过，避免长任务（LLM 调用）导致堆叠
  //
  // 修复 M24(2026-05-09):加宽松超时(12 分钟)兜底。历史移除 55s race 是
  // 因为它不真中止 LLM,但完全无 timeout 也会留下"任意 task 内 promise 不
  // settle 时 daemon 静默冻结"的风险——LLM 客户端的 timeout 是大概率兜底,
  // 不是强制保证。12 分钟远大于 LLM 合理 timeout 上限(标准档 180s),只在
  // 真异常时触发,日志显式标记给 ops 排查。
  //
  // tickId 配对(2026-05-10,与 metabolism/scheduler.ts:M11 同根因):
  // 老版 finally 直接 reset tickRunning=false,在"watchdog 强制复位 → 新 tick
  // 启动 → 老 tick 的 promise 才完成"序列下,老 finally 会把新 tick 的 running
  // 状态抹掉,使下一轮 setInterval 与新 tick 真正并发。改用 currentTickId 严格
  // 配对:finally 只在自己仍是当前 tick 时才 reset。
  // 2026-05-21:12 → 25 分钟。与 src/llm/client.ts TIMEOUT_MS_BY_TIER 抬高耦合
  // — heavy tier 单次 LLM 现在最长 20min(1200s),3 次重试 worst case ~60min。
  // 12min watchdog 早于 heavy 单次完成就会强制 reset tickRunning → 新 tick 跟
  // 还在跑的老 tick **并发**,可能重复 API 调用或重复入库。把 watchdog 抬到
  // 25min 让 heavy 单次 LLM 能正常返回不触发并发(标准 3 次重试还是会超,但
  // 那是真挂了应该熔断,不是单次慢)。
  const TICK_HARD_TIMEOUT_MS = 25 * 60 * 1000;
  let tickRunning = false;
  let tickCount = 0;
  let tickStartedAt = 0;
  let tickTimeoutReported = false;
  let currentTickId = 0;
  const STRATEGY_SYNC_EVERY_N_TICKS = 5; // 每 5 分钟从源码同步一次策略文件
  const runTick = () => {
    if (shutdownRequested) return;
  // 超时兜底只告警，不放行并发。没有可证明中止成功的 AbortController 前，
  // 把 running 标志复位会让同一批任务重入，造成订阅调用和写库重复。
    if (tickRunning && tickStartedAt > 0) {
      const elapsedMs = Date.now() - tickStartedAt;
      if (elapsedMs > TICK_HARD_TIMEOUT_MS && !tickTimeoutReported) {
        tickTimeoutReported = true;
        log.error(
          `daemon tick 已运行 ${Math.round(elapsedMs / 60000)} 分钟，继续阻止重入。` +
          '请检查 LLM 调用与底层 SDK abort 行为。',
        );
        try {
          logTimelineEvent(getDb(), {
            type: 'memory',
            subtype: 'daemon_tick_timeout',
            title: JSON.stringify({ key: 'daemon_tick_timeout' }),
            detail: { elapsed_ms: elapsedMs, hard_timeout_ms: TICK_HARD_TIMEOUT_MS },
            important: 1,
          });
        } catch { /* timeline 写失败不能阻断恢复 */ }
      }
    }

    if (tickRunning) return;
    tickRunning = true;
    tickStartedAt = Date.now();
    tickTimeoutReported = false;
    tickCount++;
    const myTickId = ++currentTickId;

    // 检查 Skill/MCP 描述文件变更（轻量级，不阻塞）
    try { checkFileWatchers(); } catch (err) { log.warn('checkFileWatchers 出错', err); }
    // 定期从源码同步策略文件，无需重启 daemon
    if (tickCount % STRATEGY_SYNC_EVERY_N_TICKS === 0) {
      try { syncStrategiesFromSource(); reloadStrategies(); } catch (err) { log.warn('策略同步/重载出错', err); }
    }

    const tickPromise: Promise<unknown> = runSchedulerTick(getDb(), ALL_TASKS, {
      // Let pending signals run at the task boundary before the next claim.
      yieldAfterAttempt: () => new Promise(resolve => setImmediate(resolve)),
      continueAfterAttempt: () => !shutdownRequested,
    })
      .catch(err => log.error('调度 tick 失败:', err instanceof Error ? err.stack : String(err)))
      .finally(() => {
        // 只在自己仍是当前 tick 时才 reset。watchdog 已 ++currentTickId 让
        // 老 tick 失效,避免老 finally 抹掉新 tick 的 running 状态。
        if (myTickId === currentTickId) {
          tickRunning = false;
          tickStartedAt = 0;
          tickTimeoutReported = false;
        }
        if (activeTickPromise === tickPromise) activeTickPromise = null;
      });
    activeTickPromise = tickPromise;
  };
  tickHandle = setInterval(runTick, TICK_INTERVAL_MS);
  // 初始轮次也必须进入同一个防重入状态机，不能作为额外的 detached promise。
  runTick();

  logTimelineEvent(getDb(), {
    type: 'memory',
    subtype: 'daemon_start',
    title: JSON.stringify({ key: 'daemon_start' }),
    detail: { task_count: ALL_TASKS.length, tick_interval_s: TICK_INTERVAL_MS / 1000 },
    actor: 'brain',
  });

  log.info(`守护进程已启动。每 ${TICK_INTERVAL_MS / 1000}s tick，共 ${ALL_TASKS.length} 个任务独立调度。`);
}

main().catch((err) => {
  log.error('daemon 启动失败:', err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
