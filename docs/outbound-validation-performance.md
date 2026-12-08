# Outbound validation measurements

## Approach and safety boundary

The pipeline now freezes the objects it creates instead of making a second
complete row graph at `toDashboardData`:

- Attribution descriptor-audits and copies external advisory facts once per
  attribution pass, before sharing them among roots. Each visited node's path
  is constructed as a fresh frozen string array, shared by that node's entries.
- Fixed-shape attribution entries are built and frozen inside a private list
  builder. Only its completed frozen array is published and registered. Both
  the initial placeholder entries and remediation's replacement entries are
  included in the construction measurement.
- Patched-version results are frozen at creation. `unknown` and `none` are
  singletons; known versions use a bounded, 256-entry intern table. This saves
  allocation and freezing of identical results without caching mutable inputs.
- Row composition audits/copies the shallow row wrapper, reuses its already
  immutable children, and publishes a frozen rows array. `toDashboardData`
  reuses that exact graph, including on in-memory replays. No work is
  charged to an unmeasured pipeline stage.

`immutableJson.ts` owns the private provenance sets. Its general copy routine
checks descriptors without invoking getters and rejects unsupported values,
non-finite numbers, custom prototypes, symbols, hidden properties, accessors,
cycles, holes, array expandos and own serialization hooks. It preserves shared
subtrees and own prototype-named data. Only completed audited/frozen output
receives provenance. It never registers a mutable caller-owned object.

Cached reopen now owns its graph during hydration:

- `PersistentProjectCacheStore` writes the existing `{ schemaVersion, entries }`
  collection as JSON text inside workspace/RPC storage. The storage API returns
  shared objects, so keeping the text lets this layer establish ownership itself
  rather than assuming a storage-returned object is safe to adopt. The inner
  collection shape and schema version are unchanged. Legacy object values remain
  readable through the defensive path and become text on the next snapshot write.
- `parseImmutableJson` uses native `JSON.parse` without a reviver, then checks
  finite numbers and rejects own `toJSON` keys while deeply freezing the fresh
  graph in place. JSON parsing itself guarantees plain own data, dense arrays,
  and no accessors, symbols, hidden properties, custom prototypes or cycles.
  No second row graph is allocated. Only completed graphs receive provenance.
- A guarded own-property traversal registers each rows subtree from the proven
  immutable root. It cannot register a caller-owned or inherited subtree.
  Cache-schema validation uses the same row guards as outbound validation.
- A private weak set remembers successful row-array shape checks only for
  proven deeply immutable graphs. Cache validation pays for that check during
  hydration; the shared outbound guard reuses its result. Mutable arrays,
  caller-frozen roots, invalid shapes and replacements cannot acquire this
  exemption. Added inherited schema fields disable shape reuse, because they
  can affect optional/missing field reads even when own data is frozen.

Caller-built rows and legacy object-cache rows still receive a complete
accessor-free descriptor-audited copy. A failed copy preserves the unbranded
input for the usual broadcast/progress drop or correlated terminal fallback.
There is no mutable-identity cache. Arbitrary inputs to the attribution list
builder and remediation also cross the descriptor-audited copy boundary.

Outbound validation still checks all unowned metadata, update-advisory state,
badges, request/delivery envelopes and coordinator data. It checks the shared
Object/Array prototype chains and their `toJSON` descriptors on every send,
without reading those properties, and always invokes the shared protocol guard.
Only a previously successful immutable row shape is reused. A hook installed
on a shared prototype after hydration or construction still rejects the send.

`RequestDelivery.prepare` still inspects original top-level descriptors before
classification, spread, field reads, fallback or caching. B1 usage replacement
ownership, F request correlation, and B3 bounded diagnostics, completion/cache
ordering, drop and fallback behavior are unchanged. All existing regressions
remain. Added regressions cover real pipeline reuse/deep freezing, immutable
factory output, unowned factory children, post-publication mutation attempts,
replacement getters and prototype-named data. Hydration regressions also
cover the actual store write/read representation, legacy compatibility, invalid
JSON/schema/overflow/hook values, own-data subtree provenance, inherited schema
fields and mutable/caller-frozen row-shape checks.

