# Request correlation and terminal replies

Internal contract for Packageawy 1.0.5 stages F, B3 and W1. `REQUEST_FAMILIES` and
`REPLY_FLOWS` in `src/host/webviewProtocol.ts` are the compiler checked source
for action classification, progress and terminal reply families. The webview
validates reply envelopes against that matrix. W1 read-only deadlines are enabled. W2 change and recovery liveness remains a separate stage.

## Identity and delivery

Every webview post gets `request: { id, epoch }` in the shared bridge. IDs use a
random namespace per mount and an increasing counter. They are separate from
legacy `requestId`, analysis ID, refresh ID and B1 usage attempt and generation
fields. A retry always gets a fresh request ID, including status-query retries.
The host binds IDs process-wide to action, canonical mutation root and epoch.
Registration happens before the first await. Repeated known IDs only replay an
optional presentation or answer display-unavailable. Duplicate ready deliveries
share their original dispatch, including while it is still running. They never repeat work.

Each async request runs with its own context: ID, epoch, action, expected family
and project identity. There is no mutable current-request slot. The shared sink
attaches `delivery: { kind: 'reply', context }` to matching progress and terminal
messages before recording or serialization. Other messages carry
`delivery: { kind: 'broadcast', projectId, epoch }`. Cross-panel callbacks cannot
borrow the initiating panel's context. Shared usage progress subscribers bind
their originating request, even when another scan invokes them. Scheduled recovery
inspection and background cleanup explicitly run outside request context. B1 replacement usage remains a broadcast with its
own package, project, dialog session, generation and attempt identity. Its new
attempt cannot complete the original request.

Foreground cleanup subscribers each receive a terminal reply in their own request
context, including coalesced callers and callers without a legacy requestId.
The shared background result remains a separate broadcast.

The shared sink validates the envelope and payload with the webview's
`isHostToWebviewMessage` guard before marking an attempt answered, caching its
presentation, changing dashboard delivery state, recording integration events or
serializing. A plain-data check also rejects cycles, accessors, non-finite numbers
and values that JSON would silently change. Producer-identified dashboard rows
use a cheaper value/cycle check under the pipeline's plain-data invariant;
metadata, envelopes, coordinator state and unidentified data retain the deep
descriptor check (see `outbound-validation-performance.md`). Valid payloads retain their fields.
Invalid progress and broadcasts are dropped. An invalid terminal reply becomes
a validated `display-unavailable` for its request. Valid supplied status facts
are preserved, otherwise facts come from the authoritative history and current
admission. An unavailable facts lookup can only omit optional facts. Validation,
fallback construction and diagnostic logging never throw into a coordinator.

Diagnostics contain only an allowlisted status type, reply family (or broadcast)
and the field path `$`. The existing boolean guards report rejection of the whole
shape, so `$` deliberately identifies the root rather than guessing a nested
field. Payloads, request IDs, package names and exception messages are never logged.
Fault injection in the B3 regression tests wraps the real sink inside test files
only. It adds no production injection module or runtime switch.

The host issues a fresh epoch for each new ready ID and includes the epoch on
every dashboard snapshot, including fatal and empty snapshots. Changes and
recovery actions without the current epoch get a correlated stale-session before
handler work. A new panel, webview reload, extension restart or sidecar restart
therefore cannot replay a retired session's operation, even if history was evicted.
Read-only status queries can inspect retained outcomes across panel reloads.

Active operations stay retained. Completed operation IDs and small outcome records
are retained for the last 1024 operations. Evicting an operation also retires its
originating epoch if that epoch is still current. This closes the same-epoch
replay gap without an unbounded tombstone set. Status queries keep working, but
that panel needs a fresh ready before another change. Read-only attempts retain
the last 256 entries. Optional change presentations retain at most 32 replies and
256 KiB of UTF-8 JSON in total. Oversize replies keep their outcome record only.

## Outcome and admission

Operation records are written by the reservation or recovery boundary, separately
from the display cache. Outcomes are pending, settled, rejected-before-writing,
or unknown. A known failed or rolled-back task can be settled. Settled does not
mean success, and it does not imply admission is open. An unknown operation keeps
its existing ownership and recovery fences. Display-unavailable never settles,
cancels, releases, retries or starts recovery. Facts accompanying it remain facts.

`query-operation-status` carries its own `request.id` and names `operationId` and
`operationKind` (`change` or `read-only`). Its reply has two independent facts:

* `outcome`: pending, settled, rejected-before-writing or unknown for changes;
  running, answered or unknown for read-only attempts. Missing history answers unknown. Outcome lookup uses the process-wide operation ID
  independently of the currently selected root.
* `admission`: allowed or blocked, computed now from canonical root ownership,
  recovery state, runtime/protocol fences, epoch retirement and process restart
  fences. Cached success and missing history never open admission.

