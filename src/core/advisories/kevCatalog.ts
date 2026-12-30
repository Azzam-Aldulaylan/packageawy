import type { KeyValueStore } from '../cache/keyValueStore.js';
import type { HttpClient } from '../registry/http.js';
import { isRecord } from '../validation.js';
import { isKevIndex, parseKevIndex } from './kevIndex.js';
import type { KevIndex } from './kevIndex.js';

export const KEV_URL = 'https://raw.githubusercontent.com/cisagov/kev-data/main/known_exploited_vulnerabilities.json';
export const KEV_STORAGE_KEY = 'packageawy.kevCatalog';
export const KEV_REFRESH_MS = 24 * 60 * 60 * 1_000;
export const KEV_RETRY_MS = 60 * 60 * 1_000;
export const KEV_MANUAL_RETRY_MS = 30_000;
export const KEV_TIMEOUT_MS = 12_000;
export const KEV_MAX_WIRE_BYTES = 4 * 1024 * 1024;
export const KEV_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const KEV_MAX_STORED_BYTES = 256 * 1024;

interface SavedCatalog {
  index: KevIndex;
  etag: string;
  checkedAt: number;
}

interface SavedState {
  catalog?: SavedCatalog;
  retryAt: number;
}

function savedState(raw: unknown): SavedState | undefined {
  if (!isRecord(raw) || typeof raw['retryAt'] !== 'number' || !Number.isFinite(raw['retryAt'])) return undefined;
  const catalog = raw['catalog'];
  if (catalog !== undefined && (!isRecord(catalog) ||
    typeof catalog['etag'] !== 'string' || typeof catalog['checkedAt'] !== 'number' ||
    !Number.isFinite(catalog['checkedAt']) || !isKevIndex(catalog['index']))) return undefined;
  return Buffer.byteLength(JSON.stringify(raw)) <= KEV_MAX_STORED_BYTES ? raw as unknown as SavedState : undefined;
}

export class KevCatalog {
  private pending: Promise<void> | undefined;
  private readonly enabledChecks = new Set<() => boolean>();
  private readonly listeners = new Set<() => void>();
  private state: SavedState | undefined;
  private nextAttemptAt = 0;
  private retryRequested = false;

  /** Settles once the list saved by an earlier session is available through `current`. */
  readonly loaded: Promise<void>;

  constructor(private readonly client: HttpClient, private readonly store: KeyValueStore, private readonly now = Date.now) {
    this.loaded = this.readSaved().then(raw => { this.state ??= savedState(raw); }).catch(() => undefined);
  }

  private async readSaved(): Promise<unknown> {
    return this.store.readLatest === undefined
      ? this.store.get(KEV_STORAGE_KEY)
      : this.store.readLatest(KEV_STORAGE_KEY);
  }

  get current(): Pick<SavedCatalog, 'index' | 'checkedAt'> | undefined {
    return this.state?.catalog;
  }

  get checking(): boolean {
    return this.pending !== undefined;
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** While no list is saved, lets the next check try again before the hour is over. */
  requestRetry(): void {
    this.retryRequested = true;
  }

  refresh(isEnabled: () => boolean): Promise<void> {
    if (!isEnabled()) return Promise.resolve();
    this.enabledChecks.add(isEnabled);
    this.pending ??= Promise.resolve().then(() => this.check()).catch(() => undefined).finally(() => {
      this.pending = undefined;
      const enabled = this.enabled();
      this.enabledChecks.clear();
      if (enabled) this.changed();
    });
    return this.pending;
  }

  private enabled(): boolean {
    return [...this.enabledChecks].some(check => check());
  }

  private async check(): Promise<void> {
    const raw = await this.readSaved();
    if (!this.enabled()) return;

    const saved = savedState(raw);
    if (saved !== undefined) {
      const previous = this.state?.catalog;
      this.state = saved;
      if (saved.catalog !== undefined &&
          (previous?.checkedAt !== saved.catalog.checkedAt || previous.index.releasedAt !== saved.catalog.index.releasedAt)) {
        this.changed();
      }
    }
    const startedAt = this.now();
    const retryAt = Math.max(saved?.retryAt ?? 0, this.nextAttemptAt);
    const manual = this.retryRequested && saved?.catalog === undefined;
    this.retryRequested = false;
    if (startedAt < (manual ? retryAt - KEV_RETRY_MS + KEV_MANUAL_RETRY_MS : retryAt)) return;
    this.nextAttemptAt = startedAt + KEV_RETRY_MS;

    const etag = saved?.catalog?.etag ?? '';
    let downloaded: KevIndex | undefined;
    let unchanged = false;
    let responseEtag = '';
    try {
      const response = await this.client.get(KEV_URL, {
        headers: { accept: 'application/json', ...(etag === '' ? {} : { 'if-none-match': etag }) },
        followRedirects: false,
        maxWireBytes: KEV_MAX_WIRE_BYTES,
        maxResponseBytes: KEV_MAX_RESPONSE_BYTES,
        signal: AbortSignal.timeout(KEV_TIMEOUT_MS),
      });
      if (!this.enabled()) return;
      responseEtag = response.headers['etag'] ?? '';
      if (response.status === 304 && etag !== '') unchanged = true;
      if (response.status === 200 && response.wireBytes <= KEV_MAX_WIRE_BYTES &&
        Buffer.byteLength(response.body) <= KEV_MAX_RESPONSE_BYTES) {
        downloaded = parseKevIndex(response.body);
      }
    } catch {
      // Keep the saved catalog when a check fails.
    }
    if (!this.enabled()) return;

    const save = (current: unknown): unknown => {
      if (!this.enabled()) return current;
      const previous = savedState(current);
      const catalog = previous?.catalog;
      const checkedAt = this.now();
      if (downloaded !== undefined &&
        (catalog === undefined || downloaded.releasedAt.slice(0, -1) >= catalog.index.releasedAt.slice(0, -1))) {
        const next: SavedState = {
          catalog: { index: downloaded, etag: responseEtag, checkedAt },
          retryAt: startedAt + KEV_REFRESH_MS,
        };
        if (Buffer.byteLength(JSON.stringify(next)) <= KEV_MAX_STORED_BYTES) return next;
      }
      if (unchanged && catalog !== undefined && catalog.etag === etag) {
        return { catalog: { ...catalog, checkedAt }, retryAt: startedAt + KEV_REFRESH_MS };
      }
      if (catalog !== undefined && previous !== undefined && previous.retryAt > startedAt) return current;
      return { ...(catalog === undefined ? {} : { catalog }),
        retryAt: Math.max(previous?.retryAt ?? 0, startedAt + KEV_RETRY_MS) };
    };

    let latest: unknown;
    if (this.store.updateLatest === undefined) {
      const current = this.store.get(KEV_STORAGE_KEY);
      latest = save(current);
      if (latest !== current) await this.store.update(KEV_STORAGE_KEY, latest);
    } else {
      latest = await this.store.updateLatest(KEV_STORAGE_KEY, save);
    }
    if (this.enabled()) this.state = savedState(latest);
  }
}
