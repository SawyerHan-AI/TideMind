import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../../src/utils/logger.js';
import { getCloudBaseUrl, refreshTokenIfNeeded } from './auth-client.js';
import { app } from 'electron';
import { noteUnauthorized } from './unauthorized.js';
import os from 'node:os';

const log = createLogger('cloud-device');

export const INSTALLATION_ID_HEADER = 'X-TideMind-Installation-Id';
const INSTALLATION_KEY = 'cloud.installation_id';
const INSTALLATION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface DeviceRegistration {
  id: string;
  isPrimary: boolean;
  primaryDeviceId: string | null;
  /** null = 云端尚未升级（响应里没有主设备字段）。 */
  revision: number | null;
  cloudNotUpgraded: boolean;
}

/**
 * 一次注册的结果。调用方要能区分“暂时问不到”和“云端明确拒绝”：
 * 前者保持现状稍后重试，后者（设备数超限）不能反复重试，也不能当作断网处理。
 */
export type RegistrationOutcome =
  | { status: 'registered'; registration: DeviceRegistration }
  | { status: 'not_signed_in' }
  | { status: 'device_limit'; limit: number | null }
  | { status: 'unauthorized' }
  | { status: 'transient'; detail: string };

const FIRST_REGISTERED_KEY = 'cloud.first_registered_at';
/** 设备数超限后，后台调用与用户主动操作各自的最短重试间隔。 */
const DEVICE_LIMIT_BACKGROUND_RETRY_MS = 10 * 60 * 1000;
const DEVICE_LIMIT_USER_RETRY_MS = 30 * 1000;

let lastRegistration: DeviceRegistration | null = null;
let lastOutcome: RegistrationOutcome | null = null;
let deviceLimitAt = 0;
let inflight: {
  promise: Promise<RegistrationOutcome>;
  callers: Set<(() => boolean) | undefined>;
} | null = null;
let registrationEpoch = 0;
// 套餐变更使旧的设备资格判断过期，但不代表登录会话已切换。
let planRevision = 0;

/** 旧请求可能在新账号登录之后才返回，登录状态和数据库句柄都不能区分两次会话。 */
export function getRegistrationEpoch(): number { return registrationEpoch; }

export function getDeviceId(): string | null { return lastRegistration?.id ?? null; }
export function getLastRegistration(): DeviceRegistration | null { return lastRegistration; }
export function getLastRegistrationOutcome(): RegistrationOutcome | null { return lastOutcome; }

/** 本机首次注册成功的时间；从未注册成功过为 null。 */
export function getFirstRegisteredAt(db: Database.Database): number | null {
  try {
    const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(FIRST_REGISTERED_KEY) as { value: string } | undefined;
    const time = row ? Date.parse(row.value) : NaN;
    return Number.isFinite(time) ? time : null;
  } catch { return null; }
}

export function clearFirstRegisteredAt(db: Database.Database): void {
  try { db.prepare('DELETE FROM metadata WHERE key = ?').run(FIRST_REGISTERED_KEY); } catch { /* 不阻塞登出 */ }
}

/**
 * 本机的安装标识：首次需要时生成，之后不变。云端按它识别设备，不再依赖主机名
 * （改名会产生新设备、两台同名设备会共用身份）。不随账号变化。
 */
export function getInstallationId(db: Database.Database): string {
  const read = (): string | null => {
    const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(INSTALLATION_KEY) as { value: string } | undefined;
    return row && INSTALLATION_ID_RE.test(row.value) ? row.value : null;
  };
  const existing = read();
  if (existing) return existing;
  // INSERT OR IGNORE + 回读：多个进程同时首次生成时都采用先写入的那个。
  db.prepare('INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)').run(INSTALLATION_KEY, randomUUID());
  const stored = read();
  if (stored) return stored;
  const fresh = randomUUID();
  db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(INSTALLATION_KEY, fresh);
  return fresh;
}

