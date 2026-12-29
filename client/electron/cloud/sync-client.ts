import type Database from 'better-sqlite3';
import { getInstallationId, getLastRegistrationOutcome } from './device.js';
import { BrowserWindow } from 'electron';
import WebSocket from 'ws';
import { createLogger } from '../../../src/utils/logger.js';
import { CacheManager } from './cache-manager.js';
import { parseFetchedRows } from './reconciler-utils.js';
import { parseCloudSyncVersion } from './local-apply.js';
import { getOutboxItems, removeOutboxItem, markOutboxFailed, deadLetterOutboxItem, getOutboxCount as _getOutboxCount } from './outbox.js';
import { getCloudBaseUrl, refreshPlanNow, refreshTokenIfNeeded, updateCloudAuth } from './auth-client.js';
import { getActivityState } from '../activity-state.js';
import { DesktopVectorSync } from './vector-sync.js';
import { cancelActiveUplink, clearUplinkBackoff, hasPendingUplink, pumpUplink } from './uplink.js';
import { SyncWatch, WATCH_TIMEOUT_MS } from './sync-watch.js';
import { SYNC_ANCHOR_HEADER, SYNC_SOURCE_HEADER, SYNC_WATCH_VERSION, SYNC_POLL_MS as POLL_INTERVAL_MS } from '../../../src/utils/sync-watch.js';
import { isInitialSyncState } from './initial-sync-state.js';
import { noteUnauthorized, reportUnauthorizedAndWait } from './unauthorized.js';
import { abortActiveReconcile } from './reconcile-lock.js';

const ROLE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEVICE_LIMIT_RECHECK_INTERVAL_MS = 10 * 60 * 1000;
const log = createLogger('cloud-sync');

export type SyncStatus = 'idle' | 'syncing' | 'error' | 'offline';
type SyncChange = Parameters<CacheManager['applyChanges']>[0][number];

function completeAnchor(data: Record<string, number> | undefined): data is Record<string, number> {
  return !!data && Number.isSafeInteger(data.version) && data.version >= 0
    && Number.isSafeInteger(data.decay_generation) && data.decay_generation >= 0
    && Number.isFinite(data.decay_base) && Number.isFinite(data.decay_damping);
}

interface SyncRound {
  watch: SyncWatch | null;
  revision: number;
  requestAnchor: boolean;
  anchor?: Record<string, number>;
}

/** 实时上行 pump 间隔(M6):脏集空时 pump 快速返回,开销小。本地写后最多此间隔即上行。 */
const UPLINK_INTERVAL_MS = 3_000;

/** WebSocket 重连退避参数 */
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;

/**
 * sync HTTP fetch 超时。undici 默认 headersTimeout ~300s,established-but-silent
 * 连接(VPN 半断 / sleep-wake 后 NAT 失效 / 防火墙 DROP)会让单个请求挂 5 分钟,
 * 经 syncInFlight 复用塌缩后 trigger-sync / set-sync-enabled IPC 一起卡死。
 * pull/push 是小请求,15s 足够;命中超时归为 transient(下一轮轮询重试)。
 */
const SYNC_FETCH_TIMEOUT_MS = 15_000;

/**
 * 首次令牌刷新遇到网络错误或 5xx 会抛出异常。启动仍建立连接和活动订阅，
 * 轮询暂停期间用同样的间隔重试。
 */
const FIRST_SYNC_RETRY_MS = 30_000;

/**
 * 启动 → 首次 reconcile 触发的延迟。
 * reconcile.buildLocalManifest 即便优化后仍是 SQL 全表扫(better-sqlite3 sync API),
 * 8w+ 链接表秒级扫描会和首屏 IPC 抢主线程,给 renderer 一个干净的拉数窗口。
 * reconcile 本身是兜底对齐(>7 天才会跑),delay 10s 不影响正确性。
 */
const RECONCILE_TRIGGER_DELAY_MS = 10_000;
/** 上一次自动对账未完成时,下一次自动对账的最短间隔。 */
const RECONCILE_RETRY_MIN_INTERVAL_MS = 10 * 60 * 1000;

/**
 * idle → active 时,等多久再 fire 第一次 syncOnce。
 * renderer 端 visibilitychange handler(OnboardingContext.checkAll 等)会在
 * 窗口可见时立刻打 3 个 IPC,2s 让它们先跑完,sync 再上来,避免 better-sqlite3
 * 同步 API 串行排队让鼠标转圈(2026-05-21 排查)。
 */
const ACTIVE_RESUME_DELAY_MS = 2_000;

export class CloudSyncClient {
  private cacheManager: CacheManager;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private uplinkTimer: ReturnType<typeof setInterval> | null = null;
  private roleRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private deviceLimitRetryTimer: ReturnType<typeof setInterval> | null = null;
  private wsEverAuthed = false;
  private watch: SyncWatch | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private roleCheck: 'ready' | 'pending' | 'retry' = 'ready';
  private roleAttempt = 0;
  private catchupPending = false;
  private planAttempt = 0;
  private planRetryAt = Infinity;
  private planReviewAt = Infinity;
  private status: SyncStatus = 'idle';
  private pullDrained = false;
  private appliedChanges = false;
  private vectorRescanPending = false;

  // WebSocket 相关
  private ws: WebSocket | null = null;
  private wsReconnectAttempts = 0;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly isStopped = () => this.stopped;

  /**
   * connectWebSocket in-flight 互斥(镜像 syncInFlight 模式)。connectWebSocket 里
   * `await refreshTokenIfNeeded()` 是个挂起点:close-old-socket 守卫跑在 await 之前,
   * 两条线(start / slowRetry / on('close')→scheduleReconnect)在 token 过期需真刷新时
   * 可能同时越过守卫、各自 `this.ws = new WebSocket(url)`,旧 socket 既不 close 也不
   * 解绑 listener,泄漏 + 占用 per-token 连接配额(MAX_CONNECTIONS_PER_TOKEN=3 → 4002)。
   */
  private wsConnecting = false;

  /** 启动后延迟触发 reconcile 的 timer。stop() 必须清，避免 stop 后 callback 触底跑 reconcile。 */
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * cloud_not_available 时的慢速探测 timer。周期 1 小时,用于用户被加入
   * 白名单后能自动恢复,无需重启 app。
   */
  private slowRetryTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * syncOnce in-flight mutex。三条线都会调 syncOnce:30s 轮询 / WebSocket
   * changes_available 通知 / activity-state 'became-active' 错峰恢复。idle 几
   * 小时后回到前台它们会同时触发,并发 pushOutbox + pullChanges 在主线程上串
   * 行排队,鼠标转圈(2026-05-21)。in-flight 时返回同一个 promise,新调用复用。
   */
  private syncInFlight: Promise<void> | null = null;

  /** activity-state 订阅句柄。stop() 时必须解绑。 */
  private unsubscribeActivity: (() => void) | null = null;

  /** idle → active 错峰恢复的 timer。stop() 时必须清。 */
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;

  /** start() 首次 syncOnce 失败后的延迟重试 timer。stop() 时必须清。 */
  private firstSyncRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /** 用户未在白名单中，云端返回 403 cloud_not_available */
  cloudNotAvailable = false;
  /** 服务端同步接口尚未就绪（404） */
  syncNotReady = false;
  /**
   * 上一次 syncOnce 的原始错误 message。成功时清空,失败时保留。
   * UI 通过 cloud.status IPC 读取这个字段,配合错误码展示更具体的原因
   * (如 `HTTP 500`、`fetch failed` 等),方便用户定位真实故障点。
   */
  lastErrorMessage: string | null = null;

