import { isRequestTrace, type RequestTrace } from './requestTrace.js';
import { isKevMatch, isKevPresentation, type KevPresentation } from './kevPresentation.js';
/**
 * The postMessage contract between the extension host and the webview.
 *
 * Two hard constraints on this file:
 *
 *  1. **No `vscode` import, ever.** The webview bundle imports the guards below
 *     as real runtime values, and it runs in a browser context where the
 *     `vscode` module does not exist. Adding an import here would pull the
 *     extension host API into the browser bundle and break it at load time.
 *  2. **Everything crossing the boundary is plain JSON.** postMessage
 *     structured-clones its payload, so class instances arrive as bare objects
 *     with their prototype stripped: a `FetchError` would lose `.retryable`
 *     and its `instanceof` identity. Errors are therefore flattened to
 *     `{ code, message }` before they get here (see dashboardData.ts), which
 *     also keeps error internals from leaking into the UI layer.
 *
 * Both sides validate with the guards below before acting on a message. The
 * webview is a separate security context. A message arriving on `window` is
 * not necessarily one we sent.
 */

import { isUndoOperation, isRecoveryReinstall, type UndoOperation, type RecoveryReinstall } from './recoveryCopy.js';

import type {
  Advisory,
  AttributedAdvisory,
  KevMatch,
  PackageRow,
  PatchedVersionResult,
  RemovalAssessment,
  RemovalEvidence,
  RemovalEvidenceKind,
  ScanDataAvailability,
  Severity,
} from '../core/types.js';
import type { DependencyFinding } from '../core/hygiene/types.js';
import type { DependencyReference, DependencyUsageResult } from '../core/usage/types.js';
import { RUNTIME_ERROR_CODE, RUNTIME_ERROR_TEXT } from '../core/diagnostics.js';
import {
  isAbsentOr,
  isAdvisory,
  isAttributedAdvisory,
  isDependencyFinding,
  isPackageRows,
  isPatchedVersionResult,
  isProtocolError,
  isRecord,
  isScanDataAvailability,
} from '../core/validation.js';
import type { ProtocolError } from '../core/validation.js';
import { isAuditUnavailableReason } from '../core/diagnostics.js';
import type { AuditUnavailableReason } from '../core/diagnostics.js';
import { MAX_BULK_REMOVE_CHANGES, MAX_BULK_UPGRADE_CHANGES } from '../core/upgrade/validate.js';

/**
 * The wire shapes below (`CompatibilityFinding`, `ResolverVerification`,
 * `SecurityOutcome`, `UpgradeAnalysisPresentation`, ...) are deliberately
 * declared here rather than imported from their core/host equivalents
 * (src/core/compatibility/types.ts, src/core/advisories/securityOutcome.ts,
 * src/host/upgradeAnalysisPresentation.ts). Those modules are reachable
 * (transitively, via `import type`) from src/core/registry/versions.ts,
 * which does a real value import of src/core/registry/http.ts: Node-only
 * code (node:https, Buffer, ...) with no types under the webview's DOM-only
 * tsconfig. `import type` does not prevent tsc from adding that whole file
 * to the program for type-checking, so importing any of those types here
 * would break the webview typecheck even though nothing at runtime would
 * actually execute. Declaring independent, structurally-identical wire types
 * keeps this file's "no Node-reachable import" constraint honest. Host code
 * that builds an UpgradeAnalysisPresentation (upgradeAnalysisPresentation.ts)
 * imports these types from here instead, and TypeScript's structural typing
 * means no explicit conversion is needed since the shapes match field-for-field.
 */
export type CompatibilityStatus = 'compatible' | 'warning' | 'conflict' | 'unknown';
export type CompatibilityCompleteness = 'complete' | 'partial';
export type CompatibilityFindingKind =
  | 'peer-compatible'
  | 'peer-incompatible'
  | 'peer-missing'
  | 'optional-peer-missing'
  | 'invalid-peer-range'
  | 'metadata-unavailable'
  | 'graph-metadata-incomplete'
  | 'major-version-change';

export interface CompatibilitySubject {
  name: string;
  version: string | null;
  nodeId: string | null;
}

export interface PeerRequirement {
  name: string;
  range: string;
  optional: boolean;
}

export interface DependencyRelation {
  kind: 'direct' | 'transitive' | 'peer';
  nodeIds: string[];
  packageNames: string[];
}

export interface CompatibilityFinding {
  id: string;
  kind: CompatibilityFindingKind;
  status: CompatibilityStatus;
  source: 'static';
  subject: CompatibilitySubject;
  requirement?: PeerRequirement;
  observedVersion?: string | null;
  relation: DependencyRelation;
  explanation: string;
}

export type SupportedPackageManager = 'npm' | 'pnpm';

export interface ResolverVerification {
  status: CompatibilityStatus;
  completeness?: CompatibilityCompleteness;
  packageManager: SupportedPackageManager;
  packageManagerVersion: string | null;
  code: string;
  explanation: string;
}

export type SecurityOutcomeStatus = 'resolved' | 'remains' | 'unknown' | 'not-applicable';

export interface RemainingVulnerability {
  advisory: Advisory;
  flaggedPackage: string;
  path: string[];
  status: 'remains' | 'unknown';
  resolvedVersion: string | null;
  patchedVersion: PatchedVersionResult;
  kevMatch?: KevMatch;
}

export interface VulnerabilityContext {
  advisory: Advisory;
  flaggedPackage: string;
  flaggedVersion: string | null;
  /** Patch metadata for the flagged package only, never a direct-root target. */
  patchedVersion: PatchedVersionResult;
  primaryPath: { nodes: Array<{ packageName: string; version: string | null }> };
  paths: Array<{ nodes: Array<{ packageName: string; version: string | null }> }>;
  pathsTruncated?: boolean;
  directRoots: Array<{ packageName: string; version: string | null; pathCount: number }>;
  provenResolution: {
    directDependencyChanges: Array<{ packageName: string; fromVersion: string | null; targetVersion: string }>;
  } | null;
  kevMatch?: KevMatch;
}

export interface SecurityOutcome {
  status: SecurityOutcomeStatus;
  resolvedAdvisories: AttributedAdvisory[];
  remaining: RemainingVulnerability[];
  introduced?: RemainingVulnerability[];
  checkState?: 'complete' | 'unavailable' | 'off';
  /** Upgrade review only: known vulnerabilities elsewhere in the project that this upgrade does not touch. Never counted as remaining. */
  unaffectedElsewhereCount?: number;
  /** Upgrade review only: findings before the upgrade that this review covers, fixed ones included. */
  beforeCount?: number;
  /** Optional richer graph context. Older/remediation outcomes remain protocol-compatible without it. */
  contexts?: VulnerabilityContext[];
}

export type DependencyClassification = 'prod' | 'dev' | 'optional';

/**
 * The result of a "Analyze remediation" run for one transitive vulnerability
 *. See resolveRemediationRequest (src/core/advisories/remediationRequest.ts)
 * and handleAnalyzeRemediation (upgradeAssistantCoordinator.ts). Reuses
 * `SecurityOutcomeStatus`'s vocabulary rather than inventing another;
 * `'not-applicable'` never appears here since this flow only ever runs for a
 * row that already has attributed advisories.
 */
export type RemediationOutcomeStatus = 'resolved' | 'remains' | 'unknown';

export interface RemediationResult {
  status: RemediationOutcomeStatus;
  /** Full before/after detail: reused as-is so the UI never has to construct its explanation of what changed. */
  security: SecurityOutcome;
}

/**
 * A display-only summary of one host-proven transitive lockfile change. A
 * package can have more than one installed instance, so the wire contract
 * deliberately carries sets of before/after versions and every affected
 * dependency path instead of flattening the result into a misleading X -> Y
 * scalar. None of these values ever cross back into an execution request.
 */
export interface TransitiveRemediationChange {
  packageName: string;
  fromVersions: string[];
  toVersions: string[];
  affectedPaths: string[][];
  targeted: boolean;
}

/** A bounded advisory fact used by the remediation review and final result. */
export interface TransitiveRemediationAdvisorySummary {
  advisoryId: string;
  identifiers: string[];
  title: string;
  severity: Severity;
  flaggedPackage: string;
  affectedPaths: string[][];
  kevMatch?: KevMatch;
}

export type TransitiveRemediationPlanOutcome = 'full' | 'partial' | 'no-fix' | 'unsafe' | 'unavailable';

/**
 * Host-owned, immutable review material. `analysisId` is the only execution
 * authority the webview can return. The file and version fields are facts for
 * presentation only. Confirm/cancel/retry never echo them back to the host.
 */
export interface TransitiveRemediationPlanSummary {
  analysisId: string;
  rootPackage: string;
  currentVersion: string;
  outcome: TransitiveRemediationPlanOutcome;
  explanation: string;
  generatedAt: string;
  expiresAt: string;
  packageManager: SupportedPackageManager | null;
  packageManagerVersion: string | null;
  lifecycleScriptsEnabled: boolean;
  directRootUnchanged: boolean;
  files: {
    manifestPath: string;
    lockfilePath: string;
    manifestChanged: boolean;
    lockfileChanged: boolean;
  };
  changes: TransitiveRemediationChange[];
  resolvedAdvisories: TransitiveRemediationAdvisorySummary[];
  remainingAdvisories: TransitiveRemediationAdvisorySummary[];
  introducedAdvisories: TransitiveRemediationAdvisorySummary[];
  blockingReasons: string[];
  verification: UpgradeAnalysisVerification;
}

export type TransitiveRemediationProgressPhase =
  | 'preparing'
  | 'installing'
  | 'verifying-security'
  | 'verifying-project'
  | 'rolling-back';

export type TransitiveRemediationApplyOutcome =
  | 'verified'
  | 'partial'
  | 'rolled-back'
  | 'cancelled'
  | 'unverified'
  | 'recovery-required';

export interface TransitiveRemediationApplyResult {
  checks?: ProjectCheckResult[];
  /** No project scripts were selected for this change. */
  noProjectChecks?: true;
  /** Exact retained transaction, offered only while its validated backup is available. */
  undoId?: string;
  outcome: TransitiveRemediationApplyOutcome;
  reason?: 'install-inputs-changed';
  message: string;
  verification: 'passed' | 'not-configured' | 'failed' | 'not-run' | 'unavailable';
  rollback: 'not-needed' | 'succeeded' | 'failed' | 'conflict';
  resolvedAdvisories: TransitiveRemediationAdvisorySummary[];
  remainingAdvisories: TransitiveRemediationAdvisorySummary[];
  introducedAdvisories: TransitiveRemediationAdvisorySummary[];
}

/**
 * The on-demand usage-analysis result for one package, plus the opaque
 * `usageId` future `open-usage-reference` requests must present. See
 * src/host/usage/usageReferenceStore.ts for the trust boundary this exists
 * for. `result.references` carry a display-only `filePath`/`line`/`column`;
 * the actual "Open file" action never trusts those directly (see
 * `open-usage-reference` below).
 */
export interface UsageAnalysisResult {
  usageId: string;
  result: DependencyUsageResult;
  /** ISO timestamp after which this session cache entry must be treated as stale. */
  cacheExpiresAt: string;
  fromCache: boolean;
}

export interface UpgradeAnalysisSmartPlanChange {
  packageName: string;
  currentVersion: string;
  targetVersion: string;
}

export interface UpgradeAnalysisChange extends UpgradeAnalysisSmartPlanChange {
  classification: DependencyClassification;
  majorUpdate: boolean;
}

export interface UpgradeAnalysisSmartPlan {
  changes: UpgradeAnalysisSmartPlanChange[];
  reasonFindingIds: string[];
}

/**
 * `suggestedScriptNames` are host-detected package scripts offered as
 * unchecked, one-run opt-ins when nothing is configured. A confirm message
 * may echo a subset back. The host accepts only names it suggested.
 */
export type UpgradeAnalysisVerification =
  | { configured: true; scriptNames: string[] }
  | { configured: false; suggestedScriptNames: string[] };

/** Most suggestions an analysis carries, and most names a confirm message may echo back. */
export const MAX_VERIFICATION_SUGGESTIONS = 4;
export const MAX_CONFIRM_VERIFICATION_SCRIPTS = 8;
const MAX_SCRIPT_NAME_LENGTH = 128;

/**
 * Optional fields on every confirm message whose run can include
 * verification. Only a filter over the analysis's own suggestions. See
 * src/host/verificationOptIn.ts.
 */
export interface ConfirmVerificationOptIn {
  verificationScripts?: string[];
  rememberVerificationScripts?: boolean;
}

export interface UpgradeAnalysisFiles {
  manifestPath: string;
  lockfilePath: string;
  rollbackAvailable: boolean;
}

export interface UpgradeAnalysisCompatibility {
  status: CompatibilityStatus;
  completeness: CompatibilityCompleteness;
  findings: CompatibilityFinding[];
  resolverVerification?: ResolverVerification;
}

export type ProjectCompatibilityConfidence = 'confirmed' | 'likely' | 'review';
export type ProjectCompatibilityCategory =
  | 'import'
  | 'private-api'
  | 'runtime'
  | 'config'
  | 'script'
  | 'tooling'
  | 'compiler'
  | 'framework-migration';

export interface ProjectCompatibilityEvidence {
  kind:
    | 'source-reference'
    | 'package-script'
    | 'project-engine'
    | 'runtime-version'
    | 'target-metadata'
    | 'target-package-surface'
    | 'manifest-dependency'
    | 'project-config';
  filePath?: string;
  line?: number;
  column?: number;
  snippet?: string;
  context?: string;
  specifier?: string;
  /** Existing UsageReferenceStore trust tuple. Display paths never authorize navigation. */
  usageId?: string;
  referenceIndex?: number;
}

export interface ProjectCompatibilityFinding {
  id: string;
  category: ProjectCompatibilityCategory;
  confidence: ProjectCompatibilityConfidence;
  packageName: string;
  targetVersion: string;
  title: string;
  explanation: string;
  migrationHint?: string;
  evidence: ProjectCompatibilityEvidence[];
  source: 'generic' | 'framework-rule';
  ruleId?: string;
}

export interface ProjectCompatibilityAnalyzerResult {
  analyzerId: string;
  status: 'complete' | 'partial' | 'unavailable' | 'cancelled';
  findings: ProjectCompatibilityFinding[];
  unavailableReason?: string;
  durationMs?: number;
}

export interface ProjectCompatibilityAnalysis {
  identity: {
    packageName: string;
    currentVersion: string;
    targetVersion: string;
    requestId: string;
    sourceFingerprint: string;
  };
  analyzers: ProjectCompatibilityAnalyzerResult[];
  findings: ProjectCompatibilityFinding[];
  startedAt: string;
  completedAt: string;
}

export interface UpgradeAnalysisPresentation {
  analysisId: string;
  /** ISO timestamp this analysis was produced: the basis for the Upgrade review panel's one-hour soft age hint. Structural staleness is signalled separately by `upgrade-analysis-stale`. */
  analyzedAt: string;
  /** Exact host retention deadline. At/after this instant execution is no longer available and the review must be re-analyzed. */
  expiresAt: string;
  package: string;
  currentVersion: string;
  targetVersion: string;
  classification: DependencyClassification;
  majorUpdate: boolean;
  /** Every host-validated change in the requested coordinated proposal. */
  changes: UpgradeAnalysisChange[];
  compatibility: UpgradeAnalysisCompatibility;
  projectCompatibility: ProjectCompatibilityAnalysis;
  security: SecurityOutcome | null;
  smartPlan: UpgradeAnalysisSmartPlan | null;
  verification: UpgradeAnalysisVerification;
  files: UpgradeAnalysisFiles;
}

/** One bounded, host-derived version choice for Manage's Upgrade review. */
export interface UpgradeTargetOption {
  version: string;
  channel: 'stable' | 'prerelease';
  labels: Array<'recommended' | 'lts' | 'latest' | 'security-fix'>;
}

export interface UpgradeTargetOptions {
  recommendedVersion: string | null;
  options: UpgradeTargetOption[];
  truncated: boolean;
  /** Only the tagged releases could be loaded (the full version list failed). */
  tagsOnly?: true;
}

export interface UpgradeResultChange {
  packageName: string;
  previousVersion: string;
  requestedVersion: string;
  currentVersion: string | null;
  declaredRange: string | null;
  classification: DependencyClassification | null;
}

/**
 * Evidence-backed result of a completed upgrade transaction. `install`
 * reports the VS Code task process result. `application` is a separate fresh
 * package.json/lockfile confirmation. `verification` only reports configured
 * checks that actually ran. Derived registry/security data is intentionally
 * absent and must be treated as refreshing until a new dashboard snapshot.
 */
/** Command exit observations only. Output remains in the editor console. */
export interface ProjectCheckResult {
  id: string;
  kind: 'install' | 'script';
  scriptName?: string;
  command: string;
  status: 'passed' | 'failed' | 'not-run' | 'no-script' | 'unknown';
  exitCode?: number;
  reason?: string;
  message?: string;
  terminalAvailable?: boolean;
}

export interface UpgradeResultPresentation {
  checks?: ProjectCheckResult[];
  /** Exact retained transaction, offered only while its validated backup is available. */
  undoId?: string;
  package: string;
  /** Host-minted correlation id for the exact targeted enrichment lifecycle following this result. */
  refreshId: string;
  install: 'succeeded' | 'failed';
  application: 'applied' | 'unconfirmed' | 'rolled-back';
  rollback?: 'not-needed' | 'succeeded' | 'conflict' | 'failed';
  /** Rollback failure details or reinstall guidance, supplied by the host. */
  rollbackMessage?: string;
  verification: 'passed' | 'not-configured' | 'failed' | 'not-run';
  /** Script presence in the host-read, reviewed manifest, independent of selected checks. */
  projectScriptsPresent?: boolean;
  changes: UpgradeResultChange[];
  refreshingDerivedData: boolean;
}