## Total host time

Node **v22.23.2**, local isolated run. Baseline is a separate checkout of
`origin/main` at **06da7ca81fe6550a0c1b901b14d5eb90cc9f8194** in
`/tmp/packageawy-hydration-main`, extracted using `git archive` with its own
compiled host sources. No stash or worktree checkout was used. **B3 before**
is the actual compiled output saved at the start of this hydration follow-up
in `/tmp/packageawy-hydration-before`; it already contains the previous pipeline
optimization and is measured here only for cold hydration.

Every pipeline sample constructs a fresh graph of 500 rows using the actual
immutable factories, including initial and patched attributions, advisory fact
audits, paths, freezing, row construction and real `toDashboardData`. Main
constructs the equivalent original mutable graph. No factory work is excluded.

Every hydrated sample starts from the same serialized real project-cache
collection, with duplicated advisory/path/patch objects as JSON actually stores
them. Fixture-byte creation models the prior session's write and is outside the
read measurement. Both main and before parse the collection into the original
object storage representation **inside** timed hydration, then call their own
real `PersistentProjectCacheStore` loader and schema guards. Current uses its
real text-format store loader, including parsing, safety checks, deep freezing,
provenance and schema validation. Every sample constructs a new store and graph;
no previously hydrated data or shape-check result is reused across samples.

Construction then calls each version's real `toDashboardData`. Main has no
outbound host validation; both B3 versions call their real `isValidOutbound`,
including the shared protocol guard. Every sample calls native `JSON.stringify`
on the entire resulting message. The benchmark asserts equal message values
against main for both paths and sizes. Schema validation belongs to the
hydration column; it has not disappeared into fixture setup.

There are **10 warmups and 31 measured samples** per case. Columns are independent
medians, so component medians need not sum exactly to median total. Added wall
time is the difference between total medians. CPU is median process CPU for the
whole sample, including GC worker CPU. Bounded primitive-keyed patch interning
stays active for pipeline samples as in production. Storage backend I/O/outer
Memento decoding, source-file fingerprint reads, network, semver resolution,
transport waiting and webview rendering are outside these host graph timings.
The cache collection JSON parse, full cache-schema checks and all new hydration
work are included. Legacy object caches retain the defensive copy cost until a
new snapshot is written; the fast-path rows below explicitly measure text writes.

All times are **milliseconds**; every row contains **500 package rows**.

| Path | Advisories/row | Version | Hydration + schema | Construction | Outbound validation | Serialization | Total wall | Added vs main | Total CPU |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| pipeline | 10 | origin/main | 0.000 | 0.253 | 0.000 | 1.840 | 2.097 | — | 2.098 |
| pipeline | 10 | B3 after | 0.000 | 1.419 | 0.542 | 2.052 | 4.002 | +1.905 | 4.002 |
| hydrated | 10 | origin/main | 3.980 | 0.001 | 0.000 | 1.828 | 5.806 | — | 5.807 |
| hydrated | 10 | B3 before | 4.169 | 14.999 | 0.710 | 2.164 | 22.520 | +16.714 | 27.668 |
| hydrated | 10 | B3 after | 5.618 | 0.001 | 0.009 | 2.050 | 7.677 | +1.871 | 7.678 |
| pipeline | 50 | origin/main | 0.000 | 2.847 | 0.000 | 8.724 | 11.609 | — | 14.664 |
| pipeline | 50 | B3 after | 0.000 | 5.433 | 2.586 | 9.634 | 17.706 | +6.097 | 18.856 |
| hydrated | 50 | origin/main | 23.059 | 0.003 | 0.000 | 8.555 | 31.922 | — | 43.655 |
| hydrated | 50 | B3 before | 22.383 | 75.035 | 4.331 | 10.174 | 111.892 | +79.970 | 135.247 |
| hydrated | 50 | B3 after | 30.253 | 0.004 | 0.019 | 9.691 | 39.956 | +8.034 | 49.043 |

