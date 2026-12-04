/** D1 batch and per-row refusal parity under a real scoped Postgres RLS role. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { isPrivatePageWriteRefusal } from '../../src/core/private-source-routing.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const role = `gbrain_d1_rls_${randomUUID().replaceAll('-', '')}`;
const policy = `${role}_pages`;
const slug = 'notes/d1-rls-existing-private';
const title = 'D1 RLS Existing Private';
const titleMatchSlug = 'notes/d1-rls-title-match';
const excludedName = 'D1 RLS Excluded';
const deny = `## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| \`people/d1-rls-excluded-*\` | ${excludedName} |\n`;

async function asRole<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>, scopes = 'default'): Promise<T> {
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

describe.skipIf(!hasDatabase())('D1 timeline batch guard under Postgres RLS', () => {
  let engine: PostgresEngine;
  let privateDir: string;
  let openTables: string[] = [];
  let hadRowSecurity = false;
  let savedScopeBinding: string | undefined;

  beforeAll(async () => {
    engine = await setupDB();
    privateDir = mkdtempSync('/private/tmp/gbrain-d1-rls-');
    writeFileSync(`${privateDir}/_brain-filing-rules.md`, '# filing rules\n');
    writeFileSync(`${privateDir}/_excluded-people.md`, deny);
    await engine.executeRaw("UPDATE sources SET config = jsonb_set(jsonb_set(COALESCE(config, '{}'::jsonb), '{federated}', 'true'::jsonb), '{facts_visibility}', '\"world\"'::jsonb) WHERE id='default'");
    await engine.executeRaw(
      `INSERT INTO sources(id,name,local_path,config) VALUES('lg-private','LG private',$1,'{}'::jsonb)
       ON CONFLICT(id) DO UPDATE SET local_path=EXCLUDED.local_path, config=EXCLUDED.config`, [privateDir]);
    await engine.putPage(slug, { type: 'note', title, compiled_truth: 'default copy', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });
    await engine.putPage(slug, { type: 'note', title, compiled_truth: 'private copy', timeline: '', frontmatter: {} }, { sourceId: 'lg-private' });
    await engine.putPage(titleMatchSlug, { type: 'note', title: excludedName, compiled_truth: 'default copy', timeline: '', frontmatter: {} }, { sourceId: 'default', migrationWrite: true });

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

  test('batch and per-row guards both refuse an existing private page', async () => {
    const rawVisible = await asRole(engine, tx =>
      tx.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'lg-private' AND slug = $1", [slug]), 'default');
    expect(rawVisible).toEqual([]);

    const entry = { slug, source_id: 'default', date: '2026-12-04', source: 'd1-rls', summary: 'guarded', detail: '' };
    const single = await refusalOf(() => asRole(engine, tx => tx.addTimelineEntry(slug, entry, { sourceId: 'default' }), 'default'));
    expect(isPrivatePageWriteRefusal(single)).toBe(true);
    expect(String((single as Error).message)).toContain('(existing_private_page)');
    const batch = await refusalOf(() => asRole(engine, tx => tx.addTimelineEntriesBatch([entry]), 'default'));
    expect(isPrivatePageWriteRefusal(batch)).toBe(true);
    expect(String((batch as Error).message)).toBe(String((single as Error).message));
    expect(await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries')).toEqual([{ n: 0 }]);
  });

  test('batch and per-row guards both read default metadata when ambient app.scopes hides default', async () => {
    const rawVisible = await asRole(engine, tx =>
      tx.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'default' AND slug = $1", [titleMatchSlug]), '');
    expect(rawVisible).toEqual([]);

    const entry = { slug: titleMatchSlug, source_id: 'default', date: '2026-12-04', source: 'd1-rls', summary: 'guarded-title', detail: '' };
    const single = await refusalOf(() => asRole(engine, tx => tx.addTimelineEntry(titleMatchSlug, entry, { sourceId: 'default' }), ''));
    expect(isPrivatePageWriteRefusal(single)).toBe(true);
    expect(String((single as Error).message)).toContain('(excluded_people_policy)');
    const batch = await refusalOf(() => asRole(engine, tx => tx.addTimelineEntriesBatch([entry]), ''));
    expect(isPrivatePageWriteRefusal(batch)).toBe(true);
    expect(String((batch as Error).message)).toBe(String((single as Error).message));
    expect(await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries')).toEqual([{ n: 0 }]);
  });
});