  constructor(private db: Database.Database) {
    const baseUrl = getCloudBaseUrl();
    this.cacheManager = new CacheManager(db, baseUrl);
  }

  getStatus(): SyncStatus { return this.status; }
  isCloudNotAvailable(): boolean { return this.cloudNotAvailable; }
  /** Audit-3 F14:public getter,避免 getOutboxCount 用 `as any` 强转。 */
  getDb(): Database.Database { return this.db; }


  async start(): Promise<void> {
    log.info('starting sync client');
    this.stopped = false;

    // 注册/刷新设备并取回本机角色(是否主设备)。先于首次上行完成:主设备的整理结果要带着
    // 已注册的身份上传。失败不阻塞同步(保持已写入的角色),之后每 24 小时刷新一次。
    try {
      const role = await import('./primary-device.js');
      if (this.stopped) return;
      role.evaluateLocalRole(this.db);
      const refresh = { force: true, cancelled: this.isStopped };
      await role.syncRoleWithServer(this.db, refresh);
      if (this.stopped) return;
      this.roleRefreshTimer = setInterval(() => {
        void role.syncRoleWithServer(this.db, refresh);
      }, ROLE_REFRESH_INTERVAL_MS);
      this.roleRefreshTimer.unref?.();
      // 设备数超限时每 10 分钟复核一次:用户升级计划后不必打开账号页,本机也会自动加入。
      this.deviceLimitRetryTimer = setInterval(() => {
        if (getLastRegistrationOutcome()?.status !== 'device_limit') return;
        void role.syncRoleOutcome(this.db, refresh)
          .then((outcome) => { if (!this.stopped && outcome.status === 'registered') this.emitDataChanged(false); })
          .catch(() => undefined);
      }, DEVICE_LIMIT_RECHECK_INTERVAL_MS);
      this.deviceLimitRetryTimer.unref?.();
    } catch (e) {
      log.warn('device role sync failed:', (e as Error).message);
    }
    if (this.stopped) return;

    // 首次同步 / 距上次 > 7 天 → 触发 reconcile。
    // 即使 buildLocalManifest 已优化(2026-05-20 PERF fix),其 SQL 仍是 better-sqlite3
    // 同步 API,8w+ 行表扫秒级仍可能拖慢首屏 IPC 响应。给 10s 启动窗口让 renderer
    // 拉到首屏数据后再跑 reconcile;reconcile 是兜底对齐机制,延迟 10s 完全可接受。
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (this.stopped || this.slowRetryTimer) return;
      this.maybeTriggerReconcile().then(({ changed }) => {
        if (changed) this.notifyReconcileChanges();
      }).catch(e => log.warn('reconcile trigger failed:', (e as Error).message));
    }, RECONCILE_TRIGGER_DELAY_MS);

    // 首次 syncOnce 的 refreshTokenIfNeeded 遇到网络错误 /
    // 5xx 是 throw 而非返回 null(auth-client),典型场景是断网/captive portal 下开机
    // 自启动且 access token 已过期(TTL 1h,隔夜唤醒必过期)。若任 reject 穿透 start(),
    // 后面的 WS / 轮询 / activity 订阅全部建不起来,本会话云同步永久死亡,直到用户
    // 重启或关开 toggle。这里捕获后:照常建 WS/轮询/activity(它们各自有重试),并
    // 调度一次延迟重试首次 syncOnce,网络恢复后自动收敛。
    try {
      await this.syncOnce();
    } catch (e) {
      log.warn(`initial syncOnce failed (will retry, ws/polling still established): ${(e as Error).message}`);
      this.scheduleFirstSyncRetry();
    }

    if (this.stopped) return;

    const activity = getActivityState();
    this.startLiveSync();

    // 系统唤醒与窗口重新显示都要补拉。连续收到恢复信号时只排一次，
    // 让首屏 IPC 先跑完，再从本次补拉起算下一轮。
    this.unsubscribeActivity = activity.onChange((state) => {
      if (state === 'idle' || this.stopped || this.slowRetryTimer) {
        this.stopPolling();
        this.clearResumeTimer();
        return;
      }
      if (this.resumeTimer) return;
      this.clearPollInterval();
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (this.stopped || this.slowRetryTimer) return;
        this.syncOnce().catch(e => log.error('resume sync error:', (e as Error).message));
        this.startPolling();
      }, ACTIVE_RESUME_DELAY_MS);
    }, { includeWindowVisibility: true });
  }

  /**
   * 首次刷新令牌失败后延迟重试。后续令牌刷新仍失败时再排一次。
   */
  private scheduleFirstSyncRetry(): void {
    if (this.stopped || this.slowRetryTimer || this.firstSyncRetryTimer) return;
    this.firstSyncRetryTimer = setTimeout(() => {
      this.firstSyncRetryTimer = null;
      // 仅当 30 秒轮询确实会拉取时，才可由它接替启动重试。
      if (this.stopped || this.slowRetryTimer || (this.intervalId && this.shouldPoll())) return;
      this.syncOnce().catch(e => {
        log.warn(`first-sync retry failed: ${(e as Error).message}`);
        this.scheduleFirstSyncRetry();
      });
    }, FIRST_SYNC_RETRY_MS);
  }

  /** 启动和慢重试恢复共用同一入口。慢重试期间不重建实时连接或高频轮询。 */
  private startLiveSync(): void {
    if (this.stopped || this.slowRetryTimer) return;
    this.connectWebSocket().catch(e => {
      log.warn(`ws connect failed: ${(e as Error).message}`);
      this.scheduleReconnect();
    });
    if (getActivityState().getState() === 'active') this.startPolling();
  }

  private shouldPoll(): boolean {
    // 隐藏窗口在系统唤醒后只追赶未完成的工作。手动对账已提交的
    // 变更也要完成基础同步后才能触发向量重扫。
    return !getActivityState().windowHidden || this.status !== 'idle' || this.vectorRescanPending;
  }

  private settled(): boolean {
    return this.status === 'idle' && this.pullDrained && !this.vectorRescanPending
      && !hasPendingUplink(this.db) && this.reconcileState().current
      && !this.db.prepare('SELECT 1 FROM cloud_sync_dead_letters LIMIT 1').get();
  }

  private async pollOnce(): Promise<void> {
    // Quota-blocked uploads can keep sync unsettled. They particularly need
    // a fresh plan. Credential renewal already checks it after subscribing.
    if (this.watch?.current() && !this.watch.renewalDue() && Date.now() + POLL_INTERVAL_MS > this.planReviewAt) {
      this.checkWatchPlan(this.watch);
    }
    if (this.syncInFlight) return this.syncInFlight;
    if (this.watch && this.roleCheck === 'retry') this.refreshWatchRole(this.watch);
    const idle = this.settled();
    if (idle && this.roleCheck === 'ready' && this.watch?.canSkip()) {
      // Preserve account-page freshness, without advancing lastSyncedAt.
      this.emitDataChanged(false);
      return;
    }
    await this.syncOnce(idle);
  }

  private startPolling(): void {
    if (this.intervalId || this.stopped || this.slowRetryTimer) return;
    this.intervalId = setInterval(() => {
      if (!this.shouldPoll()) return;
      this.pollOnce().catch(e => log.error('sync error:', (e as Error).message));
    }, POLL_INTERVAL_MS);
    // 系统唤醒后后台仍可能有真实写入，切回前台时沿用已有的上行计时。
    this.uplinkTimer ??= setInterval(
      () => { void pumpUplink(this.db, this.isStopped); },
      UPLINK_INTERVAL_MS,
    );
  }

  private clearPollInterval(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  private stopPolling(): void {
    this.clearPollInterval();
    if (this.uplinkTimer) {
      clearInterval(this.uplinkTimer);
      this.uplinkTimer = null;
    }
  }

  private clearResumeTimer(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  /**
   * 判断是否需要跑 reconcile。条件(任一成立触发):
   *   - nodes 或 links 的 last_reconcile_at_{table} 为空
   *   - 其中任一距上次 > 7 天
   * 只检查 nodes 是个老 bug — 如果 nodes 跑完但 links 失败,下次不会重试 links,
   * 用户数据永远对不齐。
   */
  private reconcileState() {
    const lastNodes = this.readMetadata('cloud.last_reconcile_at_nodes');
    const lastLinks = this.readMetadata('cloud.last_reconcile_at_links');

    const stale = (ts: string | null): boolean => {
      if (!ts) return true;
      const t = new Date(ts).getTime();
      if (isNaN(t)) return true;
      return Date.now() - t > 7 * 24 * 60 * 60 * 1000;
    };

    const nodesStale = stale(lastNodes);
    const linksStale = stale(lastLinks);
    const current = !nodesStale && !linksStale && this.readMetadata('cloud.last_reconcile_status') === 'ok';
    return { current, nodesStale, linksStale };
  }

  private async maybeTriggerReconcile(force = false): Promise<{ complete: boolean; changed: boolean }> {
    const { current, nodesStale, linksStale } = this.reconcileState();
    if (!force && current) return { complete: true, changed: false };

    // 上一次没有对齐完(配额不足、有记录被云端暂时拒收等)时不要每轮同步都全量重跑:
    // 自动对账至少间隔 10 分钟。手动强制对齐与失败记录恢复(force)不受限。
    const lastAttempt = this.readMetadata('cloud.last_reconcile_attempt_at');
    // 只看上次尝试的时间:被取消的对账不写状态,不能因此每轮同步都重跑。
    if (!force && lastAttempt
      && Date.now() - new Date(lastAttempt).getTime() < RECONCILE_RETRY_MIN_INTERVAL_MS) {
      return { complete: false, changed: false };
    }

    const isInitial = isInitialSyncState(this.db); // 只有"两个都从未跑过"才算首次

    log.info(`triggering reconcile (isInitial=${isInitial}, nodes_stale=${nodesStale}, links_stale=${linksStale})`);
    // 走全局互斥:与手动 force-reconcile 共享同一把锁,避免两个 reconciler 并发
    // 交错写同一组 metadata / 同一进度 channel;abort 也能命中本自动实例。
    const { runExclusive } = await import('./reconcile-lock.js');
    const { Reconciler } = await import('./reconciler.js');
    if (this.stopped) return { complete: false, changed: false };
    try {
      this.db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('cloud.last_reconcile_attempt_at', new Date().toISOString());
    } catch { /* 记不下尝试时间只影响重试间隔 */ }
    const outcome = await runExclusive(async (register) => {
      const reconciler = new Reconciler(this.db);
      register(reconciler);
      return reconciler.runAll(isInitial);
    });
    if (!outcome.ok) {
      log.info('auto reconcile skipped: another reconcile already running');
      return { complete: false, changed: false };
    }
    for (const r of outcome.value) {
      log.info(`reconcile ${r.table}: uploaded=${r.uploaded} downloaded=${r.downloaded} conflicts=${r.conflicts} errors=${r.errors.length}`);
    }
    return {
      complete: !this.stopped && outcome.value.length === 2 && outcome.value.every(r => r.errors.length === 0 && r.skipped === 0),
      changed: outcome.value.some(r => r.uploaded > 0 || r.downloaded > 0),
    };
  }

  private readMetadata(key: string): string | null {
    try {
      const row = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  private vectorSync: DesktopVectorSync | null = null;

  stop(): void {
    this.stopped = true;
    this.catchupPending = false;
    if (this.roleRefreshTimer) {
      clearInterval(this.roleRefreshTimer);
      this.roleRefreshTimer = null;
    }
    if (this.deviceLimitRetryTimer) { clearInterval(this.deviceLimitRetryTimer); this.deviceLimitRetryTimer = null; }
    this.vectorSync?.dispose();
    this.vectorSync = null;
    cancelActiveUplink(this.db);
    abortActiveReconcile();
    this.stopPolling();
    if (this.slowRetryTimer) {
      clearInterval(this.slowRetryTimer);
      this.slowRetryTimer = null;
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.firstSyncRetryTimer) {
      clearTimeout(this.firstSyncRetryTimer);
      this.firstSyncRetryTimer = null;
    }
    this.clearResumeTimer();
    if (this.unsubscribeActivity) {
      this.unsubscribeActivity();
      this.unsubscribeActivity = null;
    }
    this.disconnectWebSocket();
    log.info('sync client stopped');
  }

  // ── WebSocket ────────────────────────────────────────

  /**
   * v0.2.38 新协议:不再把 token 写进 URL,而是连上后发 {type:'auth', token} 消息。
   * URL 进反向代理 / Cloudflare 的 access log,token 在 URL 里会被落盘。
   * 新协议下 URL 永远干净。服务端双协议并存(仍接受 ?token=),等 v0.2.39 关闭。
   *
   * 状态机:
   *   connecting → open → (send auth) → (recv auth_ok) → ready
   *                              → (recv auth_fail)      → close
   *                              → auth ack timeout      → close
   */
  private wsAuthTimer: ReturnType<typeof setTimeout> | null = null;
  private wsAuthed = false;

  private requestCatchup(): void {
    if (this.stopped || this.slowRetryTimer) return;
    if (this.syncInFlight) {
      this.catchupPending = true;
      return;
    }
    this.syncOnce().catch(e => log.error('sync catch-up failed:', (e as Error).message));
  }

  private clearWatch(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    if (this.watch) this.vectorSync?.setAvailabilityWatch(false);
    this.watch = null;
    this.roleCheck = 'ready';
  }

  private armWatchTimeout(watch: SyncWatch): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      if (this.watch !== watch) return;
      this.disconnectWebSocket('sync watch timeout');
      this.scheduleReconnect();
      if (this.intervalId && this.shouldPoll()) this.requestCatchup();
    }, WATCH_TIMEOUT_MS);
    this.watchTimer.unref?.();
  }

  private updateVectorWatch(watch: SyncWatch): void {
    if (this.watch === watch) this.vectorSync?.setAvailabilityWatch(this.roleCheck === 'ready' && watch.canSkip());
  }

  private refreshWatchRole(watch: SyncWatch): void {
    // The startup registration predates the subscription. GET the current
    // role without claiming a vacancy or refreshing last_seen by accident.
    const attempt = ++this.roleAttempt;
    this.roleCheck = 'pending';
    this.updateVectorWatch(watch);
    const cancelled = () => this.stopped || this.watch !== watch || attempt !== this.roleAttempt || !watch.current();
    void import('./primary-device.js').then(async role => {
      if (cancelled()) return;
      const result = await role.fetchDeviceList(this.db, { automatic: true, cancelled });
      if (cancelled()) return;
      this.roleCheck = result.cloudNotUpgraded || result.registration === 'unavailable' ? 'retry' : 'ready';
      this.updateVectorWatch(watch);
    }).catch(() => { if (!cancelled()) this.roleCheck = 'retry'; });
  }

  private checkWatchPlan(watch: SyncWatch): void {
    const attempt = ++this.planAttempt;
    this.planRetryAt = Infinity;
    this.planReviewAt = Infinity;
    void refreshPlanNow('verify').catch(() => null).then(plan => {
      if (this.watch !== watch || attempt !== this.planAttempt || this.stopped) return;
      // A missed read does not consume the only notification of a new plan.
      if (plan) this.planReviewAt = watch.nextReview();
      else this.planRetryAt = Date.now() + POLL_INTERVAL_MS;
    });
  }

  private receivePulse(frame: Record<string, unknown>): void {
    const watch = this.watch;
    if (!watch) return;
    const changes = watch.pulse(frame);
    if (!changes) {
      this.clearWatch();
      this.requestCatchup();
      return;
    }
    this.armWatchTimeout(watch);
    if (changes.vectors) this.vectorSync?.notifyAvailable();
    if (changes.plan || Date.now() >= this.planRetryAt) this.checkWatchPlan(watch);
    if (changes.data) {
      this.refreshWatchRole(watch);
      this.requestCatchup();
    }
  }

  private async connectWebSocket(): Promise<void> {
    // 互斥:并发调用(start / slowRetry / 手动 trigger)可能同时进入,会让 this.ws
    // 被覆盖,旧 socket 既不 close 也不解绑 listener,泄漏 + 占用 per-token 连接配额
    // (MAX_CONNECTIONS_PER_TOKEN=3),导致用户在快速重试场景下被服务端拒绝(4002)。
    // wsConnecting 守卫确保只有一条线能跨过下面 `await refreshTokenIfNeeded()` 的挂起点
    // 进入 new WebSocket;第二个并发进入直接早退,不会覆盖 this.ws。
    if (this.stopped || this.slowRetryTimer) return;
    if (this.wsConnecting) {
      log.debug('ws connect already in flight, skipping concurrent entry');
      return;
    }
    this.wsConnecting = true;
    try {
      this.disconnectWebSocket('reconnect');
      const token = await refreshTokenIfNeeded();
      if (this.stopped || this.slowRetryTimer) return;
      if (!token) {
        log.info('no token available, skipping ws connect');
        return;
      }

      // 将 HTTP base URL 转为 WebSocket URL。注意 URL 不再带 token。
      const baseUrl = getCloudBaseUrl();
      const wsUrl = baseUrl
        .replace(/^https:\/\//, 'wss://')
        .replace(/^http:\/\//, 'ws://');
      const url = `${wsUrl}/ws/sync`;

      this.wsAuthed = false;

      try {
        // 捕获本次创建的 socket 实例引用。所有 handler 开头都比对
        // `if (this.ws !== socket) return`:慢网络下旧 socket 的迟到事件
        // (open/message/close)不再误操作刚建好的新 socket(误清引用、误杀连接、
        // 误触发重连),消除"timer/listener 不校验事件源"的整类竞态。
        const socket = new WebSocket(url);
        this.ws = socket;

        socket.on('open', () => {
          if (this.ws !== socket) return; // 旧 socket 的迟到 open,忽略
          log.info('ws opened, sending auth handshake');
          // 服务端要求 3 秒内收到首帧。收到后还要等待数据库完成撤销校验。
          try {
            let installationId: string | undefined;
            try { installationId = getInstallationId(this.db); } catch { /* 在线状态可缺省 */ }
            socket.send(JSON.stringify({ type: 'auth', token, installation_id: installationId, sync_watch: SYNC_WATCH_VERSION }));
          } catch (e) {
            log.warn(`ws send auth failed: ${(e as Error).message}`);
          }
          // 只给已发出的认证请求留出一次冷启动时间，期间常规 HTTP 同步照常执行。
          this.wsAuthTimer = setTimeout(() => {
            if (this.ws === socket && !this.wsAuthed) {
              log.warn('ws auth ack timeout, closing');
              socket.close(4003, 'Auth ack timeout');
            }
          }, SYNC_FETCH_TIMEOUT_MS);
        });

        socket.on('message', (data) => {
          if (this.ws !== socket) return; // 旧 socket 的迟到 message,忽略
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'auth_ok' || msg.type === 'connected') {
              // auth_ok = 新协议服务端; connected = 老协议服务端(legacy ?token=)。
              // 按当前我们不再传 query token,正常情况下应该看到 auth_ok。
              // 保留 connected 以防 roll-forward 时某些节点用旧服务端代码。
              if (this.wsAuthed) return;
              this.wsAuthed = true;
              if (this.wsAuthTimer) {
                clearTimeout(this.wsAuthTimer);
                this.wsAuthTimer = null;
              }
              log.info(`ws authed (server msg=${msg.type})`);
              const reconnect = this.wsEverAuthed || this.wsReconnectAttempts > 0;
              this.wsReconnectAttempts = 0;
              this.wsEverAuthed = true;
              this.watch = msg.type === 'auth_ok' ? SyncWatch.accept(msg, baseUrl, token) : null;
              if (this.watch) {
                this.armWatchTimeout(this.watch);
                this.refreshWatchRole(this.watch);
                this.vectorSync?.notifyAvailable();
                this.checkWatchPlan(this.watch);
              } else {
                void import('./primary-device.js')
                  .then(role => this.ws === socket ? role.syncRoleWithServer(this.db, { force: reconnect, cancelled: this.isStopped }) : undefined)
                  .catch(() => undefined);
              }
              // Never rely on a snapshot taken before subscription.
              if (reconnect || this.watch) this.requestCatchup();
            } else if (msg.type === 'sync_watch') {
              if (this.wsAuthed) this.receivePulse(msg);
            } else if (msg.type === 'auth_fail') {
              this.clearWatch();
              log.warn(`ws auth_fail: reason=${msg.reason}`);
              // rate_limited(同 token 连接超限 MAX_CONNECTIONS_PER_TOKEN)不是凭据问题,
              // 用 1013(try again later)区分,close handler 走退避而不清零 attempts,
              // 避免"刷新成功 → attempts=0 → 1s 后重连 → 又被拒"的每秒互打循环。
              const closeCode = msg.reason === 'expired' ? 4401 : msg.reason === 'rate_limited' ? 1013 : 1008;
              socket.close(closeCode, 'auth_fail');
            } else if (msg.type === 'primary_device_changed') {
              if (!this.wsAuthed || typeof msg.primary_device_revision !== 'number') return;
              this.receiveRevision(msg.watch_revision);
              const state = {
                primaryDeviceId: typeof msg.primary_device_id === 'string' ? msg.primary_device_id : null,
                revision: msg.primary_device_revision as number,
              };
              void import('./primary-device.js')
                .then(role => { if (this.ws === socket) role.applyPrimaryState(this.db, state, this.isStopped); })
                .catch(e => log.warn('primary device update failed:', (e as Error).message));
            } else if (msg.type === 'changes_available') {
              if (!this.wsAuthed) {
                // 协议违规:未认证就收到通知 → 不信任
                log.warn('ws: received changes_available before auth, ignoring');
                return;
              }
              log.info(`ws: changes_available since_version=${msg.since_version}`);
              this.receiveRevision(msg.watch_revision);
              this.requestCatchup();
            }
          } catch (e) {
            if (this.watch) {
              this.clearWatch();
              this.requestCatchup();
            }
            log.warn('ws: failed to parse message', (e as Error).message);
          }
        });

        socket.on('close', async (code, reason) => {
          if (this.ws !== socket) return; // 旧 socket 的迟到 close,不动新连接
          log.info(`ws closed: code=${code} reason=${reason.toString()} authed=${this.wsAuthed}`);
          if (this.wsAuthTimer) {
            clearTimeout(this.wsAuthTimer);
            this.wsAuthTimer = null;
          }
          this.ws = null;
          this.wsAuthed = false;
          this.clearWatch();
          if (this.stopped) return;
          // 修复(2026-05-20 Audit F-6):任何 auth-related close 都尝试 refresh 一次。
          // - code 4401(服务端自定义)= token 过期,显式刷新后立即重连。
          // - code 1008 + auth_fail(reason !== 'expired') = 服务端 key rotation 或
          //   签名校验失败,刷新拿新签名 token 一次。如果刷新也失败,fall through
          //   到普通 scheduleReconnect 的指数退避(不会立刻死亡)。
          //   原实现只挡 4401,服务端 key rotation 期间所有 ws 客户端会进入
          //   无限退避空转直到 app 重启。
          // - code 1013(rate_limited)**不**清零 attempts:服务端会持续拒绝,
          //   必须走指数退避(直到旧连接自然释放配额),否则每秒互打。
          if (code === 4401 || code === 1008) {
            // 必须真的向云端刷新一次。refreshTokenIfNeeded 在本机认为令牌未到期时直接
            // 返回缓存令牌:令牌被云端撤销的情况下,那会被当成“刷新成功”并清零退避,
            // 形成约每秒一次、没有尽头的重连。
            const result = await reportUnauthorizedAndWait();
            if (this.stopped || this.ws) return; // 凭据已失效(同步客户端已销毁)或已有新连接
            if (result === 'signed_out') return;
            if (result === 'refreshed') this.wsReconnectAttempts = 0; // 换到了新令牌 → 立即重连
          }
          this.scheduleReconnect();
        });

        socket.on('error', (err) => {
          if (this.ws !== socket) return;
          this.clearWatch();
          log.warn(`ws error: ${err.message}`);
          // error 事件后会触发 close，由 close 处理重连
        });
      } catch (e) {
        log.warn(`ws connect failed: ${(e as Error).message}`);
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      }
    } finally {
      // 同步部分跑完(socket 已建立 + listener 绑好,或早退/抛错),释放守卫。
      // socket 后续生命周期由异步 event handler 驱动,不需要继续占着 wsConnecting。
      this.wsConnecting = false;
    }
  }

  private receiveRevision(revision: unknown): void {
    if (!this.watch) return;
    const result = this.watch.change(revision);
    if (!result) this.clearWatch();
    else if (result === 'gap') this.refreshWatchRole(this.watch);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.slowRetryTimer || this.wsReconnectTimer) return;

    const delay = Math.min(
      WS_RECONNECT_BASE_MS * Math.pow(2, this.wsReconnectAttempts),
      WS_RECONNECT_MAX_MS,
    );
    this.wsReconnectAttempts++;
    log.info(`ws reconnect in ${delay}ms (attempt ${this.wsReconnectAttempts})`);

    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      // 裸调 connectWebSocket() 会丢 Promise:connectWebSocket 内 `await
      // refreshTokenIfNeeded()`(L342)在内层 try/catch 之前,瞬态失败(笔记本唤醒后
      // Wi-Fi 未恢复且 token 已过期)会穿透 reject → 主进程 unhandledRejection,且重连
      // 链彻底死亡(只剩 30s 轮询,idle 时连轮询也停)。.catch 续上退避链,与 start()
      // 路径(L139)一致。
      this.connectWebSocket().catch(e => {
        log.warn(`ws reconnect attempt failed: ${(e as Error).message}`);
        if (!this.stopped) this.scheduleReconnect();
      });
    }, delay);
  }

  private disconnectWebSocket(reason?: string): void {
    this.clearWatch();
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsAuthTimer) {
      clearTimeout(this.wsAuthTimer);
      this.wsAuthTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      // 主动断开不能触发重连。ws 在握手期间 close 会在下个 tick 发送 error，
      // 解绑业务回调后仍需接住这个事件，否则 EventEmitter 会抛到主进程。
      old.removeAllListeners();
      old.on('error', (error) => log.debug(`detached ws: ${error.message}`));
      if (reason) old.close(1000, reason);
      else old.close();
    }
    this.wsAuthed = false;
  }

  /**
   * Sync 入口。in-flight 时直接复用同一个 Promise(不排队、不新发):
   * 三条触发线(30s 轮询 / WS changes_available / activity-state resume)在 idle 几小时
   * 后回前台会同时触发,并发 pushOutbox + pullChanges 在主线程上串行 SQL 排队会让
   * 主线程卡几十秒(2026-05-21 排查)。复用 in-flight 让"瞬间多触发"塌成一次。
   *
   * 实现注意:**这里必须是非 async 函数**。async 包装会让 `return this.syncInFlight`
   * 返回一个新的 Promise(包了原 Promise 一层),caller 拿到的引用不同;mutex 语义上
   * 还是正确的(都 await 同一个底层),但引用比较失败,而且每个 caller 都多一个 microtask
   * tick。直接 return 原 Promise 引用更省、更可断言。
   */
  syncOnce(requestAnchor = false): Promise<void> {
    if (this.syncInFlight) return this.syncInFlight;
    // F16 (audit-7) 防御式写法:先拿到 chained promise → 立刻赋给 syncInFlight,
    // 再 return。原写法 `const p = ...finally(); this.syncInFlight = p` 看似等价
    // (顺序在同步段内),但读起来"finally 闭包能不能拿到刚赋好的 syncInFlight"
    // 取决于读者脑补 microtask 顺序。这里改成"先创建 chained promise,赋给 field,
    // 同一个 chained promise 返回",finally 闭包通过引用 promise 自己比对 (而不是
    // 闭包外的 p) 让代码读起来意图更明确。
    const promise: Promise<void> = this._doSyncOnce(requestAnchor).finally(() => {
      if (this.syncInFlight !== promise) return;
      this.syncInFlight = null;
      if (this.catchupPending) {
        this.catchupPending = false;
        this.requestCatchup();
      }
    });
    this.syncInFlight = promise;
    return promise;
  }

  private async _doSyncOnce(requestAnchor: boolean): Promise<void> {
    // 退出时仍可能有网络请求未完成。每个异步阶段结束后先检查 stopped，
    // 防止访问已经关闭的数据库或给新账号发送上一会话的通知。
    if (this.stopped) return;
    const round: SyncRound = { watch: this.watch, revision: this.watch?.revision ?? 0, requestAnchor };
    round.watch?.invalidate();
    let token: string | null;
    try {
      token = await refreshTokenIfNeeded();
    } catch (error) {
      if (this.stopped) return;
      // 仍向调用方抛出以触发启动重试，避免 IPC 把首次刷新失败看成 idle。
      this.status = 'error';
      this.syncNotReady = false;
      this.lastErrorMessage = error instanceof Error ? error.message : String(error);
      this.emitDataChanged(false);
      throw error;
    }
    if (this.stopped) return;
    if (!token) { this.status = 'offline'; return; }
    if (this.watch && !this.watch.current()) {
      this.disconnectWebSocket('session changed');
      this.scheduleReconnect();
    }

    this.status = 'syncing';
    this.appliedChanges = false;
    try {
      // M9:outbox 上行死链已断 —— enqueueOutbox 自 M0 删 mcp-router 后无任何调用,
      // local_outbox 永空、pushOutbox 永远空跑。实时上行走 M6 uplink(脏集)。
      // outbox.ts/pushOutbox/server /outbox 物理删除 + UI 切 cloud_dirty 见 backlog。
      // M6:pull 前先把本地脏集实时上行,确保 pull 拿到的是上行后状态(也兜底 uplinkTimer)。
      const uplinked = await pumpUplink(this.db, this.isStopped);
      if (this.stopped) return;
      this.appliedChanges = uplinked > 0;
      round.requestAnchor &&= !this.appliedChanges && !this.catchupPending;
      await this.pullChanges(token, round);
      if (this.stopped) return;
      // 一次合法下拉已证明账号可用。超过单轮上限时也要恢复正常轮询，
      // 避免等到一小时后的下次探测才能继续拉取。
      this.syncNotReady = false;
      this.cloudNotAvailable = false;
      this.lastErrorMessage = null;
      if (this.slowRetryTimer) {
        clearInterval(this.slowRetryTimer);
        this.slowRetryTimer = null;
        this.startLiveSync();
      }
      if (!this.pullDrained) { this.reportSyncChanges(); return; }
      await this.retryDeadLetters(token);
      if (this.stopped) return;
      const pendingBefore = this.db.prepare('SELECT count(*) AS n FROM cloud_sync_dead_letters').get() as { n: number };
      // Recovery is allowed before the completion gate, including missing parents.
      const reconciliation = await this.maybeTriggerReconcile(pendingBefore.n > 0);
      if (this.stopped) return;
      this.appliedChanges ||= reconciliation.changed;
      if (pendingBefore.n > 0) await this.retryDeadLetters(token);
      if (this.stopped) return;
      const pending = this.db.prepare('SELECT count(*) AS n FROM cloud_sync_dead_letters').get() as { n: number };
      // Reuse only a proven empty snapshot. Recovery, reconciliation and
      // concurrent changes still require an independent, newer target.
      const target = round.anchor && !this.catchupPending && !this.appliedChanges
        && pendingBefore.n === 0 && pending.n === 0 && reconciliation.complete
        && !this.vectorRescanPending && !hasPendingUplink(this.db)
        ? this.applyGenerationAnchor(round.anchor)
        : await this.refreshGenerationAnchor(token, round);
      if (this.stopped) return;
      if (!reconciliation.complete || pending.n > 0 || this.cacheManager.getLastSyncedVersion() < target.version) {
        this.status = pending.n > 0 ? 'error' : 'syncing';
        this.lastErrorMessage = pending.n > 0 ? `${pending.n} sync rows await recovery` : null;
        this.reportSyncChanges();
        return;
      }
      this.status = 'idle';
      // Audit-3 F8 修复:不再直接修改 getCloudAuth() 返回的对象(现在是 clone,改了也不持久化)。
      // 走 updateCloudAuth → 内部走 saveAuthToDisk,保证内存与 keychain 一致。
      updateCloudAuth({ lastSyncedAt: new Date().toISOString() });

      this.reportSyncChanges();

      // 未完成的轮次也可能已经提交数据，完成基础同步后再统一重扫向量。
      this.vectorSync ??= new DesktopVectorSync(this.db);
      this.vectorSync.kick(this.vectorRescanPending);
      this.vectorRescanPending = false;
      if (round.watch && this.watch === round.watch && !this.catchupPending && this.settled()) {
        round.watch.confirm(round.revision);
        this.updateVectorWatch(round.watch);
      }
    } catch (e) {
      if (this.stopped) return;
      const msg = e instanceof Error ? e.message : String(e);
      this.lastErrorMessage = msg;
      // Audit-3 F13 修复:catch 入口先清 syncNotReady。之前只在 404 分支 set true,
      // 不在其他分支 set false → 一旦命中 404,后续即便服务端恢复 + 网络抖了一下进了
      // else 分支,syncNotReady 仍为 true,UI 永远显示"服务未就绪"直到 app 重启或下次成功。
      this.syncNotReady = false;
      if (msg === 'cloud_not_available') {
        this.cloudNotAvailable = true;
        this.status = 'offline';
        // 非白名单用户:暂停高频轮询,但保留周期性探测 — 否则用户被加入白名单
        // 后不重启 app 永不重连。改成每小时试一次(而不是 stop() 永久死亡)。
        this.startSlowRetry();
      } else if (msg.includes('404')) {
        this.syncNotReady = true;
        this.status = 'error';
      } else {
        this.status = 'error';
      }
      log.error('sync failed:', msg);
      this.reportSyncChanges();
    }
  }

  /** 延时和手动对账独立于当前轮次。先通知界面，待本客户端确认基础同步完成后再重扫向量。 */
  notifyReconcileChanges(): void {
    if (!this.stopped) this.reportSyncChanges(true);
  }

  // 一轮中较早的短事务可能已经提交，即使下一页或版本查询随后失败。
  // 空轮询只刷新云端状态，避免触发图谱全量重拉。
  private reportSyncChanges(changed = this.appliedChanges): void {
    this.vectorRescanPending ||= changed;
    this.emitDataChanged(changed);
  }

  /**
   * cloud_not_available 时进入慢重试模式:每 1 小时试一次 syncOnce。
   * 一旦成功就恢复正常轮询。
   */
  private startSlowRetry(): void {
    // 停当前的高频轮询,但不彻底 stop(保留 slow retry timer)
    this.stopPolling();
    // 必须走 disconnectWebSocket 而不是裸 ws.close() — close 会触发
    // on('close') → scheduleReconnect() 设 wsReconnectTimer,导致"慢重试"
    // 和"ws 重连"两条线并行跑 cloudNotAvailable 路径下 ws 会每几秒
    // 试一次被服务端持续拒绝,刷日志 + 占资源。
    this.disconnectWebSocket();
    if (this.slowRetryTimer) return; // 已经在慢重试
    const ONE_HOUR = 60 * 60 * 1000;
    this.slowRetryTimer = setInterval(() => {
      if (this.stopped) return;
      log.info('cloud_not_available slow-retry: probing...');
      this.syncOnce().catch((e) => log.warn(`slow-retry probe failed: ${(e as Error).message}`));
    }, ONE_HOUR);
  }

  /** 同一页分批提交。普通下拉把失败交给持久化重试队列，恢复时遇到失败则留到下轮。 */
  private async applyPage(changes: SyncChange[], token: string, recovery = false): Promise<boolean> {
    const pending = recovery ? this.db.prepare(
      'SELECT sync_version FROM cloud_sync_dead_letters WHERE resource_table=? AND resource_id=?',
    ).pluck() : null;
    for (let offset = 0; offset < changes.length; offset += 25) {
      if (this.stopped) return false;
      let items = changes.slice(offset, offset + 25);
      if (pending) {
        // 批量请求期间对账可能已完成，或失败记录已更新。不要再写陈旧响应。
        items = items.filter(change => {
          const version = pending.get(change.table, change.data.id);
          return typeof version === 'number' && change.sync_version >= version;
        });
        if (!items.length) continue;
      }
      const applied = await this.cacheManager.applyChanges(items, token, false);
      this.appliedChanges ||= applied > 0;
      if (recovery && applied < items.length) return false;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return !this.stopped;
  }

  private verifySyncSource(response: Response, round?: SyncRound): void {
    if (!round?.watch || this.watch !== round.watch) return;
    if (response.headers?.get(SYNC_SOURCE_HEADER) !== round.watch.source) this.clearWatch();
  }

  async pullChanges(token: string, round?: SyncRound): Promise<number> {
    this.pullDrained = false;
    // 修复 (2026-05-19): 必须 loop 直到 has_more=false。
    // 原实现单次 fetch limit=100 后直接 return 丢弃 has_more,服务端一次截 100 条剩余
    // 永远拉不回 — cacheManager 推进 cursor 后，下次只从最大版本号开始拉,中间
    // skipped 的 sync_version 永久丢失。代谢/dedup/link-discover 一晚上几百条很常见。
    //
    // 安全上限 MAX_PAGES 防止云端 bug 导致 has_more 永真死循环。
    // Keep 25-row local transactions, but fetch larger network pages. The page
    // cursor commits only after all chunks, so stopping between equal-version
    // changes replays the page rather than skipping its remaining rows.
    const base = getCloudBaseUrl();
    const PULL_LIMIT = 200;
    const MAX_PAGES = 200;
    const MAX_CHANGES = 5000;
    let totalPulled = 0;
    let pages = 0;
    while (pages < MAX_PAGES && totalPulled < MAX_CHANGES) {
      if (this.stopped) break; // stop 后立即断开多页拉取,避免写已关闭 db
      pages++;
      const sinceVersion = this.cacheManager.getLastSyncedVersion();
      const limit = Math.min(PULL_LIMIT, MAX_CHANGES - totalPulled);
      // AbortSignal.timeout:undici 默认 ~300s,黑洞网络下单页 fetch 会挂死整条
      // syncInFlight(trigger-sync / set-sync-enabled IPC 一起卡)。15s 超时后归
      // transient,下一轮轮询重试。
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      const requestAnchor = round?.requestAnchor && pages === 1;
      if (requestAnchor) headers[SYNC_ANCHOR_HEADER] = '1';
      const res = await fetch(`${base}/api/v1/sync/pull?since_version=${sinceVersion}&limit=${limit}`, {
        headers,
        signal: AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS),
      });
      if (this.stopped) break;
      if (!res.ok) {
        if (res.status === 403) {
          const body = await res.json().catch(() => ({}));
          if (this.stopped) break;
          if (body?.error === 'cloud_not_available') {
            throw new Error('cloud_not_available');
          }
        }
        noteUnauthorized(res.status);
        throw new Error(`Pull failed: ${res.status}`);
      }
      this.verifySyncSource(res, round);
      const data = await res.json();
      if (this.stopped) break;
      if (!Array.isArray(data?.changes) || data.changes.length > limit || typeof data.has_more !== 'boolean'
        || (data.has_more && !data.changes.length)) {
        throw new Error('Invalid sync pull page');
      }
      const anchor = data.anchor;
      if (round && requestAnchor && data.changes.length === 0
        && completeAnchor(anchor) && anchor.version <= sinceVersion) {
        round.anchor = anchor;
      }
      const changes: SyncChange[] = data.changes.map((change: Omit<SyncChange, 'sync_version'> & { sync_version: unknown }) => {
        const version = parseCloudSyncVersion(change.sync_version);
        if (version === null || version <= sinceVersion
          || (change.data?.sync_version !== undefined && parseCloudSyncVersion(change.data.sync_version) !== version)) {
          throw new Error('Invalid sync row version');
        }
        return { ...change, sync_version: version };
      }).sort((a: SyncChange, b: SyncChange) => a.sync_version - b.sync_version);
      if (changes.length > 0) {
        if (!(await this.applyPage(changes, token)) || this.stopped) return totalPulled;
        this.cacheManager.setLastSyncedVersion(changes[changes.length - 1].sync_version);
        totalPulled += changes.length;
      }
      if (!data.has_more) { this.pullDrained = true; break; }
    }
    if (totalPulled > 0) log.info(`pulled ${totalPulled} changes across ${pages} page(s)`);
    return totalPulled;
  }

  private async refreshGenerationAnchor(token: string, round: SyncRound): Promise<{ version: number }> {
    const response = await fetch(`${getCloudBaseUrl()}/api/v1/sync/version`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS),
    });
    if (this.stopped) return { version: 0 };
    if (!response.ok) {
      noteUnauthorized(response.status);
      throw new Error(`Sync version failed: ${response.status}`);
    }
    this.verifySyncSource(response, round);
    const data = await response.json();
    if (this.stopped) return { version: 0 };
    if (round.watch && this.watch === round.watch && !completeAnchor(data)) this.clearWatch();
    return this.applyGenerationAnchor(data);
  }

  private applyGenerationAnchor(data: Record<string, number>): { version: number } {
    if (!Number.isSafeInteger(data?.version) || data.version < 0) throw new Error('Invalid sync version');

    // A no-op poll must not write WAL frames or invalidate the desktop's read caches.
    this.db.transaction(() => {
      const current = new Map(this.db.prepare(`
        SELECT key, value FROM metadata
        WHERE key IN ('cloud.decay_generation', 'cloud.decay_base', 'cloud.decay_damping')
      `).raw().all() as Array<[string, string]>);
      const save = (key: string, value: number) => {
        if (current.get(key) !== String(value)) {
          this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run(key, String(value));
        }
      };
      const generation = parseCloudSyncVersion(data.decay_generation);
      if (generation !== null) {
        const previous = parseCloudSyncVersion(current.get('cloud.decay_generation')) ?? 0;
        save('cloud.decay_generation', Math.max(previous, generation));
      }
      for (const name of ['decay_base', 'decay_damping']) {
        if (Number.isFinite(data[name])) save(`cloud.${name}`, data[name]);
      }
    })();
    return { version: data.version };
  }

  private async retryDeadLetters(token: string): Promise<void> {
    const rows = this.db.prepare("SELECT resource_table,resource_id FROM cloud_sync_dead_letters ORDER BY CASE resource_table WHEN 'nodes' THEN 0 ELSE 1 END,resource_id LIMIT 2000").all() as Array<{resource_table:string;resource_id:string}>;
    for (const table of ['nodes','links']) {
      const ids = rows.filter(row => row.resource_table === table).map(row => row.resource_id);
      for (let offset = 0; offset < ids.length; offset += 200) {
        if (this.stopped) return;
        const url = new URL(`${getCloudBaseUrl()}/api/v1/sync/bulk-fetch`);
        const batch = ids.slice(offset, offset + 200);
        url.searchParams.set('table', table);
        url.searchParams.set('ids', batch.join(','));
        const response = await fetch(url,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS)});
        if (this.stopped) return;
        if (!response.ok) { noteUnauthorized(response.status); throw new Error(`Dead-letter fetch failed: ${response.status}`); }
        const data = await response.json();
        if (this.stopped) return;
        const changes = parseFetchedRows(data?.items, batch).map(row => {
          const version = parseCloudSyncVersion(row.sync_version);
          if (version === null) throw new Error('Invalid sync row version');
          return { table, action: 'upsert', data: row, sync_version: version };
        });
        if (!(await this.applyPage(changes, token, true))) return;
      }
    }
  }

  async pushOutbox(token: string): Promise<number> {
    if (this.stopped) return 0;
    const items = getOutboxItems(this.db, 50);
    if (items.length === 0) return 0;

    // Per-item JSON.parse 防御。原版用 `items.map(i => ({..., payload: JSON.parse(i.payload) }))`,
    // 一条坏 payload 抛 SyntaxError 直接中断整批 fetch → 整个 outbox 永久卡死(HIGH bug)。
    // 修复:坏的立即搬到 dead-letter(corrupted payload 是确定性失败,retry 5 次也修不好),
    // 好的继续走。如果全部都是坏的 → 直接返回,不发空请求。
    const validItems: Array<{ operation: string; payload: unknown; id: string }> = [];
    const corruptedIds: string[] = [];
    for (const item of items) {
      try {
        validItems.push({ operation: item.operation, payload: JSON.parse(item.payload), id: item.id });
      } catch (err) {
        log.warn(`outbox item ${item.id} payload corrupted: ${(err as Error).message}`);
        corruptedIds.push(item.id);
      }
    }
    if (corruptedIds.length > 0) {
      for (const id of corruptedIds) {
        deadLetterOutboxItem(this.db, id, 'corrupted_payload');
      }
      log.error(`outbox: dead-lettered ${corruptedIds.length} item(s) with corrupted JSON payload`);
    }
    if (validItems.length === 0) {
      // 全部坏掉:这一轮没东西可推,直接返回。下一轮 push 队列里就只剩好的(或空)。
      return 0;
    }

    const base = getCloudBaseUrl();
    const res = await fetch(`${base}/api/v1/sync/outbox`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: validItems.map(i => ({ operation: i.operation, payload: i.payload })) }),
      signal: AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      // 与 pullChanges 对齐:解析 403 结构化错误,不再对所有非 2xx 一律泛化 throw。
      // 原实现把 quota_exceeded / cloud_not_available 当普通失败 throw,导致 push 先于
      // pull,push 一抛错 pull 永远跑不到——超配额用户连其他设备的下行变更都拉不下来。
      if (res.status === 403) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        if (body.error === 'cloud_not_available') {
          throw new Error('cloud_not_available'); // 走 slow-retry,与 pull 一致
        }
        if (body.error === 'quota_exceeded') {
          // 配额耗尽不是故障:保留 outbox(不删、不计 retry),**不抛错**,让本轮
          // 继续走 pullChanges 拉下行变更。用户升级 Pro 后下次 push 自动重试。
          log.warn(`outbox push rejected: quota_exceeded (${validItems.length} item(s) retained)`);
          return 0;
        }
      }
      throw new Error(`Outbox push failed: ${res.status}`);
    }

    // 解析服务端 per-item 结果。旧版服务端只返 { processed },新版还返 results。
    // 旧版只有 processed 与本批条数完全一致才算成功。先校验每项，避免部分删队后才发现回执损坏。
    //
    // v0.2.25 新增 'quota_exhausted':item 保留在 outbox 但**不增加 retry_count**。
    // 避免配额耗尽的合法记忆在 5 次推送后被 dead-letter。用户升级 Pro 后
    // 这些 items 仍可被重新推上去。
    type ItemResult = { index: number; status: 'ok' | 'skipped' | 'failed' | 'quota_exhausted'; error?: string };
    const data = await res.json().catch(() => null) as { processed: number; results?: ItemResult[] } | null;

    if (this.stopped) return 0;
    if (!data || !Number.isSafeInteger(data.processed) || data.processed < 0) {
      throw new Error('Invalid outbox acknowledgement');
    }
    if (data.results === undefined) {
      if (data.processed !== validItems.length) throw new Error('Incomplete outbox acknowledgement');
    } else {
      const seen = new Set<number>();
      if (!Array.isArray(data.results) || data.results.length !== validItems.length
        || data.results.some(r => {
          if (!r || !Number.isSafeInteger(r.index) || r.index < 0 || r.index >= validItems.length || seen.has(r.index)
            || !['ok', 'skipped', 'failed', 'quota_exhausted'].includes(r.status)
            || (r.error !== undefined && typeof r.error !== 'string')) return true;
          seen.add(r.index);
          return false;
        }) || data.results.filter(r => r.status === 'ok').length !== data.processed) {
        throw new Error('Invalid per-item outbox acknowledgement');
      }
    }

    let removed = 0;
    let failed = 0;
    let deadLettered = 0;
    let quotaExhausted = 0;

    if (Array.isArray(data.results)) {
      for (const r of data.results) {
        // 服务端 r.index 是相对 **发出去的 batch**(即 validItems),不是原始 items。
        // 修复 corrupted-JSON 之后两者长度可能不同。
        const item = validItems[r.index];
        if (!item) continue;
        if (r.status === 'ok' || r.status === 'skipped') {
          removeOutboxItem(this.db, item.id);
          removed++;
        } else if (r.status === 'quota_exhausted') {
          // 保留,不算失败,不累计 retry。用户升额度后下次 push 自动重试。
          quotaExhausted++;
        } else {
          const { deadLettered: dl } = markOutboxFailed(this.db, item.id, r.error ?? 'server failed');
          if (dl) deadLettered++;
          else failed++;
        }
      }
    } else {
      // 老服务端已确认本批全部成功。
      for (const item of validItems) {
        removeOutboxItem(this.db, item.id);
        removed++;
      }
    }

    log.info(`pushed ${validItems.length} outbox items: removed=${removed} failed=${failed} deadLettered=${deadLettered + corruptedIds.length} quotaExhausted=${quotaExhausted}`);
    return removed;
  }

  /**
   * 广播 data-changed。dataChanged=true 时附 'nodes'/'links' scope 触发 renderer
   * 重拉笔记/图谱;false 时只发 'cloud'(刷状态条,不重拉)。
   * 默认 true 以保守兼容直接调用方。
   */
  private emitDataChanged(dataChanged = true): void {
    const scopes = dataChanged ? ['cloud', 'nodes', 'links'] : ['cloud'];
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('data-changed', { scopes });
      }
    }
  }
}