/**
 * One stage of a progressive Upgrade review analysis. See
 * upgradeAssistantCoordinator.ts's `handleAnalyzeUpgradeRequests`. Each kind
 * is sent at most once per analysis attempt (correlated by the attempt's
 * `requestId`, not `analysisId`: no `analysisId` exists yet while these are
 * still arriving): `overview`, `compatibility`, and `security` are always
 * sent exactly once on a successful attempt. `smart-plan` is sent at most
 * once and never sent at all when `compatibility`'s status isn't
 * `'conflict'`: its absence is meaningful (there is nothing to plan), not
 * an oversight the webview should keep waiting on. This type intentionally
 * mirrors the field groupings already inside `UpgradeAnalysisPresentation`
 * rather than inventing a second vocabulary: a section's payload is always
 * exactly the same shape the final, complete presentation would carry for
 * that field.
 */
export type UpgradeAnalysisPartialSection =
  | {
      kind: 'overview';
      currentVersion: string;
      targetVersion: string;
      classification: DependencyClassification;
      majorUpdate: boolean;
      changes: UpgradeAnalysisChange[];
      verification: UpgradeAnalysisVerification;
      files: UpgradeAnalysisFiles;
    }
  | { kind: 'compatibility'; compatibility: UpgradeAnalysisCompatibility }
  /** May arrive more than once as fast/medium/deep analyzers settle. The latest identity-matching value replaces the previous one. */
  | { kind: 'project-compatibility'; projectCompatibility: ProjectCompatibilityAnalysis }
  | { kind: 'security'; security: SecurityOutcome | null }
  | { kind: 'smart-plan'; smartPlan: UpgradeAnalysisSmartPlan | null };

export interface RemoveAnalysisChange {
  packageName: string;
  classification: DependencyClassification;
  /**
   * Other still-kept declared dependencies whose subtree still resolves
   * through this package, per the dependency graph: a non-blocking
   * warning surfaced honestly, never a hard block on a removal the user
   * explicitly asked for. Empty when nothing else depends on it.
   */
  stillRequiredBy: string[];
}

/** Same shape as UpgradeAnalysisFiles: a removal is the same manifest+lockfile transaction, just staged by deletion instead of version replacement. */
export interface RemoveAnalysisFiles {
  manifestPath: string;
  lockfilePath: string;
  rollbackAvailable: boolean;
}

/**
 * One package's removal-impact preview, from the batched `analyze-removal-impact`
 * flow. See src/host/usage/usageCoordinator.ts's handleAnalyzeRemovalImpact.
 * `usageId` is the same opaque, host-issued id `usage-result` already uses
 * (src/host/usage/usageReferenceStore.ts): "View references" on a
 * source-reference evidence entry opens through the existing
 * `open-usage-reference` trust boundary, never a new one.
 *
 * The preview is read-only. Generic `bulk-remove` remains independent and
 * re-validates everything fresh from disk; Smart Cleanup additionally binds
 * `smart-cleanup-remove` to this host-owned evidence and revokes that authority
 * on source/config changes. Both paths still use the same single-use removal
 * analysis and transaction. See UpgradeAssistantCoordinator.
 */
export interface RemovalImpactAssessment {
  packageName: string;
  assessment: RemovalAssessment;
  usageId: string;
}

export interface RemoveAnalysisPresentation {
  analysisId: string;
  /** Host-minted analysis completion time, used only for freshness messaging. */
  analyzedAt: string;
  /** Hard authorization expiry. Confirmation still performs authoritative source revalidation. */
  expiresAt: string;
  package: string;
  /** Every host-validated package in the requested coordinated removal. */
  changes: RemoveAnalysisChange[];
  /** Same policy/shape as an upgrade's verification: post-removal scripts run the same way a coordinated upgrade's do. */
  verification: UpgradeAnalysisVerification;
  files: RemoveAnalysisFiles;
}

export type SmartCleanupCompletionMetricId =
  | 'dependencies'
  | 'deprecated-dependencies'
  | 'vulnerable-dependencies'
  | 'advisory-findings';

export interface SmartCleanupCompletionMetricPresentation {
  id: SmartCleanupCompletionMetricId;
  label: string;
  before: number;
  after: number;
  detail: string;
}

export interface SmartCleanupAdvisoryOutcomePresentation {
  sourceId: string;
  identifiers: string[];
  flaggedPackage: string;
  severity: 'critical' | 'high' | 'moderate' | 'low' | 'info';
  title: string;
}

export interface SmartCleanupCompletionPresentation {
  status: 'verified' | 'partial' | 'stale';
  metrics: SmartCleanupCompletionMetricPresentation[];
  removedAdvisories: SmartCleanupAdvisoryOutcomePresentation[];
  introducedAdvisories: SmartCleanupAdvisoryOutcomePresentation[];
  completedActionIds: string[];
  skippedActionIds: string[];
  failedActionIds: string[];
  reason?: string;
}

/**
 * Terminal, host-owned result for a coordinated removal. The dashboard reload
 * remains the authority for the new dependency/security facts. This message
 * only tells a guided workflow whether the transaction was kept or restored.
 */
/** Transaction phases a confirmed removal reports while it runs, in order. */
export type RemoveProgressPhase = 'installing' | 'verifying' | 'refreshing';

export interface RemovalFailureDetails {
  /** Missing only for older hosts. Never infer a clean stop from an error code. */
  completion?: import('./upgradeTransaction.js').TransactionCompletion;
  analysisId: string;
  packages: string[];
  checks: ProjectCheckResult[];
  install: string;
  verification: string;
  rollback: string;
}

export interface RemoveResultPresentation {
  checks?: ProjectCheckResult[];
  /** Exact retained transaction, offered only while its validated backup is available. */
  undoId?: string;
  /** Correlates this terminal outcome to the exact host-issued removal review that was confirmed. */
  analysisId: string;
  packages: string[];
  outcome: 'verified' | 'unverified' | 'rolled-back';
  verification: 'passed' | 'not-configured' | 'failed' | 'not-run';
  /** Script presence snapshot from the host-read, reviewed package.json. */
  projectScriptsPresent?: boolean;
  rollback: 'not-needed' | 'succeeded';
  message: string;
  /** Present only for Smart Cleanup. Derived and correlated entirely by the host. */
  smartCleanup?: SmartCleanupCompletionPresentation;
  /** Set when the host kept a restore point for this Smart Cleanup run. */
  restoreAvailable?: true;
}

export type SmartCleanupExecutionCapability =
  | { executionSupported: true }
  | { executionSupported: false; reason: string };

// Re-exported for every existing import site (dashboardController.ts,
// dashboardPanel.ts, upgradeRunner.ts, etc.) that imports `ProtocolError`
// from here rather than its new home in src/core/validation.ts: the wire
// protocol's error shape and the persisted-cache error shape are the same
// type, defined once in core so both boundaries share it.
export type { ProtocolError };

export const UPGRADE_CONFIRM_REFRESHING = {
  code: 'PROJECT_REFRESHING',
  message: 'Project data is refreshing. Try again when it finishes.',
} as const;

/**
 * the currently selected project. Only ever an opaque `id`, a display
 * `label` and a workspace-folder-relative `manifestPath`, never an absolute
 * filesystem path, and never anything beyond what the webview already needs to render.
 */
export interface SelectedProjectInfo {
  /**
   * Opaque host-issued identity, unique per discovered project even when two
   * projects share a label and relative manifest path. A hash, never a path.
   */
  id: string;
  /** Workspace-folder name, plus the containing directory when not the folder root. See projectCandidateLabel. */
  label: string;
  /** Workspace-folder-relative POSIX path to package.json. */
  manifestPath: string;
}

/** Exact-version facts, separate from the installed dependency tree. */
export type UpdateAdvisoryResult = { name: string; version: string } & (
  | { status: 'checked'; count: number; highestSeverity: Severity | null; knownExploited?: true }
  | { status: 'unavailable' }
);

export interface UpdateAdvisoryContext {
  scanId: number;
  projectId: string;
  sourceGeneration: number;
  settingsGeneration: number;
}

/** Everything the table needs to render, JSON-safe end to end. */
export interface DashboardData {
  updateAdvisoryContext?: UpdateAdvisoryContext;
  updateAdvisories?: UpdateAdvisoryResult[];
  kev?: KevPresentation | null;
  rows: PackageRow[];
  /** Whether update and advisory facts are complete for this snapshot. */
  availability: ScanDataAvailability;
  /** ISO timestamp of the run that produced these rows. */
  generatedAt: string;
  project: SelectedProjectInfo;
  /** More than one project candidate was discovered: gates whether "Change project" renders at all. */
  canChangeProject: boolean;
  /** The bulk advisory fetch failed. Rows render without vulnerability data. */
  advisoriesError?: ProtocolError;
  /** `npm audit` enrichment was skipped or failed. Upgrade targets are self-computed. */
  auditUnavailable?: boolean;
  /** Why `auditUnavailable` is set. Missing means a generic failure. */
  auditUnavailableReason?: AuditUnavailableReason;
  /** The project's package manager, for wording such as which lockfile to install. */
  packageManager?: SupportedPackageManager;
  /** The detected manager when scanning uses a supported manager as a fallback. */
  otherPackageManager?: 'yarn' | 'bun';
  /** Whether the current project's npm config sets a TLS option. */
  projectTlsSettings?: true;
  /** No lockfile was found within the opened folder. */
  lockfileMissing?: boolean;
  /** The project has no declared dependencies or workspace configuration. */
  omitLockfileInstallHint?: true;
  /** The package manager of a member whose workspace root is above the opened folder. */
  workspaceRootOutsideFolder?: SupportedPackageManager;
  /** Why dependency changes are unavailable. */
  readOnlyReason?: string;
  /** Deprecated findings, computed fresh with every scan. See src/core/hygiene/index.ts. Likely-unused findings are never included here. See 'cleanup-result' below. */
  hygieneFindings: DependencyFinding[];
  /** package.json's `version` for the running extension: shown in the footer so a dev can tell which build is loaded. */
  extensionVersion: string;
  /** ISO timestamp stamped at build time (esbuild.mjs's `define`), not at activation: changes only when the bundle is actually rebuilt. */
  builtAt: string;
}

export type ScanProgressStage =
  | 'manifest'
  | 'dependency-graph'
  | 'versions'
  | 'advisories'
  | 'patched-versions'
  | 'npm-audit'
  | 'rows';

export interface RecoveryEntry {
  id: string;
  label: string;
  classification: 'recoverable' | 'foreign' | 'restored-rollback';
}

export interface RecoveryPresentation {
  reinstall?: RecoveryReinstall;
  restoredRollback?: true;
  displacedDirectory?: string;
  undoReview?: true;
  undoOperation?: UndoOperation;
  operation?: UndoOperation;
  state: 'none' | 'undo-available' | 'discovery-error' | 'foreign' | 'running' | 'blocked' | 'uninitialized' | 'invalid' | 'takeover' | 'open' | 'incomplete' | 'completed' | 'removing';
  message: string;
  claim: string | null;
  canDismiss: boolean;
  canApply: boolean;
  files: Array<{ id: string; path: string; existed: boolean; backup: string; current: string; backupPreview: string; currentPreview: string; progress: string }>;
}
export interface RecoveryChoice {
  id: string;
  current: string;
  action: 'keep' | 'restore';
  approveDeletion: boolean;
}

export interface UndoBackupEntry { analysisId: string; label: string; operation?: UndoOperation }

export type DependencyTaskState = 'running' | 'still-running' | 'idle';

/** Usage replies belong to one project and one Manage dialog opening. */
export interface UsageRequestContext {
  projectId: string;
  sessionId: string;
  attemptId: string;
}

export interface UsageCorrelation extends UsageRequestContext {
  generation: number;
}

type HostMessagePayload =
  | { status: 'dependency-task'; state: DependencyTaskState }
  | { status: 'check-terminal'; commandId: string; available: boolean }
  | { status: 'recovery-entries'; entries: RecoveryEntry[] }
  | { status: 'recovery'; recovery: RecoveryPresentation }
  | { status: 'smart-cleanup-backup'; analysisId: string; outcome: 'changed' | 'restored' | 'resolved' | 'unavailable' }
  | { status: 'smart-cleanup-backups'; entries: UndoBackupEntry[] }
  | { status: 'update-advisories'; context: UpdateAdvisoryContext; results: UpdateAdvisoryResult[] }
  | { status: 'kev-update'; projectId: string; generatedAt: string; kev: KevPresentation | null }
  | { status: 'loading' }
  | { status: 'scan-progress'; stage: ScanProgressStage; completed?: number; total?: number }
  | { status: 'empty'; data: DashboardData }
  | { status: 'ready'; data: DashboardData }
  | { status: 'stale'; data: DashboardData }
  | { status: 'partial-error'; data: DashboardData }
  | { status: 'fatal-error'; error: ProtocolError }
  /**
   * An internal error was caught. The dashboard stays and the banner stays
   * until the panel closes. The code and text are fixed (see
   * src/core/diagnostics.ts), so nothing from the error itself reaches here.
   */
  | { status: 'runtime-error'; code: typeof RUNTIME_ERROR_CODE; message: typeof RUNTIME_ERROR_TEXT }
  /**
   * A load or refresh failed while stale rows were on screen. Sent for every
   * such failure, unlike the one banner, so each one ends the refreshing
   * indicator. The rows stay stale. Carries nothing else.
   */
  | { status: 'watch-observation'; complete: boolean; pending?: boolean; showNote?: boolean; lastCheckedAt?: string }
  | { status: 'refresh-failed' }
  | { status: 'upgrade-targets-loading'; package: string; requestId: string }
  | { status: 'upgrade-targets'; package: string; requestId: string; targets: UpgradeTargetOptions }
  | { status: 'upgrade-targets-error'; package: string; requestId: string; error: ProtocolError }
  | { status: 'upgrade-result'; result: UpgradeResultPresentation }
  /** Terminal state for only the targeted enrichment identified by `refreshId`. Generic dashboard messages never complete it. */
  | {
      status: 'upgrade-enrichment-result';
      refreshId: string;
      package: string;
      outcome: 'succeeded' | 'failed' | 'cancelled' | 'superseded';
      error?: ProtocolError;
    }
  /**
   * A specific package's upgrade could not run: rejected by host-side
   * validation, cancelled at the confirmation step, or the task itself
   * failed. Deliberately does not carry `data`: the existing table is never
   * touched by this message, only the requesting row's own "running" state.
   * Analysis failures echo requestId. Execution failures echo analysisId.
   * Optional ids preserve handling for older or otherwise untracked errors.
   */
  | { status: 'upgrade-error'; package: string; error: ProtocolError; requestId?: string; analysisId?: string; rejectionStage?: string }
  | { status: 'upgrade-confirm-retry'; package: string; analysisId: string; error: typeof UPGRADE_CONFIRM_REFRESHING; rejectionStage: 'eligibility' | 'observation' }
  /**
   * One of the (at most two) genuinely-observable analysis phases has
   * started, never a fabricated progress step. See spec §20. `requestId`
   * correlates this to the attempt that started it. See
   * UpgradeAnalysisPartialSection's doc for why a request-scoped id is
   * needed here rather than reusing `package`/`analysisId`.
   */
  | { status: 'upgrade-analyzing'; package: string; phase: 'compatibility' | 'project-compatibility' | 'smart-plan'; requestId: string }
  /**
   * One real, already-computed section of an in-progress Upgrade review
   * analysis, streamed as soon as it's ready rather than held back for the
   * final `upgrade-analysis` message. See UpgradeAnalysisPartialSection.
   */
  | { status: 'upgrade-analysis-partial'; requestId: string; package: string; section: UpgradeAnalysisPartialSection }
  /** The host-owned Upgrade Analysis, ready for the modal to render. */
  | { status: 'upgrade-analysis'; analysis: UpgradeAnalysisPresentation; requestId: string }
  /**
   * A non-authoritative hint that the currently-open/displayed analysis
   * (`analysisId`) may no longer match what's on disk: the project's
   * manifest/lockfile/config changed while the analysis was open. Never
   * itself releases the panel-wide lock, clears the stored analysis, or
   * substitutes for the real STALE_SOURCE recheck `confirm-upgrade`/
   * `use-smart-plan` still run unconditionally. See
   * UpgradeAssistantCoordinator.checkOpenAnalysisFreshness.
   */
  | { status: 'upgrade-analysis-stale'; analysisId: string }
  /** A bulk-remove request's impact check has started. See bulk-remove below. */
  | { status: 'remove-analyzing'; package: string }
  /** The host-owned removal analysis, ready for the review/confirm modal to render. */
  | { status: 'remove-analysis'; analysis: RemoveAnalysisPresentation }
  /** A confirmed removal started a real transaction phase. Only phases the host actually entered are posted. */
  | { status: 'remove-progress'; analysisId: string; phase: RemoveProgressPhase }
  /** A coordinated removal reached a stable kept/restored boundary. */
  | { status: 'remove-result'; result: RemoveResultPresentation }
  /** A removal failed, or undoId identifies a failed read-only Undo review request. */
  | { status: 'remove-error'; package: string; undoId?: string; error: ProtocolError; details?: RemovalFailureDetails }
  /** A transitive-vulnerability "Analyze remediation" request has started. See analyze-remediation below. */
  | { status: 'remediation-analyzing'; package: string }
  /** The host-owned remediation analysis result for `package`, ready for the Action cell to render. */
  | { status: 'remediation-result'; package: string; result: RemediationResult }
  /** A host-owned, reviewable lockfile remediation plan. Only its opaque analysisId can authorize execution. */
  | { status: 'remediation-plan'; package: string; plan: TransitiveRemediationPlanSummary }
  /** A confirmed remediation is advancing through a real execution phase. */
  | {
      status: 'remediation-applying';
      package: string;
      analysisId: string;
      phase: TransitiveRemediationProgressPhase;
      cancelRequested?: boolean;
    }
  /** The dependency files changed after analysis. The plan can no longer authorize execution. */
  | { status: 'remediation-stale'; package: string; analysisId: string; message: string }
  /** A remediation transaction reached a stable kept/restored/recovery boundary. */
  | { status: 'remediation-apply-result'; package: string; analysisId: string; result: TransitiveRemediationApplyResult }
  /** `package` could not be analyzed: an ineligible/forged request, a stale project snapshot, or a resolver failure that still deserves a user-visible reason rather than silently falling back to "unknown". */
  | { status: 'remediation-error'; package: string; error: ProtocolError }
  | { status: 'remediation-unavailable'; analysisId: string; message: string }
  /** Source changes revoked this usage result. The host owns its replacement check. */
  | ({ status: 'usage-superseded'; package: string; supersededAttemptId: string } & UsageCorrelation)
  /** "Where is this used?" has started for `package`. */
  | ({ status: 'usage-analyzing'; package: string } & UsageCorrelation)
  /** The host-owned usage-analysis result for `package`, ready to render as a reference list. */
  | ({ status: 'usage-result'; package: string; analysis: UsageAnalysisResult } & UsageCorrelation)
  /** `package`'s usage analysis failed or was cancelled. */
  | ({ status: 'usage-error'; package: string; error: ProtocolError } & UsageCorrelation)
  /** A full "Analyze cleanup" run (every direct dependency) is in progress: the only genuinely-observable progress signal this produces is files scanned so far. */
  | { status: 'cleanup-analyzing'; requestId?: string; scanned: number; total: number }
  /**
   * A batched removal-impact preview (single package, from the Manage
   * dependency modal, or the whole bulk-remove review-step selection) is in
   * progress: same real file-scanned-so-far progress signal as
   * `cleanup-analyzing`, since it shares the identical one-pass usage
   * analyzer. See src/host/usage/usageCoordinator.ts.
   */
  | { status: 'removal-impact-analyzing'; requestId: string; packages: string[]; scanned: number; total: number }
  /** The host-owned, read-only removal-impact preview for every requested package that is still a real direct dependency of the current scan. See RemovalImpactAssessment's doc. */
  | { status: 'removal-impact-result'; requestId: string; packages: string[]; assessments: RemovalImpactAssessment[]; generatedAt: string }
  | { status: 'removal-impact-error'; requestId: string; packages: string[]; error: ProtocolError }
  /**
   * Likely-unused findings from a completed "Analyze cleanup" run: the
   * webview merges these with the deprecated findings it
   * already has (`DashboardData.hygieneFindings`) and re-derives the
   * summary itself via the same `summarizeHygieneFindings` the host uses,
   * rather than trusting two independently-computed counts to agree.
   */
  | { status: 'cleanup-result'; requestId?: string; findings: DependencyFinding[]; analyzedAt: string; cacheExpiresAt: string }
  /** The cleanup run failed or was cancelled before producing a result. */
  | { status: 'cleanup-error'; requestId?: string; error: ProtocolError }
  /** Exact installed-version registry metadata is fetched lazily for Smart Cleanup. */
  | { status: 'smart-cleanup-metadata-analyzing'; requestId: string; completed: number; total: number }
  | {
      status: 'smart-cleanup-metadata-result';
      requestId: string;
      findings: DependencyFinding[];
      unavailablePackages: string[];
      capability: SmartCleanupExecutionCapability;
    }
  | { status: 'smart-cleanup-metadata-error'; requestId: string; error: ProtocolError }
