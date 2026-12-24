/**
 * upsertEventProjection treats an empty sourceId as the default source.
 * `??` keeps '', so the write misses the default pages and the D1 guard does not run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const DEPTH_SLUG = 'notes/d1-empty-source-depth';
const EVENT_SLUG = 'events/d1-empty-source-event';
const DENIED_SLUG = 'people/d1-empty-source-denied';
const DATE = '2026-06-02';
const DENY = '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `people/d1-empty-source-*` | D1 Empty Source Denied |\n';
const NOTE = { type: 'note' as const, title: 'D1 Empty Source Depth', compiled_truth: 'depth', timeline: '', frontmatter: {} };
const EVENT = { type: 'note' as const, title: 'D1 Empty Source Event', compiled_truth: 'event', timeline: '', frontmatter: {} };
const DENIED = { type: 'person' as const, title: 'D1 Empty Source Denied', compiled_truth: 'denied', timeline: '', frontmatter: {} };

describe('upsertEventProjection empty sourceId is the default source (PGLite)', () => {
  let engine: PGLiteEngine;
  let privateDir: string;

  beforeAll(async () => {
    privateDir = mkdtempSync(join(tmpdir(), 'gbrain-d1-empty-source-'));
    writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
    writeFileSync(join(privateDir, '_excluded-people.md'), DENY);
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(`UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '"world"'::jsonb) WHERE id = 'default'`);
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('lg-private', 'LG private', $1, '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
      [privateDir],
    );
  }, 120_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM timeline_entries');
    await engine.executeRaw('DELETE FROM page_versions');
    await engine.executeRaw('DELETE FROM pages');
  });

  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(privateDir, { recursive: true, force: true });
  });

  test('an empty sourceId projects the event onto the default pages', async () => {
    const depthId = Number((await engine.putPage(DEPTH_SLUG, NOTE, { sourceId: 'default' })).id);
    const eventId = Number((await engine.putPage(EVENT_SLUG, EVENT, { sourceId: 'default' })).id);

    const projected = await engine.upsertEventProjection({
      depthSlug: DEPTH_SLUG,
      eventSlug: EVENT_SLUG,
      date: DATE,
      summary: 'empty source projects',
      detail: 'onto default',
      sourceId: '',
    });

    const rows = await engine.executeRaw<{ page_id: number; event_page_id: number }>(
      'SELECT page_id, event_page_id FROM timeline_entries WHERE date = $1::date',
      [DATE],
    );
    expect(projected).toEqual({ projected: true });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.page_id)).toBe(depthId);
    expect(Number(rows[0]!.event_page_id)).toBe(eventId);
  });

  test('an empty sourceId still refuses an excluded person on the default source', async () => {
    await engine.putPage(DENIED_SLUG, DENIED, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(EVENT_SLUG, EVENT, { sourceId: 'default' });

    await expect(engine.upsertEventProjection({
      depthSlug: DENIED_SLUG,
      eventSlug: EVENT_SLUG,
      date: DATE,
      summary: 'empty source must not skip the guard',
      detail: '',
      sourceId: '',
    })).rejects.toThrow(/private-write routing is ARMED/);

    const rows = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries');
    expect(Number(rows[0]!.n)).toBe(0);
  });
});
