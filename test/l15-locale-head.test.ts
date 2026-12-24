import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { recordDerivationPurge } from '../src/core/page-body/segment-derive.ts';
import { requireLedgerPoliciesSql } from '../src/core/derived-state-maintainers.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const databaseUrl = process.env.DATABASE_URL;
const LOCALE_CASE_FROM = '\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u0398\u0399\u039a\u039b\u039c\u039d\u039e\u039f\u03a0\u03a1\u03a3\u03a4\u03a5\u03a6\u03a7\u03a8\u03a9\u0130';

const baseFoldSql = (expr: string) => `replace(translate(${expr}, 'ς', 'σ'), 'i\u0307', 'i')`;
const baseHasWordsSql = (text: string, patterns: string) => `${baseFoldSql(`lower(${text})`)} LIKE ANY (${patterns}::text[])`;
const baseDerivationClaimCandidateSql = (d: string, patterns: string) =>
  baseHasWordsSql(`COALESCE(${d}.output::text, '') || ' ' || COALESCE(${d}.receipt::text, '')`, patterns);
const baseDerivationHoldsClaimSql = (d: string, needles: string, patterns: string) =>
  `CASE WHEN ${baseDerivationClaimCandidateSql(d, patterns)} THEN EXISTS (SELECT 1 FROM (VALUES (${d}.output), (${d}.receipt)) doc(j),
    LATERAL (SELECT jsonb_path_query(doc.j, 'strict $.** ? (@.type() == "string")') #>> '{}' AS t
      UNION ALL SELECT jsonb_path_query(doc.j, 'strict $.** ? (@.type() == "object").keyvalue().key') #>> '{}') s
    WHERE CASE WHEN ${baseHasWordsSql('s.t', patterns)} THEN EXISTS (SELECT 1 FROM unnest(${needles}::text[]) k(n)
      WHERE strpos(' ' || ${baseFoldSql('gbrain_fact_normalize(s.t)')} || ' ', k.n) > 0) ELSE false END) ELSE false END`;
const baseDerivationSweepScopeSql = (d: string, p: string, pageIds: string) =>
  `(${d}.page_id = ANY(${pageIds}::int[]) OR ${p}.deleted_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM page_body_manifest m
    WHERE m.page_id = ${d}.page_id AND m.occurrence_id = ${d}.occurrence_id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.sha256 = ${d}.segment_sha256))`;

// Fixture copied from BASE src/core/page-body/schema.ts. The branch must replay a
// different body when initSchema runs against this deliberately old function.
const BASE_REFUSE_PURGING_DERIVATION_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION gbrain_refuse_purging_derivation() RETURNS trigger SET search_path = pg_catalog, public, pg_temp AS $func$
BEGIN
  ${requireLedgerPoliciesSql('page_segment_derivation_purges', ['SELECT'])}
  ${requireLedgerPoliciesSql('pages', ['SELECT'])}
  IF EXISTS (SELECT 1 FROM page_segment_derivation_purges x JOIN pages p ON p.source_id = x.source_id
    WHERE p.id = NEW.page_id AND ${baseDerivationSweepScopeSql('NEW', 'p', 'x.page_ids')}
      AND ${baseDerivationHoldsClaimSql('NEW', 'x.needles', 'x.patterns')}) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$func$ LANGUAGE plpgsql`;

let admin: ReturnType<typeof postgres> | undefined;
let scratchDatabase: string | undefined;
let engine: PostgresEngine | undefined;

beforeAll(async () => {
  if (!databaseUrl) return;
  assertSafeE2eDatabaseUrl(databaseUrl);
  scratchDatabase = `gbrain_l15_locale_${randomUUID().replaceAll('-', '')}_test`;
  admin = postgres(databaseUrl, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE "${scratchDatabase}" TEMPLATE template0 LC_CTYPE 'C' LC_COLLATE 'C' ENCODING 'UTF8'`);
}, 120_000);

afterAll(async () => {
  await engine?.disconnect().catch(() => {});
  if (admin && scratchDatabase) {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${scratchDatabase}" WITH (FORCE)`);
  }
  await admin?.end();
}, 120_000);

test.skipIf(!databaseUrl)('replays the locale-independent purge guard from an old function body', async () => {
  const url = new URL(databaseUrl!);
  url.pathname = `/${scratchDatabase}`;
  engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 1 });

  await engine.initSchema();
  await engine.executeRaw(BASE_REFUSE_PURGING_DERIVATION_FUNCTION_SQL);
  await engine.initSchema();

  const [functionRow] = await engine.executeRaw<{ body: string }>(
    `SELECT prosrc AS body FROM pg_proc WHERE proname = 'gbrain_refuse_purging_derivation'`,
  );
  expect(functionRow?.body).toContain(LOCALE_CASE_FROM);

  const [page] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id, slug, type, title, compiled_truth, content_hash)
    VALUES ('default', 'notes/l15-locale-head', 'note', 'L15 locale head', 'body', repeat('a', 64)) RETURNING id`);
  const greek = 'Ο ΚΩΔΙΚΟΣ ΤΗΣ ΑΠΟΘΗΚΗΣ ΕΙΝΑΙ 3308';
  const greekPlanted = 'ο κωδικος της αποθηκης ειναι 3308';
  const turkish = 'İZMİR DEPOSU KODU 5521';
  const turkishPlanted = turkish.toLowerCase();
  await recordDerivationPurge(engine, randomUUID(), 'default', [Number(page!.id)], [greek, turkish]);
  for (const [occurrence, planted] of [[1, greekPlanted], [2, turkishPlanted]] as const) {
    await engine.executeRaw(`INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output)
      VALUES ($1, 'links', $2, 1, sha256('a'::bytea), sha256('b'::bytea), 'done', jsonb_build_object('text', $3::text))`,
    [Number(page!.id), occurrence, planted]);
  }
  const [rows] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM page_segment_derivations WHERE page_id = $1`, [Number(page!.id)],
  );
  expect(Number(rows!.n)).toBe(0);
}, 120_000);
