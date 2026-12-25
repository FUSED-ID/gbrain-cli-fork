/** r2 (LGV 25 Dec): with Google Contacts identity links on, a contact that shares an email with a private person tells a remote reader nothing about that person. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { listEntityIdentities } from '../src/core/entity-identity.ts';
import { linkGoogleContacts } from '../src/core/google/contact-identity.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';

let home: string, engine: BrainEngine;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-contact-private-'));
  engine = await connectTemplateBrain(join(home, 'database'));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  writeFileSync(join(home, '_excluded-people.md'), '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `people/zed-*` | Zed Probe |\n');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('lg-private','p',$1,'{}'::jsonb)", [home]);
  await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('gc','gc','{"kind":"google"}'::jsonb)`);
  const put = (slug: string, title: string, fm: object, sourceId: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} notes.`, timeline: '', frontmatter: fm } as never, { sourceId } as never);
  await put('people/zed-probe', 'Zed Probe', { email: 'z@example.invalid' }, 'lg-private');
  await put('people/ann-open', 'Ann Open', { email: 'ann@example.invalid' }, 'default');
  await put('people/c-one', 'Z P', { google_contact_id: 'people/c-one', emails: ['z@example.invalid'] }, 'gc');
  await put('people/c-two', 'Ann Open', { google_contact_id: 'people/c-two', emails: ['ann@example.invalid'] }, 'gc');
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

const auth = { token: 't', clientId: 'made-up', scopes: ['read'], sourceId: 'gc', allowedSources: ['gc', 'default'], hasSourceGrant: true };
const call = async (op: string, p: object) => JSON.stringify(await dispatchToolCall(engine, op, p as never, { remote: true, transport: 'http', sourceId: 'gc', auth } as never));

test('links on: remote reads show the public link and nothing of the private one', async () => {
  const counts = await linkGoogleContacts(engine, 'gc', { apply: true } as never).catch(e => ({ error: String(e) }));
  console.log('counts', JSON.stringify(counts));
  const members = await listEntityIdentities(engine, {});
  console.log('members', JSON.stringify(members.map(m => [m.entity_id, m.source_id, m.slug])));
  expect(members.some(m => m.slug === 'people/ann-open')).toBe(true);
  const leaks: string[] = [];
  for (const [op, p] of [['entity_identity_list', {}], ['entity_identity_list', { slug: 'people/c-one' }], ['entity_identity_list', { slug: 'people/zed-probe' }],
    ['whois', { query: 'z@example.invalid' }], ['whois', { query: 'Z P' }], ['entity', { name: 'Z P' }], ['entity', { name: 'people/c-one' }], ['get_page', { slug: 'people/c-one' }],
    ['known_names', {}], ['search', { query: 'z@example.invalid' }], ['resolve_slugs', { partial: 'c-one' }], ['get_backlinks', { slug: 'people/c-one' }]] as Array<[string, object]>) {
    const out = await call(op, p);
    const asked = JSON.stringify(p).includes('zed-probe');
    const text = asked ? out.replaceAll('people/zed-probe', '') : out;
    const hit = /zed|lg-private/i.exec(text);
    console.log(op, JSON.stringify(p), 'error', /"isError":true/.test(out), 'leak', hit ? text.slice(Math.max(0, hit.index - 90), hit.index + 60) : '-');
    if (hit) leaks.push(op + JSON.stringify(p));
  }
  // A group whose other member is hidden must not show either: its mere presence says a hidden match exists.
  expect(await call('entity_identity_list', { slug: 'people/c-one' })).not.toContain('person-');
  expect(await call('entity_identity_list', { slug: 'people/c-two' })).toContain('person-');
  expect(leaks).toEqual([]);
}, 120_000);
