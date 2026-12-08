# Request correlation and terminal replies

Internal contract for Packageawy 1.0.5 stages F and B3. `REQUEST_FAMILIES` and
`REPLY_FLOWS` in `src/host/webviewProtocol.ts` are the compiler checked source
for action classification, progress and terminal reply families. The webview
validates reply envelopes against that matrix. W1 read-only deadlines and W2
liveness are separate stages and are not enabled here.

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
| Loading and refresh | ready, refresh, change-project / dashboard | ID, epoch, selected project | loading, scan-progress, stale | ready, empty, partial-error, fatal-error, refresh-failed, D | New ready retires epoch. Project change retires prior view. | F has no silence timer. D ends loading or refreshing with an unavailable error. Retry and existing project controls remain local choices. W1 adds Retry and Close after 45 s. |
| Upgrade targets | load-upgrade-targets / upgrade-targets | ID plus package and requestId | upgrade-targets-loading | upgrade-targets, upgrade-targets-error, D | New package, retry or dismissal retires old target owner. | F uses existing error state. Retry uses a fresh ID. W1 adds 45 s. |
| Upgrade analysis | upgrade, bulk-upgrade / upgrade-analysis | ID plus requestId and eventual analysisId | upgrade-analyzing, upgrade-analysis-partial, upgrade-targets-loading | upgrade-analysis, upgrade-error, upgrade-targets, upgrade-targets-error, D | New analysis/requestId, dismissal or project replacement wins. | F uses existing error state. Retry or Close. W1 adds 45 s. Busy refusal is a terminal error, never automatic replay. |
| Bulk removal preparation | bulk-remove / remove-analysis | ID, package set, eventual analysisId | remove-analyzing | remove-analysis, remove-error, D | New review or project retires old owner. | F uses existing error state. Review again or Close. W1 adds 45 s. |
| Smart Cleanup removal preparation | smart-cleanup-remove / remove-analysis | ID plus requestId, removalRequestId and canonical packages | remove-analyzing | remove-analysis, remove-error, D | Changed evidence or review generation retires old preparation. | F uses existing error state. Review again or Close. W1 adds 45 s. |
| Remediation analysis and retry | analyze-remediation, retry-remediation / remediation-analysis | ID plus package or host analysisId | remediation-analyzing | remediation-result, remediation-plan, remediation-error, remediation-unavailable, D | New analysis or plan supersedes the old owner. B1 missing-plan replies use the sent analysisId. | F uses existing error state. Retry gets a fresh ID. Close remains local. W1 adds 45 s. |
| Usage | where-used, reanalyze-usage / usage | ID plus package, projectId, dialog sessionId, attemptId and generation | usage-analyzing | usage-result, usage-error, D | B1 usage-superseded broadcasts transfer to the host replacement attempt and generation. Closed Manage or another package ignores replacement results. | F preserves B1 Checking usage and matching-generation acceptance. W1 adds 45 s to read-only waits. No automatic UI retry. |
| Cleanup usage leg | analyze-cleanup / cleanup | ID plus optional Smart Cleanup requestId | cleanup-analyzing | cleanup-result, cleanup-error, D | New review/project retires old leg. Host background cleanup is a broadcast. | F uses existing cleanup error. Retry or Close. W1 adds 45 s. |
| Cleanup metadata leg | analyze-smart-cleanup-metadata / cleanup-metadata | ID plus review requestId | smart-cleanup-metadata-analyzing | smart-cleanup-metadata-result, smart-cleanup-metadata-error, D | Exact review cancellation, retry or project change retires old leg. | F uses existing metadata error. Retry or Close. W1 adds 45 s. |
| Removal impact leg | analyze-removal-impact / removal-impact | ID plus requestId and canonical package set | removal-impact-analyzing | removal-impact-result, removal-impact-error, D | Changed package selection, review or dismissal wins. | F uses existing impact error. Retry or Close. W1 adds 45 s. |
| Enrichment retry | retry-upgrade-enrichment / enrichment | ID plus host refreshId and package | None | upgrade-enrichment-result, D | Only matching refreshId owns completion. New change/project supersedes old enrichment. | F awaits the actual retry terminal. D ends that enrichment with unavailable state. Retry is manual with a fresh ID. W1 adds 45 s. |
| Opening Undo | restore-smart-cleanup, inspect-recovery / undo | ID plus host backup analysisId or recovery target ID | None | recovery, smart-cleanup-backup, remove-error, D | Matching backup owner only. Dismissal or a new project retires display. | F ends unavailable opening feedback. Both opening requests use read-only outcome tracking. restore-smart-cleanup keeps its existing runtime change-start gate. W1 can query either opening attempt as read-only. |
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