;

/** Identity is independent of analysis ids and of the payload's older correlation fields. */
export interface RequestIdentity { id: string; epoch: string }
export type ReplyFamily = 'dashboard' | 'upgrade-targets' | 'upgrade-analysis' | 'upgrade-change' |
  'remove-analysis' | 'remove-change' | 'remediation-analysis' | 'remediation-change' |
  'usage' | 'cleanup' | 'cleanup-metadata' | 'removal-impact' | 'enrichment' | 'undo' | 'recovery' | 'operation-status' | 'utility';
export type OperationOutcome = 'pending' | 'settled' | 'rejected-before-writing' | 'unknown';
export type AttemptOutcome = 'running' | 'answered' | 'unknown';
export type ChangeAdmission = 'allowed' | 'blocked';
export interface RequestContext extends RequestIdentity {
  action: WebviewToHostMessage['type'];
  family: ReplyFamily;
  projectId: string;
}
export type MessageDelivery = { kind: 'reply'; context: RequestContext } |
  { kind: 'broadcast'; projectId: string; epoch: string };
export interface OperationStatusFacts {
  waitingForUser?: boolean;
  operationId: string;
  operationKind: 'change' | 'read-only';
  outcome: OperationOutcome | AttemptOutcome;
  admission: ChangeAdmission;
}
export type HostToWebviewMessage = (HostMessagePayload |
  { status: 'request-liveness'; sequence: number; waitingForUser?: boolean } |
  { status: 'display-unavailable'; request: RequestContext; reason: string; facts?: OperationStatusFacts } |
  { status: 'stale-session'; request: RequestContext; reason: string; facts: OperationStatusFacts } |
  { status: 'request-rejected'; request: RequestContext; reason: string; facts: OperationStatusFacts } |
  ({ status: 'operation-status' } & OperationStatusFacts)
) & { delivery?: MessageDelivery; sessionEpoch?: string };
export type WebviewToHostMessage = (WebviewMessagePayload |
  { type: 'query-operation-status'; operationId: string; operationKind: 'change' | 'read-only' }
) & { request?: RequestIdentity };

/** Wire adapters supply these fields. Internal coordinators build payloads before delivery. */
export type WebviewRequestMessage = WebviewToHostMessage & { request: RequestIdentity };
export type HostDeliveryMessage = HostToWebviewMessage & { delivery: MessageDelivery };

/** Every action has an explicit reply family. Utility actions have no waiting screen. */
export const REQUEST_FAMILIES = {
  'ready': 'dashboard', 'refresh': 'dashboard', 'change-project': 'dashboard',
  'load-upgrade-targets': 'upgrade-targets', 'upgrade': 'upgrade-analysis', 'bulk-upgrade': 'upgrade-analysis',
  'confirm-upgrade': 'upgrade-change', 'use-smart-plan': 'upgrade-change',
  'bulk-remove': 'remove-analysis', 'smart-cleanup-remove': 'remove-analysis', 'confirm-remove': 'remove-change',
  'analyze-remediation': 'remediation-analysis', 'retry-remediation': 'remediation-analysis', 'confirm-remediation': 'remediation-change',
  'where-used': 'usage', 'reanalyze-usage': 'usage', 'analyze-cleanup': 'cleanup',
  'analyze-smart-cleanup-metadata': 'cleanup-metadata', 'analyze-removal-impact': 'removal-impact',
  'retry-upgrade-enrichment': 'enrichment', 'restore-smart-cleanup': 'undo', 'inspect-recovery': 'undo',
  'start-recovery': 'recovery', 'apply-recovery': 'recovery', 'dismiss-recovery': 'recovery',
  'query-operation-status': 'operation-status',
  'request-trace': 'utility', 'rendered': 'utility', 'reveal-check-terminal': 'utility', 'cancel-upgrade-targets': 'utility',
  'open-advisory': 'utility', 'open-kev-entry': 'utility', 'cancel-upgrade': 'utility', 'cancel-remove': 'utility',
  'configure-verification': 'utility', 'configure-advisory-check': 'utility', 'cancel-remediation': 'utility',
  'cancel-remediation-analysis': 'utility', 'cancel-smart-cleanup-metadata': 'utility', 'cancel-removal-impact': 'utility',
  'cancel-usage-analysis': 'utility', 'open-usage-reference': 'utility', 'show-log': 'utility', 'unhandled-host-message': 'utility',
} as const satisfies Record<WebviewToHostMessage['type'], ReplyFamily>;

/** Read display budgets exclude confirmed waits for a user choice. */
export const READ_LIFETIMES_MS: Partial<Record<ReplyFamily, number>> = {
  dashboard: 600_000, usage: 600_000, cleanup: 600_000, 'removal-impact': 600_000,
  'upgrade-analysis': 300_000, 'remove-analysis': 300_000, 'remediation-analysis': 300_000,
  'upgrade-targets': 180_000, 'cleanup-metadata': 180_000, enrichment: 180_000, undo: 180_000,
};

interface ReplyFlow { progress: readonly HostToWebviewMessage['status'][]; terminal: readonly HostToWebviewMessage['status'][] }
export const REPLY_FLOWS = {
  dashboard: { progress: ['loading', 'scan-progress', 'stale'], terminal: ['ready', 'empty', 'partial-error', 'fatal-error', 'refresh-failed'] },
  'upgrade-targets': { progress: ['upgrade-targets-loading'], terminal: ['upgrade-targets', 'upgrade-targets-error'] },
  'upgrade-analysis': { progress: ['upgrade-analyzing', 'upgrade-analysis-partial', 'upgrade-targets-loading', 'upgrade-targets', 'upgrade-targets-error'], terminal: ['upgrade-analysis', 'upgrade-error'] },
  'upgrade-change': { progress: ['dependency-task'], terminal: ['upgrade-result', 'upgrade-error', 'upgrade-confirm-retry', 'upgrade-analysis-stale'] },
  'remove-analysis': { progress: ['remove-analyzing'], terminal: ['remove-analysis', 'remove-error'] },
  'remove-change': { progress: ['remove-progress', 'dependency-task'], terminal: ['remove-result', 'remove-error'] },
  'remediation-analysis': { progress: ['remediation-analyzing'], terminal: ['remediation-result', 'remediation-plan', 'remediation-error', 'remediation-unavailable'] },
  'remediation-change': { progress: ['remediation-applying', 'dependency-task'], terminal: ['remediation-apply-result', 'remediation-stale', 'remediation-error', 'remediation-unavailable'] },
  usage: { progress: ['usage-analyzing'], terminal: ['usage-result', 'usage-error'] },
  cleanup: { progress: ['cleanup-analyzing'], terminal: ['cleanup-result', 'cleanup-error'] },
  'cleanup-metadata': { progress: ['smart-cleanup-metadata-analyzing'], terminal: ['smart-cleanup-metadata-result', 'smart-cleanup-metadata-error'] },
  'removal-impact': { progress: ['removal-impact-analyzing'], terminal: ['removal-impact-result', 'removal-impact-error'] },
  enrichment: { progress: [], terminal: ['upgrade-enrichment-result'] },
  undo: { progress: [], terminal: ['recovery', 'smart-cleanup-backup', 'remove-error'] },
  recovery: { progress: ['dependency-task'], terminal: ['recovery'] },
  'operation-status': { progress: [], terminal: ['operation-status'] },
  utility: { progress: [], terminal: ['check-terminal'] },
} as const satisfies Record<ReplyFamily, ReplyFlow>;

export function isOperationRequest(message: Pick<WebviewToHostMessage, 'type'>): boolean {
  return (CHANGE_STARTING_TYPES.has(message.type) && message.type !== 'restore-smart-cleanup') || message.type === 'start-recovery' ||
    message.type === 'apply-recovery' || message.type === 'dismiss-recovery';
}

/** Kept complete by the compiler, used only to distinguish malformed known events. */
export const HOST_MESSAGE_STATUSES = {
  'request-liveness': true,
  'display-unavailable': true,
  'stale-session': true,
  'request-rejected': true,
  'operation-status': true,
  'dependency-task': true,
  'check-terminal': true,
  'recovery-entries': true,
  'recovery': true,
  'smart-cleanup-backup': true,
  'smart-cleanup-backups': true,
  'update-advisories': true,
  'kev-update': true,
  'loading': true,
  'scan-progress': true,
  'empty': true,
  'ready': true,
  'stale': true,
  'partial-error': true,
  'fatal-error': true,
  'runtime-error': true,
  'watch-observation': true,
  'refresh-failed': true,
  'upgrade-targets-loading': true,
  'upgrade-targets': true,
  'upgrade-targets-error': true,
  'upgrade-result': true,
  'upgrade-enrichment-result': true,
  'upgrade-error': true,
  'upgrade-confirm-retry': true,
  'upgrade-analyzing': true,
  'upgrade-analysis-partial': true,
  'upgrade-analysis': true,
  'upgrade-analysis-stale': true,
  'remove-analyzing': true,
  'remove-analysis': true,
  'remove-progress': true,
  'remove-result': true,
  'remove-error': true,
  'remediation-analyzing': true,
  'remediation-result': true,
  'remediation-plan': true,
  'remediation-applying': true,
  'remediation-stale': true,
  'remediation-apply-result': true,
  'remediation-error': true,
  'usage-analyzing': true,
  'usage-result': true,
  'usage-error': true,
  'usage-superseded': true,
  'remediation-unavailable': true,
  'cleanup-analyzing': true,
  'removal-impact-analyzing': true,
  'removal-impact-result': true,
  'removal-impact-error': true,
  'cleanup-result': true,
  'cleanup-error': true,
  'smart-cleanup-metadata-analyzing': true,
  'smart-cleanup-metadata-result': true,
  'smart-cleanup-metadata-error': true,
} satisfies Record<HostToWebviewMessage['status'], true>;

/**
 * `package` and `target` are the smallest request that lets the host verify
 * the click against its last-known state. See
 * src/core/upgrade/validate.ts. Neither value is trusted directly. Both are
 * used only as lookup keys against the controller's most recent result.
 */
/**
 * `change-project` carries no payload at all: the webview can only ever ask
 * the host to open its picker, never name or choose a project itself. The
 * host owns project discovery and the candidate list end to end. Nothing
 * here could be a raw filesystem path even by accident.
 */
/**
 * `open-advisory` never carries a URL, only the identifier of an advisory
 * already present in the host's last scan and, optionally, one displayed
 * public CVE/GHSA reference. See
 * src/core/advisories/resolve.ts and DashboardController.resolveAdvisoryUrl
 * for why: the host resolves the actual URL itself from trusted data, so
 * there is nothing here for a compromised or buggy webview to redirect
 * `vscode.env.openExternal` toward.
 */
/**
 * `analysisId` is the only thing any of these four carry: the host looks it
 * up against its in-memory analysis store (UpgradeAssistantCoordinator)
 * and refuses anything that doesn't match a real, still-fresh analysis it
 * created. The webview never sends plan contents, a target version, or
 * anything else that could be forged into execution authority. See
 * upgradeAssistantCoordinator.ts's handleConfirmUpgrade/handleUseSmartPlan.
 */

type WebviewMessagePayload =
  | { type: 'inspect-recovery'; id?: string }
  | { type: 'start-recovery'; stopped: true; claim: string | null }
  | { type: 'apply-recovery'; choices: RecoveryChoice[] }
  | { type: 'dismiss-recovery'; stopped: true; discardIncomplete: boolean }
  | { type: 'ready' }
  | { type: 'rendered'; generatedAt: string }
  | { type: 'refresh' }
  | { type: 'reveal-check-terminal'; commandId: string }
  | { type: 'change-project' }
  /** On-demand, bounded published-version choices for one host-owned direct dependency. */
  | { type: 'load-upgrade-targets'; package: string; requestId: string }
  /** Stops a version list load the webview no longer needs (dialog closed, package changed, retry). */
  | { type: 'cancel-upgrade-targets'; requestId: string }
  /** Client correlation only. Retained transiently for request cleanup and never used as mutation authority. */
  | { type: 'upgrade'; package: string; target: string; requestId: string }
  | { type: 'bulk-upgrade'; changes: Array<{ package: string; target: string }>; requestId: string }
  /** Coordinated removal of one or more declared direct dependencies. See src/core/upgrade/validate.ts's validateBulkRemoveRequest. */
  | { type: 'bulk-remove'; changes: Array<{ package: string }> }
  /** Smart Cleanup final plan: host re-resolves the removal evidence. */
  | {
      type: 'smart-cleanup-remove';
      requestId: string;
      packages: string[];
      removalRequestId: string;
    }
  | { type: 'open-advisory'; package: string; advisoryId: string | number; path: string[]; reference?: string }
  | { type: 'open-kev-entry'; package: string; advisoryId: string | number; path: string[] }
  | ({ type: 'confirm-upgrade'; analysisId: string; securityAcknowledged?: boolean } & ConfirmVerificationOptIn)
  /**
   * `analysisId: null` cancels a still-loading analysis (no id has been
   * issued yet): the host drops its result instead of storing/posting it
   * once preflight finishes, rather than leaving the lock held until the
   * TTL backstop. A non-null id cancels a specific, already-delivered
   * analysis the same way confirm-upgrade/use-smart-plan target one.
   */
  | { type: 'cancel-upgrade'; analysisId: string | null }
  | ({ type: 'use-smart-plan'; analysisId: string; securityAcknowledged?: boolean } & ConfirmVerificationOptIn)
  /** Retries only the most recent matching failed/cancelled targeted enrichment. The id is host-issued by `upgrade-result`. */
  | { type: 'retry-upgrade-enrichment'; refreshId: string }
  /** Same analysisId-lookup discipline as confirm-upgrade/cancel-upgrade, targeting a stored removal analysis instead. */
  /**
   * `resultInDialog` is set when the webview shows the outcome in the Manage
   * dialog that started the removal, so the host skips its own notification.
   */
  | ({ type: 'confirm-remove'; analysisId: string; resultInDialog?: true } & ConfirmVerificationOptIn)
  | { type: 'cancel-remove'; analysisId: string | null; requestId?: string }
  /** Restore the dependency files a kept Smart Cleanup run captured. Only the host-issued analysisId is accepted. */
  | { type: 'restore-smart-cleanup'; analysisId: string }
  | { type: 'configure-verification' }
  /** Opens the `security.publicAdvisoryCheck` setting. Carries nothing else. */
  | { type: 'configure-advisory-check' }
  /**
   * Only ever a package name. See resolveRemediationRequest
   * (src/core/advisories/remediationRequest.ts). The host re-derives the
   * row, the transitive advisory, and everything the resolver needs from its
   * own last-trusted scan. There is nothing here a compromised or buggy
   * webview could forge into a different analysis than the one its row
   * actually shows.
   */
  | { type: 'analyze-remediation'; package: string }
  /** These three requests carry only a host-issued plan id. Versions, paths, files, and advisories are never execution inputs. */
  | ({ type: 'confirm-remediation'; analysisId: string } & ConfirmVerificationOptIn)
  | { type: 'cancel-remediation'; analysisId: string }
  | { type: 'retry-remediation'; analysisId: string }
  | { type: 'cancel-remediation-analysis' }
  /** On-demand, single-package usage scan. See src/core/usage/ and src/host/usage/usageAnalyzer.ts. The host checks the project against its selection and derives files from trusted state. */
  | ({ type: 'where-used'; package: string } & Partial<UsageRequestContext>)
  /** Explicitly bypasses the session usage cache for one package. */
  | ({ type: 'reanalyze-usage'; package: string } & Partial<UsageRequestContext>)
  /** On-demand usage scan across every direct dependency at once. See usageCoordinator.ts's handleAnalyzeCleanup. Optional requestId correlates a Smart Cleanup review; dashboard/background analysis has no review ID. */
  | { type: 'analyze-cleanup'; requestId?: string }
  /** Lazy, exact-version deprecation metadata for the dedicated Smart Cleanup workspace. */
  | { type: 'analyze-smart-cleanup-metadata'; requestId: string }
  | { type: 'cancel-smart-cleanup-metadata'; requestId: string }
  /**
   * A read-only removal-impact preview for one or more packages: the single
   * "Analyze removal" card in the Manage dependency modal, and the bulk
   * Review step's inline impact check, both funnel through this one message.
   * Only ever package names. The host re-derives the graph, usage evidence,
   * and peer requirements itself from its trusted state. See
   * handleAnalyzeRemovalImpact. Names that aren't a real direct dependency of
   * the current scan are silently dropped, never trusted as-is. Shares
   * `cancel-usage-analysis`'s single-flight cancellation rather than
   * inventing a second one.
   */
  | { type: 'analyze-removal-impact'; requestId: string; packages: string[] }
  /** Cancels one exact removal-impact attempt without cancelling an unrelated cleanup/where-used consumer. */
  | { type: 'cancel-removal-impact'; requestId: string }
  /** Cancels whichever usage analysis (a `where-used` or an `analyze-cleanup` run) is currently in progress for this panel. */
  | { type: 'cancel-usage-analysis' }
  /**
   * The one place a usage-analysis reference is ever opened. `usageId` and
   * `referenceIndex` are opaque, host-issued values, never a filesystem
   * path or line number the webview constructed itself. See
   * src/host/usage/usageReferenceStore.ts for the trust boundary.
   */
  | { type: 'open-usage-reference'; usageId: string; referenceIndex: number }
  /** Bounded request diagnostics from the webview. */
  | { type: 'request-trace'; trace: RequestTrace }
  /** Shows the Packageawy log from the internal error banner. Carries nothing else. */
  | { type: 'show-log' }
  /** A payload-free report so unrecognized data never reaches the log. */
  | { type: 'unhandled-host-message' };

