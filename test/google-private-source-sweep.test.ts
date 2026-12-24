/** D1: Google connector items must read private-source routing per item. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PeopleClient } from '../src/core/google/google-clients.ts';
import { sweepContacts } from '../src/core/google/people-calendar-sweep.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let root: string;
let privateA: string;
let privateB: string;

const policy = `# people\n\n## Family deny-list\n\n| slug | name |\n| --- | --- |\n| \`contacts/person-one\` | Person One |\n| \`contacts/person-two\` | Person Two |\n| \`contacts/person-three\` | Person Three |\n`;
const filing = '# filing rules\n';
const contacts = ['Person One', 'Person Two', 'Person Three'].map((displayName, index) => ({
  resourceName: `people/person-${index + 1}`,
  names: [{ displayName }],
  phoneNumbers: [{ canonicalForm: `+1555000000${index + 1}` }],
}));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  root = mkdtempSync(join(tmpdir(), 'gbrain-google-private-sweep-'));
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteState(engine);
  privateA = mkdtempSync(join(root, 'private-a-'));
  privateB = mkdtempSync(join(root, 'private-b-'));
  for (const dir of [privateA, privateB]) {
    writeFileSync(join(dir, '_excluded-people.md'), policy);
    writeFileSync(join(dir, '_brain-filing-rules.md'), filing);
  }
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw(`UPDATE sources SET config=jsonb_build_object('federated', true, 'facts_visibility', 'world') WHERE id='default'`);
  for (const [id, dir] of [['private-a', privateA], ['private-b', privateB]] as const) {
    await engine.executeRaw(
      'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
      [id, dir, JSON.stringify({ private_routing: { excluded_people_markdown: policy, filing_rules_markdown: filing } })],
    );
  }
  await engine.setConfig('privacy.private_source_id', 'private-a');
});

test('Google sweep rereads privacy.private_source_id for every later item', async () => {
  const people = new PeopleClient({ getAccessToken: async () => 'token', forceRefresh: async () => 'token' }, async () =>
    new Response(JSON.stringify({ connections: contacts, nextSyncToken: 'next' }), { headers: { 'content-type': 'application/json' } }));
  const state = {
    gmail_history_id: null,
    gmail_backfill_floor_ms: null,
    gmail_backfill_done: false,
    gmail_newest_ms: null,
    calendar_sync_token: null,
    contacts_sync_token: null,
    contacts_person_fields: null,
    contacts_relist: null,
    last_full_at: null,
  } as never;
  const summary = { status: 'synced', added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], threadsSeen: 0,
    attachmentInspection: {}, extractEligibility: {}, loopsWithheld: {}, failedFiles: 0 } as never;
  const deps = {
    engine,
    sourceId: 'default',
    cfg: { account: 'owner@example.invalid', dir: root, contactsDir: 'contacts' },
    opts: { full: true },
    entry: { meta: {} },
    myAddresses: new Set<string>(),
    log() {},
    tick: async (note: string) => {
      if (note === 'contact people/person-1') await engine.setConfig('privacy.private_source_id', 'private-b');
    },
    exclusion: {},
    extractCandidates: [],
    managed: null,
    processedThreads: new Set<string>(),
  } as never;
  await sweepContacts(deps, people, state, undefined as never, summary, new Set());

  const rows = await engine.executeRaw<{ source_id: string; slug: string }>(
    "SELECT source_id, slug FROM pages WHERE slug LIKE 'contacts/%' AND deleted_at IS NULL ORDER BY slug",
  );
  expect(rows).toEqual([
    { source_id: 'private-a', slug: 'contacts/person-one' },
    { source_id: 'private-b', slug: 'contacts/person-three' },
    { source_id: 'private-b', slug: 'contacts/person-two' },
  ]);
  expect(await engine.executeRaw("SELECT source_id, slug FROM pages WHERE source_id='default' AND slug LIKE 'contacts/%'"))
    .toEqual([]);
});
