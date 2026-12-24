import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import {
  enforcePrivatePageWrite,
  enforcePrivatePageWriteBatch,
  isPrivatePageWriteRefusal,
  type PrivatePageWriteTarget,
  type PrivateWriteRoute,
} from '../src/core/private-source-routing.ts';
import { addProjectedPageTimeline, addProjectedTimelineBatch } from '../src/core/trust/timeline-projection.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { makeFakeSql, type RecordedStatement } from './helpers/fake-postgres-sql.ts';
import { withEnv } from './helpers/with-env.ts';

const FILING_RULES = '# private filing rules\nKeep private people and notes in lg-private.\n';
const POLICY_MARKDOWN = `# Excluded People

## Family deny-list

| Slug pattern | Name |
|---|---|
| \`people/l16-excluded-*\` | L16 Excluded Person |
| \`people/l16-title-denied\` | L16 Tombstone Denied Name |

## Do not enrich, identity unresolved

| Slug pattern | Name |
|---|---|
| \`contacts/l16-unresolved-*\` | L16 Unresolved Identity |
`;

const ALLOWLIST_COLLISION_SLUG = 'people/l16-allowlisted-collision';
const EXCLUDED_SLUG = 'people/l16-excluded-member';
const TOMBSTONE_DENIED_SLUG = 'notes/l16-tombstoned-denied-title';
const UNRESOLVED_SLUG = 'contacts/l16-unresolved-lead';
const PRIVATE_NOTE_SLUG = 'notes/l16-private-held-note';
const PRIVATE_BARE_SLUG = 'l16-bare-private-entity';
const PRIVATE_SEGMENT_TARGET = 'contacts/l16-bare-private-entity';
const TITLE_ROUTE_DEFAULT_SLUG = 'notes/l16-opaque-meeting';
const TITLE_ROUTE_PRIVATE_SLUG = 'l16-secret-counterparty';
const PRIVATE_TOMBSTONE_SLUG = 'notes/l16-purged-private-page';
const PERSON_SHAPED_SLUG = 'people/l16-shared-colleague';
const AUTHOR_SHAPED_SLUG = 'wiki/l16-shared-author/_author';
const CONTACT_SHAPED_SLUG = 'contacts/l16-shared-contact';
const PLAIN_ALPHA_SLUG = 'notes/l16-plain-alpha';
const PLAIN_BETA_SLUG = 'projects/l16-plain-beta';
const UNSEEDED_PLAIN_SLUG = 'notes/l16-unseeded-plain';

type Verdict =
  | { ok: true; route: PrivateWriteRoute }
  | { ok: false; message: string; isRefusal: boolean };

async function singleVerdict(engine: PGLiteEngine, target: PrivatePageWriteTarget): Promise<Verdict> {
  try {
    const route = await enforcePrivatePageWrite(engine, target);
    return { ok: true, route };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      isRefusal: isPrivatePageWriteRefusal(error),
    };
  }
}

async function batchSingleVerdict(engine: PGLiteEngine, target: PrivatePageWriteTarget): Promise<Verdict> {
  try {
    const [route] = await enforcePrivatePageWriteBatch(engine, [target]);
    return { ok: true, route: route! };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      isRefusal: isPrivatePageWriteRefusal(error),
    };
  }
}

async function sequentialBatchVerdict(
  engine: PGLiteEngine,
  targets: readonly PrivatePageWriteTarget[],
): Promise<{ ok: true; routes: PrivateWriteRoute[] } | { ok: false; message: string; isRefusal: boolean }> {
  try {
    const routes: PrivateWriteRoute[] = [];
    for (const target of targets) {
      routes.push(await enforcePrivatePageWrite(engine, target));
    }
    return { ok: true, routes };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      isRefusal: isPrivatePageWriteRefusal(error),
    };
  }
}

async function callBatchVerdict(
  engine: PGLiteEngine,
  targets: readonly PrivatePageWriteTarget[],
): Promise<{ ok: true; routes: PrivateWriteRoute[] } | { ok: false; message: string; isRefusal: boolean }> {
  try {
    const routes = await enforcePrivatePageWriteBatch(engine, targets);
    return { ok: true, routes };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      isRefusal: isPrivatePageWriteRefusal(error),
    };
  }
}