/**
 * Every webview message that can start writing dependency files. After an
 * internal error the host refuses these and keeps answering the rest.
 * Smart Cleanup executes through `confirm-remove`. `smart-cleanup-remove`
 * and `upgrade` only prepare a review. A test fails when a new message type
 * is added without being placed here or in its read-only list.
 */
export const CHANGE_STARTING_MESSAGE_TYPES = [
  'confirm-upgrade',
  'use-smart-plan',
  'confirm-remove',
  'confirm-remediation',
  'restore-smart-cleanup',
] as const;

export type ChangeStartingMessage = Extract<WebviewToHostMessage, { type: typeof CHANGE_STARTING_MESSAGE_TYPES[number] }>;

const CHANGE_STARTING_TYPES: ReadonlySet<string> = new Set(CHANGE_STARTING_MESSAGE_TYPES);

export function isChangeStartingMessage(message: WebviewToHostMessage): message is ChangeStartingMessage {
  return CHANGE_STARTING_TYPES.has(message.type);
}

const DATA_STATUSES: ReadonlySet<string> = new Set(['empty', 'ready', 'stale', 'partial-error']);
const SCAN_PROGRESS_STAGES: ReadonlySet<string> = new Set<ScanProgressStage>([
  'manifest',
  'dependency-graph',
  'versions',
  'advisories',
  'patched-versions',
  'npm-audit',
  'rows',
]);

function isSelectedProjectInfo(value: unknown): value is SelectedProjectInfo {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['id', 'label', 'manifestPath']) &&
    typeof value['id'] === 'string' &&
    value['id'].length > 0 &&
    typeof value['label'] === 'string' &&
    typeof value['manifestPath'] === 'string'
  );
}

function isDashboardData(value: unknown): value is DashboardData {
  if (!isRecord(value)) return false;
  const rows = value['rows'];
  const hygieneFindings = value['hygieneFindings'];
  return (
    isPackageRows(rows) &&
    isAbsentOr(value['updateAdvisoryContext'], isUpdateAdvisoryContext) &&
    isAbsentOr(value['updateAdvisories'], isUpdateAdvisoryResults) &&
    (value['kev'] === null || isAbsentOr(value['kev'], isKevPresentation)) &&
    isScanDataAvailability(value['availability']) &&
    typeof value['generatedAt'] === 'string' &&
    isSelectedProjectInfo(value['project']) &&
    typeof value['canChangeProject'] === 'boolean' &&
    isAbsentOr(value['advisoriesError'], isProtocolError) &&
    isAbsentOr(value['auditUnavailable'], (v) => typeof v === 'boolean') &&
    isAbsentOr(value['auditUnavailableReason'], isAuditUnavailableReason) &&
    isAbsentOr(value['packageManager'], (v) => v === 'npm' || v === 'pnpm') &&
    isAbsentOr(value['otherPackageManager'], (v) => v === 'yarn' || v === 'bun') &&
    isAbsentOr(value['projectTlsSettings'], (v) => v === true) &&
    isAbsentOr(value['lockfileMissing'], (v) => typeof v === 'boolean') &&
    isAbsentOr(value['omitLockfileInstallHint'], (v) => v === true) &&
    isAbsentOr(value['workspaceRootOutsideFolder'], (v) => v === 'npm' || v === 'pnpm') &&
    isAbsentOr(value['readOnlyReason'], isNonEmptyString) &&
    Array.isArray(hygieneFindings) &&
    hygieneFindings.every(isDependencyFinding) &&
    typeof value['extensionVersion'] === 'string' &&
    typeof value['builtAt'] === 'string' &&
    ((value['availability'] as ScanDataAvailability).advisories === 'unavailable') ===
      (value['advisoriesError'] !== undefined)
  );
}

/**
 * Envelopes are closed shapes: an unrecognized top-level key means the message
 * did not come from the other half of this protocol, so it is rejected outright
 * rather than having its known fields trusted. Nested payload objects are
 * checked field-by-field without an extra-key sweep, matching how bulk.ts
 * parses registry JSON.
 */
function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isCanonicalRemovalPackageSet(value: unknown, allowEmpty = false): value is string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > MAX_BULK_REMOVE_CHANGES) return false;
  let previous: string | undefined;
  for (const packageName of value) {
    if (!isNonEmptyString(packageName) || (previous !== undefined && previous.localeCompare(packageName) >= 0)) return false;
    previous = packageName;
  }
  return true;
}

function isScriptNameList(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((name) => isNonEmptyString(name) && name.length <= MAX_SCRIPT_NAME_LENGTH) &&
    new Set(value).size === value.length
  );
}

const CONFIRM_KEYS = ['type', 'analysisId', 'verificationScripts', 'rememberVerificationScripts', 'securityAcknowledged'] as const;

/** A confirm envelope: a host-issued analysis id plus the optional verification opt-in. */
function isConfirmMessage(value: Record<string, unknown>): boolean {
  const scripts = value['verificationScripts'];
  const remember = value['rememberVerificationScripts'];
  return (
    hasOnlyKeys(value, CONFIRM_KEYS) &&
    (value['securityAcknowledged'] === undefined ||
      ((value['type'] === 'confirm-upgrade' || value['type'] === 'use-smart-plan') && typeof value['securityAcknowledged'] === 'boolean')) &&
    isNonEmptyString(value['analysisId']) &&
    (scripts === undefined || isScriptNameList(scripts, MAX_CONFIRM_VERIFICATION_SCRIPTS)) &&
    (remember === undefined || typeof remember === 'boolean')
  );
}

export function isWebviewToHostMessage(value: unknown): value is WebviewToHostMessage {
  if (!isRecord(value)) return false;
  if (value['request'] !== undefined) {
    if (!isRequestIdentity(value['request'])) return false;
    const { request: _request, ...payload } = value;
    return isWebviewPayload(payload);
  }
  return isWebviewPayload(value);
}

function isWebviewPayload(value: unknown): boolean {
  if (!isRecord(value)) return false;

  const type = value['type'];
  if (type === 'request-trace') return hasOnlyKeys(value, ['type', 'trace']) && isRequestTrace(value['trace']);
  if (type === 'query-operation-status') return hasOnlyKeys(value, ['type', 'operationId', 'operationKind']) &&
    isNonEmptyString(value['operationId']) && (value['operationKind'] === 'change' || value['operationKind'] === 'read-only');
  if (type === 'inspect-recovery') return hasOnlyKeys(value, ['type', 'id']) && (value['id'] === undefined || isRecoveryHash(value['id']));
  if (type === 'start-recovery') return hasOnlyKeys(value, ['type', 'stopped', 'claim']) && value['stopped'] === true &&
    (value['claim'] === null || isRecoveryHash(value['claim']));
  if (type === 'dismiss-recovery') return hasOnlyKeys(value, ['type', 'stopped', 'discardIncomplete']) && value['stopped'] === true && typeof value['discardIncomplete'] === 'boolean';
  if (type === 'apply-recovery') return hasOnlyKeys(value, ['type', 'choices']) && Array.isArray(value['choices']) && value['choices'].length <= 1000 && value['choices'].every((choice: unknown) =>
    isRecord(choice) && hasOnlyKeys(choice, ['id', 'current', 'action', 'approveDeletion']) && isRecoveryId(choice['id']) &&
    (choice['current'] === 'absent' || isRecoveryHash(choice['current'])) && (choice['action'] === 'keep' || choice['action'] === 'restore') && typeof choice['approveDeletion'] === 'boolean');
  if (type === 'rendered') {
    return hasOnlyKeys(value, ['type', 'generatedAt']) && isNonEmptyString(value['generatedAt']);
  }
  if (type === 'ready' || type === 'refresh' || type === 'change-project' || type === 'show-log' || type === 'unhandled-host-message') {
    return hasOnlyKeys(value, ['type']);
  }
  if (type === 'cancel-upgrade-targets') {
    return hasOnlyKeys(value, ['type', 'requestId']) && isNonEmptyString(value['requestId']);
  }
  if (type === 'load-upgrade-targets') {
    return (
      hasOnlyKeys(value, ['type', 'package', 'requestId']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['requestId'])
    );
  }
  if (type === 'upgrade') {
    return (
      hasOnlyKeys(value, ['type', 'package', 'target', 'requestId']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['target']) &&
      isNonEmptyString(value['requestId'])
    );
  }
  if (type === 'bulk-upgrade') {
    const changes = value['changes'];
    if (
      !hasOnlyKeys(value, ['type', 'changes', 'requestId']) ||
      !isNonEmptyString(value['requestId']) ||
      !Array.isArray(changes) ||
      changes.length === 0 ||
      changes.length > MAX_BULK_UPGRADE_CHANGES
    ) {
      return false;
    }
    const names = new Set<string>();
    for (const change of changes) {
      if (
        !isRecord(change) ||
        !hasOnlyKeys(change, ['package', 'target']) ||
        !isNonEmptyString(change['package']) ||
        !isNonEmptyString(change['target']) ||
        names.has(change['package'])
      ) {
        return false;
      }
      names.add(change['package']);
    }
    return true;
  }
  if (type === 'bulk-remove') {
    const changes = value['changes'];
    if (
      !hasOnlyKeys(value, ['type', 'changes']) ||
      !Array.isArray(changes) ||
      changes.length === 0 ||
      changes.length > MAX_BULK_REMOVE_CHANGES
    ) {
      return false;
    }
    const names = new Set<string>();
    for (const change of changes) {
      if (!isRecord(change) || !hasOnlyKeys(change, ['package']) || !isNonEmptyString(change['package']) || names.has(change['package'])) {
        return false;
      }
      names.add(change['package']);
    }
    return true;
  }
  if (type === 'confirm-remove') {
    const { resultInDialog, ...rest } = value;
    return (resultInDialog === undefined || resultInDialog === true) && isConfirmMessage(rest);
  }
  if (type === 'restore-smart-cleanup') {
    return hasOnlyKeys(value, ['type', 'analysisId']) && isNonEmptyString(value['analysisId']);
  }
  if (type === 'cancel-remove') {
    const analysisId = value['analysisId'];
    const requestId = value['requestId'];
    return (
      hasOnlyKeys(value, ['type', 'analysisId', 'requestId']) &&
      (analysisId === null || isNonEmptyString(analysisId)) &&
      (requestId === undefined || isNonEmptyString(requestId))
    );
  }
  if (type === 'open-advisory' || type === 'open-kev-entry') {
    const advisoryId = value['advisoryId'];
    const path = value['path'];
    const reference = value['reference'];
    return (
      hasOnlyKeys(value, type === 'open-kev-entry'
        ? ['type', 'package', 'advisoryId', 'path'] : ['type', 'package', 'advisoryId', 'path', 'reference']) &&
      isNonEmptyString(value['package']) &&
      (typeof advisoryId === 'number' || isNonEmptyString(advisoryId)) &&
      Array.isArray(path) &&
      path.length > 0 &&
      path.every((segment) => typeof segment === 'string') &&
      (reference === undefined || (isNonEmptyString(reference) && reference.length <= 64))
    );
  }
  if (type === 'confirm-upgrade' || type === 'use-smart-plan') {
    return isConfirmMessage(value);
  }
  if (type === 'retry-upgrade-enrichment') {
    return hasOnlyKeys(value, ['type', 'refreshId']) && isNonEmptyString(value['refreshId']);
  }
  if (type === 'cancel-upgrade') {
    const analysisId = value['analysisId'];
    return hasOnlyKeys(value, ['type', 'analysisId']) && (analysisId === null || isNonEmptyString(analysisId));
  }
  if (type === 'reveal-check-terminal') return hasOnlyKeys(value, ['type', 'commandId']) && isNonEmptyString(value['commandId']);
  if (type === 'configure-verification' || type === 'configure-advisory-check') {
    return hasOnlyKeys(value, ['type']);
  }
  if (type === 'confirm-remediation') {
    return isConfirmMessage(value);
  }
  if (type === 'cancel-remediation' || type === 'retry-remediation') {
    return hasOnlyKeys(value, ['type', 'analysisId']) && isNonEmptyString(value['analysisId']);
  }
  if (type === 'cancel-remediation-analysis') return hasOnlyKeys(value, ['type']);
  if (type === 'analyze-remediation') {
    return hasOnlyKeys(value, ['type', 'package']) && isNonEmptyString(value['package']);
  }
  if (type === 'where-used' || type === 'reanalyze-usage') {
    const context = ['projectId', 'sessionId', 'attemptId'];
    return hasOnlyKeys(value, ['type', 'package', ...context]) && isNonEmptyString(value['package']) &&
      (context.every(key => value[key] === undefined) || context.every(key => isNonEmptyString(value[key])));
  }
  if (type === 'analyze-cleanup') {
    return hasOnlyKeys(value, ['type', 'requestId']) &&
      (value['requestId'] === undefined || isNonEmptyString(value['requestId']));
  }
  if (type === 'cancel-usage-analysis') {
    return hasOnlyKeys(value, ['type']);
  }
  if (
    type === 'analyze-smart-cleanup-metadata' ||
    type === 'cancel-smart-cleanup-metadata'
  ) {
    return hasOnlyKeys(value, ['type', 'requestId']) && isNonEmptyString(value['requestId']);
  }
  if (type === 'analyze-removal-impact') {
    const packages = value['packages'];
    return (
      hasOnlyKeys(value, ['type', 'requestId', 'packages']) &&
      isNonEmptyString(value['requestId']) &&
      isCanonicalRemovalPackageSet(packages)
    );
  }
  if (type === 'smart-cleanup-remove') {
    const packages = value['packages'];
    return (
      hasOnlyKeys(value, ['type', 'requestId', 'packages', 'removalRequestId']) &&
      isNonEmptyString(value['requestId']) &&
      isCanonicalRemovalPackageSet(packages) &&
      isNonEmptyString(value['removalRequestId'])
    );
  }
  if (type === 'cancel-removal-impact') {
    return hasOnlyKeys(value, ['type', 'requestId']) && isNonEmptyString(value['requestId']);
  }
  if (type === 'open-usage-reference') {
    const referenceIndex = value['referenceIndex'];
    return (
      hasOnlyKeys(value, ['type', 'usageId', 'referenceIndex']) &&
      isNonEmptyString(value['usageId']) &&
      typeof referenceIndex === 'number' &&
      Number.isInteger(referenceIndex) &&
      referenceIndex >= 0
    );
  }
  return false;
}

const COMPATIBILITY_FINDING_KINDS: ReadonlySet<string> = new Set<CompatibilityFindingKind>([
  'peer-compatible',
  'peer-incompatible',
  'peer-missing',
  'optional-peer-missing',
  'invalid-peer-range',
  'metadata-unavailable',
  'graph-metadata-incomplete',
  'major-version-change',
]);

