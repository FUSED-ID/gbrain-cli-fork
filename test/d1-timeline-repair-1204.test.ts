import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { timelineCommentsRepair } from '../src/core/repair/timeline-comments.ts';
import { isPrivatePageWriteRefusal } from '../src/core/private-source-routing.ts';

const slug = 'people/d1-repair-private';
const title = 'D1 Repair Private';
const deny = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-repair-*\` | ${title} |\n`;

describe('D1 row-only timeline repair guard', () => {
  let engine: PGLiteEngine;
  let privateDir: string;

  beforeAll(async () => {
    privateDir = mkdtempSync(join(tmpdir(), 'gbrain-d1-repair-'));
    writeFileSync(join(privateDir, '_brain-filing-rules.md'), '# filing rules\n');
    writeFileSync(join(privateDir, '_excluded-people.md'), deny);
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw("UPDATE sources SET config=jsonb_set(jsonb_set(COALESCE(config,'{}'::jsonb),'{federated}','true'::jsonb),'{facts_visibility}','\"world\"'::jsonb) WHERE id='default'");
    await engine.executeRaw(
      `INSERT INTO sources(id,name,local_path,config) VALUES('lg-private','LG private',$1,'{}'::jsonb)
       ON CONFLICT(id) DO UPDATE SET local_path=EXCLUDED.local_path, config=EXCLUDED.config`, [privateDir]);
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(privateDir, { recursive: true, force: true });
  });

  test('a row-only repair refuses before changing an excluded page row', async () => {
    const page = await engine.putPage(slug, { type: 'person', title, compiled_truth: 'body', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
    await engine.executeRaw(
      `INSERT INTO timeline_entries(page_id,date,source,summary,detail) VALUES($1,'2026-01-01','repair','kept <!-- AUTO:repair -->','detail')`, [page.id]);
    const item = { cursor: { phase: 0, id: Number(page.id) }, source_id: 'default', slug, chars: 4, action: 'clean 1 row' };
    const ctx = { engine, sourceId: 'default', remote: false, config: { engine: 'pglite', embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as never;
    let caught: unknown;
    try { await timelineCommentsRepair.apply(ctx, item); } catch (error) { caught = error; }
    expect(isPrivatePageWriteRefusal(caught)).toBe(true);
    expect(await engine.executeRaw<{ source: string; summary: string }>(
      'SELECT source, summary FROM timeline_entries WHERE page_id=$1', [page.id]))
      .toEqual([{ source: 'repair', summary: 'kept <!-- AUTO:repair -->' }]);
  });
});