Added total wall time is **1.871 ms / 8.034 ms for cached reopen**, within the
approximately **3 ms / 10 ms** budgets. Fresh pipeline construction also remains
within budget at **1.905 ms / 6.097 ms** added. These totals supersede the earlier
pipeline-only table and do not claim that unowned legacy input is prevalidated.

The performance regression covers **both paths and both sizes**, including
hydration/JSON parsing/cache-schema checks where applicable, construction,
outbound validation and serialization. It asserts value equality and added
whole-sample time against the equivalent pre-B3 path. Both paths use five paired
baseline/current runs, alternating execution order. Each run retains 10 warmups
and 31 measured samples; the assertion uses the median of the five paired
differences. On macOS/Linux (and other non-Windows platforms), the metric remains
process CPU: local added-CPU ceilings are unchanged at 6 / 20 ms, and when
`process.env.CI` is set, the ceiling is the larger of 15 / 50 ms (five times the
3 / 10 ms local wall targets) and the median baseline total CPU. Windows
(`process.platform === 'win32'`) instead asserts the paired added wall-time median,
because its roughly 15.6 ms process-CPU ticks can exceed the small-fixture limit
even with a zero CPU baseline. Windows uses local added-wall ceilings of 6 / 20 ms;
on CI, its ceiling is the larger of 15 / 50 ms and the median baseline total wall
time. These CI
floors accommodate the observed 7.32 / 26.65 ms runner noise; above the floors,
one additional baseline's time still catches a doubling of cost. Small regressions
below the floors are left to the strict local limits. Diagnostics
retain stage wall/CPU timings and every pair, and identify the platform, metric,
applied rule and limit. CPU excludes descheduled time; paired medians reduce GC
and transient load noise for both metrics.
The isolated total wall differences above retain the 3 / 10 ms local targets;
these differ from GC-inclusive process CPU.

## Reproduction

Compile this worktree and the separate baseline checkout with `tsc -p
tsconfig.json`. Run the isolated comparison (the optional second checkout
contains compiled host output saved before the hydration optimization):

```sh
node scripts/performance/outbound-validation-benchmark.mjs /tmp/packageawy-hydration-main /tmp/packageawy-hydration-before
node --test test/outbound-validation-performance.test.mjs
```

The benchmark prints unrounded hydration, construction, validation, serialization,
total wall and total CPU medians, and the sample/warmup counts. It loads baseline
code from the supplied checkout, not this worktree. The automated regression
uses the fixed fixture's equivalent pre-B3 dashboard wrapper so running the
suite does not require another checkout or change git state.

## Verification

| Command | Exact result |
| --- | --- |
| `npm run build` | Exit 0 |
| `npm run lint` | Exit 0; zero warnings/errors |
| `npm run typecheck` | Exit 0; all three TypeScript projects passed |
| `npm test` | Exit 0; 6,961 tests, 6,955 passed, 0 failed, 6 skipped; 140,237.4145 ms |
| `git diff --check` | Exit 0 |

The full-suite performance regressions also passed while other files ran.
These are contention-affected suite diagnostics, separate from the isolated
local-budget measurements above:

| Path | Advisories/row | Main-equivalent total wall | B3 total wall | Added wall | Added total CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| hydrated | 10 | 6.439 ms | 9.025 ms | 2.586 ms | 2.520 ms |
| hydrated | 50 | 34.249 ms | 44.362 ms | 10.112 ms | 12.810 ms |
| pipeline | 10 | 2.329 ms | 5.401 ms | 3.072 ms | 3.079 ms |
| pipeline | 50 | 13.745 ms | 21.063 ms | 7.318 ms | 3.908 ms |

No commit, stash or push was performed. Existing B1, F and B3 regressions were
retained and passed. The alias-cache fixture now decodes/re-encodes the persisted
text before removing a legacy alias field, preserving its original behavior
check through the real new cache representation.