const COMPATIBILITY_STATUSES: ReadonlySet<string> = new Set<CompatibilityStatus>([
  'compatible',
  'warning',
  'conflict',
  'unknown',
]);

const SECURITY_OUTCOME_STATUSES: ReadonlySet<string> = new Set<SecurityOutcomeStatus>([
  'resolved',
  'remains',
  'unknown',
  'not-applicable',
]);

const PROJECT_COMPATIBILITY_CATEGORIES: ReadonlySet<string> = new Set<ProjectCompatibilityCategory>([
  'import',
  'private-api',
  'runtime',
  'config',
  'script',
  'tooling',
  'compiler',
  'framework-migration',
]);
const PROJECT_COMPATIBILITY_CONFIDENCES: ReadonlySet<string> = new Set<ProjectCompatibilityConfidence>([
  'confirmed',
  'likely',
  'review',
]);
const PROJECT_COMPATIBILITY_EVIDENCE_KINDS = new Set<ProjectCompatibilityEvidence['kind']>([
  'source-reference',
  'package-script',
  'project-engine',
  'runtime-version',
  'target-metadata',
  'target-package-surface',
  'manifest-dependency',
  'project-config',
]);

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set<SupportedPackageManager>(['npm', 'pnpm']);
const CLASSIFICATIONS: ReadonlySet<string> = new Set<DependencyClassification>(['prod', 'dev', 'optional']);

function isPeerRequirement(value: unknown): value is PeerRequirement {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['name', 'range', 'optional']) &&
    typeof value['name'] === 'string' &&
    typeof value['range'] === 'string' &&
    typeof value['optional'] === 'boolean'
  );
}

function isDependencyRelation(value: unknown): value is DependencyRelation {
  if (!isRecord(value) || !hasOnlyKeys(value, ['kind', 'nodeIds', 'packageNames'])) return false;
  const kind = value['kind'];
  const nodeIds = value['nodeIds'];
  const packageNames = value['packageNames'];
  return (
    (kind === 'direct' || kind === 'transitive' || kind === 'peer') &&
    Array.isArray(nodeIds) &&
    nodeIds.every((id) => typeof id === 'string') &&
    Array.isArray(packageNames) &&
    packageNames.every((name) => typeof name === 'string')
  );
}

function isCompatibilityFinding(value: unknown): value is CompatibilityFinding {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'id',
      'kind',
      'status',
      'source',
      'subject',
      'requirement',
      'observedVersion',
      'relation',
      'explanation',
    ])
  ) {
    return false;
  }
  const subject = value['subject'];
  const observedVersion = value['observedVersion'];
  return (
    typeof value['id'] === 'string' &&
    typeof value['kind'] === 'string' &&
    COMPATIBILITY_FINDING_KINDS.has(value['kind']) &&
    typeof value['status'] === 'string' &&
    COMPATIBILITY_STATUSES.has(value['status']) &&
    value['source'] === 'static' &&
    isRecord(subject) &&
    hasOnlyKeys(subject, ['name', 'version', 'nodeId']) &&
    typeof subject['name'] === 'string' &&
    isStringOrNullField(subject['version']) &&
    isStringOrNullField(subject['nodeId']) &&
    isAbsentOr(value['requirement'], isPeerRequirement) &&
    (observedVersion === undefined || isStringOrNullField(observedVersion)) &&
    isDependencyRelation(value['relation']) &&
    typeof value['explanation'] === 'string'
  );
}

function isStringOrNullField(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isResolverVerification(value: unknown): value is ResolverVerification {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['status', 'completeness', 'packageManager', 'packageManagerVersion', 'code', 'explanation']) &&
    typeof value['status'] === 'string' &&
    COMPATIBILITY_STATUSES.has(value['status']) &&
    isAbsentOr(value['completeness'], isCompatibilityCompleteness) &&
    typeof value['packageManager'] === 'string' &&
    PACKAGE_MANAGERS.has(value['packageManager']) &&
    isStringOrNullField(value['packageManagerVersion']) &&
    typeof value['code'] === 'string' &&
    typeof value['explanation'] === 'string'
  );
}

function isCompatibilityCompleteness(value: unknown): value is CompatibilityCompleteness {
  return value === 'complete' || value === 'partial';
}

function isRemainingVulnerability(value: unknown): value is RemainingVulnerability {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['advisory', 'flaggedPackage', 'path', 'status', 'resolvedVersion', 'patchedVersion', 'kevMatch'])
  ) {
    return false;
  }
  const path = value['path'];
  const status = value['status'];
  return (
    isAdvisory(value['advisory']) &&
    typeof value['flaggedPackage'] === 'string' &&
    Array.isArray(path) &&
    path.every((segment) => typeof segment === 'string') &&
    (status === 'remains' || status === 'unknown') &&
    isStringOrNullField(value['resolvedVersion']) &&
    isPatchedVersionResult(value['patchedVersion']) &&
    isAbsentOr(value['kevMatch'], isKevMatch)
  );
}

function isVulnerabilityPath(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ['nodes'])) return false;
  const nodes = value['nodes'];
  return Array.isArray(nodes) && nodes.length > 0 && nodes.length <= 100 && nodes.every((node) =>
    isRecord(node) &&
    hasOnlyKeys(node, ['packageName', 'version']) &&
    isNonEmptyString(node['packageName']) &&
    isStringOrNullField(node['version'])
  );
}

function isVulnerabilityContext(value: unknown): value is VulnerabilityContext {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'advisory', 'flaggedPackage', 'flaggedVersion', 'patchedVersion', 'primaryPath',
    'paths', 'pathsTruncated', 'directRoots', 'provenResolution', 'kevMatch',
  ])) return false;
  const paths = value['paths'];
  const roots = value['directRoots'];
  const resolution = value['provenResolution'];
  const resolutionOk = resolution === null || (
    isRecord(resolution) &&
    hasOnlyKeys(resolution, ['directDependencyChanges']) &&
    Array.isArray(resolution['directDependencyChanges']) &&
    resolution['directDependencyChanges'].length > 0 &&
    resolution['directDependencyChanges'].every((change) =>
      isRecord(change) &&
      hasOnlyKeys(change, ['packageName', 'fromVersion', 'targetVersion']) &&
      isNonEmptyString(change['packageName']) &&
      isStringOrNullField(change['fromVersion']) &&
      isNonEmptyString(change['targetVersion'])
    )
  );
  return (
    isAdvisory(value['advisory']) &&
    isNonEmptyString(value['flaggedPackage']) &&
    isStringOrNullField(value['flaggedVersion']) &&
    isPatchedVersionResult(value['patchedVersion']) &&
    isVulnerabilityPath(value['primaryPath']) &&
    Array.isArray(paths) && paths.length > 0 && paths.length <= 100 && paths.every(isVulnerabilityPath) &&
    isAbsentOr(value['pathsTruncated'], (entry) => typeof entry === 'boolean') &&
    Array.isArray(roots) && roots.length > 0 && roots.length <= 100 && roots.every((root) =>
      isRecord(root) &&
      hasOnlyKeys(root, ['packageName', 'version', 'pathCount']) &&
      isNonEmptyString(root['packageName']) &&
      isStringOrNullField(root['version']) &&
      typeof root['pathCount'] === 'number' && Number.isInteger(root['pathCount']) && root['pathCount'] > 0
    ) &&
    resolutionOk &&
    isAbsentOr(value['kevMatch'], isKevMatch)
  );
}

function isSecurityOutcome(value: unknown): value is SecurityOutcome {
  if (!isRecord(value) || !hasOnlyKeys(value, ['status', 'resolvedAdvisories', 'remaining', 'contexts', 'introduced', 'checkState', 'unaffectedElsewhereCount', 'beforeCount'])) return false;
  const status = value['status'];
  const resolvedAdvisories = value['resolvedAdvisories'];
  const remaining = value['remaining'];
  return (
    typeof status === 'string' &&
    SECURITY_OUTCOME_STATUSES.has(status) &&
    Array.isArray(resolvedAdvisories) &&
    resolvedAdvisories.every(isAttributedAdvisory) &&
    Array.isArray(remaining) &&
    remaining.every(isRemainingVulnerability) &&
    isAbsentOr(value['introduced'], (entries) => Array.isArray(entries) && entries.every(isRemainingVulnerability)) &&
    isAbsentOr(value['checkState'], (state) => state === 'complete' || state === 'unavailable' || state === 'off') &&
    isAbsentOr(value['unaffectedElsewhereCount'], (count) => typeof count === 'number' && Number.isInteger(count) && count > 0) &&
    isAbsentOr(value['beforeCount'], (count) => typeof count === 'number' && Number.isInteger(count) && count >= 0) &&
    isAbsentOr(value['contexts'], (contexts) => Array.isArray(contexts) && contexts.length <= 500 && contexts.every(isVulnerabilityContext))
  );
}

/** Shared with isUpgradeAnalysisPartialSection's `compatibility` section: one field-check implementation for both the complete presentation and the streamed partial. */
function isUpgradeAnalysisCompatibilityValue(value: unknown): value is UpgradeAnalysisCompatibility {
  if (!isRecord(value)) return false;
  const findings = value['findings'];
  return (
    hasOnlyKeys(value, ['status', 'completeness', 'findings', 'resolverVerification']) &&
    typeof value['status'] === 'string' &&
    COMPATIBILITY_STATUSES.has(value['status']) &&
    isCompatibilityCompleteness(value['completeness']) &&
    Array.isArray(findings) &&
    findings.every(isCompatibilityFinding) &&
    isAbsentOr(value['resolverVerification'], isResolverVerification)
  );
}

function isProjectCompatibilityEvidence(value: unknown): value is ProjectCompatibilityEvidence {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'kind', 'filePath', 'line', 'column', 'snippet', 'context', 'specifier', 'usageId', 'referenceIndex',
  ])) return false;
  const usageId = value['usageId'];
  const referenceIndex = value['referenceIndex'];
  const hasNavigation = usageId !== undefined || referenceIndex !== undefined;
  return (
    typeof value['kind'] === 'string' &&
    PROJECT_COMPATIBILITY_EVIDENCE_KINDS.has(value['kind'] as ProjectCompatibilityEvidence['kind']) &&
    isAbsentOr(value['filePath'], (entry) => typeof entry === 'string') &&
    isAbsentOr(value['line'], (entry) => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0) &&
    isAbsentOr(value['column'], (entry) => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0) &&
    isAbsentOr(value['snippet'], (entry) => typeof entry === 'string') &&
    isAbsentOr(value['context'], (entry) => typeof entry === 'string') &&
    isAbsentOr(value['specifier'], (entry) => typeof entry === 'string') &&
    (!hasNavigation || (isNonEmptyString(usageId) && typeof referenceIndex === 'number' && Number.isInteger(referenceIndex) && referenceIndex >= 0))
  );
}

function isProjectCompatibilityFinding(value: unknown): value is ProjectCompatibilityFinding {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    'id', 'category', 'confidence', 'packageName', 'targetVersion', 'title', 'explanation',
    'migrationHint', 'evidence', 'source', 'ruleId',
  ])) return false;
  const evidence = value['evidence'];
  return (
    isNonEmptyString(value['id']) &&
    typeof value['category'] === 'string' && PROJECT_COMPATIBILITY_CATEGORIES.has(value['category']) &&
    typeof value['confidence'] === 'string' && PROJECT_COMPATIBILITY_CONFIDENCES.has(value['confidence']) &&
    isNonEmptyString(value['packageName']) &&
    isNonEmptyString(value['targetVersion']) &&
    isNonEmptyString(value['title']) &&
    isNonEmptyString(value['explanation']) &&
    isAbsentOr(value['migrationHint'], (entry) => typeof entry === 'string') &&
    Array.isArray(evidence) && evidence.length <= 20 && evidence.every(isProjectCompatibilityEvidence) &&
    (value['source'] === 'generic' || value['source'] === 'framework-rule') &&
    isAbsentOr(value['ruleId'], (entry) => typeof entry === 'string')
  );
}

function isProjectCompatibilityAnalysis(value: unknown): value is ProjectCompatibilityAnalysis {
  if (!isRecord(value) || !hasOnlyKeys(value, ['identity', 'analyzers', 'findings', 'startedAt', 'completedAt'])) return false;
  const identity = value['identity'];
  const analyzers = value['analyzers'];
  const findings = value['findings'];
  if (!isRecord(identity) || !hasOnlyKeys(identity, [
    'packageName', 'currentVersion', 'targetVersion', 'requestId', 'sourceFingerprint',
  ])) return false;
  if (!Array.isArray(findings) || findings.length > 500 || !findings.every(isProjectCompatibilityFinding)) return false;
  if (!Array.isArray(analyzers) || analyzers.length > 30) return false;
  const analyzerOk = analyzers.every((analyzer) => {
    if (!isRecord(analyzer) || !hasOnlyKeys(analyzer, [
      'analyzerId', 'status', 'findings', 'unavailableReason', 'durationMs',
    ])) return false;
    const status = analyzer['status'];
    const analyzerFindings = analyzer['findings'];
    return (
      isNonEmptyString(analyzer['analyzerId']) &&
      (status === 'complete' || status === 'partial' || status === 'unavailable' || status === 'cancelled') &&
      Array.isArray(analyzerFindings) && analyzerFindings.length <= 500 && analyzerFindings.every(isProjectCompatibilityFinding) &&
      isAbsentOr(analyzer['unavailableReason'], (entry) => typeof entry === 'string') &&
      isAbsentOr(analyzer['durationMs'], (entry) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0)
    );
  });
  if (!analyzerOk) return false;
  const startedAt = value['startedAt'];
  const completedAt = value['completedAt'];
  if (typeof startedAt !== 'string' || typeof completedAt !== 'string') return false;
  const startedMs = Date.parse(startedAt);
  const completedMs = Date.parse(completedAt);
  return (
    isNonEmptyString(identity['packageName']) &&
    isNonEmptyString(identity['currentVersion']) &&
    isNonEmptyString(identity['targetVersion']) &&
    isNonEmptyString(identity['requestId']) &&
    isNonEmptyString(identity['sourceFingerprint']) &&
    Number.isFinite(startedMs) && Number.isFinite(completedMs) &&
    new Date(startedMs).toISOString() === startedAt &&
    new Date(completedMs).toISOString() === completedAt &&
    completedMs >= startedMs &&
    findings.every((finding) => finding.packageName === identity['packageName'] && finding.targetVersion === identity['targetVersion'])
  );
}

/** Shared with isUpgradeAnalysisPartialSection's `overview` section. */
function isUpgradeAnalysisChangesValue(value: unknown): value is UpgradeAnalysisChange[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BULK_UPGRADE_CHANGES) return false;
  const changeNames = new Set<string>();
  for (const change of value) {
    if (
      !isRecord(change) ||
      !hasOnlyKeys(change, ['packageName', 'currentVersion', 'targetVersion', 'classification', 'majorUpdate']) ||
      !isNonEmptyString(change['packageName']) ||
      !isNonEmptyString(change['currentVersion']) ||
      !isNonEmptyString(change['targetVersion']) ||
      typeof change['classification'] !== 'string' ||
      !CLASSIFICATIONS.has(change['classification']) ||
      typeof change['majorUpdate'] !== 'boolean' ||
      changeNames.has(change['packageName'])
    ) {
      return false;
    }
    changeNames.add(change['packageName']);
  }
  return true;
}

/** Shared with isUpgradeAnalysisPartialSection's `smart-plan` section. */
function isUpgradeAnalysisSmartPlanValue(value: unknown): value is UpgradeAnalysisSmartPlan | null {
  if (value === null) return true;
  if (!isRecord(value) || !hasOnlyKeys(value, ['changes', 'reasonFindingIds'])) return false;
  const changes = value['changes'];
  const reasonFindingIds = value['reasonFindingIds'];
  return (
    Array.isArray(changes) &&
    changes.every(
      (change) =>
        isRecord(change) &&
        hasOnlyKeys(change, ['packageName', 'currentVersion', 'targetVersion']) &&
        typeof change['packageName'] === 'string' &&
        typeof change['currentVersion'] === 'string' &&
        typeof change['targetVersion'] === 'string'
    ) &&
    Array.isArray(reasonFindingIds) &&
    reasonFindingIds.every((id) => typeof id === 'string')
  );
}

/** Shared with isUpgradeAnalysisPartialSection's `overview` section, and structurally identical to (but kept separate from) RemoveAnalysisFiles's inline check. */
function isUpgradeAnalysisFilesValue(value: unknown): value is UpgradeAnalysisFiles {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['manifestPath', 'lockfilePath', 'rollbackAvailable']) &&
    typeof value['manifestPath'] === 'string' &&
    typeof value['lockfilePath'] === 'string' &&
    typeof value['rollbackAvailable'] === 'boolean'
  );
}

