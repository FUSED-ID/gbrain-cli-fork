/**
 * `purge` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';

/** GST-4183: the job an approved restricted purge runs as; it purges only its purge_targets, none when they are missing. */
export const APPROVED_PURGE_JOB = 'purge-approved';

export function assertPurgeConsent(data: Record<string, unknown>): void {
  if (!data.dryRun && data.confirm !== 'yes-i-mean-it') throw new Error('refusing purge without explicit consent');
}

export function makePurgeHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    const scope = (typeof job.data.scope === 'string' && ['pages', 'sources', 'all'].includes(job.data.scope))
      ? (job.data.scope as 'pages' | 'sources' | 'all')
      : 'all';
    const dryRun = !!job.data.dryRun;
    const olderThanHours = job.data.olderThanHours;
    if (typeof olderThanHours !== 'number' || !Number.isFinite(olderThanHours) || olderThanHours < 0) throw new Error('olderThanHours is required');
    assertPurgeConsent(job.data);
    let pagesPurged = 0;
    let pagesBlocked: Array<{ source_id: string; slug: string; reason: string }> = [];
    let pagesError: string | undefined;
    let sourcesPurged: string[] = [];
    // An engine that cannot read page snapshots has no candidate selection: it takes the raw purge below, dry run included.
    const rawPurge = typeof engine.readPageSnapshot !== 'function';
    if (dryRun && !rawPurge) {
      let sourcesBlockedPreview: Array<{ id: string; reason: string }> = [];
      if (scope === 'pages' || scope === 'all') {
        const { approvedPurgeFilter, selectPurgeCandidates } = await import('../../persistence/purge-deleted.ts');
        const targets = Array.isArray(job.data.purge_targets) ? job.data.purge_targets.filter((t): t is string => typeof t === 'string') : job.name === APPROVED_PURGE_JOB ? [] : null;
        const preview = await selectPurgeCandidates(engine, olderThanHours, { automatic: true, model: false });
        const list = preview.managed ? preview.candidates : (preview.pages ?? []);
        const filter = targets ? approvedPurgeFilter(targets) : null;
        pagesPurged = filter ? list.filter(filter).length : list.length;
        pagesBlocked = preview.blocked;
      }
      let sourcesExpiredCandidates: string[] = [];
      if (scope === 'sources' || scope === 'all') {
        const { purgeExpiredSources } = await import('../../destructive-guard.ts');
        const previewSources = await purgeExpiredSources(engine, { dryRun: true });
        sourcesExpiredCandidates = previewSources.purged;
        sourcesBlockedPreview = previewSources.blocked;
      }
      return { pagesPurged, pagesBlocked, sourcesPurged: [], sourcesExpiredCandidates, sourcesFkHoldsChecked: false, sourcesBlocked: sourcesBlockedPreview, checkpointsPurged: null, checkpointsPreviewed: false, dryRun: true };
    }
    if (rawPurge && (scope === 'pages' || scope === 'all')) {
      // The raw purge cannot keep to the pages an owner approved, so an approved job is refused here.
      if (job.name === APPROVED_PURGE_JOB || job.data.purge_targets !== undefined) throw new Error('refusing an approved purge: this engine cannot limit it to the approved pages');
      pagesPurged = (await engine.purgeDeletedPages(olderThanHours, dryRun ? { dryRun: true } : undefined)).count;
    } else if (scope === 'pages' || scope === 'all') {
      // #7130: keep managed sync tombstones with no live twin, like the cycle phase.
      // GST-4183: a job an agent queued inside the restore window carries the pages its owner approved (guardPurgeJob).
      const { approvedPurgeFilter, purgeDeletedPagesCoordinated } = await import('../../persistence/purge-deleted.ts');
      const targets = Array.isArray(job.data.purge_targets) ? job.data.purge_targets.filter((t): t is string => typeof t === 'string') : job.name === APPROVED_PURGE_JOB ? [] : null;
      // Never trust caller-supplied payload overrides; only owner-approved APPROVED_PURGE_JOB bound to purge_targets bypasses the breaker.
      const allowBulkPurge = job.name === APPROVED_PURGE_JOB;
      const result = await purgeDeletedPagesCoordinated(engine, olderThanHours, { automatic: true, ...(allowBulkPurge ? { allowBulkPurge: true } : {}), ...(targets ? { only: approvedPurgeFilter(targets) } : {}) });
      pagesPurged = result.count; pagesBlocked = result.blocked; pagesError = result.error?.message;
    }
    let sourcesBlocked: Array<{ id: string; reason: string }> = [];
    if (!dryRun && (scope === 'sources' || scope === 'all')) {
      const { purgeExpiredSources } = await import('../../destructive-guard.ts');
      const purgeResult = await purgeExpiredSources(engine);
      sourcesPurged = purgeResult.purged;
      sourcesBlocked = purgeResult.blocked;
    }
    // GC stale op_checkpoints rows (folded scope item +C from review).
    const { purgeStaleCheckpoints } = await import('../../op-checkpoint.ts');
    const checkpointsPurged = dryRun ? 0 : await purgeStaleCheckpoints(engine, 7);
    // #5405: a coordinated purge failure fails the job after the other purges ran.
    if (pagesError) throw new Error(pagesError);
    return { pagesPurged, pagesBlocked, sourcesPurged, sourcesBlocked, checkpointsPurged, dryRun };
  };
}
