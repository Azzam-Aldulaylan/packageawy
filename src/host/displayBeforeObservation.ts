import type { BackgroundRefreshOutcome, DashboardController, MessageSink, ProjectSnapshot } from './dashboardController.js';
import type { DashboardObservation } from './dashboardObservation.js';
import type { DiscoveredProject, ResolvedProject } from './projectResolution.js';

/** Every fresh read's first table can scan while readiness is pending.
 * Its controller remains fenced and paints stale until the final reread settles. */
export function displayBeforeObservation(options: {
  observation: DashboardObservation;
  candidate: DiscoveredProject;
  discover(): Promise<ResolvedProject>;
  publish(project: ResolvedProject, complete: boolean): void;
  controller(): DashboardController | undefined;
  snapshot(project: ResolvedProject): ProjectSnapshot;
  applied(project: ResolvedProject, complete: boolean): void;
  current(): boolean;
  sink: MessageSink;
  failed: ((error: unknown) => BackgroundRefreshOutcome | void) | undefined;
  strict: boolean;
}): Promise<ResolvedProject | undefined> {
  return new Promise((resolve, reject) => {
    let displayed = false;
    let generation = 0;
    let initialController: DashboardController | undefined;
    let finalProject: ResolvedProject | undefined;
    let retainedScan = false;
    let resolveRead!: (project: ResolvedProject | undefined) => void;
    let rejectRead!: (error: unknown) => void;
    const readSettled = new Promise<ResolvedProject | undefined>((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    options.observation.readSettled = readSettled;
    void readSettled.catch(() => {});
    const run = options.observation.read(options.candidate, () => {
      if (displayed) generation = initialController?.readGeneration() ?? 0;
      return options.discover();
    }, (project, complete) => {
      if (!displayed) { options.publish(project, complete); return; }
      const controller = options.controller();
      if (controller === undefined || controller !== initialController || !options.current()) return;
      const snapshot = options.snapshot(project);
      retainedScan = controller.acceptInitialRead(snapshot, generation);
      if (retainedScan || controller.updateProjectSnapshot(snapshot, generation).structurallyCurrent) {
        controller.setObservationComplete(complete);
        options.applied(project, complete);
        finalProject = project;
      }
    }, options.current, project => {
      options.publish(project, false);
      initialController = options.controller();
      if (initialController?.root !== project.root) return;
      generation = initialController?.readGeneration() ?? 0;
      initialController?.setObservationComplete(false);
      initialController?.setObservationPending(true);
      displayed = true;
      resolve(project);
    });
    const revision = options.observation.revision;
    const displaySettled = run.then(async result => {
      if (!displayed) { resolve(result); resolveRead(result); return; }
      if (revision !== options.observation.revision || !options.current() || options.controller() !== initialController) {
        resolveRead(undefined); return { status: 'superseded' as const };
      }
      initialController?.setObservationPending(options.observation.pending);
      resolveRead(finalProject);
      if (result === undefined) return { status: 'superseded' as const };
      if (finalProject !== undefined) {
        if (!retainedScan) return initialController?.refreshInBackground(options.sink, 'structural', options.strict);
        else if (!initialController?.scanRunning()) return initialController?.finishObservationDisplay(options.sink, options.strict);
      } else {
        initialController?.beginRevalidation();
        initialController?.announceRevalidating(options.sink);
      }
    }).catch(error => {
      if (!displayed) { reject(error); rejectRead(error); return; }
      if (revision !== options.observation.revision || !options.current() || options.controller() !== initialController) {
        resolveRead(undefined); return { status: 'superseded' as const };
      }
      initialController?.setObservationPending(options.observation.pending);
      if (initialController !== undefined &&
          !initialController.settleProjectLoadFailure(error, initialController.root, generation)) {
        resolveRead(undefined); return { status: 'superseded' as const };
      }
      rejectRead(error);
      // The entry point owns error classification, presentation and cleanup for
      // both the first read and a validation reread after early publication.
      if (options.failed !== undefined) return options.failed(error);
      throw error;
    });
    // Entry points join this owner after their early scan; observe a rejection immediately as well.
    if (options.observation.readSettled === readSettled) options.observation.displaySettled = displaySettled;
    void displaySettled.catch(rejectRead);
  });
}
