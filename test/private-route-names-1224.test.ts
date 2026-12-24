/**
 * The names private routing reads from a page (private-route-names.ts): every title, full_name, name and aliases string of
 * the parsed frontmatter, in any YAML form, and the title the page is stored with, wherever it came from. Nothing else is
 * read from the text. A stub engine and policy files only; no database.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { resolvePrivateWriteSource } from '../src/core/private-source-routing.ts';
import { normalizePageWriteSlug, parseSlugNamespaceRewrites } from '../src/core/slug-namespace.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-route-names-'));
writeFileSync(join(dir, '_brain-filing-rules.md'), '# filing rules\n');
writeFileSync(join(dir, '_excluded-people.md'), '## Family deny-list\n| Slug pattern | Name |\n|---|---|\n| `unrelated-family-entry` | Unrelated Family Entry |\n');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const engine = {
  getConfigValues: async () => [],
  executeRaw: async () => [{ id: 'default', local_path: null, config: {} }, { id: 'lg-private', local_path: dir, config: {} }],
  getConfig: async () => null,
  getPage: async (slug: string, opts?: { sourceId?: string }) => opts?.sourceId === 'lg-private' && slug === 'known-private-name' ? { slug } : null,
} as unknown as BrainEngine;
const route = (content: string) => resolvePrivateWriteSource(engine, { requestedSourceId: 'default', slug: 'notes/neutral', content });
const page = (frontmatter: string, body = 'Text.\n') => `---\ntype: note\n${frontmatter}\n---\n\n${body}`;
const NAME = 'Unrelated Family Entry';

const DENIED: Record<string, string> = {
  'full_name beside a neutral title': page(`title: Weekly notes\nfull_name: ${NAME}`),
  'name beside a neutral title': page(`title: Weekly notes\nname: ${NAME}`),
  'name alone': page(`name: ${NAME}`),
  'a scalar alias': page(`title: Weekly notes\naliases: ${NAME}`),
  'a list title': page(`title:\n  - Someone Else\n  - ${NAME}`),
  'a nested list of aliases': page(`title: Weekly notes\naliases: [Someone Else, [Another, ${NAME}]]`),
  'a list repeated by a YAML alias': page(`title: Weekly notes\nother: &names [Someone Else, ${NAME}]\naliases: *names`),
  'a longer explicit title': page(`title: ${NAME}, the younger`),
  'a flow list of aliases': page(`title: Weekly notes\naliases: [Someone Else, "${NAME}"]`),
  'a block list of aliases': page(`title: Weekly notes\naliases:\n  - Someone Else\n  - '${NAME}'`),
  'a block list of full names': page(`title: Weekly notes\nfull_name:\n  - Someone Else\n  - ${NAME}`),
  'a folded title': page('title: >-\n  Unrelated\n  Family Entry'),
  'a literal full_name': page(`title: Weekly notes\nfull_name: |\n  ${NAME}`),
  'an escaped quoted full_name': page('title: Weekly notes\nfull_name: "Unrelated\\u0020Family\\u0020Entry"'),
  'a quoted title with a comment': page(`title: "${NAME}" # as written`),
  'CRLF line endings': page(`title: Weekly notes\naliases:\n  - ${NAME}`).replaceAll('\n', '\r\n'),
  'blank lines before the frontmatter': `\n\n${page(`title: Weekly notes\naliases:\n  - ${NAME}`)}`,
  'a derived title in another case': `# ${NAME.toUpperCase()}\n\nText.\n`,
  'a sentence as the derived title': `# ${NAME} sent me the report\n`,
  'the title a capture took from its first line': page(`title: ${NAME} sent me the report\ncaptured_via: capture-cli`, `# ${NAME} sent me the report\n`),
  'a closed heading after a fenced block': `\`\`\`sh\n# a comment\n\`\`\`\n\n# ${NAME} ##\n`,
};

describe('a denied name routes the page', () => {
  for (const [form, content] of Object.entries(DENIED)) {
    test(form, async () => expect(await route(content)).toMatchObject({ sourceId: 'lg-private', reason: 'excluded_people_policy' }));
  }

  test('a later name of an existing private page routes it too', async () => {
    expect(await route(page('title: Weekly notes\naliases: [Known Private Name]'))).toMatchObject({ sourceId: 'lg-private', reason: 'existing_private_page' });
    expect(await route('# Known Private Name\n')).toMatchObject({ sourceId: 'lg-private', reason: 'existing_private_page' });
  });
});

describe('text that names nobody stays where it was', () => {
  const ORDINARY: Record<string, string> = {
    'neutral names': page('title: Weekly notes\nfull_name: Someone Else\naliases: [One, Two]', '# Weekly notes\n\n# Actions\n'),
    'a heading under a frontmatter title': page('title: Weekly notes', `# ${NAME}\n`),
    'a second heading': `# Weekly notes\n\nText.\n\n# ${NAME}\n\nMore.\n`,
    'a second heading that names a private page': page('title: Weekly notes', '# Known Private Name\n'),
    'a title line in the body': page('title: Weekly notes', `Text.\ntitle: ${NAME}\nfull_name: ${NAME}\n`),
    'a comment in the only code block': `\`\`\`sh\n# ${NAME}\n\`\`\`\n`,
    'a level 2 heading': page('title: Weekly notes', `## ${NAME}\n`),
    'a comment in a later code block': `# Weekly notes\n\n\`\`\`sh\n# ${NAME}\n\`\`\`\n`,
    'a comment in the only code block, under a title': page('title: Weekly notes', `\`\`\`sh\n# ${NAME}\n\`\`\`\n`),
    'a mention in the text': page('title: Weekly notes', `Dinner with ${NAME}.\n`),
    'another frontmatter key': page(`title: Weekly notes\nmet_with: ${NAME}`),
  };
  for (const [form, content] of Object.entries(ORDINARY)) {
    test(form, async () => expect(await route(content)).toMatchObject({ sourceId: 'default', routed: false }));
  }
});

describe('the slug counts in its configured namespace', () => {
  const at = (slug: string) => withEnv({ GBRAIN_SLUG_NAMESPACE_REWRITES: 'friend:known-private-name' }, () => resolvePrivateWriteSource(engine, { requestedSourceId: 'default', slug, entityName: 'Weekly notes' }));

  test('whatever the caller sent', async () => {
    expect(await at('Friend')).toMatchObject({ sourceId: 'lg-private', reason: 'existing_private_page' });
    expect(await at('friends')).toMatchObject({ sourceId: 'default', routed: false });
  });

  test('and rewriting it again changes nothing', async () => {
    const rules = parseSlugNamespaceRewrites('person:people,people:humans');
    const once = normalizePageWriteSlug('Person/x', rules);
    expect([once, normalizePageWriteSlug(once, rules)]).toEqual(['people/x', 'people/x']);
  });
});