describe('L16 batch D1 guard parity and all-or-nothing writes on PGLite', () => {
  let engine: PGLiteEngine;
  let privateDir: string;
  let allowlistPath: string;

  async function totalTimelineRows(): Promise<number> {
    const rows = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries');
    return Number(rows[0]!.n);
  }

  async function timelineCountInSource(sourceId: string, slug: string): Promise<number> {
    const rows = await engine.executeRaw<{ n: number }>(
      'SELECT count(*)::int AS n FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE p.source_id = $1 AND p.slug = $2',
      [sourceId, slug],
    );
    return Number(rows[0]!.n);
  }

  async function seedFixture(): Promise<void> {
    // Private source pages: live note, live bare entity, live title-matched entity, live allowlisted collision,
    // live copy of excluded person (to verify excluded_people_policy beats collision allowlist), and one soft-deleted tombstone.
    await engine.putPage(PRIVATE_NOTE_SLUG, {
      type: 'note', title: 'Private Held Note', compiled_truth: 'private note', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.putPage(PRIVATE_BARE_SLUG, {
      type: 'person', title: 'Bare Private Entity', compiled_truth: 'private entity', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.putPage(TITLE_ROUTE_PRIVATE_SLUG, {
      type: 'person', title: 'L16 Secret Counterparty', compiled_truth: 'private counterparty', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.putPage(ALLOWLIST_COLLISION_SLUG, {
      type: 'person', title: 'Allowlisted Collision Person', compiled_truth: 'private profile', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.putPage(EXCLUDED_SLUG, {
      type: 'person', title: 'L16 Excluded Person', compiled_truth: 'private family page', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.putPage(PRIVATE_TOMBSTONE_SLUG, {
      type: 'note', title: 'Purged Private Note', compiled_truth: 'purged', timeline: '', frontmatter: {},
    }, { sourceId: 'lg-private' });
    await engine.softDeletePage(PRIVATE_TOMBSTONE_SLUG, { sourceId: 'lg-private' });

    // Default source pages (migrationWrite seeds pre-existing rows so timeline writes have live pages to join).
    await engine.putPage(EXCLUDED_SLUG, {
      type: 'person', title: 'L16 Excluded Person', compiled_truth: 'legacy row', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(UNRESOLVED_SLUG, {
      type: 'person', title: 'L16 Unresolved Identity', compiled_truth: 'legacy unresolved', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(PRIVATE_NOTE_SLUG, {
      type: 'note', title: 'Private Held Note', compiled_truth: 'legacy duplicate', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(PRIVATE_SEGMENT_TARGET, {
      type: 'note', title: 'Segment Contact', compiled_truth: 'legacy contact', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(TITLE_ROUTE_DEFAULT_SLUG, {
      type: 'note', title: 'L16 Secret Counterparty', compiled_truth: 'opaque slug with private title', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(TOMBSTONE_DENIED_SLUG, {
      type: 'note', title: 'L16 Tombstone Denied Name', compiled_truth: 'soft deleted in default', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.softDeletePage(TOMBSTONE_DENIED_SLUG, { sourceId: 'default' });

    // Allowed default source pages: allowlisted collision, person-shaped slugs, private-tombstone counterpart, plain pages.
    await engine.putPage(ALLOWLIST_COLLISION_SLUG, {
      type: 'concept', title: 'Public Collision Stub', compiled_truth: 'public stub', timeline: '', frontmatter: {},
    }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(PERSON_SHAPED_SLUG, {
      type: 'person', title: 'Shared Colleague', compiled_truth: 'shared colleague', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(AUTHOR_SHAPED_SLUG, {
      type: 'note', title: 'Shared Author', compiled_truth: 'shared author', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(CONTACT_SHAPED_SLUG, {
      type: 'note', title: 'Shared Contact', compiled_truth: 'shared contact', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(PRIVATE_TOMBSTONE_SLUG, {
      type: 'note', title: 'Rebuilt Public Note', compiled_truth: 'public note', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(PLAIN_ALPHA_SLUG, {
      type: 'note', title: 'Plain Alpha', compiled_truth: 'alpha body', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await engine.putPage(PLAIN_BETA_SLUG, {
      type: 'project', title: 'Plain Beta', compiled_truth: 'beta body', timeline: '', frontmatter: {},
    }, { sourceId: 'default' });

    // Secondary non-default source page.
    await engine.putPage(EXCLUDED_SLUG, {
      type: 'person', title: 'Alt Scoped Copy', compiled_truth: 'alt body', timeline: '', frontmatter: {},
    }, { sourceId: 'alt-source' });
  }

  beforeAll(async () => {
    privateDir = mkdtempSync(join(tmpdir(), 'gbrain-l16-batch-private-'));
    writeFileSync(join(privateDir, '_brain-filing-rules.md'), FILING_RULES);
    writeFileSync(join(privateDir, '_excluded-people.md'), POLICY_MARKDOWN);
    allowlistPath = join(privateDir, 'privacy-allowlist.tsv');
    // Include EXCLUDED_SLUG too so the test proves collision| never exempts excluded_people_policy.
    writeFileSync(allowlistPath, `collision|${ALLOWLIST_COLLISION_SLUG}\ncollision|${EXCLUDED_SLUG}\n`);

    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(
      `UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '"world"'::jsonb) WHERE id = 'default'`,
    );
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
      [privateDir],
    );
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('alt-source', 'Alt source', NULL, '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
    );
  }, 120_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM timeline_entries');
    await engine.executeRaw('DELETE FROM page_versions');
    await engine.executeRaw('DELETE FROM pages');
  });

  afterAll(async () => {
    await engine.disconnect();
    rmSync(privateDir, { recursive: true, force: true });
  });

  test('batch verdict equals per-target verdict across private pages, excluded person, unresolved identity, allowlisted collision, person-shaped slugs, and plain pages', async () => {
    await seedFixture();

    await withEnv({ GBRAIN_PRIVACY_ALLOWLIST_PATH: allowlistPath }, async () => {
      const allTargets: PrivatePageWriteTarget[] = [
        { requestedSourceId: 'default', slug: EXCLUDED_SLUG },
        { requestedSourceId: 'default', slug: TOMBSTONE_DENIED_SLUG },
        { requestedSourceId: 'default', slug: UNRESOLVED_SLUG },
        { requestedSourceId: 'default', slug: PRIVATE_NOTE_SLUG },
        { requestedSourceId: 'default', slug: PRIVATE_SEGMENT_TARGET },
        { requestedSourceId: 'default', slug: TITLE_ROUTE_DEFAULT_SLUG },
        { requestedSourceId: 'default', slug: `wiki/${ALLOWLIST_COLLISION_SLUG}` },
        { requestedSourceId: 'default', slug: ALLOWLIST_COLLISION_SLUG },
        { requestedSourceId: 'default', slug: PERSON_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: AUTHOR_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: CONTACT_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: PRIVATE_TOMBSTONE_SLUG },
        { requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG },
        { requestedSourceId: 'default', slug: PLAIN_BETA_SLUG },
        { requestedSourceId: 'default', slug: UNSEEDED_PLAIN_SLUG },
        { requestedSourceId: 'alt-source', slug: EXCLUDED_SLUG },
      ];

      expect(await enforcePrivatePageWriteBatch(engine, [])).toEqual([]);

      // 1. Per-target parity: every single target gives the exact same verdict and refusal text.
      for (const target of allTargets) {
        const expected = await singleVerdict(engine, target);
        const actual = await batchSingleVerdict(engine, target);
        expect(actual).toEqual(expected);
      }

      // Pin the specific routing reasons and refusal flags to be certain every category fired.
      const excludedVerdict = await batchSingleVerdict(engine, { requestedSourceId: 'default', slug: EXCLUDED_SLUG });
      expect(excludedVerdict).toEqual({
        ok: false,
        message: `private-write routing is ARMED: routed page write for '${EXCLUDED_SLUG}' must land in private source 'lg-private' (excluded_people_policy).`,
        isRefusal: true,
      });

      const unresolvedVerdict = await batchSingleVerdict(engine, { requestedSourceId: 'default', slug: UNRESOLVED_SLUG });
      expect(unresolvedVerdict).toEqual({
        ok: false,
        message: `private-write routing is ARMED: routed page write for '${UNRESOLVED_SLUG}' must land in private source 'lg-private' (unresolved_identity_policy).`,
        isRefusal: true,
      });

      const existingPrivateVerdict = await batchSingleVerdict(engine, { requestedSourceId: 'default', slug: PRIVATE_NOTE_SLUG });
      expect(existingPrivateVerdict).toEqual({
        ok: false,
        message: `private-write routing is ARMED: routed page write for '${PRIVATE_NOTE_SLUG}' must land in private source 'lg-private' (existing_private_page).`,
        isRefusal: true,
      });

      const collisionVerdict = await batchSingleVerdict(engine, { requestedSourceId: 'default', slug: ALLOWLIST_COLLISION_SLUG });
      expect(collisionVerdict).toEqual({
        ok: true,
        route: {
          sourceId: 'default',
          routed: true,
          reason: 'existing_private_page',
          privateSourceId: 'lg-private',
        },
      });

      // 2. Multi-target allowed batch parity: returns exact per-target PrivateWriteRoute[] in order.
      const allowedTargets: PrivatePageWriteTarget[] = [
        { requestedSourceId: 'default', slug: ALLOWLIST_COLLISION_SLUG },
        { requestedSourceId: 'default', slug: PERSON_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: AUTHOR_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: CONTACT_SHAPED_SLUG },
        { requestedSourceId: 'default', slug: PRIVATE_TOMBSTONE_SLUG },
        { requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG },
        { requestedSourceId: 'default', slug: PLAIN_BETA_SLUG },
        { requestedSourceId: 'default', slug: UNSEEDED_PLAIN_SLUG },
        { requestedSourceId: 'alt-source', slug: EXCLUDED_SLUG },
      ];
      expect(await callBatchVerdict(engine, allowedTargets)).toEqual(
        await sequentialBatchVerdict(engine, allowedTargets),
      );

      // 3. Multi-target mixed batch refusal parity across positions and refusal orderings.
      const mixedBatches: PrivatePageWriteTarget[][] = [
        [{ requestedSourceId: 'default', slug: EXCLUDED_SLUG }, ...allowedTargets],
        [...allowedTargets, { requestedSourceId: 'default', slug: PRIVATE_NOTE_SLUG }],
        [...allowedTargets.slice(0, 3), { requestedSourceId: 'default', slug: UNRESOLVED_SLUG }, ...allowedTargets.slice(3)],
        [
          { requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG },
          { requestedSourceId: 'default', slug: PRIVATE_SEGMENT_TARGET },
          { requestedSourceId: 'default', slug: EXCLUDED_SLUG },
        ],
        [
          { requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG },
          { requestedSourceId: 'default', slug: EXCLUDED_SLUG },
          { requestedSourceId: 'default', slug: PRIVATE_SEGMENT_TARGET },
        ],
        [
          { requestedSourceId: 'default', slug: TITLE_ROUTE_DEFAULT_SLUG },
          { requestedSourceId: 'default', slug: TOMBSTONE_DENIED_SLUG },
        ],
      ];
      for (const mixed of mixedBatches) {
        const expected = await sequentialBatchVerdict(engine, mixed);
        const actual = await callBatchVerdict(engine, mixed);
        expect(actual).toEqual(expected);
        expect(actual.ok).toBe(false);
        if (!actual.ok) expect(actual.isRefusal).toBe(true);
      }
    });
  });

  test('a timeline batch with one refused target writes 0 rows, while an allowed batch commits all rows', async () => {
    await seedFixture();

    await withEnv({ GBRAIN_PRIVACY_ALLOWLIST_PATH: allowlistPath }, async () => {
      const allowedEntries = [
        { slug: ALLOWLIST_COLLISION_SLUG, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'collision ok', detail: '' },
        { slug: PERSON_SHAPED_SLUG, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'person-shaped ok', detail: '' },
        { slug: AUTHOR_SHAPED_SLUG, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'author ok', detail: '' },
        { slug: PLAIN_ALPHA_SLUG, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'plain alpha', detail: '' },
        { slug: PLAIN_BETA_SLUG, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'plain beta', detail: '' },
        { slug: EXCLUDED_SLUG, source_id: 'alt-source', date: '2026-02-01', source: 'l16-test', summary: 'alt source ok', detail: '' },
      ];

      for (const refusedSlug of [EXCLUDED_SLUG, UNRESOLVED_SLUG, PRIVATE_NOTE_SLUG, PRIVATE_SEGMENT_TARGET, TITLE_ROUTE_DEFAULT_SLUG]) {
        let caught: unknown;
        try {
          await engine.addTimelineEntriesBatch([
            ...allowedEntries,
            { slug: refusedSlug, source_id: 'default', date: '2026-02-01', source: 'l16-test', summary: 'refused tail', detail: '' },
          ]);
        } catch (error) {
          caught = error;
        }
        expect(isPrivatePageWriteRefusal(caught)).toBe(true);
        expect(await totalTimelineRows()).toBe(0);
      }

      // Projected batch and projected page timeline also stay all-or-nothing and propagate D1 refusals.
      await expect(addProjectedTimelineBatch(engine, [
        ...allowedEntries,
        { slug: PRIVATE_NOTE_SLUG, source_id: 'default', date: '2026-02-02', source: 'l16-test', summary: 'projected refused', detail: '' },
      ])).rejects.toThrow(/private-write routing is ARMED.*existing_private_page/);
      expect(await totalTimelineRows()).toBe(0);

      // A projected call is one admission unit even when trust tiers would otherwise
      // make the unchanged implementation open separate maintenance transactions.
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', async () => {
        await tx.executeRaw("UPDATE pages SET trust_tier='user_confirmed' WHERE source_id='default' AND slug=$1", [PLAIN_ALPHA_SLUG]);
        await tx.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE source_id='default' AND slug=$1", [EXCLUDED_SLUG]);
      }));
      await expect(addProjectedTimelineBatch(engine, [
        { slug: PLAIN_ALPHA_SLUG, source_id: 'default', date: '2026-02-06', source: 'l16-test', summary: 'mixed tier allowed', detail: '' },
        { slug: EXCLUDED_SLUG, source_id: 'default', date: '2026-02-06', source: 'l16-test', summary: 'mixed tier refused', detail: '' },
      ])).rejects.toThrow(/private-write routing is ARMED.*excluded_people_policy/);
      expect(await totalTimelineRows()).toBe(0);

      // An empty source_id means the default source, as addTimelineEntriesBatch reads it: the pre-flight must
      // refuse it before the allowed tier commits on its own.
      await expect(addProjectedTimelineBatch(engine, [
        { slug: PLAIN_ALPHA_SLUG, source_id: 'default', date: '2026-02-07', source: 'l16-test', summary: 'empty source allowed', detail: '' },
        { slug: EXCLUDED_SLUG, source_id: '', date: '2026-02-07', source: 'l16-test', summary: 'empty source refused', detail: '' },
      ])).rejects.toThrow(/private-write routing is ARMED.*excluded_people_policy/);
      expect(await totalTimelineRows()).toBe(0);

      await expect(addProjectedPageTimeline(engine, 'default', [
        { slug: PLAIN_ALPHA_SLUG, date: '2026-02-03', source: 'l16-test', summary: 'projected alpha', detail: '' },
        { slug: UNRESOLVED_SLUG, date: '2026-02-03', source: 'l16-test', summary: 'projected unresolved', detail: '' },
      ])).rejects.toThrow(/private-write routing is ARMED.*unresolved_identity_policy/);
      expect(await totalTimelineRows()).toBe(0);

      // Purely allowed batch (including duplicate target slugs and empty source_id defaulting) writes every row.
      const inserted = await engine.addTimelineEntriesBatch([
        ...allowedEntries,
        { slug: PLAIN_ALPHA_SLUG, date: '2026-02-04', source: 'l16-test', summary: 'plain alpha second entry', detail: '' },
      ]);
      expect(inserted).toBe(7);
      expect(await timelineCountInSource('default', ALLOWLIST_COLLISION_SLUG)).toBe(1);
      expect(await timelineCountInSource('default', PERSON_SHAPED_SLUG)).toBe(1);
      expect(await timelineCountInSource('default', PLAIN_ALPHA_SLUG)).toBe(2);
      expect(await timelineCountInSource('alt-source', EXCLUDED_SLUG)).toBe(1);
    });
  });

  test('batch guard issues constant queries on PGLite instead of scaling per target', async () => {
    const slugs: string[] = [];
    for (let i = 0; i < 40; i++) {
      const slug = `notes/l16-scale-${i}`;
      slugs.push(slug);
      await engine.putPage(slug, {
        type: 'note', title: `L16 Scale ${i}`, compiled_truth: 'body', timeline: '', frontmatter: {},
      }, { sourceId: 'default' });
    }

    // Absent targets: no page in either source, so each of their private candidates is absent too.
    for (let i = 0; i < 20; i++) slugs.push(`notes/l16-absent-${i}`);
    const targets = slugs.map(slug => ({ requestedSourceId: 'default', slug }));
    const listSourcesSpy = spyOn(engine, 'listAllSources');
    const getConfigSpy = spyOn(engine, 'getConfigValues');
    const getPageSpy = spyOn(engine, 'getPage');
    const snapshotSpy = spyOn(engine, 'readPageSnapshot');
    const snapshotBatchSpy = spyOn(engine, 'readPageSnapshotsBatch');
    const rawSpy = spyOn(engine, 'executeRaw');

    try {
      const routes = await enforcePrivatePageWriteBatch(engine, targets);
      expect(routes).toHaveLength(60);
      expect(getPageSpy).toHaveBeenCalledTimes(0);
      // No per-slug fallback for absent pages: absence in the batch answer is the answer.
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(listSourcesSpy).toHaveBeenCalledTimes(1);
      expect(getConfigSpy).toHaveBeenCalledTimes(1);
      expect(snapshotBatchSpy).toHaveBeenCalledTimes(2);
      expect(rawSpy.mock.calls.filter(call => String(call[0]).includes('WITH chosen AS'))).toHaveLength(0);
    } finally {
      listSourcesSpy.mockRestore();
      getConfigSpy.mockRestore();
      getPageSpy.mockRestore();
      snapshotSpy.mockRestore();
      snapshotBatchSpy.mockRestore();
      rawSpy.mockRestore();
    }
  });

  test('batch guard query count does not grow with absent targets on PGLite', async () => {
    const counts: number[] = [];
    for (const n of [1, 10, 40]) {
      const targets = Array.from({ length: n }, (_, i) => ({ requestedSourceId: 'default', slug: `notes/l16-missing-${n}-${i}` }));
      const rawSpy = spyOn(engine, 'executeRaw');
      const snapshotSpy = spyOn(engine, 'readPageSnapshot');
      try {
        const routes = await enforcePrivatePageWriteBatch(engine, targets);
        expect(routes).toHaveLength(n);
        expect(snapshotSpy).toHaveBeenCalledTimes(0);
        counts.push(rawSpy.mock.calls.length);
      } finally {
        rawSpy.mockRestore();
        snapshotSpy.mockRestore();
      }
    }
    expect(new Set(counts).size).toBe(1);
  });

  test('empty source_id in addTimelineEntriesBatch is guarded as default source', async () => {
    await seedFixture();
    await expect(engine.addTimelineEntriesBatch([
      { slug: EXCLUDED_SLUG, source_id: '', date: '2026-02-05', source: 'l16-test', summary: 'empty source id', detail: '' },
    ])).rejects.toThrow(/private-write routing is ARMED.*excluded_people_policy/);
    expect(await totalTimelineRows()).toBe(0);
  });

  test('unarmed and mismatched private policies fail closed identically in single and batch guards on PGLite', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'gbrain-l16-unarmed-'));
    try {
      await engine.executeRaw('UPDATE sources SET local_path = $1, config = $2::jsonb WHERE id = \'lg-private\'', [emptyDir, '{}']);
      const target: PrivatePageWriteTarget = { requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG };
      expect(await batchSingleVerdict(engine, target)).toEqual(await singleVerdict(engine, target));
      expect((await batchSingleVerdict(engine, target)).ok).toBe(false);

      // Mismatched DB vs disk policy also fails closed with identical error text.
      const mismatchConfig = JSON.stringify({
        private_routing: {
          excluded_people_markdown: '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `people/db-only` | DB Only |\n',
          filing_rules_markdown: FILING_RULES,
        },
      });
      await engine.executeRaw('UPDATE sources SET local_path = $1, config = $2::jsonb WHERE id = \'lg-private\'', [privateDir, mismatchConfig]);
      expect(await batchSingleVerdict(engine, target)).toEqual(await singleVerdict(engine, target));
      expect((await batchSingleVerdict(engine, target)).ok).toBe(false);
    } finally {
      await engine.executeRaw('UPDATE sources SET local_path = $1, config = $2::jsonb WHERE id = \'lg-private\'', [privateDir, '{}']);
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test('guard snapshot reads select only id, source_id, slug, type, title, frontmatter, deleted_at', async () => {
    const columns = ['id', 'source_id', 'slug', 'type', 'title', 'frontmatter', 'deleted_at'];
    const rawSpy = spyOn(engine, 'executeRaw');
    try {
      await enforcePrivatePageWriteBatch(engine, [{ requestedSourceId: 'default', slug: PLAIN_ALPHA_SLUG }]);
      const sqls = rawSpy.mock.calls.map(call => String(call[0])).filter(sql => sql.includes('WITH wanted AS'));
      expect(sqls.length).toBeGreaterThan(0);
      for (const sql of sqls) {
        expect(sql).toContain('WITH wanted AS');
        expect(sql).not.toContain('compiled_truth');
        expect(sql).not.toContain('p.*');
        expect(sql).not.toContain('WITH chosen AS');
        expect(sql).not.toContain('fact_withdrawals');
        expect(sql).not.toContain('fact_purges');
        const selected = sql.match(/SELECT\s+w\.batch_n,\s*w\.batch_slug,\s*w\.batch_source_id,\s*(p\.[a-z_]+(?:,\s*p\.[a-z_]+)*)/);
        expect(selected?.[1]?.split(',').map(part => part.trim().replace(/^p\./, ''))).toEqual(columns);
      }
    } finally {
      rawSpy.mockRestore();
    }
  });

  test('page snapshot identity column list is the guard existence projection', async () => {
    const batch = await import('../src/core/page-snapshot-batch.ts');
    expect([...(batch.PAGE_SNAPSHOT_IDENTITY_COLUMNS as readonly string[])]).toEqual([
      'id', 'source_id', 'slug', 'type', 'title', 'frontmatter', 'deleted_at',
    ]);
  });
});

describe('L16 batch D1 guard on PostgresEngine (fake postgres.js wire trace)', () => {
  function makePostgresEngine(opts: {
    worldFederated?: boolean;
    privateDir: string;
    requestedPages?: Array<{ slug: string; type: string; title: string }>;
    privateLiveSlugs?: string[];
  }) {
    const requestedPages = opts.requestedPages ?? [];
    const privateLive = new Set(opts.privateLiveSlugs ?? []);
    const fake = makeFakeSql((stmt: RecordedStatement) => {
      if (stmt.text.includes('WITH wanted AS')) {
        const slugs = (stmt.params[0] as string[]) ?? [];
        const sourceIds = (stmt.params[1] as string[]) ?? [];
        // Absent refs are null-id rows. Present refs carry the page fields. One union return type so the two shapes type-check together.
        type BatchPageLookupRow =
          | { batch_n: number; batch_slug: string; batch_source_id: string; id: null }
          | {
            batch_n: number; batch_slug: string; batch_source_id: string; id: number;
            source_id: string; slug: string; type: string; title: string;
            compiled_truth: string; timeline: string; frontmatter: Record<string, unknown>;
            created_at: string; updated_at: string; source_incarnation: string; source_config: Record<string, unknown>;
            snapshot_tags: unknown[]; snapshot_withdrawals: unknown[];
            snapshot_global_purges: { count: number; latest: null };
            snapshot_source_withdrawals: null; body_storage: string; deleted_at: null;
          };
        return slugs.flatMap((slug, index): BatchPageLookupRow[] => {
          const sourceId = sourceIds[index];
          const requested = requestedPages.find(row => sourceId === 'default' && row.slug === slug);
          const livePrivate = sourceId === 'lg-private' && privateLive.has(slug);
          // Real Postgres answers every covered ref: an absent page is a row with a null id (LEFT JOIN).
          if (!requested && !livePrivate) return [{ batch_n: index + 1, batch_slug: slug, batch_source_id: sourceId, id: null }];
          return [{
            batch_n: index + 1, batch_slug: slug, batch_source_id: sourceId, id: index + 1,
            source_id: sourceId, slug, type: requested?.type ?? 'person', title: requested?.title ?? 'Private page',
            compiled_truth: '', timeline: '', frontmatter: {}, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
            source_incarnation: '1', source_config: {}, snapshot_tags: [], snapshot_withdrawals: [], snapshot_global_purges: { count: 0, latest: null },
            snapshot_source_withdrawals: null, body_storage: 'single', deleted_at: null,
          }];
        });
      }
      if (stmt.text.includes('WITH chosen AS')) return [];
      if (stmt.text.includes('FROM sources')) {
        return [
          {
            id: 'default',
            name: 'Default',
            local_path: null,
            last_sync_at: null,
            config: opts.worldFederated === false ? {} : { federated: true, facts_visibility: 'world' },
          },
          {
            id: 'lg-private',
            name: 'LG private',
            local_path: opts.privateDir,
            last_sync_at: null,
            config: { federated: false, facts_visibility: 'private' },
          },
        ];
      }
      if (stmt.text.includes('SELECT slug, type, title FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])')) {
        const wanted = new Set((stmt.params[1] as string[]) ?? []);
        return requestedPages.filter(row => wanted.has(row.slug));
      }
      if (stmt.text.includes('SELECT slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL')) {
        const wanted = (stmt.params[1] as string[]) ?? [];
        return wanted.filter(slug => privateLive.has(slug)).map(slug => ({ slug }));
      }
      if (stmt.text.includes('INSERT INTO timeline_entries')) {
        return [{ '?column?': 1 }, { '?column?': 1 }];
      }
      return [];
    });
    const engine = new PostgresEngine();
    (engine as unknown as { _sql: unknown; _connectionStyle: string })._sql = fake.sql;
    (engine as unknown as { _sql: unknown; _connectionStyle: string })._connectionStyle = 'instance';
    return { engine, fake };
  }

  test('PostgresEngine.addTimelineEntriesBatch runs one-query page lookups inside tx and commits once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-l16-pg-fake-'));
    try {
      writeFileSync(join(dir, '_brain-filing-rules.md'), FILING_RULES);
      writeFileSync(join(dir, '_excluded-people.md'), POLICY_MARKDOWN);

      const batch = Array.from({ length: 25 }, (_, i) => ({
        slug: `notes/pg-batch-${i}`,
        source_id: 'default',
        date: '2026-03-01',
        source: 'l16-pg-test',
        summary: `entry ${i}`,
        detail: '',
      }));
      const { engine, fake } = makePostgresEngine({
        privateDir: dir,
        requestedPages: batch.map((row, i) => ({ slug: row.slug, type: 'note', title: `PG Batch Note ${i}` })),
        privateLiveSlugs: ['unrelated-private-slug'],
      });

      const inserted = await engine.addTimelineEntriesBatch(batch);
      expect(inserted).toBe(2);

      const statements = fake.statements();
      expect(statements.filter(s => s.text.includes('SELECT id, name, local_path, last_sync_at, config'))).toHaveLength(1);
      // The private source, and the slug namespace rewrites.
      expect(statements.filter(s => s.text.includes('FROM config'))).toHaveLength(2);
      expect(statements.filter(s => s.text.includes('WITH wanted AS'))).toHaveLength(2);
      // Every private candidate of every public page is absent; none may fall back to a per-slug snapshot read.
      expect(statements.filter(s => s.text.includes('WITH chosen AS'))).toHaveLength(0);
      expect(statements.filter(s => s.text.includes('SELECT slug, type, title FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])'))).toHaveLength(0);
      expect(statements.filter(s => s.text.includes('SELECT slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL'))).toHaveLength(0);
      expect(statements.filter(s => s.text.includes('INSERT INTO timeline_entries'))).toHaveLength(1);
      expect(statements.every(s => s.lane === 'tx')).toBe(true);
      expect(fake.trace.some(entry => entry.kind === 'event' && entry.event === 'commit')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PostgresEngine.addTimelineEntriesBatch rolls back and sends zero INSERTs when any target is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-l16-pg-refuse-'));
    try {
      writeFileSync(join(dir, '_brain-filing-rules.md'), FILING_RULES);
      writeFileSync(join(dir, '_excluded-people.md'), POLICY_MARKDOWN);

      const { engine, fake } = makePostgresEngine({
        privateDir: dir,
        requestedPages: [{ slug: PLAIN_ALPHA_SLUG, type: 'note', title: 'Plain Alpha' }],
        privateLiveSlugs: [PRIVATE_NOTE_SLUG],
      });

      let caught: unknown;
      try {
        await engine.addTimelineEntriesBatch([
          { slug: PLAIN_ALPHA_SLUG, source_id: 'default', date: '2026-03-02', source: 'l16-pg-test', summary: 'ok', detail: '' },
          { slug: PRIVATE_NOTE_SLUG, source_id: 'default', date: '2026-03-02', source: 'l16-pg-test', summary: 'private', detail: '' },
        ]);
      } catch (error) {
        caught = error;
      }
      expect(isPrivatePageWriteRefusal(caught)).toBe(true);
      expect(fake.statements().filter(s => s.text.includes('INSERT INTO timeline_entries'))).toHaveLength(0);
      expect(fake.trace.some(entry => entry.kind === 'event' && entry.event === 'rollback')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('non-federated default source skips config and page guard queries on PostgresEngine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-l16-pg-unfed-'));
    try {
      const { engine, fake } = makePostgresEngine({ worldFederated: false, privateDir: dir });
      await engine.addTimelineEntriesBatch([
        { slug: EXCLUDED_SLUG, source_id: 'default', date: '2026-03-03', source: 'l16-pg-test', summary: 'unfederated', detail: '' },
      ]);
      const statements = fake.statements();
      expect(statements.filter(s => s.text.includes('FROM sources'))).toHaveLength(1);
      expect(statements.filter(s => s.text.includes('FROM config'))).toHaveLength(0);
      expect(statements.filter(s => s.text.includes('FROM pages '))).toHaveLength(0);
      expect(statements.filter(s => s.text.includes('INSERT INTO timeline_entries'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
