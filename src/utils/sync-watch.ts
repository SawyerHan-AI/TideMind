/** Optional protocol negotiated over the existing authenticated sync connection. */
export const SYNC_WATCH_VERSION = 1;
export const SYNC_WATCH_PULSE_MS = 15_000;
export const SYNC_POLL_MS = 30_000;
export const SYNC_SOURCE_HEADER = 'X-TideMind-Sync-Source';
export const SYNC_ANCHOR_HEADER = 'X-TideMind-Sync-Anchor';

export function isWatchPeriod(minutes: unknown): minutes is 15 | 30 | 60 {
  return minutes === 15 || minutes === 30 || minutes === 60;
}