async function register(
  db?: Database.Database,
  options: { claimsPrimary?: boolean } = {},
  cancelled?: () => boolean,
): Promise<RegistrationOutcome> {
  const epoch = registrationEpoch;
  const plan = planRevision;
  const inactive = () => epoch !== registrationEpoch || plan !== planRevision || !!cancelled?.() || (!!db && !db.open);
  const outcome = await requestRegistration(db, options, inactive);
  if (inactive()) return { status: 'not_signed_in' };
  lastOutcome = outcome;
  if (outcome.status === 'device_limit') {
    deviceLimitAt = Date.now();
    lastRegistration = null;
  } else if (outcome.status === 'unauthorized') {
    noteUnauthorized(401);
  } else if (outcome.status === 'registered') {
    lastRegistration = outcome.registration;
    log.info(`device registered: ${lastRegistration.id}`);
    if (db) {
      try {
        db.prepare('INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)').run(FIRST_REGISTERED_KEY, new Date().toISOString());
      } catch { /* 只影响首次同步豁免的判断，不阻塞注册 */ }
    }
  }
  return outcome;
}

async function requestRegistration(
  db: Database.Database | undefined,
  options: { claimsPrimary?: boolean },
  inactive: () => boolean,
): Promise<RegistrationOutcome> {
  const base = getCloudBaseUrl();
  try {
    // 走 refreshTokenIfNeeded() 而不是直接读 getCloudAuth(),避免开机/长时间离线后
    // 缓存 access token 已过期还硬发出去 401(本层其他 caller 全走 refresh)。
    // refresh 在 transient 失败时会 throw,刚好被下方 catch 兜住,下次 start() 重注册。
    const token = await refreshTokenIfNeeded();
    if (!token || inactive()) return { status: 'not_signed_in' };
    const body: Record<string, unknown> = {
      name: os.hostname(),
      device_type: `desktop-${process.platform}`,
      os_version: os.release(),
      app_version: app.getVersion(),
    };
    if (db) body.installation_id = getInstallationId(db);
    // 迁移：旧的本地开关明确为“关”的设备不应在账号尚无主设备时被自动选为主设备。
    if (options.claimsPrimary === false) body.claims_primary = false;
    const res = await fetch(`${base}/api/v1/sync/devices`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      // undici 默认 ~300s;device 注册是 fire-and-forget 但黑洞网络下也别挂半小时。
      signal: AbortSignal.timeout(15_000),
    });

    if (inactive()) return { status: 'not_signed_in' };
    if (!res.ok) {
      log.warn(`device registration failed: ${res.status}`);
      if (res.status === 401) return { status: 'unauthorized' };
      if (res.status === 403) {
        // 只有能解析为设备配额的 403 才算“设备数超限”；其余 403 一律按暂时失败处理。
        const body = await res.json().catch(() => null) as { error?: unknown; resource?: unknown; limit?: unknown } | null;
        if (body?.error === 'quota_exceeded' && body.resource === 'device') {
          return { status: 'device_limit', limit: typeof body.limit === 'number' ? body.limit : null };
        }
      }
      return { status: 'transient', detail: `HTTP ${res.status}` };
    }

    const data = await res.json() as {
      id: string; is_primary?: unknown; primary_device_id?: unknown; primary_device_revision?: unknown;
    };
    // 兼容旧云端仅返回 id。新版字段不完整或相互矛盾时不能推断本机为非主设备：
    // 该判断会触发本地归档及相连链接的软删除。
    if (typeof data?.id !== 'string' || !data.id.trim()) throw new Error('Invalid device id');
    const revision = data.primary_device_revision;
    const primary = data.primary_device_id;
    const legacy = revision === undefined && data.is_primary === undefined && primary === undefined;
    if (!legacy && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0
      || (primary !== null && (typeof primary !== 'string' || !primary.trim()))
      || data.is_primary !== (primary === data.id))) throw new Error('Invalid primary device state');
    return { status: 'registered', registration: {
      id: data.id,
      isPrimary: data.is_primary === true,
      primaryDeviceId: typeof primary === 'string' ? primary : null,
      revision: typeof revision === 'number' ? revision : null,
      cloudNotUpgraded: legacy,
    } };
  } catch (e) {
    log.warn(`device registration error: ${(e as Error).message}`);
    return { status: 'transient', detail: (e as Error).message };
  }
}