Queries are read-only and bypass change fencing. They do not claim or release an
owner, inspect recovery files, launch installs or reconstruct a missing result.
A status query does not reuse the operation's ID as its own attempt ID.

## Waiting-flow matrix

In this table, **ID** means the new `request.id` and **D** means the common terminal
`display-unavailable`, `stale-session` or `request-rejected`. B1 and legacy payload
correlation stays alongside the new context. Any matching terminal completes only
that request. Unsolicited broadcasts do not complete a request.

| Waiting flow | Requests and family | Attempt and existing identity | Progress | Terminal replies | Supersession | Timeout state and allowed actions |
| --- | --- | --- | --- | --- | --- | --- |
| Loading and refresh | ready, refresh, change-project / dashboard | ID, epoch, selected project | loading, scan-progress, stale | ready, empty, partial-error, fatal-error, refresh-failed, D | New ready retires epoch. Project change retires prior view. | D ends loading or refreshing with an unavailable error. W1 ends 45 s of silence with Not available right now, Retry and local Close. Existing rows remain visible on refresh. |
| Upgrade targets | load-upgrade-targets / upgrade-targets | ID plus package and requestId | upgrade-targets-loading | upgrade-targets, upgrade-targets-error, D | New package, retry or dismissal retires old target owner. | F uses existing error state. Retry uses a fresh ID. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Upgrade analysis | upgrade, bulk-upgrade / upgrade-analysis | ID plus requestId and eventual analysisId | upgrade-analyzing, upgrade-analysis-partial, upgrade-targets-loading, upgrade-targets, upgrade-targets-error | upgrade-analysis, upgrade-error, D | New analysis/requestId, dismissal or project replacement wins. | F uses existing error state. Retry or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. Busy refusal is a terminal error, never automatic replay. |
| Bulk removal preparation | bulk-remove / remove-analysis | ID, package set, eventual analysisId | remove-analyzing | remove-analysis, remove-error, D | New review or project retires old owner. | F uses existing error state. Review again or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Smart Cleanup removal preparation | smart-cleanup-remove / remove-analysis | ID plus requestId, removalRequestId and canonical packages | remove-analyzing | remove-analysis, remove-error, D | Changed evidence or review generation retires old preparation. | F uses existing error state. Review again or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Remediation analysis and retry | analyze-remediation, retry-remediation / remediation-analysis | ID plus package or host analysisId | remediation-analyzing | remediation-result, remediation-plan, remediation-error, remediation-unavailable, D | New analysis or plan supersedes the old owner. B1 missing-plan replies use the sent analysisId. | F uses existing error state. Retry gets a fresh ID. Close remains local. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Usage | where-used, reanalyze-usage / usage | ID plus package, projectId, dialog sessionId, attemptId and generation | usage-analyzing | usage-result, usage-error, D | B1 usage-superseded broadcasts transfer to the host replacement attempt and generation. Closed Manage or another package ignores replacement results. | F preserves B1 Checking usage and matching-generation acceptance. W1 watches foreground attempts and B1 host replacement attempts independently for 45 s of silence. No automatic UI retry. |
| Cleanup usage leg | analyze-cleanup / cleanup | ID plus optional Smart Cleanup requestId | cleanup-analyzing | cleanup-result, cleanup-error, D | New review/project retires old leg. Host background cleanup is a broadcast. | F uses existing cleanup error. Retry or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Cleanup metadata leg | analyze-smart-cleanup-metadata / cleanup-metadata | ID plus review requestId | smart-cleanup-metadata-analyzing | smart-cleanup-metadata-result, smart-cleanup-metadata-error, D | Exact review cancellation, retry or project change retires old leg. | F uses existing metadata error. Retry or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Removal impact leg | analyze-removal-impact / removal-impact | ID plus requestId and canonical package set | removal-impact-analyzing | removal-impact-result, removal-impact-error, D | Changed package selection, review or dismissal wins. | F uses existing impact error. Retry or Close. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Enrichment retry | retry-upgrade-enrichment / enrichment | ID plus host refreshId and package | None | upgrade-enrichment-result, D | Only matching refreshId owns completion. New change/project supersedes old enrichment. | F awaits the actual retry terminal. D ends that enrichment with unavailable state. Retry is manual with a fresh ID. W1 ends 45 s of silence with Not available right now, Retry and local Close. |
| Opening Undo | restore-smart-cleanup, inspect-recovery / undo | ID plus host backup analysisId or recovery target ID | None | recovery, smart-cleanup-backup, remove-error, D | Matching backup owner only. Dismissal or a new project retires display. | F ends unavailable opening feedback. Both opening requests use read-only outcome tracking. restore-smart-cleanup keeps its existing runtime change-start gate. W1 watches and queries either opening attempt as read-only. Silence ends opening feedback with Retry and local Close. |
| Upgrade change | confirm-upgrade, use-smart-plan / upgrade-change | Operation ID, epoch and analysisId | dependency-task | upgrade-result, upgrade-error, upgrade-analysis-stale, D | Never superseded into another execution. Dismissal only retires its display. | F adds no change timer. D shows Close review, Check status and Show log. Dependency changes stay blocked until a matching query reports allowed. W2 adds 60 s and sequenced liveness. |
| Removal change | confirm-remove / remove-change | Operation ID, epoch and analysisId | remove-progress, dependency-task | remove-result, remove-error, D | Never replayed. Local dismissal never calls cancel-remove. | Same mandatory F controls. W2 adds the change watchdog. |
| Remediation change | confirm-remediation / remediation-change | Operation ID, epoch and analysisId | remediation-applying, dependency-task | remediation-apply-result, remediation-stale, remediation-error, remediation-unavailable, D | Never replayed. Old analysis IDs cannot finish a newer local review. | Same mandatory F controls. W2 adds the change watchdog. |
| Recovery action | start-recovery, apply-recovery, dismiss-recovery / recovery | Operation ID, epoch and current recovery mutation root | dependency-task | recovery, D | Never replayed. A close is local and cannot apply, dismiss or cancel recovery. | Same mandatory F controls. Existing recovery facts remain intact. W2 later joins the complete recovery lifecycle to liveness. |
| Status query | query-operation-status / operation-status | Fresh query ID plus operationId and operationKind | None | operation-status, D | Only matching query ID, operation ID, project and epoch can update its blocker. | F bounds each manual check to 15 s, then Status unavailable. Late answers after that deadline are ignored. Check status starts a fresh query. Show log and local Close review remain available. |

