/**
 * D1 owner and event-owner guards under a real scoped Postgres RLS role.
 *
 * The role cannot see `pages` rows outside `app.scopes`, while `timeline_entries` stays open, so an owner-keyed
 * UPDATE runs even when the owner page is invisible. Every case runs with ambient `app.scopes = ''`, which hides the
 * default-source owner from a raw read. Before the round-2 fix the owner guards read `pages` raw, saw no owner and
 * let the write through (RED on 23a41ec3ac); after it they read owners in an unscoped read and refuse.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { movePageIdReferences } from '../../src/core/page-state/rename-alias.ts';
import { mergeTwinInto } from '../../src/core/persistence/twin-merge.ts';
import { isPrivatePageWriteRefusal } from '../../src/core/private-source-routing.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const role = `gbrain_d1_owner_rls_${randomUUID().replaceAll('-', '')}`;
const policy = `${role}_pages`;
const ownerSlug = 'people/d1-rlso-owner';
const ownerTitle = 'D1 RLS Owner';
const deny = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-rlso-*\` | ${ownerTitle} |\n`;
const PUBLIC = { type: 'note' as const, title: 'D1 RLS Owner Public', compiled_truth: 'public', timeline: '', frontmatter: {} };

async function asRole<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>, scopes = ''): Promise<T> {
  return engine.transaction(async tx => {
    await tx.executeRaw(`SET LOCAL ROLE ${role}`);
    await tx.executeRaw(`SELECT set_config('app.scopes', $1, true)`, [scopes]);
    return fn(tx);
  });
}

async function refusalOf(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err;
  }
}

describe.skipIf(!hasDatabase())('D1 timeline owner guards under Postgres RLS', () => {
  let engine: PostgresEngine;
  let privateDir: string;
  let openTables: string[] = [];
  let hadRowSecurity = false;
  let savedScopeBinding: string | undefined;
  const ids: Record<string, number> = {};

  async function seed(slug: string, page: typeof PUBLIC | { type: 'person'; title: string; compiled_truth: string; timeline: string; frontmatter: Record<string, never> }): Promise<number> {
    return Number((await engine.putPage(slug, page, { sourceId: 'default', migrationWrite: true })).id);
  }

  beforeAll(async () => {
    engine = await setupDB();
    privateDir = mkdtempSync('/private/tmp/gbrain-d1-owner-rls-');
    writeFileSync(`${privateDir}/_brain-filing-rules.md`, '# filing rules\n');
    writeFileSync(`${privateDir}/_excluded-people.md`, deny);
    await engine.executeRaw("UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '\"world\"'::jsonb) WHERE id='default'");
    await engine.executeRaw(
      `INSERT INTO sources(id,name,local_path,config) VALUES('lg-private','LG private',$1,'{}'::jsonb)
       ON CONFLICT(id) DO UPDATE SET local_path=EXCLUDED.local_path, config=EXCLUDED.config`, [privateDir]);
    ids.owner = await seed(ownerSlug, { type: 'person', title: ownerTitle, compiled_truth: 'private owner', timeline: '', frontmatter: {} });
    ids.publicOwner = await seed('notes/d1-rlso-public-owner', PUBLIC);
    ids.eventFrom = await seed('events/d1-rlso-from', PUBLIC);
    ids.eventTo = await seed('events/d1-rlso-to', PUBLIC);
    ids.twin = await seed('notes/d1-rlso-twin', PUBLIC);
    ids.survivor = await seed('notes/d1-rlso-survivor', PUBLIC);

    const [state] = await engine.executeRaw<{ rowsecurity: boolean }>(
      `SELECT rowsecurity FROM pg_tables WHERE schemaname=current_schema() AND tablename='pages'`);
    hadRowSecurity = state.rowsecurity;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    await engine.executeRaw(
      `CREATE POLICY ${policy} ON pages FOR SELECT TO ${role}
       USING (current_setting('app.scopes', true)='*' OR source_id=ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
    await engine.executeRaw('ALTER TABLE pages ENABLE ROW LEVEL SECURITY');
    openTables = (await engine.executeRaw<{ t: string }>(
      `SELECT tablename AS t FROM pg_tables WHERE schemaname=current_schema() AND rowsecurity AND tablename<>'pages'`)).map(row => row.t);
    for (const table of openTables) await engine.executeRaw(`CREATE POLICY ${role}_open ON ${table} FOR ALL TO ${role} USING(true) WITH CHECK(true)`);
    savedScopeBinding = process.env.GBRAIN_RLS_SCOPE_BINDING;
    process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
  }, 120_000);

  afterAll(async () => {
    if (!engine) return;
    if (savedScopeBinding === undefined) delete process.env.GBRAIN_RLS_SCOPE_BINDING;
    else process.env.GBRAIN_RLS_SCOPE_BINDING = savedScopeBinding;
    await engine.executeRaw(`DROP POLICY IF EXISTS ${policy} ON pages`);
    for (const table of openTables) await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_open ON ${table}`);
    if (!hadRowSecurity) await engine.executeRaw('ALTER TABLE pages DISABLE ROW LEVEL SECURITY');
    await engine.executeRaw(`DROP OWNED BY ${role}`);
    await engine.executeRaw(`DROP ROLE ${role}`);
    rmSync(privateDir, { recursive: true, force: true });
    await teardownDB();
  });

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM timeline_entries');
  });

  async function addRow(pageId: number, summary: string, eventPageId: number | null = null): Promise<number> {
    const [row] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO timeline_entries(page_id,event_page_id,date,source,summary,detail)
       VALUES($1,$2,'2026-12-04','d1-rlso',$3,'detail') RETURNING id`, [pageId, eventPageId, summary]);
    return Number(row!.id);
  }

  const rowOf = async (id: number) => (await engine.executeRaw<{ page_id: number; event_page_id: number | null; detail: string }>(
    'SELECT page_id, event_page_id, detail FROM timeline_entries WHERE id=$1', [id]))[0];

  test('the role cannot see the default owner under app.scopes empty', async () => {
    const visible = await asRole(engine, tx => tx.executeRaw<{ id: number }>('SELECT id FROM pages WHERE id=$1', [ids.owner]));
    expect(visible).toEqual([]);
  });

  test('owner seam: updateTimelineDetails refuses a hidden private owner and leaves the row', async () => {
    const row = await addRow(ids.owner!, 'owner detail');
    const error = await refusalOf(() => asRole(engine, tx => tx.updateTimelineDetails(ids.owner!, [{ id: row, detail: 'detail', next: 'changed' }])));
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    expect(String((error as Error).message)).toContain('(excluded_people_policy)');
    expect((await rowOf(row))?.detail).toBe('detail');
  });

  test('owner seam: movePageIdReferences refuses a hidden private from-page owner', async () => {
    const row = await addRow(ids.owner!, 'owner move');
    const error = await refusalOf(() => asRole(engine, tx => movePageIdReferences(tx, ids.owner!, ids.publicOwner!)));
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    expect((await rowOf(row))?.page_id).toBe(ids.owner!);
  });

  test('event-owner seam: movePageIdReferences refuses when a hidden private page owns rows of the moved event', async () => {
    const row = await addRow(ids.owner!, 'event owner move', ids.eventFrom!);
    const error = await refusalOf(() => asRole(engine, tx => movePageIdReferences(tx, ids.eventFrom!, ids.eventTo!)));
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    expect(String((error as Error).message)).toContain(`'page id ${ids.owner}'`);
    expect(String((error as Error).message)).not.toContain(ownerSlug);
    expect((await rowOf(row))?.event_page_id).toBe(ids.eventFrom!);
  });

  test('event-owner seam: mergeTwinInto refuses when a hidden private page owns rows of the public twin', async () => {
    const row = await addRow(ids.owner!, 'event owner merge', ids.twin!);
    const error = await refusalOf(() => asRole(engine, tx => mergeTwinInto(tx, {
      sourceId: 'default', incarnation: 'd1-rlso',
      survivor: { page_id: ids.survivor!, slug: 'notes/d1-rlso-survivor' },
      twin: { page_id: ids.twin!, slug: 'notes/d1-rlso-twin' },
    })));
    expect(isPrivatePageWriteRefusal(error)).toBe(true);
    expect(String((error as Error).message)).toContain(`'page id ${ids.owner}'`);
    expect(String((error as Error).message)).not.toContain(ownerSlug);
    expect((await rowOf(row))?.event_page_id).toBe(ids.twin!);
  });

  test('positive control: a hidden public owner still gets its detail refreshed', async () => {
    const row = await addRow(ids.publicOwner!, 'public detail');
    await asRole(engine, tx => tx.updateTimelineDetails(ids.publicOwner!, [{ id: row, detail: 'detail', next: 'changed' }]));
    expect((await rowOf(row))?.detail).toBe('changed');
  });
});
