import type { ReactElement } from 'react';

import type { UpgradeAnalysisChange, UpgradeAnalysisCompatibility, UpgradeAnalysisSmartPlan } from '../../../src/host/webviewProtocol.js';
import { plannerAddedUpgradeChanges } from '../../../src/host/upgradeReviewUiState.js';
import { IconRoute } from '../icons.js';

/** Shows the plan validated by the host. The footer button applies it. */
export function SmartPlanSection({
  requestedChanges,
  smartPlan,
  compatibility,
}: {
  requestedChanges: UpgradeAnalysisChange[];
  smartPlan: UpgradeAnalysisSmartPlan;
  compatibility: UpgradeAnalysisCompatibility;
}): ReactElement {
  const additionalCount = plannerAddedUpgradeChanges(requestedChanges, smartPlan.changes).length;
  const reasonIds = new Set(smartPlan.reasonFindingIds);
  const reasons = compatibility.findings.filter((finding) => reasonIds.has(finding.id));
  return (
    <section className="smart-plan-banner" aria-labelledby="analysis-smart-plan-heading">
      <h3 className="smart-plan-banner__title" id="analysis-smart-plan-heading">
        <IconRoute className="smart-plan-banner__title-icon" />
        Recommended coordinated upgrade
      </h3>
      <ol className="smart-plan__changes">
        {smartPlan.changes.map((change) => (
          <li className="smart-plan__change" key={change.packageName}>
            <span className="smart-plan__package">{change.packageName}</span>
            <span className="smart-plan__versions">
              {change.currentVersion} → {change.targetVersion}
            </span>
          </li>
        ))}
      </ol>
      <p className="smart-plan-banner__hint">
        The planner added {additionalCount} dependency change{additionalCount === 1 ? '' : 's'} to the requested upgrade.
      </p>
      {reasons.length > 0 ? (
        <div className="coordinated-plan__reasons">
          <p className="coordinated-plan__reasons-label">Why coordination is needed</p>
          <ul>{reasons.map((finding) => <li key={finding.id}>{finding.explanation}</li>)}</ul>
        </div>
      ) : null}
    </section>
  );
}
