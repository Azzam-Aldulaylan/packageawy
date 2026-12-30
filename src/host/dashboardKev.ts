import { KevCatalog } from '../core/advisories/kevCatalog.js';
import { readGitHubAdvisoryEvidence } from '../core/advisories/githubIdentifiers.js';
import type { GitHubAdvisoryEvidence } from '../core/advisories/githubIdentifiers.js';
import { advisoryCves, advisoryGhsa } from '../core/advisories/identifiers.js';
import type { KevIndex } from '../core/advisories/kevIndex.js';
import { matchKevAdvisories } from '../core/advisories/kevMatch.js';
import type { KeyValueStore } from '../core/cache/keyValueStore.js';
import type { HttpClient } from '../core/registry/http.js';
import type { EtagStore } from '../core/registry/versions.js';
import type { Advisory, KevMatch, PackageRow } from '../core/types.js';
import type { AdvisoryLookupRequest } from '../core/advisories/resolve.js';
import { kevFindingKey } from './kevPresentation.js';
import type { KevPresentation } from './kevPresentation.js';
import type { Disposable } from './platform/hostPlatform.js';

const catalogs = new WeakMap<KeyValueStore, KevCatalog>();

export type KevMatcher = (advisories: readonly Advisory[]) => ReadonlyMap<Advisory, KevMatch>;

export interface DashboardKevState {
  checkedAt: number | null;
  checking: boolean;
  matches: ReadonlyMap<Advisory, KevMatch>;
  unanswered: ReadonlySet<Advisory>;
}

function advisoriesFrom(rows: readonly PackageRow[]): Advisory[] {
  return rows.flatMap(row => row.advisories.map(({ advisory }) => advisory));
}

export class DashboardKev {
  private readonly catalog: KevCatalog;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(client: HttpClient, store: KeyValueStore, private readonly evidenceStore: EtagStore) {
    this.catalog = catalogs.get(store) ?? new KevCatalog(client, store);
    catalogs.set(store, this.catalog);
    this.unsubscribe = this.catalog.onDidChange(() => {
      for (const listener of this.listeners) listener();
    });
  }

  get loaded(): Promise<void> {
    return this.catalog.loaded;
  }

  refresh(rows: readonly PackageRow[], enabled: () => boolean): void {
    if (!enabled() || !advisoriesFrom(rows).some(advisory =>
      advisoryGhsa(advisory) !== undefined || advisoryCves(advisory).length > 0)) return;
    this.refreshCatalog(enabled);
  }

  requestRetry(): void {
    this.catalog.requestRetry();
  }

  refreshCatalog(enabled: () => boolean): void {
    this.catalog.refresh(enabled).catch(() => undefined);
  }

  capture(enabled: boolean): KevMatcher | undefined {
    const index = enabled ? this.catalog.current?.index : undefined;
    return index === undefined ? undefined : advisories => this.matchSaved(advisories, index)?.matches ?? new Map();
  }

  current(rows: readonly PackageRow[], enabled: boolean): DashboardKevState | undefined {
    if (!enabled) return undefined;
    const catalog = this.catalog.current;
    const evidence = this.matchSaved(advisoriesFrom(rows), catalog?.index);
    return evidence === undefined ? undefined :
      { checkedAt: catalog?.checkedAt ?? null, checking: this.catalog.checking, ...evidence };
  }

  private matchSaved(advisories: readonly Advisory[], index: KevIndex | undefined):
    Pick<DashboardKevState, 'matches' | 'unanswered'> | undefined {
    const evidence = new Map<string, GitHubAdvisoryEvidence>();
    const unanswered = new Set<Advisory>();
    const ghsas = new Set<string>();
    for (const advisory of advisories) {
      const ghsa = advisoryGhsa(advisory);
      if (ghsa === undefined) continue;
      if (!ghsas.has(ghsa)) {
        ghsas.add(ghsa);
        const found = readGitHubAdvisoryEvidence(this.evidenceStore, ghsa);
        if (found !== undefined) evidence.set(ghsa, found);
      }
      if (!evidence.has(ghsa) && advisoryCves(advisory).length === 0) unanswered.add(advisory);
    }
    if (ghsas.size === 0 && !advisories.some(advisory => advisoryCves(advisory).length > 0)) return undefined;
    const matches = matchKevAdvisories(advisories, evidence, index);
    for (const advisory of matches.keys()) unanswered.delete(advisory);
    return { matches, unanswered };
  }

  presentation(rows: readonly PackageRow[], enabled: boolean): KevPresentation | null {
    const state = this.current(rows, enabled);
    if (state === undefined) return null;
    const matches: Record<string, KevMatch> = {};
    const unanswered = new Set<string>();
    for (const row of rows) {
      for (const entry of row.advisories) {
        const match = state.matches.get(entry.advisory);
        if (match !== undefined) matches[kevFindingKey(entry)] = match;
        if (state.unanswered.has(entry.advisory)) unanswered.add(kevFindingKey(entry));
      }
    }
    return { checkedAt: state.checkedAt, checking: state.checking, matches, unanswered: [...unanswered] };
  }

  entryUrl(rows: readonly PackageRow[], enabled: boolean, request: AdvisoryLookupRequest): string | null {
    if (!enabled) return null;
    const row = rows.find(candidate => candidate.name === request.package);
    const entry = row?.advisories.find(({ advisory, path }) =>
      advisory.id === request.advisoryId && path.length === request.path.length &&
      path.every((segment, index) => segment === request.path[index]));
    if (entry === undefined) return null;
    const match = this.current(rows, enabled)?.matches.get(entry.advisory);
    if (match === undefined) return null;
    return `https://www.cisa.gov/known-exploited-vulnerabilities-catalog?search_api_fulltext=${encodeURIComponent(match.cve)}&field_date_added_wrapper=all`;
  }

  onDidChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
  }
}
