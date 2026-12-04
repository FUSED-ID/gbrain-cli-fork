import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { chronicleEventAdapter } from '../src/core/generations/adapters/chronicle-events.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { movePageIdReferences } from '../src/core/page-state/rename-alias.ts';
import { mergeTwinInto } from '../src/core/persistence/twin-merge.ts';
import { prepareCanonicalProjections, reprojectTimelineRow } from '../src/core/persistence/canonical-projections.ts';
import { isPrivatePageWriteRefusal } from '../src/core/private-source-routing.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PRIVATE_SLUG = 'people/d1-1203-private';
const PUBLIC_SLUG = 'notes/d1-1203-public';
const PRIVATE_TWIN_SLUG = 'notes/d1-1203-private-twin';
const PUBLIC_TWIN_SLUG = 'notes/d1-1203-public-twin';
const EVENT_PRIVATE_SLUG = 'events/d1-1203-private-event';
const EVENT_PUBLIC_SLUG = 'events/d1-1203-public-event';
const PUBLIC_EVENT_TWIN_SLUG = 'notes/d1-1203-public-event-twin';
const TITLE = 'D1 1203 Private';
const DENY = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-1203-*\` | ${TITLE} |\n`;
const SEPARATOR = String.fromCharCode(0x2014);

const PAGE = { type: 'person' as const, title: TITLE, compiled_truth: 'private body', timeline: '', frontmatter: {} };
const PUBLIC_PAGE = { type: 'note' as const, title: 'D1 1203 Public', compiled_truth: 'public body', timeline: '', frontmatter: {} };

async function privateRefusal(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    return;
  }
  throw new Error('expected private page write refusal');
}

