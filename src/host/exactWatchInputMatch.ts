import type path from 'node:path';
import type { ExactFileWatchPlan } from './exactFileWatchPlan.js';
import { exactFileWatchMatcher, type ExactFileWatchEvent } from './platform/exactFileWatchMatcher.js';
import { exactWatchPathKey } from './platform/exactFileWatchIdentity.js';
import type { ProjectInputDependency } from './projectInputDependencies.js';

/** A false result rejects the event. An undefined result accepts it without known provenance and requires conservative eviction. */
export type MatchedWatchInput = Pick<ProjectInputDependency, 'path' | 'reason'>;
export type ExactWatchInputMatch = (event: ExactFileWatchEvent) => false | readonly MatchedWatchInput[] | undefined;

/** Repeated partial swaps retain provenance without accumulating duplicate matchers. */
export function retainedWatchInputIdentities(current: ExactFileWatchPlan, previous: ExactFileWatchPlan):
  Pick<ExactFileWatchPlan, 'inputIdentities'> {
  if (current.inputIdentities === undefined || previous.inputIdentities === undefined) return {};
  return { inputIdentities: [...new Map([...current.inputIdentities, ...previous.inputIdentities]
    .map(input => [JSON.stringify(input), input])).values()] };
}

export function exactWatchInputMatch(plan: ExactFileWatchPlan, p: path.PlatformPath): ExactWatchInputMatch {
  const matches = plan.requests.map(request => exactFileWatchMatcher(request, p));
  const inputs = plan.inputIdentities?.map(input => ({ input: input.input,
    paths: input.paths.map(identity => ({ rules: identity.caseSensitivityBySegment,
      key: exactWatchPathKey(identity.path, p, identity.caseSensitivityBySegment) })) }));
  return event => {
    if (!matches.some(match => match(event))) return false;
    // Structural changes may alter discovery even when no exact input identity matches.
    if (event.kind !== 'change') return undefined;
    const matched = inputs?.filter(input => input.paths.some(identity =>
      identity.key === exactWatchPathKey(event.path, p, identity.rules))).map(input => input.input);
    if (!matched?.length || matched.some(input => input.reason === undefined)) return undefined;
    return matched as MatchedWatchInput[];
  };
}