export async function registerDevice(db?: Database.Database): Promise<string | null> {
  const outcome = await register(db);
  return outcome.status === 'registered' ? outcome.registration.id : null;
}

/**
 * 注册（或刷新）本机设备并取回账号的主设备状态。并发调用共用同一次请求。
 * force=false 时，本进程已注册过就直接返回上次结果。
 */
export async function ensureRegistered(
  db: Database.Database,
  options: { force?: boolean; claimsPrimary?: boolean } = {},
): Promise<DeviceRegistration | null> {
  const outcome = await ensureRegisteredOutcome(db, options);
  return outcome.status === 'registered' ? outcome.registration : null;
}

/**
 * 同 ensureRegistered，但返回带状态的结果。
 * 设备数超限是云端的明确拒绝：之后不带 force 的调用不再发请求；带 force 的后台调用
 * 至多每 10 分钟一次，用户主动操作（userInitiated）至多每 30 秒一次。
 */
export function ensureRegisteredOutcome(
  db: Database.Database,
  options: { force?: boolean; claimsPrimary?: boolean; userInitiated?: boolean; cancelled?: () => boolean } = {},
): Promise<RegistrationOutcome> {
  if (inflight) {
    inflight.callers.add(options.cancelled);
    return inflight.promise;
  }
  if (lastOutcome?.status === 'device_limit') {
    const wait = options.userInitiated ? DEVICE_LIMIT_USER_RETRY_MS : DEVICE_LIMIT_BACKGROUND_RETRY_MS;
    if ((!options.force && !options.userInitiated) || Date.now() - deviceLimitAt < wait) return Promise.resolve(lastOutcome);
  } else if (!options.force && !options.userInitiated && lastRegistration) {
    return Promise.resolve({ status: 'registered', registration: lastRegistration });
  }
  // 同一请求可由启动、设置页及上传复核共同等待。只有所有调用方都取消才放弃写回。
  const callers = new Set([options.cancelled]);
  const allCancelled = () => {
    for (const cancelled of callers) if (!cancelled?.()) return false;
    return true;
  };
  const epoch = registrationEpoch;
  const registerCurrentPlan = async (): Promise<RegistrationOutcome> => {
    try {
      // 套餐变化时旧请求仍可能返回超限或成功。丢弃旧结果，等它结束后
      // 由同一组等待者按最新套餐复核一次，不并发注册，也不复用旧退避。
      do {
        const plan = planRevision;
        const outcome = await register(db, { claimsPrimary: options.claimsPrimary }, allCancelled);
        if (plan === planRevision) return outcome;
      } while (epoch === registrationEpoch && db.open && !allCancelled());
      return { status: 'not_signed_in' };
    } finally {
      if (inflight?.callers === callers) inflight = null;
    }
  };
  inflight = { promise: registerCurrentPlan(), callers };
  return inflight.promise;
}

/** 计划变化等情况下解除“设备数超限”的记忆，下一次调用会重新注册。 */
export function clearDeviceLimit(): void {
  planRevision++;
  if (lastOutcome?.status === 'device_limit') lastOutcome = null;
  deviceLimitAt = 0;
}

/** 登出 / 换账号后丢弃上一个账号的注册结果。 */
export function resetDeviceRegistration(): void {
  registrationEpoch++;
  inflight = null;
  lastRegistration = null;
  lastOutcome = null;
  deviceLimitAt = 0;
}