// Singleton
let instance: CloudSyncClient | null = null;

export function getCloudSyncClient(): CloudSyncClient | null { return instance; }

export function isSyncClientRunning(): boolean {
  return instance !== null && instance.getStatus() !== 'offline';
}

export function createCloudSyncClient(db: Database.Database): CloudSyncClient {
  if (instance) instance.stop();
  instance = new CloudSyncClient(db);
  return instance;
}

export function destroySyncClient(): void {
  if (instance) {
    instance.stop();
    instance = null;
    log.info('sync client destroyed');
  } else {
    // 设置页可单独启动手动对账。登出、切换账号、退出时仍需阻止迟到的下载。
    abortActiveReconcile();
  }
}

/**
 * Trigger a manual sync cycle. Called by IPC handler cloud:trigger-sync.
 *
 * 重要：syncOnce 内部用 try/catch 自己吞掉了错误(只写状态字段,不向外抛),
 * 所以这里 await 之后必须读 instance 的状态字段来判断成败,不能依赖
 * try/catch 接到异常——这正是 v0.2.6 之前"点立即同步毫无反应"的
 * 根因:triggerSync silent-success 了。
 */
export async function triggerSync(): Promise<{ success: boolean; error?: string; errorDetail?: string }> {
  // Audit-3 F4 修复:capture instance ref,await 期间可能被 destroySyncClient 设 null。
  // 必须保留本地 inst 引用避免 NPE;同时 await 结束后再次检查 instance,如果已被 destroy
  // 则返 destroyed_during_sync 让 caller 知道是中途取消而非真失败。
  const inst = instance;
  if (!inst) return { success: false, error: 'not_initialized' };
  clearUplinkBackoff(inst.getDb());
  await inst.syncOnce();

  if (instance !== inst) {
    return { success: false, error: 'destroyed_during_sync' };
  }
  if (inst.cloudNotAvailable) {
    return { success: false, error: 'cloud_not_available', errorDetail: inst.lastErrorMessage ?? undefined };
  }
  if (inst.syncNotReady) {
    return { success: false, error: 'sync_not_ready', errorDetail: inst.lastErrorMessage ?? undefined };
  }
  const status = inst.getStatus();
  if (status === 'offline') {
    return { success: false, error: 'offline', errorDetail: inst.lastErrorMessage ?? undefined };
  }
  if (status === 'error') {
    return { success: false, error: 'sync_error', errorDetail: inst.lastErrorMessage ?? undefined };
  }
  return { success: true };
}

/**
 * Get the number of pending outbox items. Called by IPC handler cloud:outbox-count.
 *
 * Audit-3 F14 修复:用 client 的 public getter 而不是 `as any`,并区分"无 instance"
 * (返 0)和"查询失败"(返 -1 sentinel)。IPC 层把 -1 翻译成 UI 显示 "—",让用户
 * 能看到是真没有 outbox 还是查询出错。之前 catch 全部吞掉返 0,DB 关了 / 查询失败
 * 与"真没有 pending"完全无法区分。
 */
export function getOutboxCount(): number {
  if (!instance) return 0;
  try {
    return _getOutboxCount(instance.getDb());
  } catch {
    return -1;
  }
}
