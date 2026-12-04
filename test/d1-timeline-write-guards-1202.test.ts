import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addProjectedPageTimeline, addProjectedTimelineBatch } from '../src/core/trust/timeline-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PRIVATE_SLUG = 'people/d1-timeline-target';
const PUBLIC_SLUG = 'notes/d1-timeline-public';
const TITLE = 'D1 Timeline Target';
const DENY = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-timeline-*\` | ${TITLE} |\n`;
const PRIVATE_PAGE = { type: 'person' as const, title: TITLE, compiled_truth: 'private body', timeline: '', frontmatter: {} };
const PUBLIC_PAGE = { type: 'note' as const, title: 'Public timeline page', compiled_truth: 'public body', timeline: '', frontmatter: {} };

for (const backend of testBackends()) {
  describe(`[${backend}] D1 timeline write guards`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let privateDir: string;

    async function seedPrivate(): Promise<void> {
      await engine.putPage(PRIVATE_SLUG, PRIVATE_PAGE, { sourceId: 'default', migrationWrite: true });
    }

    async function seedPublic(): Promise<void> {
      await engine.putPage(PUBLIC_SLUG, PUBLIC_PAGE, { sourceId: 'default' });
    }

    async function timelineCount(slug: string): Promise<number> {
      const rows = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE p.slug = $1 AND p.source_id = 'default'`,
        [slug],
      );
      return Number(rows[0]!.n);
    }

    beforeAll(async () => {
      privateDir = mkdtempSync(join(tmpdir(), `gbrain-d1-timeline-private-${backend}-`));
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
      await engine.executeRaw(`DELETE FROM page_versions`);
      await engine.executeRaw(`DELETE FROM pages`);
    });

    afterAll(async () => {
      if (close) await close();
      else if (engine) await (engine as PGLiteEngine).disconnect();
      rmSync(privateDir, { recursive: true, force: true });
    });

    describe('timeline writes', () => {
  test('batch refuses every target before writing any row', async () => {
    await seedPrivate();
    await seedPublic();
    await expect(engine.addTimelineEntriesBatch([
      { slug: PRIVATE_SLUG, source_id: 'default', date: '2026-01-01', source: 'd1-test', summary: 'private', detail: '' },
      { slug: PUBLIC_SLUG, source_id: 'default', date: '2026-01-01', source: 'd1-test', summary: 'public', detail: '' },
    ])).rejects.toThrow(/private-write routing is ARMED/);
    expect(await timelineCount(PRIVATE_SLUG)).toBe(0);
    expect(await timelineCount(PUBLIC_SLUG)).toBe(0);
  });

  test('projected batch refuses a private-routed target', async () => {
    await seedPrivate();
    await expect(addProjectedTimelineBatch(engine, [
      { slug: PRIVATE_SLUG, source_id: 'default', date: '2026-01-02', source: 'd1-test', summary: 'projected', detail: '' },
    ])).rejects.toThrow(/private-write routing is ARMED/);
    expect(await timelineCount(PRIVATE_SLUG)).toBe(0);
  });

  test('projected page timeline refuses a private-routed target', async () => {
    await seedPrivate();
    await expect(addProjectedPageTimeline(engine, 'default', [
      { slug: PRIVATE_SLUG, date: '2026-01-03', source: 'd1-test', summary: 'projected page', detail: '' },
    ])).rejects.toThrow(/private-write routing is ARMED/);
    expect(await timelineCount(PRIVATE_SLUG)).toBe(0);
  });

  test('event projection refuses a private-routed depth page', async () => {
    await seedPrivate();
    await engine.putPage('events/d1-timeline-event', { type: 'note', title: 'Event', compiled_truth: 'event body', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await expect(engine.upsertEventProjection({
      depthSlug: PRIVATE_SLUG,
      eventSlug: 'events/d1-timeline-event',
      date: '2026-01-04',
      summary: 'event projection',
      sourceId: 'default',
    })).rejects.toThrow(/private-write routing is ARMED/);
    expect(await timelineCount(PRIVATE_SLUG)).toBe(0);
  });

  test('event projection refuses a private-routed event page into a public depth page', async () => {
    const privateEvent = 'people/d1-timeline-event-private';
    await engine.putPage(privateEvent, PRIVATE_PAGE, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(PUBLIC_SLUG, PUBLIC_PAGE, { sourceId: 'default' });
    await expect(engine.upsertEventProjection({
      depthSlug: PUBLIC_SLUG,
      eventSlug: privateEvent,
      date: '2026-01-05',
      summary: 'private event projection',
      sourceId: 'default',
    })).rejects.toThrow(/private-write routing is ARMED.*people\/d1-timeline-event-private/);
    expect(await timelineCount(PUBLIC_SLUG)).toBe(0);
  });
    });
  });
}