function isUpgradeAnalysisPresentation(value: unknown): value is UpgradeAnalysisPresentation {
  if (!isRecord(value)) return false;

  if (
    !hasOnlyKeys(value, [
      'analysisId',
      'analyzedAt',
      'expiresAt',
      'package',
      'currentVersion',
      'targetVersion',
      'classification',
      'majorUpdate',
      'changes',
      'compatibility',
      'projectCompatibility',
      'security',
      'smartPlan',
      'verification',
      'files',
    ])
  ) {
    return false;
  }

  if (!isUpgradeAnalysisCompatibilityValue(value['compatibility'])) return false;
  if (!isProjectCompatibilityAnalysis(value['projectCompatibility'])) return false;
  const projectCompatibility = value['projectCompatibility'];

  const changes = value['changes'];
  if (!isUpgradeAnalysisChangesValue(changes)) return false;

  const security = value['security'];
  if (security !== null && !isSecurityOutcome(security)) return false;

  if (!isUpgradeAnalysisSmartPlanValue(value['smartPlan'])) return false;

  if (!isVerification(value['verification'])) return false;

  if (!isUpgradeAnalysisFilesValue(value['files'])) return false;

  const firstChange = changes[0];
  if (typeof value['analyzedAt'] !== 'string' || typeof value['expiresAt'] !== 'string') return false;
  const analyzedMs = Date.parse(value['analyzedAt']);
  const expiresMs = Date.parse(value['expiresAt']);
  return (
    typeof value['analysisId'] === 'string' &&
    Number.isFinite(analyzedMs) &&
    Number.isFinite(expiresMs) &&
    new Date(analyzedMs).toISOString() === value['analyzedAt'] &&
    new Date(expiresMs).toISOString() === value['expiresAt'] &&
    expiresMs > analyzedMs &&
    typeof value['package'] === 'string' &&
    typeof value['currentVersion'] === 'string' &&
    typeof value['targetVersion'] === 'string' &&
    typeof value['classification'] === 'string' &&
    CLASSIFICATIONS.has(value['classification']) &&
    typeof value['majorUpdate'] === 'boolean' &&
    firstChange !== undefined &&
    firstChange['packageName'] === value['package'] &&
    firstChange['currentVersion'] === value['currentVersion'] &&
    firstChange['targetVersion'] === value['targetVersion'] &&
    firstChange['classification'] === value['classification'] &&
    firstChange['majorUpdate'] === value['majorUpdate'] &&
    projectCompatibility.identity.packageName === value['package'] &&
    projectCompatibility.identity.currentVersion === value['currentVersion'] &&
    projectCompatibility.identity.targetVersion === value['targetVersion']
  );
}

/** Validates one UpgradeAnalysisPartialSection: reuses the same per-field checks isUpgradeAnalysisPresentation uses for the equivalent complete field, so the two can never silently diverge. */
function isUpgradeAnalysisPartialSection(value: unknown): value is UpgradeAnalysisPartialSection {
  if (!isRecord(value)) return false;
  const kind = value['kind'];
  if (kind === 'overview') {
    return (
      hasOnlyKeys(value, [
        'kind',
        'currentVersion',
        'targetVersion',
        'classification',
        'majorUpdate',
        'changes',
        'verification',
        'files',
      ]) &&
      isNonEmptyString(value['currentVersion']) &&
      isNonEmptyString(value['targetVersion']) &&
      typeof value['classification'] === 'string' &&
      CLASSIFICATIONS.has(value['classification']) &&
      typeof value['majorUpdate'] === 'boolean' &&
      isUpgradeAnalysisChangesValue(value['changes']) &&
      isVerification(value['verification']) &&
      isUpgradeAnalysisFilesValue(value['files'])
    );
  }
  if (kind === 'compatibility') {
    return hasOnlyKeys(value, ['kind', 'compatibility']) && isUpgradeAnalysisCompatibilityValue(value['compatibility']);
  }
  if (kind === 'project-compatibility') {
    return hasOnlyKeys(value, ['kind', 'projectCompatibility']) && isProjectCompatibilityAnalysis(value['projectCompatibility']);
  }
  if (kind === 'security') {
    const security = value['security'];
    return hasOnlyKeys(value, ['kind', 'security']) && (security === null || isSecurityOutcome(security));
  }
  if (kind === 'smart-plan') {
    return hasOnlyKeys(value, ['kind', 'smartPlan']) && isUpgradeAnalysisSmartPlanValue(value['smartPlan']);
  }
  return false;
}

function isVerification(value: unknown): value is UpgradeAnalysisVerification {
  if (!isRecord(value)) return false;
  if (value['configured'] === false) {
    return (
      hasOnlyKeys(value, ['configured', 'suggestedScriptNames']) &&
      isScriptNameList(value['suggestedScriptNames'], MAX_VERIFICATION_SUGGESTIONS)
    );
  }
  return (
    value['configured'] === true &&
    hasOnlyKeys(value, ['configured', 'scriptNames']) &&
    Array.isArray(value['scriptNames']) &&
    value['scriptNames'].every((name: unknown) => typeof name === 'string')
  );
}

function isRemoveAnalysisPresentation(value: unknown): value is RemoveAnalysisPresentation {
  if (!isRecord(value)) return false;
  if (!hasOnlyKeys(value, ['analysisId', 'analyzedAt', 'expiresAt', 'package', 'changes', 'verification', 'files'])) return false;
  if (!isVerification(value['verification'])) return false;

  if (!isCanonicalIsoDate(value['analyzedAt']) || !isCanonicalIsoDate(value['expiresAt'])) return false;
  if (Date.parse(value['expiresAt']) <= Date.parse(value['analyzedAt'])) return false;

  const changes = value['changes'];
  if (!Array.isArray(changes) || changes.length > MAX_BULK_REMOVE_CHANGES) return false;
  const changeNames = new Set<string>();
  for (const change of changes) {
    if (
      !isRecord(change) ||
      !hasOnlyKeys(change, ['packageName', 'classification', 'stillRequiredBy']) ||
      !isNonEmptyString(change['packageName']) ||
      typeof change['classification'] !== 'string' ||
      !CLASSIFICATIONS.has(change['classification']) ||
      !Array.isArray(change['stillRequiredBy']) ||
      !change['stillRequiredBy'].every((name: unknown) => typeof name === 'string') ||
      changeNames.has(change['packageName'])
    ) {
      return false;
    }
    changeNames.add(change['packageName']);
  }

  if (changes.length === 0) return false;

  const files = value['files'];
  if (
    !isRecord(files) ||
    !hasOnlyKeys(files, ['manifestPath', 'lockfilePath', 'rollbackAvailable']) ||
    typeof files['manifestPath'] !== 'string' ||
    typeof files['lockfilePath'] !== 'string' ||
    typeof files['rollbackAvailable'] !== 'boolean'
  ) {
    return false;
  }

  return typeof value['analysisId'] === 'string' && typeof value['package'] === 'string';
}

const REMEDIATION_OUTCOME_STATUSES: ReadonlySet<string> = new Set<RemediationOutcomeStatus>([
  'resolved',
  'remains',
  'unknown',
]);

function isRemediationResult(value: unknown): value is RemediationResult {
  if (!isRecord(value) || !hasOnlyKeys(value, ['status', 'security'])) return false;
  const status = value['status'];
  return typeof status === 'string' && REMEDIATION_OUTCOME_STATUSES.has(status) && isSecurityOutcome(value['security']);
}

const TRANSITIVE_REMEDIATION_PLAN_OUTCOMES: ReadonlySet<string> = new Set<TransitiveRemediationPlanOutcome>([
  'full',
  'partial',
  'no-fix',
  'unsafe',
  'unavailable',
]);
const TRANSITIVE_REMEDIATION_PROGRESS_PHASES: ReadonlySet<string> = new Set<TransitiveRemediationProgressPhase>([
  'preparing',
  'installing',
  'verifying-security',
  'verifying-project',
  'rolling-back',
]);
const TRANSITIVE_REMEDIATION_APPLY_OUTCOMES: ReadonlySet<string> = new Set<TransitiveRemediationApplyOutcome>([
  'verified',
  'partial',
  'rolled-back',
  'cancelled',
  'unverified',
  'recovery-required',
]);
const TRANSITIVE_REMEDIATION_VERIFICATION_OUTCOMES = new Set([
  'passed',
  'not-configured',
  'failed',
  'not-run',
  'unavailable',
]);
const TRANSITIVE_REMEDIATION_ROLLBACK_OUTCOMES = new Set(['not-needed', 'succeeded', 'failed', 'conflict']);
const TRANSITIVE_REMEDIATION_SEVERITIES = new Set<Severity>(['critical', 'high', 'moderate', 'low', 'info']);
const MAX_REMEDIATION_CHANGES = 200;
const MAX_REMEDIATION_ADVISORIES = 400;
const MAX_REMEDIATION_PATHS = 32;
const MAX_REMEDIATION_PATH_SEGMENTS = 64;

function isBoundedStringArray(value: unknown, maximum: number): value is string[] {
  return Array.isArray(value) && value.length <= maximum && value.every(isNonEmptyString) && new Set(value).size === value.length;
}

function isRemediationPaths(value: unknown, allowEmpty = false): value is string[][] {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.length <= MAX_REMEDIATION_PATHS &&
    value.every(
      (path) =>
        Array.isArray(path) &&
        path.length > 0 &&
        path.length <= MAX_REMEDIATION_PATH_SEGMENTS &&
        path.every(isNonEmptyString)
    )
  );
}

function isTransitiveRemediationChange(value: unknown): value is TransitiveRemediationChange {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['packageName', 'fromVersions', 'toVersions', 'affectedPaths', 'targeted']) &&
    isNonEmptyString(value['packageName']) &&
    isBoundedStringArray(value['fromVersions'], 32) &&
    isBoundedStringArray(value['toVersions'], 32) &&
    (value['fromVersions'].length > 0 || value['toVersions'].length > 0) &&
    isRemediationPaths(value['affectedPaths'], true) &&
    typeof value['targeted'] === 'boolean'
  );
}

function isTransitiveRemediationAdvisorySummary(value: unknown): value is TransitiveRemediationAdvisorySummary {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['advisoryId', 'identifiers', 'title', 'severity', 'flaggedPackage', 'affectedPaths', 'kevMatch']) &&
    isNonEmptyString(value['advisoryId']) &&
    isBoundedStringArray(value['identifiers'], 32) &&
    isNonEmptyString(value['title']) &&
    typeof value['severity'] === 'string' &&
    TRANSITIVE_REMEDIATION_SEVERITIES.has(value['severity'] as Severity) &&
    isNonEmptyString(value['flaggedPackage']) &&
    isRemediationPaths(value['affectedPaths']) &&
    isAbsentOr(value['kevMatch'], isKevMatch)
  );
}

function isBoundedArrayOf<T>(
  value: unknown,
  maximum: number,
  predicate: (entry: unknown) => entry is T
): value is T[] {
  return Array.isArray(value) && value.length <= maximum && value.every(predicate);
}

function isCanonicalIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function isTransitiveRemediationPlanSummary(value: unknown): value is TransitiveRemediationPlanSummary {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'analysisId',
      'rootPackage',
      'currentVersion',
      'outcome',
      'explanation',
      'generatedAt',
      'expiresAt',
      'packageManager',
      'packageManagerVersion',
      'lifecycleScriptsEnabled',
      'directRootUnchanged',
      'files',
      'changes',
      'resolvedAdvisories',
      'remainingAdvisories',
      'introducedAdvisories',
      'blockingReasons',
      'verification',
    ]) ||
    !isNonEmptyString(value['analysisId']) ||
    !isNonEmptyString(value['rootPackage']) ||
    !isNonEmptyString(value['currentVersion']) ||
    typeof value['outcome'] !== 'string' ||
    !TRANSITIVE_REMEDIATION_PLAN_OUTCOMES.has(value['outcome']) ||
    !isNonEmptyString(value['explanation']) ||
    !isCanonicalIsoDate(value['generatedAt']) ||
    !isCanonicalIsoDate(value['expiresAt']) ||
    Date.parse(value['expiresAt']) <= Date.parse(value['generatedAt']) ||
    !(value['packageManager'] === null || (typeof value['packageManager'] === 'string' && PACKAGE_MANAGERS.has(value['packageManager']))) ||
    !(value['packageManagerVersion'] === null || isNonEmptyString(value['packageManagerVersion'])) ||
    typeof value['lifecycleScriptsEnabled'] !== 'boolean' ||
    typeof value['directRootUnchanged'] !== 'boolean' ||
    !isRecord(value['files']) ||
    !hasOnlyKeys(value['files'], ['manifestPath', 'lockfilePath', 'manifestChanged', 'lockfileChanged']) ||
    typeof value['files']['manifestPath'] !== 'string' ||
    typeof value['files']['lockfilePath'] !== 'string' ||
    typeof value['files']['manifestChanged'] !== 'boolean' ||
    typeof value['files']['lockfileChanged'] !== 'boolean' ||
    !isBoundedArrayOf(value['changes'], MAX_REMEDIATION_CHANGES, isTransitiveRemediationChange) ||
    !isBoundedArrayOf(value['resolvedAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary) ||
    !isBoundedArrayOf(value['remainingAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary) ||
    !isBoundedArrayOf(value['introducedAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary) ||
    !Array.isArray(value['blockingReasons']) ||
    value['blockingReasons'].length > 32 ||
    !value['blockingReasons'].every(isNonEmptyString) ||
    !isVerification(value['verification'])
  ) {
    return false;
  }

  const actionable = value['outcome'] === 'full' || value['outcome'] === 'partial';
  if (!actionable) return true;
  return (
    value['changes'].length > 0 &&
    value['changes'].some((change) => change.targeted && change.toVersions.length > 0) &&
    value['resolvedAdvisories'].length > 0 &&
    value['introducedAdvisories'].length === 0 &&
    value['directRootUnchanged'] === true &&
    value['files']['manifestChanged'] === false &&
    value['files']['lockfileChanged'] === true &&
    (value['outcome'] === 'full'
      ? value['remainingAdvisories'].length === 0
      : value['remainingAdvisories'].length > 0)
  );
}

function isTransitiveRemediationApplyResult(value: unknown): value is TransitiveRemediationApplyResult {
  const valid = (
    isRecord(value) &&
    hasOnlyKeys(value, [
      'checks', 'undoId', 'noProjectChecks',
      'outcome',
      'reason',
      'message',
      'verification',
      'rollback',
      'resolvedAdvisories',
      'remainingAdvisories',
      'introducedAdvisories',
    ]) &&
    typeof value['outcome'] === 'string' &&
    TRANSITIVE_REMEDIATION_APPLY_OUTCOMES.has(value['outcome']) &&
    (value['reason'] === undefined || (value['reason'] === 'install-inputs-changed' && value['outcome'] === 'recovery-required')) &&
    (value['undoId'] === undefined || (isRecoveryId(value['undoId']) && ['verified', 'partial', 'unverified'].includes(value['outcome']))) &&
    isNonEmptyString(value['message']) &&
    isProjectChecks(value['checks']) &&
    isAbsentOr(value['noProjectChecks'], (v) => v === true) &&
    typeof value['verification'] === 'string' &&
    TRANSITIVE_REMEDIATION_VERIFICATION_OUTCOMES.has(value['verification']) &&
    typeof value['rollback'] === 'string' &&
    TRANSITIVE_REMEDIATION_ROLLBACK_OUTCOMES.has(value['rollback']) &&
    isBoundedArrayOf(value['resolvedAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary) &&
    isBoundedArrayOf(value['remainingAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary) &&
    isBoundedArrayOf(value['introducedAdvisories'], MAX_REMEDIATION_ADVISORIES, isTransitiveRemediationAdvisorySummary)
  );
  if (!valid) return false;
  const result = value as unknown as TransitiveRemediationApplyResult;
  const outcome = result.outcome;
  if (outcome === 'verified') {
    return result.verification === 'passed' && result.rollback === 'not-needed' &&
      result.resolvedAdvisories.length > 0 && result.remainingAdvisories.length === 0 &&
      result.introducedAdvisories.length === 0;
  }
  if (outcome === 'partial') {
    return result.verification === 'passed' && result.rollback === 'not-needed' &&
      result.resolvedAdvisories.length > 0 && result.remainingAdvisories.length > 0 &&
      result.introducedAdvisories.length === 0;
  }
  if (outcome === 'rolled-back') {
    return result.rollback === 'succeeded' && result.resolvedAdvisories.length === 0 &&
      result.introducedAdvisories.length === 0;
  }
  if (outcome === 'cancelled') {
    return (result.rollback === 'not-needed' || result.rollback === 'succeeded') &&
      result.resolvedAdvisories.length === 0 && result.introducedAdvisories.length === 0;
  }
  if (outcome === 'recovery-required') {
    return (result.rollback === 'failed' || result.rollback === 'conflict') &&
      result.resolvedAdvisories.length === 0 && result.remainingAdvisories.length === 0 &&
      result.introducedAdvisories.length === 0;
  }
  return result.rollback === 'not-needed';
}

const REFERENCE_KINDS: ReadonlySet<string> = new Set(['import', 'require', 'dynamic-import', 'script', 'config']);

function isDependencyReference(value: unknown): value is DependencyReference {
  if (!isRecord(value)) return false;
  return (
    typeof value['filePath'] === 'string' &&
    typeof value['line'] === 'number' &&
    typeof value['column'] === 'number' &&
    typeof value['snippet'] === 'string' &&
    typeof value['kind'] === 'string' &&
    REFERENCE_KINDS.has(value['kind']) &&
    isAbsentOr(value['context'], (v) => typeof v === 'string')
  );
}

function isDependencyUsageResult(value: unknown): value is DependencyUsageResult {
  if (!isRecord(value)) return false;
  const references = value['references'];
  return (
    typeof value['packageName'] === 'string' &&
    Array.isArray(references) &&
    references.every(isDependencyReference) &&
    typeof value['truncated'] === 'boolean' &&
    isAbsentOr(value['coverageReasons'], (v) => Array.isArray(v) && v.every((reason: unknown) => typeof reason === 'string')) &&
    typeof value['scannedFileCount'] === 'number' &&
    typeof value['scannedAt'] === 'string'
  );
}

const REMOVAL_EVIDENCE_KINDS: ReadonlySet<string> = new Set<RemovalEvidenceKind>([
  'source-reference',
  'script-reference',
  'config-reference',
  'peer-requirement',
  'transitive-dependency',
]);

const REMOVAL_ASSESSMENT_STATUSES: ReadonlySet<string> = new Set(['low-risk', 'review', 'blocked', 'unknown']);

function isRemovalEvidence(value: unknown): value is RemovalEvidence {
  if (!isRecord(value) || typeof value['kind'] !== 'string' || !REMOVAL_EVIDENCE_KINDS.has(value['kind'])) {
    return false;
  }
  if (value['kind'] === 'peer-requirement') {
    return (
      hasOnlyKeys(value, ['kind', 'summary', 'requiredBy', 'requestedRange', 'optional']) &&
      typeof value['summary'] === 'string' &&
      isNonEmptyString(value['requiredBy']) &&
      typeof value['requestedRange'] === 'string' &&
      typeof value['optional'] === 'boolean'
    );
  }
  return hasOnlyKeys(value, ['kind', 'summary']) && typeof value['summary'] === 'string';
}

function isRemovalAssessment(value: unknown): value is RemovalAssessment {
  if (!isRecord(value) || !hasOnlyKeys(value, ['status', 'evidence'])) return false;
  const status = value['status'];
  const evidence = value['evidence'];
  return (
    typeof status === 'string' &&
    REMOVAL_ASSESSMENT_STATUSES.has(status) &&
    Array.isArray(evidence) &&
    evidence.every(isRemovalEvidence)
  );
}

function isRemovalImpactAssessment(value: unknown): value is RemovalImpactAssessment {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['packageName', 'assessment', 'usageId']) &&
    isNonEmptyString(value['packageName']) &&
    isRemovalAssessment(value['assessment']) &&
    isNonEmptyString(value['usageId'])
  );
}

function isUsageAnalysisResult(value: unknown): value is UsageAnalysisResult {
  return (
    isRecord(value) &&
    isNonEmptyString(value['usageId']) &&
    isDependencyUsageResult(value['result']) &&
    typeof value['cacheExpiresAt'] === 'string' &&
    typeof value['fromCache'] === 'boolean'
  );
}

const UPGRADE_TARGET_LABELS: ReadonlySet<string> = new Set(['recommended', 'lts', 'latest', 'security-fix']);

function isUpgradeTargetOption(value: unknown): value is UpgradeTargetOption {
  if (!isRecord(value) || !hasOnlyKeys(value, ['version', 'channel', 'labels'])) return false;
  const labels = value['labels'];
  return (
    isNonEmptyString(value['version']) &&
    (value['channel'] === 'stable' || value['channel'] === 'prerelease') &&
    Array.isArray(labels) &&
    labels.every((label) => typeof label === 'string' && UPGRADE_TARGET_LABELS.has(label)) &&
    new Set(labels).size === labels.length
  );
}

function isUpgradeTargetOptions(value: unknown): value is UpgradeTargetOptions {
  if (!isRecord(value) || !hasOnlyKeys(value, ['recommendedVersion', 'options', 'truncated', 'tagsOnly'])) return false;
  const recommendedVersion = value['recommendedVersion'];
  const options = value['options'];
  return (
    (recommendedVersion === null || isNonEmptyString(recommendedVersion)) &&
    Array.isArray(options) &&
    options.every(isUpgradeTargetOption) &&
    new Set(options.map((option) => option.version)).size === options.length &&
    typeof value['truncated'] === 'boolean' &&
    isAbsentOr(value['tagsOnly'], (v) => v === true) &&
    (recommendedVersion === null || options.some((option) => option.version === recommendedVersion))
  );
}

const SMART_CLEANUP_COMPLETION_METRIC_IDS: ReadonlySet<string> = new Set([
  'dependencies',
  'deprecated-dependencies',
  'vulnerable-dependencies',
  'advisory-findings',
]);

function isSmartCleanupCompletionMetric(value: unknown): value is SmartCleanupCompletionMetricPresentation {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['id', 'label', 'before', 'after', 'detail']) &&
    typeof value['id'] === 'string' &&
    SMART_CLEANUP_COMPLETION_METRIC_IDS.has(value['id']) &&
    isNonEmptyString(value['label']) &&
    typeof value['before'] === 'number' && Number.isInteger(value['before']) && value['before'] >= 0 &&
    typeof value['after'] === 'number' && Number.isInteger(value['after']) && value['after'] >= 0 &&
    isNonEmptyString(value['detail'])
  );
}

function isSmartCleanupAdvisoryOutcome(value: unknown): value is SmartCleanupAdvisoryOutcomePresentation {
  const identifiers = isRecord(value) ? value['identifiers'] : undefined;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['sourceId', 'identifiers', 'flaggedPackage', 'severity', 'title']) &&
    isNonEmptyString(value['sourceId']) &&
    Array.isArray(identifiers) && identifiers.every(isNonEmptyString) &&
    isNonEmptyString(value['flaggedPackage']) &&
    (value['severity'] === 'critical' || value['severity'] === 'high' || value['severity'] === 'moderate' || value['severity'] === 'low' || value['severity'] === 'info') &&
    isNonEmptyString(value['title'])
  );
}

function isSmartCleanupCompletionPresentation(value: unknown): value is SmartCleanupCompletionPresentation {
  if (!isRecord(value) || !hasOnlyKeys(value, ['status', 'metrics', 'removedAdvisories', 'introducedAdvisories', 'completedActionIds', 'skippedActionIds', 'failedActionIds', 'reason'])) return false;
  const metrics = value['metrics'];
  const removed = value['removedAdvisories'];
  const introduced = value['introducedAdvisories'];
  const completedActionIds = value['completedActionIds'];
  const skippedActionIds = value['skippedActionIds'];
  const failedActionIds = value['failedActionIds'];
  return (
    (value['status'] === 'verified' || value['status'] === 'partial' || value['status'] === 'stale') &&
    Array.isArray(metrics) && metrics.every(isSmartCleanupCompletionMetric) &&
    new Set(metrics.map((metric) => metric.id)).size === metrics.length &&
    Array.isArray(removed) && removed.every(isSmartCleanupAdvisoryOutcome) &&
    Array.isArray(introduced) && introduced.every(isSmartCleanupAdvisoryOutcome) &&
    Array.isArray(completedActionIds) && completedActionIds.every(isNonEmptyString) &&
    Array.isArray(skippedActionIds) && skippedActionIds.every(isNonEmptyString) &&
    Array.isArray(failedActionIds) && failedActionIds.every(isNonEmptyString) &&
    (value['reason'] === undefined || isNonEmptyString(value['reason']))
  );
}

function isUpdateAdvisoryContext(value: unknown): value is UpdateAdvisoryContext {
  return isRecord(value) && hasOnlyKeys(value, ['scanId', 'projectId', 'sourceGeneration', 'settingsGeneration']) &&
    isNonEmptyString(value['projectId']) && ['scanId', 'sourceGeneration', 'settingsGeneration'].every(key =>
      Number.isSafeInteger(value[key]) && (value[key] as number) >= 0);
}

function isUpdateAdvisoryResults(value: unknown): value is UpdateAdvisoryResult[] {
  return Array.isArray(value) && value.every(result => {
    if (!isRecord(result) || !isNonEmptyString(result['name']) || !isNonEmptyString(result['version'])) return false;
    if (result['status'] === 'unavailable') return hasOnlyKeys(result, ['name', 'version', 'status']);
    return result['status'] === 'checked' && hasOnlyKeys(result, ['name', 'version', 'status', 'count', 'highestSeverity', 'knownExploited']) &&
      Number.isSafeInteger(result['count']) && (result['count'] as number) >= 0 &&
      (result['knownExploited'] === undefined || (result['knownExploited'] === true && (result['count'] as number) > 0)) &&
      (result['count'] === 0 ? result['highestSeverity'] === null :
        ['critical', 'high', 'moderate', 'low', 'info'].includes(result['highestSeverity'] as string));
  });
}

function isRemovalFailureDetails(value: unknown): boolean {
  return isRecord(value) && hasOnlyKeys(value, ['analysisId', 'packages', 'checks', 'install', 'verification', 'rollback', 'completion']) &&
    (value['completion'] === undefined || ['kept', 'rolled-back', 'not-started', 'incomplete', 'unknown'].includes(String(value['completion']))) &&
    isNonEmptyString(value['analysisId']) && Array.isArray(value['packages']) && value['packages'].length > 0 && value['packages'].every(isNonEmptyString) &&
    new Set(value['packages']).size === value['packages'].length && Array.isArray(value['checks']) && isProjectChecks(value['checks']) &&
    ['succeeded', 'failed', 'cancelled', 'unknown', 'not-run'].includes(String(value['install'])) &&
    ['passed', 'failed', 'cancelled', 'unknown', 'not-run'].includes(String(value['verification'])) &&
    ['succeeded', 'failed', 'conflict', 'not-needed'].includes(String(value['rollback']));
}

function isProjectChecks(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  return value.every(check => {
    if (!isRecord(check) || !hasOnlyKeys(check, ['id', 'kind', 'scriptName', 'command', 'status', 'exitCode', 'reason', 'message', 'terminalAvailable'])) return false;
    if (!isNonEmptyString(check['id']) || ids.has(check['id'])) return false;
    ids.add(check['id']);
    const status = check['status'];
    const exit = check['exitCode'];
    return (check['kind'] === 'install' || (check['kind'] === 'script' && isNonEmptyString(check['scriptName']))) &&
      (check['scriptName'] === undefined || isNonEmptyString(check['scriptName'])) && isNonEmptyString(check['command']) &&
      ['passed', 'failed', 'not-run', 'no-script', 'unknown'].includes(String(status)) &&
      (exit === undefined || (typeof exit === 'number' && Number.isSafeInteger(exit) && (status === 'passed' ? exit === 0 : status === 'failed' && exit !== 0))) &&
      (status !== 'no-script' || check['kind'] === 'script') &&
      (!['not-run', 'no-script'].includes(String(status)) || isNonEmptyString(check['reason'])) &&
      (check['reason'] === undefined || isNonEmptyString(check['reason'])) && (check['message'] === undefined || isNonEmptyString(check['message'])) &&
      (check['terminalAvailable'] === undefined || (check['terminalAvailable'] === true && status === 'failed'));
  });
}

function isRequestIdentity(value: unknown): value is RequestIdentity {
  return isRecord(value) && hasOnlyKeys(value, ['id', 'epoch']) &&
    isNonEmptyString(value['id']) && value['id'].length <= 256 && isNonEmptyString(value['epoch']) && value['epoch'].length <= 256;
}
export function isRequestContext(value: unknown): value is RequestContext {
  if (!isRecord(value) || !hasOnlyKeys(value, ['id', 'epoch', 'action', 'family', 'projectId'])) return false;
  return isRequestIdentity({ id: value['id'], epoch: value['epoch'] }) && isNonEmptyString(value['projectId']) &&
    typeof value['action'] === 'string' && Object.hasOwn(REQUEST_FAMILIES, value['action']) &&
    REQUEST_FAMILIES[value['action'] as WebviewToHostMessage['type']] === value['family'];
}
function isOperationFacts(value: unknown): value is OperationStatusFacts {
  return isRecord(value) && hasOnlyKeys(value, ['operationId', 'operationKind', 'outcome', 'admission', 'waitingForUser']) &&
    (value['waitingForUser'] === undefined || typeof value['waitingForUser'] === 'boolean') &&
    isNonEmptyString(value['operationId']) && (value['admission'] === 'blocked' || value['admission'] === 'allowed') &&
    (value['operationKind'] === 'change' ? ['pending', 'settled', 'rejected-before-writing', 'unknown'].includes(String(value['outcome'])) :
      value['operationKind'] === 'read-only' && ['running', 'answered', 'unknown'].includes(String(value['outcome'])));
}
export function isHostToWebviewMessage(value: unknown): value is HostToWebviewMessage {
  if (!isRecord(value)) return false;
  const { delivery, sessionEpoch, ...payload } = value;
  if (sessionEpoch !== undefined && (!isNonEmptyString(sessionEpoch) || sessionEpoch.length > 256)) return false;
  if (delivery !== undefined) {
    if (!isRecord(delivery)) return false;
    if (delivery['kind'] === 'reply') {
      if (!hasOnlyKeys(delivery, ['kind', 'context']) || !isRequestContext(delivery['context'])) return false;
      const flow: ReplyFlow = REPLY_FLOWS[delivery['context'].family];
      if (!['request-liveness', 'display-unavailable', 'stale-session', 'request-rejected'].includes(String(payload['status'])) &&
          !flow.progress.includes(payload['status'] as HostToWebviewMessage['status']) &&
          !flow.terminal.includes(payload['status'] as HostToWebviewMessage['status'])) return false;
      if ('request' in payload && (!isRequestContext(payload['request']) ||
          Object.keys(delivery['context']).some(key => (payload['request'] as unknown as Record<string, unknown>)[key] !==
            (delivery['context'] as unknown as Record<string, unknown>)[key]))) return false;
    } else if (delivery['kind'] !== 'broadcast' || !hasOnlyKeys(delivery, ['kind', 'projectId', 'epoch']) ||
        !isNonEmptyString(delivery['projectId']) || !isNonEmptyString(delivery['epoch'])) return false;
  }
  if (payload['status'] === 'request-liveness' && (delivery?.kind !== 'reply' ||
      (!isRequestContext(delivery.context) || READ_LIFETIMES_MS[delivery.context.family] === undefined))) return false;
  return isHostPayload(payload);
}

function isHostPayload(value: unknown): boolean {
  if (!isRecord(value)) return false;

  const status = value['status'];
  if (typeof status !== 'string') return false;
  if (status === 'request-liveness') return hasOnlyKeys(value, ['status', 'sequence', 'waitingForUser']) &&
    (value['waitingForUser'] === undefined || typeof value['waitingForUser'] === 'boolean') &&
    Number.isSafeInteger(value['sequence']) && (value['sequence'] as number) > 0;
  if (status === 'operation-status') {
    const { status: _status, ...facts } = value;
    return isOperationFacts(facts);
  }
  if (status === 'display-unavailable' || status === 'stale-session' || status === 'request-rejected') {
    return hasOnlyKeys(value, ['status', 'request', 'reason', 'facts']) && isRequestContext(value['request']) &&
      isNonEmptyString(value['reason']) && value['reason'].length <= 240 &&
      (status === 'display-unavailable' && value['facts'] === undefined || isOperationFacts(value['facts']));
  }

  if (status === 'check-terminal') return hasOnlyKeys(value, ['status', 'commandId', 'available']) && isNonEmptyString(value['commandId']) && typeof value['available'] === 'boolean';
  if (status === 'dependency-task') return hasOnlyKeys(value, ['status', 'state']) &&
    ['running', 'still-running', 'idle'].includes(value['state'] as string);
  if (status === 'recovery-entries') return hasOnlyKeys(value, ['status', 'entries']) &&
    Array.isArray(value['entries']) && value['entries'].length <= 1000 && value['entries'].every((entry: unknown) =>
      isRecord(entry) && hasOnlyKeys(entry, ['id', 'label', 'classification']) && isRecoveryHash(entry['id']) && typeof entry['label'] === 'string' &&
      (entry['classification'] === 'recoverable' || entry['classification'] === 'foreign' || entry['classification'] === 'restored-rollback'));
  if (status === 'recovery') return hasOnlyKeys(value, ['status', 'recovery']) && isRecoveryPresentation(value['recovery']);
  if (status === 'smart-cleanup-backup') return hasOnlyKeys(value, ['status', 'analysisId', 'outcome']) && isNonEmptyString(value['analysisId']) &&
    (value['outcome'] === 'changed' || value['outcome'] === 'restored' || value['outcome'] === 'resolved' || value['outcome'] === 'unavailable');
  if (status === 'smart-cleanup-backups') return hasOnlyKeys(value, ['status', 'entries']) &&
    Array.isArray(value['entries']) && value['entries'].length <= 1000 && value['entries'].every((entry: unknown) =>
      isRecord(entry) && hasOnlyKeys(entry, ['analysisId', 'label', 'operation']) && (entry['operation'] === undefined || isUndoOperation(entry['operation'])) && isNonEmptyString(entry['analysisId']) && typeof entry['label'] === 'string');
  if (status === 'update-advisories') {
    return hasOnlyKeys(value, ['status', 'context', 'results']) &&
      isUpdateAdvisoryContext(value['context']) && isUpdateAdvisoryResults(value['results']);
  }
  if (status === 'kev-update') {
    return hasOnlyKeys(value, ['status', 'projectId', 'generatedAt', 'kev']) &&
      isNonEmptyString(value['projectId']) && isNonEmptyString(value['generatedAt']) &&
      (value['kev'] === null || isKevPresentation(value['kev']));
  }
  if (status === 'loading') return hasOnlyKeys(value, ['status']);
  if (status === 'scan-progress') {
    const stage = value['stage'];
    const completed = value['completed'];
    const total = value['total'];
    return (
      hasOnlyKeys(value, ['status', 'stage', 'completed', 'total']) &&
      typeof stage === 'string' &&
      SCAN_PROGRESS_STAGES.has(stage) &&
      (completed === undefined || (typeof completed === 'number' && Number.isInteger(completed) && completed >= 0)) &&
      (total === undefined || (typeof total === 'number' && Number.isInteger(total) && total >= 0)) &&
      (completed === undefined || total === undefined || completed <= total)
    );
  }
  if (status === 'fatal-error') {
    return hasOnlyKeys(value, ['status', 'error']) && isProtocolError(value['error']);
  }
  if (status === 'watch-observation') return hasOnlyKeys(value, ['status', 'complete', 'pending', 'showNote', 'lastCheckedAt']) &&
    typeof value['complete'] === 'boolean' && (value['pending'] === undefined || typeof value['pending'] === 'boolean') &&
    (value['showNote'] === undefined || typeof value['showNote'] === 'boolean') &&
    (value['lastCheckedAt'] === undefined || isNonEmptyString(value['lastCheckedAt']));
  if (status === 'refresh-failed') return hasOnlyKeys(value, ['status']);
  if (status === 'runtime-error') {
    return hasOnlyKeys(value, ['status', 'code', 'message']) &&
      value['code'] === RUNTIME_ERROR_CODE && value['message'] === RUNTIME_ERROR_TEXT;
  }
  if (status === 'upgrade-targets-loading') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'requestId']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['requestId'])
    );
  }
  if (status === 'upgrade-targets') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'requestId', 'targets']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['requestId']) &&
      isUpgradeTargetOptions(value['targets'])
    );
  }
  if (status === 'upgrade-targets-error') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'requestId', 'error']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['requestId']) &&
      isProtocolError(value['error'])
    );
  }
  if (status === 'upgrade-result') {
    const result = value['result'];
    if (!isRecord(result) || !hasOnlyKeys(result, ['checks', 'undoId', 'package', 'refreshId', 'install', 'application', 'rollback', 'rollbackMessage', 'verification', 'projectScriptsPresent', 'changes', 'refreshingDerivedData'])) {
      return false;
    }
    const changes = result['changes'];
    return (
      isProjectChecks(result['checks']) &&
      (result['undoId'] === undefined || (isRecoveryId(result['undoId']) && result['application'] !== 'rolled-back')) &&
      isNonEmptyString(result['package']) &&
      isNonEmptyString(result['refreshId']) &&
      (result['install'] === 'succeeded' || result['install'] === 'failed') &&
      (result['application'] === 'applied' || result['application'] === 'unconfirmed' || result['application'] === 'rolled-back') &&
      (result['verification'] === 'passed' || result['verification'] === 'not-configured' || result['verification'] === 'failed' || result['verification'] === 'not-run') &&
      (result['projectScriptsPresent'] === undefined || typeof result['projectScriptsPresent'] === 'boolean') &&
      Array.isArray(changes) &&
      changes.length > 0 &&
      new Set(changes.map((change) => isRecord(change) ? change['packageName'] : undefined)).size === changes.length &&
      changes.every((change) =>
        isRecord(change) &&
        hasOnlyKeys(change, ['packageName', 'previousVersion', 'requestedVersion', 'currentVersion', 'declaredRange', 'classification']) &&
        isNonEmptyString(change['packageName']) &&
        isNonEmptyString(change['previousVersion']) &&
        isNonEmptyString(change['requestedVersion']) &&
        (change['currentVersion'] === null || isNonEmptyString(change['currentVersion'])) &&
        (change['declaredRange'] === null || typeof change['declaredRange'] === 'string') &&
        (change['classification'] === null || change['classification'] === 'prod' || change['classification'] === 'dev' || change['classification'] === 'optional')
      ) &&
      (result['rollback'] === undefined ||
        (result['rollback'] === 'not-needed' && result['application'] !== 'rolled-back') ||
        (result['rollback'] === 'succeeded' && result['application'] === 'rolled-back') ||
        ((result['rollback'] === 'conflict' || result['rollback'] === 'failed') && result['application'] === 'unconfirmed' && isNonEmptyString(result['rollbackMessage']))) &&
      (result['rollbackMessage'] === undefined || ((result['application'] === 'rolled-back' || result['rollback'] === 'conflict' || result['rollback'] === 'failed') && isNonEmptyString(result['rollbackMessage']))) &&
      typeof result['refreshingDerivedData'] === 'boolean'
    );
  }
  if (status === 'upgrade-enrichment-result') {
    const outcome = value['outcome'];
    const error = value['error'];
    return (
      hasOnlyKeys(value, ['status', 'refreshId', 'package', 'outcome', 'error']) &&
      isNonEmptyString(value['refreshId']) &&
      isNonEmptyString(value['package']) &&
      (outcome === 'succeeded' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'superseded') &&
      (outcome === 'failed' ? isProtocolError(error) : error === undefined)
    );
  }
  if (status === 'upgrade-error') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'error', 'requestId', 'analysisId', 'rejectionStage']) &&
      (value['rejectionStage'] === undefined || isNonEmptyString(value['rejectionStage'])) &&
      (value['requestId'] === undefined || isNonEmptyString(value['requestId'])) &&
      (value['analysisId'] === undefined || isNonEmptyString(value['analysisId'])) &&
      isNonEmptyString(value['package']) &&
      isProtocolError(value['error'])
    );
  }
  if (status === 'upgrade-confirm-retry') {
    const error = value['error'];
    return hasOnlyKeys(value, ['status', 'package', 'error', 'analysisId', 'rejectionStage']) &&
      isNonEmptyString(value['package']) && isNonEmptyString(value['analysisId']) &&
      (value['rejectionStage'] === 'eligibility' || value['rejectionStage'] === 'observation') &&
      isProtocolError(error) && error.code === UPGRADE_CONFIRM_REFRESHING.code &&
      error.message === UPGRADE_CONFIRM_REFRESHING.message;
  }
  if (status === 'upgrade-analyzing') {
    const phase = value['phase'];
    return (
      hasOnlyKeys(value, ['status', 'package', 'phase', 'requestId']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['requestId']) &&
      (phase === 'compatibility' || phase === 'project-compatibility' || phase === 'smart-plan')
    );
  }
  if (status === 'upgrade-analysis-partial') {
    if (!(
      hasOnlyKeys(value, ['status', 'requestId', 'package', 'section']) &&
      isNonEmptyString(value['requestId']) &&
      isNonEmptyString(value['package']) &&
      isUpgradeAnalysisPartialSection(value['section'])
    )) return false;
    const section = value['section'];
    return section.kind !== 'project-compatibility' || (
      section.projectCompatibility.identity.requestId === value['requestId'] &&
      section.projectCompatibility.identity.packageName === value['package']
    );
  }
  if (status === 'upgrade-analysis') {
    if (!(
      hasOnlyKeys(value, ['status', 'analysis', 'requestId']) &&
      isUpgradeAnalysisPresentation(value['analysis']) &&
      isNonEmptyString(value['requestId'])
    )) return false;
    return value['analysis'].projectCompatibility.identity.requestId === value['requestId'];
  }
  if (status === 'upgrade-analysis-stale') {
    return hasOnlyKeys(value, ['status', 'analysisId']) && isNonEmptyString(value['analysisId']);
  }
  if (status === 'remove-analyzing') {
    return hasOnlyKeys(value, ['status', 'package']) && isNonEmptyString(value['package']);
  }
  if (status === 'remove-analysis') {
    return hasOnlyKeys(value, ['status', 'analysis']) && isRemoveAnalysisPresentation(value['analysis']);
  }
  if (status === 'remove-progress') {
    const phase = value['phase'];
    return (
      hasOnlyKeys(value, ['status', 'analysisId', 'phase']) &&
      isNonEmptyString(value['analysisId']) &&
      (phase === 'installing' || phase === 'verifying' || phase === 'refreshing')
    );
  }
  if (status === 'remove-result') {
    const result = value['result'];
    if (!isRecord(result) || !hasOnlyKeys(result, ['checks', 'undoId', 'analysisId', 'packages', 'outcome', 'verification', 'projectScriptsPresent', 'rollback', 'message', 'smartCleanup', 'restoreAvailable'])) {
      return false;
    }
    const packages = result['packages'];
    return (
      isProjectChecks(result['checks']) &&
      (result['undoId'] === undefined || (isRecoveryId(result['undoId']) && result['outcome'] !== 'rolled-back')) &&
      isNonEmptyString(result['analysisId']) &&
      Array.isArray(packages) &&
      (packages.length > 0 || result['smartCleanup'] !== undefined) &&
      packages.every(isNonEmptyString) &&
      new Set(packages).size === packages.length &&
      (result['outcome'] === 'verified' || result['outcome'] === 'unverified' || result['outcome'] === 'rolled-back') &&
      (result['verification'] === 'passed' ||
        result['verification'] === 'not-configured' ||
        result['verification'] === 'failed' ||
        result['verification'] === 'not-run') &&
      (result['rollback'] === 'not-needed' || result['rollback'] === 'succeeded') &&
      (result['projectScriptsPresent'] === undefined || typeof result['projectScriptsPresent'] === 'boolean') &&
      isNonEmptyString(result['message']) &&
      (result['smartCleanup'] === undefined || isSmartCleanupCompletionPresentation(result['smartCleanup'])) &&
      (result['restoreAvailable'] === undefined ||
        (result['restoreAvailable'] === true && result['smartCleanup'] !== undefined && result['outcome'] !== 'rolled-back'))
    );
  }
  if (status === 'remove-error') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'undoId', 'error', 'details']) &&
      (value['undoId'] === undefined || isNonEmptyString(value['undoId'])) &&
      isNonEmptyString(value['package']) &&
      isProtocolError(value['error']) &&
      (value['details'] === undefined || isRemovalFailureDetails(value['details']))
    );
  }
  if (status === 'remediation-analyzing') {
    return hasOnlyKeys(value, ['status', 'package']) && isNonEmptyString(value['package']);
  }
  if (status === 'remediation-result') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'result']) &&
      isNonEmptyString(value['package']) &&
      isRemediationResult(value['result'])
    );
  }
  if (status === 'remediation-plan') {
    const plan = value['plan'];
    return (
      hasOnlyKeys(value, ['status', 'package', 'plan']) &&
      isNonEmptyString(value['package']) &&
      isTransitiveRemediationPlanSummary(plan) &&
      plan.rootPackage === value['package']
    );
  }
  if (status === 'remediation-applying') {
    const cancelRequested = value['cancelRequested'];
    return (
      hasOnlyKeys(value, ['status', 'package', 'analysisId', 'phase', 'cancelRequested']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['analysisId']) &&
      typeof value['phase'] === 'string' &&
      TRANSITIVE_REMEDIATION_PROGRESS_PHASES.has(value['phase']) &&
      (cancelRequested === undefined || typeof cancelRequested === 'boolean')
    );
  }
  if (status === 'remediation-stale') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'analysisId', 'message']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['analysisId']) &&
      isNonEmptyString(value['message'])
    );
  }
  if (status === 'remediation-apply-result') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'analysisId', 'result']) &&
      isNonEmptyString(value['package']) &&
      isNonEmptyString(value['analysisId']) &&
      isTransitiveRemediationApplyResult(value['result'])
    );
  }
  if (status === 'remediation-error') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'error']) &&
      isNonEmptyString(value['package']) &&
      isProtocolError(value['error'])
    );
  }
  if (status === 'remediation-unavailable') {
    return hasOnlyKeys(value, ['status', 'analysisId', 'message']) &&
      isNonEmptyString(value['analysisId']) && isNonEmptyString(value['message']);
  }
  if (status === 'usage-superseded') {
    return hasOnlyKeys(value, ['status', 'package', 'projectId', 'sessionId', 'attemptId', 'generation', 'supersededAttemptId']) &&
      isNonEmptyString(value['package']) && isUsageCorrelation(value) && isNonEmptyString(value['supersededAttemptId']);
  }
  if (status === 'usage-analyzing') {
    return hasOnlyKeys(value, ['status', 'package', 'projectId', 'sessionId', 'attemptId', 'generation']) && isNonEmptyString(value['package']) && isUsageCorrelation(value);
  }
  if (status === 'usage-result') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'analysis', 'projectId', 'sessionId', 'attemptId', 'generation']) &&
      isNonEmptyString(value['package']) && isUsageCorrelation(value) &&
      isUsageAnalysisResult(value['analysis'])
    );
  }
  if (status === 'usage-error') {
    return (
      hasOnlyKeys(value, ['status', 'package', 'error', 'projectId', 'sessionId', 'attemptId', 'generation']) &&
      isNonEmptyString(value['package']) && isUsageCorrelation(value) &&
      isProtocolError(value['error'])
    );
  }
  if (status === 'cleanup-analyzing') {
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'scanned', 'total']) &&
      (value['requestId'] === undefined || isNonEmptyString(value['requestId'])) &&
      typeof value['scanned'] === 'number' &&
      typeof value['total'] === 'number'
    );
  }
  if (status === 'cleanup-result') {
    const findings = value['findings'];
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'findings', 'analyzedAt', 'cacheExpiresAt']) &&
      (value['requestId'] === undefined || isNonEmptyString(value['requestId'])) &&
      Array.isArray(findings) &&
      findings.every(isDependencyFinding) &&
      typeof value['analyzedAt'] === 'string' &&
      typeof value['cacheExpiresAt'] === 'string'
    );
  }
  if (status === 'cleanup-error') {
    return hasOnlyKeys(value, ['status', 'requestId', 'error']) &&
      (value['requestId'] === undefined || isNonEmptyString(value['requestId'])) && isProtocolError(value['error']);
  }
  if (status === 'smart-cleanup-metadata-analyzing') {
    const completed = value['completed'];
    const total = value['total'];
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'completed', 'total']) &&
      isNonEmptyString(value['requestId']) &&
      typeof completed === 'number' && Number.isInteger(completed) && completed >= 0 &&
      typeof total === 'number' && Number.isInteger(total) && total >= 0 &&
      completed <= total
    );
  }
  if (status === 'smart-cleanup-metadata-result') {
    const findings = value['findings'];
    const unavailablePackages = value['unavailablePackages'];
    const capability = value['capability'];
    const capabilityValid = isRecord(capability) && (
      (hasOnlyKeys(capability, ['executionSupported']) && capability['executionSupported'] === true) ||
      (hasOnlyKeys(capability, ['executionSupported', 'reason']) &&
        capability['executionSupported'] === false && isNonEmptyString(capability['reason']))
    );
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'findings', 'unavailablePackages', 'capability']) &&
      isNonEmptyString(value['requestId']) &&
      Array.isArray(findings) &&
      findings.every((finding) => isDependencyFinding(finding) && finding.kind === 'deprecated') &&
      Array.isArray(unavailablePackages) &&
      unavailablePackages.every((name) => isNonEmptyString(name) && name.length <= 214) &&
      new Set(unavailablePackages).size === unavailablePackages.length &&
      capabilityValid
    );
  }
  if (status === 'smart-cleanup-metadata-error') {
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'error']) &&
      isNonEmptyString(value['requestId']) &&
      isProtocolError(value['error'])
    );
  }
  if (status === 'removal-impact-analyzing') {
    const packages = value['packages'];
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'packages', 'scanned', 'total']) &&
      isNonEmptyString(value['requestId']) &&
      isCanonicalRemovalPackageSet(packages) &&
      typeof value['scanned'] === 'number' &&
      typeof value['total'] === 'number'
    );
  }
  if (status === 'removal-impact-result') {
    const assessments = value['assessments'];
    const packages = value['packages'];
    const validAssessments = Array.isArray(assessments) && assessments.every(isRemovalImpactAssessment)
      ? assessments
      : null;
    const assessmentPackageNames = validAssessments?.map((assessment) => assessment.packageName) ?? [];
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'packages', 'assessments', 'generatedAt']) &&
      isNonEmptyString(value['requestId']) &&
      isCanonicalRemovalPackageSet(packages, true) &&
      validAssessments !== null &&
      assessmentPackageNames.length === packages.length &&
      new Set(assessmentPackageNames).size === assessmentPackageNames.length &&
      assessmentPackageNames.every((packageName) => packages.includes(packageName)) &&
      typeof value['generatedAt'] === 'string'
    );
  }
  if (status === 'removal-impact-error') {
    const packages = value['packages'];
    return (
      hasOnlyKeys(value, ['status', 'requestId', 'packages', 'error']) &&
      isNonEmptyString(value['requestId']) &&
      isCanonicalRemovalPackageSet(packages) &&
      isProtocolError(value['error'])
    );
  }
  if (DATA_STATUSES.has(status)) {
    return hasOnlyKeys(value, ['status', 'data']) && isDashboardData(value['data']);
  }
  return false;
}

function isRecoveryHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function isRecoveryId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
}
function isRecoveryPresentation(value: unknown): value is RecoveryPresentation {
  return isRecord(value) && hasOnlyKeys(value, ['state', 'message', 'claim', 'canDismiss', 'canApply', 'files', 'undoReview', 'undoOperation', 'operation', 'reinstall', 'restoredRollback', 'displacedDirectory']) &&
    (value['reinstall'] === undefined || isRecoveryReinstall(value['reinstall'])) &&
    (value['restoredRollback'] === undefined || (value['restoredRollback'] === true && value['state'] === 'completed')) &&
    (value['displacedDirectory'] === undefined || (value['restoredRollback'] === true && isNonEmptyString(value['displacedDirectory']))) &&
    (value['undoReview'] === undefined || value['undoReview'] === true) &&
    (value['undoOperation'] === undefined || isUndoOperation(value['undoOperation'])) &&
    (value['operation'] === undefined || isUndoOperation(value['operation'])) &&
    ['none', 'undo-available', 'discovery-error', 'foreign', 'running', 'blocked', 'uninitialized', 'invalid', 'takeover', 'open', 'incomplete', 'completed', 'removing'].includes(value['state'] as string) &&
    typeof value['message'] === 'string' && (value['claim'] === null || isRecoveryHash(value['claim'])) && typeof value['canDismiss'] === 'boolean' && typeof value['canApply'] === 'boolean' &&
    Array.isArray(value['files']) && value['files'].length <= 1000 && value['files'].every((file: unknown) =>
      isRecord(file) && hasOnlyKeys(file, ['id', 'path', 'existed', 'backup', 'current', 'backupPreview', 'currentPreview', 'progress']) && isRecoveryId(file['id']) &&
      isNonEmptyString(file['path']) && typeof file['existed'] === 'boolean' && (file['backup'] === 'absent' || isRecoveryHash(file['backup'])) &&
      (file['current'] === 'absent' || isRecoveryHash(file['current'])) && typeof file['backupPreview'] === 'string' && file['backupPreview'].length <= 5000 && typeof file['currentPreview'] === 'string' && file['currentPreview'].length <= 5000 && typeof file['progress'] === 'string');
}

export function isUsageCorrelation(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value['projectId']) && isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['attemptId']) && Number.isSafeInteger(value['generation']) &&
    (value['generation'] as number) >= 0;
}