for (const backend of testBackends()) {
  describe(`[${backend}] D1 timeline write guards`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let privateDir: string;

    beforeAll(async () => {
      privateDir = mkdtempSync(join(tmpdir(), `gbrain-d1-1203-${backend}-`));
      writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
      writeFileSync(join(privateDir, '_excluded-people.md'), DENY);
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(databaseUrl!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
      await engine.executeRaw(`UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '"world"'::jsonb) WHERE id = 'default'`);
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)
         ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
        [privateDir],
      );
    }, 120_000);

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM page_versions');
      await engine.executeRaw('DELETE FROM pages');
    });

    afterAll(async () => {
      if (close) await close();
      else if (engine) await (engine as PGLiteEngine).disconnect();
      rmSync(privateDir, { recursive: true, force: true });
    });

    async function seed(slug: string, page: typeof PAGE | typeof PUBLIC_PAGE): Promise<number> {
      const written = await engine.putPage(slug, page, { sourceId: 'default', migrationWrite: true });
      return Number(written.id);
    }

    async function timelineFor(slug: string): Promise<Array<{ page_id: number; summary: string }>> {
      return engine.executeRaw(
        `SELECT te.page_id, te.summary FROM timeline_entries te JOIN pages p ON p.id=te.page_id
         WHERE p.source_id='default' AND p.slug=$1 ORDER BY te.id`, [slug]);
    }

    async function addTimeline(pageId: number, summary: string): Promise<void> {
      await engine.executeRaw(
        `INSERT INTO timeline_entries(page_id,date,source,summary,detail) VALUES($1,'2026-01-01','d1-1203',$2,'detail')`,
        [pageId, summary],
      );
    }

    const generationKey = (slug: string) => ({ kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${slug}` });
    const eventPreimage = (summary: string) => ({
      title: 'D1 1203 event', compiled_truth: 'event body', content_hash: null,
      event_date: '2026-01-01', frontmatter: { event_date: '2026-01-01' },
      projection: [{ date: '2026-01-01', summary, detail: 'event detail' }],
    });

    test('L2 chronicle restore refuses private target without a row and allows public target', async () => {
      const privateId = await seed(PRIVATE_SLUG, PAGE);
      await privateRefusal(engine.transaction(tx => chronicleEventAdapter.restoreItem(tx, generationKey(PRIVATE_SLUG), EVENT_PRIVATE_SLUG, eventPreimage('private restore'))));
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([]);
      expect(await engine.getPage(EVENT_PRIVATE_SLUG, { sourceId: 'default' })).toBeNull();

      const publicId = await seed(PUBLIC_SLUG, PUBLIC_PAGE);
      await engine.transaction(tx => chronicleEventAdapter.restoreItem(tx, generationKey(PUBLIC_SLUG), EVENT_PUBLIC_SLUG, eventPreimage('public restore')));
      expect(await timelineFor(PUBLIC_SLUG)).toEqual([{ page_id: publicId, summary: 'public restore' }]);
      void privateId;
    });

    test('L5 rename-alias move refuses private target without moving the row and allows public target', async () => {
      const fromPrivate = await seed('notes/d1-1203-rename-private-from', PUBLIC_PAGE);
      const toPrivate = await seed(PRIVATE_SLUG, PAGE);
      await addTimeline(fromPrivate, 'private rename row');
      await privateRefusal(engine.transaction(tx => movePageIdReferences(tx, fromPrivate, toPrivate)));
      expect(await timelineFor('notes/d1-1203-rename-private-from')).toEqual([{ page_id: fromPrivate, summary: 'private rename row' }]);
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([]);

      const fromPublic = await seed('notes/d1-1203-rename-public-from', PUBLIC_PAGE);
      const toPublic = await seed('notes/d1-1203-rename-public-to', PUBLIC_PAGE);
      await addTimeline(fromPublic, 'public rename row');
      await engine.transaction(tx => movePageIdReferences(tx, fromPublic, toPublic));
      expect(await timelineFor('notes/d1-1203-rename-public-from')).toEqual([]);
      expect(await timelineFor('notes/d1-1203-rename-public-to')).toEqual([{ page_id: toPublic, summary: 'public rename row' }]);
    });

    test('L5 twin merge refuses private survivor without moving the row and allows public survivor', async () => {
      const privateTwin = await seed(PRIVATE_TWIN_SLUG, PUBLIC_PAGE);
      const privateSurvivor = await seed(PRIVATE_SLUG, PAGE);
      await addTimeline(privateTwin, 'private twin row');
      await privateRefusal(engine.transaction(tx => mergeTwinInto(tx, {
        sourceId: 'default', incarnation: 'd1-1203',
        survivor: { page_id: privateSurvivor, slug: PRIVATE_SLUG },
        twin: { page_id: privateTwin, slug: PRIVATE_TWIN_SLUG },
      })));
      expect(await timelineFor(PRIVATE_TWIN_SLUG)).toEqual([{ page_id: privateTwin, summary: 'private twin row' }]);
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([]);

      const publicTwin = await seed(PUBLIC_TWIN_SLUG, PUBLIC_PAGE);
      const publicSurvivor = await seed('notes/d1-1203-public-survivor', PUBLIC_PAGE);
      await addTimeline(publicTwin, 'public twin row');
      await engine.transaction(tx => mergeTwinInto(tx, {
        sourceId: 'default', incarnation: 'd1-1203',
        survivor: { page_id: publicSurvivor, slug: 'notes/d1-1203-public-survivor' },
        twin: { page_id: publicTwin, slug: PUBLIC_TWIN_SLUG },
      }));
      expect(await timelineFor(PUBLIC_TWIN_SLUG)).toEqual([]);
      expect(await timelineFor('notes/d1-1203-public-survivor')).toEqual([{ page_id: publicSurvivor, summary: 'public twin row' }]);
    });

    test('L5 guards every timeline owner moved by page and event reference updates', async () => {
      const eventFrom = await seed('events/d1-1203-event-from', PUBLIC_PAGE);
      const eventTo = await seed('events/d1-1203-event-to', PUBLIC_PAGE);
      const privateOwner = await seed(PRIVATE_SLUG, PAGE);
      await engine.executeRaw(
        `INSERT INTO timeline_entries(page_id,event_page_id,date,source,summary,detail)
         VALUES($1,$2,'2026-01-02','d1-1203','private event owner','detail')`, [privateOwner, eventFrom]);
      await privateRefusal(engine.transaction(tx => movePageIdReferences(tx, eventFrom, eventTo)));
      expect(await engine.executeRaw<{ event_page_id: number }>(
        'SELECT event_page_id FROM timeline_entries WHERE page_id=$1', [privateOwner])).toEqual([{ event_page_id: eventFrom }]);

      // Twin and survivor are both public, so only the event-owner guard (twin-merge.ts, enforcePrivateTimelineEventOwners)
      // can refuse: the private page is the owner of a row whose event reference the merge would move.
      const eventTwin = await seed(PUBLIC_EVENT_TWIN_SLUG, PUBLIC_PAGE);
      const eventSurvivor = await seed('notes/d1-1203-event-owner-survivor', PUBLIC_PAGE);
      await engine.executeRaw(
        `INSERT INTO timeline_entries(page_id,event_page_id,date,source,summary,detail)
         VALUES($1,$2,'2026-01-03','d1-1203','private twin owner','detail')`, [privateOwner, eventTwin]);
      await privateRefusal(engine.transaction(tx => mergeTwinInto(tx, {
        sourceId: 'default', incarnation: 'd1-1203',
        survivor: { page_id: eventSurvivor, slug: 'notes/d1-1203-event-owner-survivor' },
        twin: { page_id: eventTwin, slug: PUBLIC_EVENT_TWIN_SLUG },
      })));
      expect(await engine.executeRaw<{ event_page_id: number }>(
        'SELECT event_page_id FROM timeline_entries WHERE page_id=$1 AND summary=$2', [privateOwner, 'private twin owner'])).toEqual([{ event_page_id: eventTwin }]);
      expect((await engine.getPage(PUBLIC_EVENT_TWIN_SLUG, { sourceId: 'default' }))?.slug).toBe(PUBLIC_EVENT_TWIN_SLUG);
    });

    test('L5 rename-alias move refuses a private from-page into a public target without moving its row', async () => {
      const privateFrom = await seed(PRIVATE_SLUG, PAGE);
      const publicTo = await seed('notes/d1-1203-rename-public-target', PUBLIC_PAGE);
      await addTimeline(privateFrom, 'private from row');
      await privateRefusal(engine.transaction(tx => movePageIdReferences(tx, privateFrom, publicTo)));
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([{ page_id: privateFrom, summary: 'private from row' }]);
      expect(await timelineFor('notes/d1-1203-rename-public-target')).toEqual([]);
    });

    test('timeline detail refresh refuses an excluded page before changing its row', async () => {
      const privateId = await seed(PRIVATE_SLUG, PAGE);
      await addTimeline(privateId, 'detail seam');
      const [row] = await engine.executeRaw<{ id: number; detail: string }>(
        'SELECT id, detail FROM timeline_entries WHERE page_id=$1', [privateId]);
      await privateRefusal(engine.updateTimelineDetails(privateId, [{ id: row!.id, detail: 'detail', next: 'changed' }]));
      expect(await engine.executeRaw<{ detail: string }>('SELECT detail FROM timeline_entries WHERE id=$1', [row!.id]))
        .toEqual([{ detail: 'detail' }]);
    });

    test('L14 prepared projection refuses insertion and detail refresh before writing', async () => {
      const privateId = await seed(PRIVATE_SLUG, PAGE);
      const insertPage = parseMarkdown(`---\ntype: person\ntitle: ${TITLE}\n---\n\n## Timeline\n\n- **2026-01-01** | d1-1203 ${SEPARATOR} prepared insert`, PRIVATE_SLUG);
      const insertPrior = await engine.readPageSnapshot(PRIVATE_SLUG, { sourceId: 'default', includeDeleted: true });
      const insertProject = await prepareCanonicalProjections(engine, insertPage, PRIVATE_SLUG, 'default', insertPrior, 'editing');
      await privateRefusal(engine.transaction(tx => insertProject(tx, privateId)));
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([]);

      await addTimeline(privateId, 'prepared refresh');
      const refreshPage = parseMarkdown(`---\ntype: person\ntitle: ${TITLE}\n---\n\n## Timeline\n\n- **2026-01-01** | d1-1203 ${SEPARATOR} prepared refresh\n  revised detail`, PRIVATE_SLUG);
      const refreshPrior = await engine.readPageSnapshot(PRIVATE_SLUG, { sourceId: 'default', includeDeleted: true });
      const refreshProject = await prepareCanonicalProjections(engine, refreshPage, PRIVATE_SLUG, 'default', refreshPrior, 'editing');
      await privateRefusal(engine.transaction(tx => refreshProject(tx, privateId)));
      expect(await engine.executeRaw<{ detail: string }>(
        `SELECT detail FROM timeline_entries WHERE page_id=$1 AND summary='prepared refresh'`, [privateId])).toEqual([{ detail: 'detail' }]);
    });

    test('L14 canonical projection refuses private target without a row and allows public target', async () => {
      const privateId = await seed(PRIVATE_SLUG, PAGE);
      const privateBody = { compiled_truth: `- **2026-01-01** | d1-1203 ${SEPARATOR} private canonical`, timeline: '' };
      await privateRefusal(engine.transaction(tx => reprojectTimelineRow(tx, privateId, privateBody, PRIVATE_SLUG,
        { date: '2026-01-01', source: 'd1-1203', summary: 'private canonical' })));
      expect(await timelineFor(PRIVATE_SLUG)).toEqual([]);

      const publicId = await seed(PUBLIC_SLUG, PUBLIC_PAGE);
      const publicBody = { compiled_truth: `- **2026-01-01** | d1-1203 ${SEPARATOR} public canonical`, timeline: '' };
      await engine.transaction(tx => reprojectTimelineRow(tx, publicId, publicBody, PUBLIC_SLUG,
        { date: '2026-01-01', source: 'd1-1203', summary: 'public canonical' }));
      expect(await timelineFor(PUBLIC_SLUG)).toEqual([{ page_id: publicId, summary: 'public canonical' }]);
    });
  });
}
