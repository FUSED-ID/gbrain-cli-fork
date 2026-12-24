/**
 * A public event projection must not take a row that a private page already owns.
 *
 * The conflict key is (event_page_id, date). Before the owner predicate, DO UPDATE
 * set page_id to the new depth page and the private owner lost the row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const PRIVATE_SLUG = 'people/d1-reown-owner';
const PUBLIC_SLUG = 'notes/d1-reown-public';
const EVENT_SLUG = 'events/d1-reown-event';
const TITLE = 'D1 Reown Owner';
const DATE = '2026-05-11';
const DENY = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-reown-*\` | ${TITLE} |\n`;
const PRIVATE_PAGE = { type: 'person' as const, title: TITLE, compiled_truth: 'private body', timeline: '', frontmatter: {} };
const PUBLIC_PAGE = { type: 'note' as const, title: 'D1 Reown Public', compiled_truth: 'public body', timeline: '', frontmatter: {} };
const EVENT_PAGE = { type: 'note' as const, title: 'D1 Reown Event', compiled_truth: 'event body', timeline: '', frontmatter: {} };

describe('D1 event projection keeps a private owner on conflict (PGLite)', () => {
  let engine: PGLiteEngine;
  let privateDir: string;

  beforeAll(async () => {
    privateDir = mkdtempSync(join(tmpdir(), 'gbrain-d1-reown-'));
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
    await engine.executeRaw('DELETE FROM page_versions');
    await engine.executeRaw('DELETE FROM pages');
  });

  afterAll(async () => {
    if (engine) await engine.disconnect();
    rmSync(privateDir, { recursive: true, force: true });
  });

  test('a public upsert for the same event and date does not re-own a private page row', async () => {
    const privateId = Number((await engine.putPage(PRIVATE_SLUG, PRIVATE_PAGE, { sourceId: 'default', migrationWrite: true })).id);
    const publicId = Number((await engine.putPage(PUBLIC_SLUG, PUBLIC_PAGE, { sourceId: 'default' })).id);
    const eventId = Number((await engine.putPage(EVENT_SLUG, EVENT_PAGE, { sourceId: 'default' })).id);
    await engine.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
       VALUES ($1, $2::date, 'private-owner', 'private summary', 'private detail', $3)`,
      [privateId, DATE, eventId],
    );

    const projected = await engine.upsertEventProjection({
      depthSlug: PUBLIC_SLUG,
      eventSlug: EVENT_SLUG,
      date: DATE,
      summary: 'public summary',
      detail: 'public detail',
      sourceId: 'default',
    });

    const rows = await engine.executeRaw<{ page_id: number; summary: string; detail: string }>(
      'SELECT page_id, summary, detail FROM timeline_entries WHERE event_page_id = $1 AND date = $2::date',
      [eventId, DATE],
    );
    expect(projected).toEqual({ projected: false });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.page_id)).toBe(privateId);
    expect(Number(rows[0]!.page_id)).not.toBe(publicId);
    expect(rows[0]!.summary).toBe('private summary');
    expect(rows[0]!.detail).toBe('private detail');
  });
});