## Mandatory unavailable-change controls

A replacement display shows Result display unavailable and preserves any supplied
outcome/admission facts. It never enters OUTCOME_UNKNOWN handling. The old local
busy review is replaced without sending a cancel. Close review dismisses that
review locally and leaves a status banner while changes remain blocked. Check
status sends one bounded query and does not extend its deadline for unrelated
messages. Only its matching answer reporting admission allowed removes this
blocker. An older query cannot remove a newer operation's blocker. Show log is
available throughout. Existing host recovery or runtime fences still apply even
when this display blocker is cleared.

## W1 read liveness and maximum lifetimes

`READ_LIFETIMES_MS` in `webviewProtocol.ts` is shared by the host and webview.
Every pending read handler gets a small `request-liveness` reply every **15 s**
from `RequestDelivery`, including controller lookup, queued work, discovery and
long resolver awaits. The envelope carries the original attempt's ID, action,
family, epoch and project; its positive sequence increases within that attempt.
The timer captures only that context and scalar bookkeeping. It never traverses,
clones or retains scan rows, metadata, analysis results or other large payloads.
Only a strictly newer sequence accepted by F extends the 45 s silence window.
Duplicate, older, unrelated, retired and broadcast signals cannot renew it.
Stage progress remains supported; no stage has to implement its own heartbeat.

| Read-only family | Maximum lifetime | Basis |
| --- | --- | --- |
| dashboard | 10 minutes | Project discovery plus dependency, registry and advisory scans. |
| usage (including queued B1 replacement) | 10 minutes | Source/config discovery and up to 6000 source files (`usageAnalyzer.ts`), including queue time. |
| cleanup | 10 minutes | The same shared source scan across direct dependencies. |
| removal-impact | 10 minutes | Source, configuration and stylesheet analysis for the selected packages. |
| upgrade-analysis | 5 minutes | Isolated resolver steps allow 120 seconds each (`upgradeAssistantCoordinator.ts:1705`); allow preparation and graph work around them. |
| remove-analysis | 5 minutes | Project loading, graph and removal preflight; no installation is executed. |
| remediation-analysis | 5 minutes | Preparation plus the existing 120-second resolver (`upgradeAssistantCoordinator.ts:2837`). |
| upgrade-targets | 3 minutes | Registry target discovery, beyond the HTTP client's 10-second per-request timeout. |
| cleanup-metadata | 3 minutes | Installed-version fetches in the existing pool of eight; allow multiple 10-second HTTP request waves. |
| enrichment | 3 minutes | Read-only derived-data refresh using the same bounded network paths. |
| undo | 3 minutes | Opening a retained backup or inspecting recovery; no recovery action is started. |
| operation-status | 15 seconds | Fixed existing query deadline; no heartbeat. |

These are maximum display budgets, not guarantees that every project finishes in
that time. They do not alter analyzer, resolver, network, reservation, mutation or
recovery limits. Host heartbeats stop at the lifetime, on terminal delivery or
handler settlement (including rejection), exact teardown, same-family supersession,
epoch replacement and panel dispose. The webview independently expires the display
at the maximum lifetime even if stage progress or successful reconciliation keeps
arriving. Neither progress nor resume resets this budget. Wall and monotonic bounds
prevent a suspended or clock-adjusted process from waiting indefinitely; hidden
screens apply the budget on resume or the next received reply. Expiry shows the existing unavailable state
without cancelling or releasing host work.

