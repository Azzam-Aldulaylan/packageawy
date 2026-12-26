import { KevCatalog } from '../core/advisories/kevCatalog.js';
import { readGitHubAdvisoryEvidence } from '../core/advisories/githubIdentifiers.js';
import type { GitHubAdvisoryEvidence } from '../core/advisories/githubIdentifiers.js';
import { advisoryCves, advisoryGhsa } from '../core/advisories/identifiers.js';
import { matchKevAdvisories } from '../core/advisories/kevMatch.js';
import type { KevMatch } from '../core/advisories/kevMatch.js';
import type { KeyValueStore } from '../core/cache/keyValueStore.js';
import type { HttpClient } from '../core/registry/http.js';
import type { EtagStore } from '../core/registry/versions.js';
import type { Advisory, PackageRow } from '../core/types.js';
import type { Disposable } from './platform/hostPlatform.js';

const catalogs = new WeakMap<KeyValueStore, KevCatalog>();

export interface DashboardKevState {
  checkedAt: number | null;
  checking: boolean;
  matches: ReadonlyMap<Advisory, KevMatch>;
  unanswered: number;
}

function advisoriesFrom(rows: readonly PackageRow[]): Advisory[] {
  return rows.flatMap(row => row.advisories.map(({ advisory }) => advisory));
}

export class DashboardKev {
  private readonly catalog: KevCatalog;
  private readonly listeners = new Set<() => void>();

  constructor(client: HttpClient, store: KeyValueStore, private readonly evidenceStore: EtagStore) {
    this.catalog = catalogs.get(store) ?? new KevCatalog(client, store);
    catalogs.set(store, this.catalog);
  }

  refresh(rows: readonly PackageRow[], enabled: () => boolean): void {
    if (!enabled() || !advisoriesFrom(rows).some(advisory =>
      advisoryGhsa(advisory) !== undefined || advisoryCves(advisory).length > 0)) return;
    this.catalog.refresh(enabled).then(() => {
      if (enabled()) this.changed();
    }).catch(() => undefined);
  }

  current(rows: readonly PackageRow[], enabled: boolean): DashboardKevState | undefined {
    if (!enabled) return undefined;
    const advisories = advisoriesFrom(rows);
    const evidence = new Map<string, GitHubAdvisoryEvidence>();
    const unanswered = new Map<Advisory, string>();
    const ghsas = new Set<string>();
    for (const advisory of advisories) {
      const ghsa = advisoryGhsa(advisory);
      if (ghsa === undefined) continue;
      if (!ghsas.has(ghsa)) {
        ghsas.add(ghsa);
        const found = readGitHubAdvisoryEvidence(this.evidenceStore, ghsa);
        if (found !== undefined) evidence.set(ghsa, found);
      }
      if (!evidence.has(ghsa) && advisoryCves(advisory).length === 0) unanswered.set(advisory, ghsa);
    }
    if (ghsas.size === 0 && !advisories.some(advisory => advisoryCves(advisory).length > 0)) return undefined;
    const catalog = this.catalog.current;
    const matches = matchKevAdvisories(advisories, evidence, catalog?.index);
    const missing = new Set([...unanswered].filter(([advisory]) => !matches.has(advisory)).map(([, ghsa]) => ghsa));
    return { checkedAt: catalog?.checkedAt ?? null, checking: this.catalog.checking, matches, unanswered: missing.size };
  }

  onDidChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  changed(): void {
    for (const listener of this.listeners) listener();
  }

  dispose(): void {
    this.listeners.clear();
  }
}
