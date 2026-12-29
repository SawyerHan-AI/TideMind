import { getCloudAuth, getCloudBaseUrl, currentSignInGeneration } from './auth-client.js';
import { SYNC_POLL_MS, SYNC_WATCH_VERSION, isWatchPeriod } from '../../../src/utils/sync-watch.js';

// If the server disappears immediately after a pulse, resume the old HTTP
// checks within one normal 30-second interval. Never persist this proof.
export const WATCH_TIMEOUT_MS = 25_000;

type Frame = Record<string, unknown>;
const counter = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export class SyncWatch {
  private confirmedUntil = 0;
  private lastPulse = Date.now();
  private pending = false;
  private readonly login = currentSignInGeneration();

  private constructor(
    readonly source: string,
    private readonly base: string,
    private readonly token: string,
    private readonly user: string,
    private readonly expiresAt: number,
    private readonly period: number,
    private readonly firstReview: number,
    public revision: number,
    private vectors: number,
    private plan: number,
  ) {}

  static accept(message: Frame, base: string, token: string): SyncWatch | null {
    const offer = message.sync_watch as Frame | undefined;
    if (!offer || offer.version !== SYNC_WATCH_VERSION || !isWatchPeriod(offer.minutes)
      || typeof offer.source !== 'string' || !offer.source || typeof message.user_id !== 'string'
      || !counter(offer.expires_at) || offer.expires_at <= Date.now()
      || !counter(offer.revision) || !counter(offer.vectors) || !counter(offer.plan)) return null;
    const period = offer.minutes * 60_000;
    const delay = offer.review_in_ms === undefined ? period : offer.review_in_ms;
    if (!counter(delay) || delay === 0 || delay > period) return null;
    // If the credential expires first, reauthentication already forces a
    // snapshot. Aligning it to an earlier window would add a needless wake.
    const firstDelay = offer.expires_at - Date.now() <= period ? period : delay;
    const watch = new SyncWatch(offer.source, base, token, message.user_id,
      offer.expires_at, period, Date.now() + firstDelay, offer.revision, offer.vectors, offer.plan);
    return watch.current() ? watch : null;
  }

  current(): boolean {
    const auth = getCloudAuth();
    return this.login === currentSignInGeneration() && this.base === getCloudBaseUrl()
      && auth?.userId === this.user && auth.accessToken === this.token && Date.now() < this.expiresAt;
  }

  private live(): boolean {
    const age = Date.now() - this.lastPulse;
    return this.current() && age >= 0 && age < WATCH_TIMEOUT_MS;
  }

  invalidate(): void { this.confirmedUntil = 0; }

  // Take the last 30s tick before the shared deadline. A completed check
  // within that tick already satisfies the review for the current window.
  nextReview(): number {
    const now = Date.now();
    const windows = Math.floor((now + SYNC_POLL_MS - 1 - this.firstReview) / this.period) + 1;
    return Math.min(now + this.period, this.firstReview + windows * this.period);
  }

  confirm(revision: number): void {
    if (this.live() && !this.pending && revision === this.revision) this.confirmedUntil = this.nextReview();
  }

  renewalDue(): boolean {
    return Date.now() >= (getCloudAuth()?.expiresAt ?? 0) - 5 * 60_000;
  }

  canSkip(): boolean {
    return this.live() && Date.now() + SYNC_POLL_MS <= this.confirmedUntil && !this.renewalDue();
  }

  // A gap may include a missed device change. In that case fetch the role too.
  change(revision: unknown): 'next' | 'gap' | null {
    if (!counter(revision) || revision <= this.revision || !this.live()) return null;
    const gap = revision > this.revision + 1;
    this.revision = revision;
    this.invalidate();
    return gap ? 'gap' : 'next';
  }

  pulse(frame: Frame) {
    const { revision, vectors, plan, pending } = frame;
    if (!this.live() || typeof pending !== 'boolean'
      || !counter(revision) || revision < this.revision
      || !counter(vectors) || vectors < this.vectors
      || !counter(plan) || plan < this.plan) return null;
    const changes = { data: revision !== this.revision, vectors: vectors !== this.vectors, plan: plan !== this.plan };
    if (changes.data || pending) this.invalidate();
    this.pending = pending;
    this.revision = revision;
    this.vectors = vectors;
    this.plan = plan;
    this.lastPulse = Date.now();
    return changes;
  }
}