B1 registers each replacement in the bounded read-attempt history **before**
announcing supersession, so a queued generation already reports running. Completion,
failure, replacement by a newer generation, foreground takeover and disposal settle
its retained record as answered. Its small heartbeat uses the host-issued attempt
ID; the existing B1 result and supersession broadcasts retain their correlation.
A retired usage display cannot accept further supersession chains. Explicit retry
or a new dialog establishes fresh ownership.

## W1 display deadlines and resume

`webview/src/pendingRequests.ts` is the single pending read helper. The bridge
registers ownership before posting, including status queries. The identity layer
retires superseded read displays even if their host reply was already answered.
The helper completes only for the matching terminal family. Progress extends the
45 s silence deadline only after F accepts the same request identity, action,
project and epoch. Broadcast activity never extends a foreground request.
Publisher target lists received during upgrade analysis are progress, not its final
answer. They cannot finish that watchdog or mark its host attempt answered.
Speculative dashboard startup binds its remaining delivery to the ready subscriber
instead of publishing an uncorrelated final snapshot.

The helper invokes the existing unavailable error transitions in App. A local
notice offers Retry and Close inside the current dialog, or on the dashboard.
Retry is manual and uses a new wire ID and the flow's existing ownership setup.
Timeout and local Close never call a host cancel, release ownership, claim an
outcome, or start recovery. A reservation retained by an earlier analysis can
refuse Retry with the existing correlated busy reply. That reply ends the new
wait and shows its reason. Smart Cleanup's two analysis legs retain separate
watchdogs. Retrying an unavailable cleanup analysis starts a fresh combined review
with fresh IDs and current evidence. Retrying removal preparation revalidates the
selected actions through the existing preflight.

B1 `usage-superseded` transfers the display watchdog to its host-issued attempt ID
and generation without posting another scan. Only matching replacement progress
extends that display. A missing replacement status history answers unknown and
ends reconciliation as unavailable. After timeout, dismissal or a manual retry,
late replacement broadcasts cannot change that display. Retired ownership also
rejects a delayed supersession announcement and subsequent source-save chains.

Both document visibility and host visibility must be visible to process silence
limits. VS Code sends its panel's initial visibility on ready and subsequent
view-state changes. JetBrains sends Swing content showing changes, initial page
load visibility and visibility again on ready. These small native transport signals
are separate from coordinator replies and contain only a boolean visibility value.

A 1 s tick compares `Date.now()` and `performance.now()`. A monotonic tick gap over
5 s or a wall step more than 5 s beyond the monotonic step starts reconciliation
before considering overdue silence deadlines. A clock jump starts reconciliation for the silence window; the fixed maximum
lifetime still bounds the original read. Each pending read receives one F status query with a fresh ID.
Existing queries are coalesced rather than recursively querying queries. A running
answer gives the original read a fresh 45 s silence window within its unchanged
maximum lifetime. Answered or unknown history,
unavailable display, and a missing reconciliation answer end the display as
unavailable because a status fact cannot reconstruct a lost presentation.

Before the first ready snapshot establishes the session and project, reconciliation
may query only this panel's **current ready attempt** using `awaiting-ready` and
`unselected`. The host binds this bootstrap exception to its current ready ID;
other reads, old ready attempts, changes and recovery actions still require the
normal epoch checks. A successful bootstrap status answer reports running without
rotating the epoch or replaying ready. The eventual ready snapshot establishes the
normal session/project identity.

Reconciliation has a separate fixed 15 s limit. Original progress does not extend
it. Repeated suspend gaps cannot keep that query alive forever. Manual F status
checks use the same helper with their own 15 s deadline and retain Status
unavailable and all mandatory change-display controls. Query answers after their
limit, supersession, dismissal, project replacement or unmount cannot restore an
old review or clear a newer blocker. W1 introduces no change or recovery watchdog.

Regression coverage: `read-liveness.test.mjs` connects fake host clocks to the
pending-read helper for every read family, lifetime expiry, sequenced signals,
teardown and bounded replacement history. `read-watchdogs-app.test.mjs` uses the real App bridge,
DashboardPanel, request history and coordinators with distinct raw and hashed wire
project IDs. Transport loss happens after host bookkeeping. `request-clock.mjs`
controls webview wall time, monotonic time and scheduled callbacks. Boundary,
suspend and ownership tests also run directly against the helper. Native bridge
contracts execute the VS Code adapter and JetBrains injected receiver. A live JCEF
window still belongs to the release gate.
