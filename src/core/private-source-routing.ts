/**
 * Private-source routing policy for the world-federated write boundary.
 *
 * Upstream already owns source identity, grants, visibility reads, and the
 * page SQL writer. This module only resolves the fork's two policy documents
 * and gives those upstream seams one fail-closed decision.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from './engine.ts';
import type { PageSnapshot } from './page-state/types.ts';
import type { Page } from './types.ts';
import { gbrainPath } from './config.ts';
import { parseSourceConfig } from './sources-load.ts';
import { parseMarkdown } from './markdown.ts';
import { frontmatterNames, pageNames, type PageNames } from './private-route-names.ts';
import { isPersonSlug, normalizePageWriteSlug, resolveSlugNamespaceRewrites, type SlugNamespaceRewrite } from './slug-namespace.ts';
import { digest, sha256 } from './persistence/digest.ts';
import { normalizeSlug } from './utils.ts';

const DEFAULT_SOURCE_ID = 'default';
const PRIVATE_SOURCE_ID = 'lg-private';
const POLICY_KEY = 'private_routing';
const EXCLUDED_FILE = '_excluded-people.md';
const FILING_FILE = '_brain-filing-rules.md';
const ALLOWLIST_ENV = 'GBRAIN_PRIVACY_ALLOWLIST_PATH';

export interface PrivateWriteRouteInput extends PageNames {
  requestedSourceId?: string;
  slug: string;
  /** A whole page text, for a caller that has not parsed it. */
  content?: string;
}

export interface PrivateSourceRow { id: string; config: unknown; local_path: string | null }
export interface PrivateSourceSnapshot { sources: PrivateSourceRow[]; stamp: string }

export interface PrivateWriteRoute {
  sourceId: string;
  routed: boolean;
  reason?: 'existing_private_page' | 'excluded_people_policy' | 'unresolved_identity_policy';
  privateSourceId?: string;
}

interface PolicyEntry { slugPattern: string; name: string }
interface PolicyDocuments { excludedPeople: string; filingRules: string }
const mismatchWarnings = new Set<string>();

function normalize(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/["']/g, '').replace(/[^a-z0-9/*]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The keys of a write. Its slug counts as sent and in its configured namespace, so a caller that does not rewrite it is judged as one that does. */
function candidates(input: PrivateWriteRouteInput, rewrites: readonly SlugNamespaceRewrite[] = []): Set<string> {
  const out = new Set<string>();
  const add = (value?: string) => { if (value) { const n = normalize(value); if (n) out.add(n); } };
  const addPath = (value: string) => {
    let rest = value;
    while (rest) {
      add(rest);
      if (rest.startsWith('wiki/')) add(rest.slice(5));
      else add(`wiki/${rest}`);
      const slash = rest.indexOf('/');
      if (slash < 0) break;
      rest = rest.slice(slash + 1);
    }
  };
  for (const slug of new Set([input.slug, normalizePageWriteSlug(input.slug, rewrites)])) {
    addPath(slug);
    addPath(slug.replace(/\/_author$/, ''));
  }
  add(input.entityType);
  for (const name of [input.entityName, ...input.titleValues ?? [], ...frontmatterNames(input.frontmatter)]) add(name);
  return out;
}

/** The input with the names of its `content`, when it has one. */
function withContentNames(input: PrivateWriteRouteInput): PrivateWriteRouteInput {
  return input.content === undefined ? input : { ...input, ...pageNames(parseMarkdown(input.content, input.slug)), content: undefined };
}

function parseSection(markdown: string, heading: string): PolicyEntry[] {
  const start = markdown.search(new RegExp(`^##\\s+${heading}\\b`, 'im'));
  if (start < 0) return [];
  const rest = markdown.slice(start);
  const next = rest.slice(1).search(/^##\s+/m);
  const section = next < 0 ? rest : rest.slice(0, next + 1);
  const rows: PolicyEntry[] = [];
  for (const line of section.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|/);
    if (match?.[1] && match[2] && !/^slug$/i.test(match[1].trim())) {
      rows.push({ slugPattern: match[1].trim(), name: match[2].replace(/\([^)]*\)/g, '').trim() });
    }
  }
  return rows;
}

export function parseExcludedPeople(markdown: string): PolicyEntry[] {
  return parseSection(markdown, 'Family deny-list');
}

export function parseUnresolvedIdentity(markdown: string): PolicyEntry[] {
  return parseSection(markdown, 'Do not enrich, identity unresolved');
}

export function hasUnresolvedIdentityPolicySection(markdown: string): boolean {
  return /^##\s+Do not enrich, identity unresolved\b/im.test(markdown);
}

function matchesPattern(pattern: string, keys: Set<string>): boolean {
  const normalized = normalize(pattern);
  if (!normalized) return false;
  if (!normalized.includes('*')) return [...keys].some(key => key.startsWith(normalized));
  const escaped = normalized.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  const re = new RegExp(`^${escaped}$`);
  return [...keys].some(key => re.test(key));
}

function matchesEntries(entries: PolicyEntry[], keys: Set<string>): boolean {
  return entries.some(entry => matchesPattern(entry.slugPattern, keys) || keys.has(normalize(entry.name)));
}

function collisionAllowlistPath(): string {
  return process.env[ALLOWLIST_ENV]?.trim()
    || gbrainPath('privacy-allowlist.tsv');
}

function readCollisionAllowlistSlugs(): Set<string> {
  const out = new Set<string>();
  try {
    const allowlistPath = collisionAllowlistPath();
    if (!existsSync(allowlistPath)) return out;
    for (const line of readFileSync(allowlistPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('collision|')) {
        const slug = trimmed.slice('collision|'.length).trim();
        if (slug !== '') out.add(slug);
      }
    }
  } catch { /* ignore */ }
  return out;
}

export function isAllowlistedCollision(requestedSourceId: string, slug: string): boolean {
  if (requestedSourceId !== DEFAULT_SOURCE_ID || slug === '') return false;
  return readCollisionAllowlistSlugs().has(slug);
}

/**
 * Return whether a live page with this exact slug exists in one source.
 * The default getPage contract excludes soft-deleted rows, so a tombstone
 * does not count as existing and cannot re-admit a purged leak.
 */
export async function hasLivePageInSource(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
): Promise<boolean> {
  try {
    return (await engine.getPage(slug, { sourceId })) !== null;
  } catch {
    return false;
  }
}

function databasePolicyFromSource(source: { config: unknown }): PolicyDocuments | null {
  const config = parseSourceConfig(source.config);
  const value = config[POLICY_KEY];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    if (typeof row.excluded_people_markdown === 'string' && typeof row.filing_rules_markdown === 'string') {
      return { excludedPeople: row.excluded_people_markdown, filingRules: row.filing_rules_markdown };
    }
  }
  return null;
}

function diskPolicyFromSource(source: { local_path: string | null }): PolicyDocuments | null {
  if (!source.local_path) return null;
  const excluded = join(source.local_path, EXCLUDED_FILE);
  const filing = join(source.local_path, FILING_FILE);
  if (!existsSync(excluded) || !existsSync(filing)) return null;
  try { return { excludedPeople: readFileSync(excluded, 'utf8'), filingRules: readFileSync(filing, 'utf8') }; } catch { return null; }
}

function policyFromSource(
  source: { id?: string; config: unknown; local_path: string | null },
  opts: { onMismatch?: 'warn' | 'throw' } = {},
): PolicyDocuments | null {
  const database = databasePolicyFromSource(source);
  const disk = diskPolicyFromSource(source);
  if (database && source.local_path) {
    const mismatch = !disk
      || database.excludedPeople !== disk.excludedPeople
      || database.filingRules !== disk.filingRules;
    if (mismatch) {
      const message = `[private-routing] policy content mismatch for private source '${source.id ?? PRIVATE_SOURCE_ID}'; `
        + 'database-held and on-disk policy documents differ, so private routing is disabled.';
      if (opts.onMismatch === 'throw') {
        throw new Error(`${message} Database-held and on-disk policy documents mismatches detected. Refusing to arm until both copies are identical.`);
      }
      const key = `${source.id ?? PRIVATE_SOURCE_ID}:${source.local_path}`;
      if (!mismatchWarnings.has(key)) {
        mismatchWarnings.add(key);
        console.warn(message);
      }
      return null;
    }
    return database;
  }
  return database ?? disk;
}

async function configuredPrivateSource(engine: BrainEngine): Promise<string | null> {
  if (process.env.GBRAIN_PRIVATE_SOURCE_ID?.trim()) return process.env.GBRAIN_PRIVATE_SOURCE_ID.trim();
  try {
    const rows = await engine.getConfigValues(['privacy.private_source_id', 'routing.private_source_id']);
    for (const key of ['privacy.private_source_id', 'routing.private_source_id']) {
      const value = rows.find(row => row.key === key)?.value;
      if (value?.trim()) return value.trim();
    }
  } catch { /* legacy engine */ }
  return null;
}

async function listSources(engine: BrainEngine): Promise<PrivateSourceRow[]> {
  if (typeof engine.listAllSources === 'function') {
    const listed = await engine.listAllSources({ includeArchived: true });
    if (Array.isArray(listed)) return listed;
  }
  if (typeof engine.executeRaw !== 'function') {
    throw new Error('private-write routing refused: source list is unavailable');
  }
  const fallback = await engine.executeRaw<{ id: string; config: unknown; local_path: string | null }>(
    'SELECT id, config, local_path FROM sources ORDER BY (id = \'default\') DESC, id',
  );
  if (!Array.isArray(fallback)) throw new Error('private-write routing refused: source list could not be read');
  return fallback;
}

function orderSources(sources: PrivateSourceRow[], configured: string | null): PrivateSourceRow[] {
  return [
    ...(configured ? sources.filter(s => s.id === configured) : []),
    ...sources.filter(s => s.id === PRIVATE_SOURCE_ID),
    ...sources,
  ];
}

function sourceRoutingStampInput(source: PrivateSourceRow): Record<string, unknown> {
  const config = parseSourceConfig(source.config);
  const privateRouting = config[POLICY_KEY];
  const routing = privateRouting && typeof privateRouting === 'object' && !Array.isArray(privateRouting)
    ? privateRouting as Record<string, unknown> : null;
  const disk = diskPolicyFromSource(source);
  return {
    id: source.id,
    local_path: source.local_path,
    // databasePolicyFromSource reads exactly these two keys; unrelated source
    // config writes must not invalidate a private-routing screen.
    private_routing: {
      excluded_people_markdown: typeof routing?.excluded_people_markdown === 'string' ? routing.excluded_people_markdown : null,
      filing_rules_markdown: typeof routing?.filing_rules_markdown === 'string' ? routing.filing_rules_markdown : null,
    },
    // diskPolicyFromSource reads both files whenever local_path is present.
    disk_policy: disk ? {
      excluded_people_sha256: sha256(disk.excludedPeople),
      filing_rules_sha256: sha256(disk.filingRules),
    } : null,
  };
}

function sourceInventoryStamp(sources: PrivateSourceRow[], configured: string | null): string {
  return digest({ configured_private_source_id: configured,
    sources: [...sources].sort((a, b) => a.id === 'default' ? -1 : b.id === 'default' ? 1 : a.id.localeCompare(b.id))
      .map(sourceRoutingStampInput) });
}

export async function readPrivateSourceSnapshot(engine: BrainEngine): Promise<PrivateSourceSnapshot> {
  const sources = await listSources(engine);
  const configured = await configuredPrivateSource(engine);
  return { sources: orderSources(sources, configured), stamp: sourceInventoryStamp(sources, configured) };
}

async function orderedSources(engine: BrainEngine): Promise<PrivateSourceRow[]> {
  return (await readPrivateSourceSnapshot(engine)).sources;
}

async function findPrivateSource(engine: BrainEngine, snapshot?: PrivateSourceSnapshot): Promise<PrivateSourceRow | null> {
  const sources = snapshot?.sources ?? await orderedSources(engine);
  return sources.find(source => policyFromSource(source)) ?? null;
}

function isWorldFederated(source: { config: unknown }): boolean {
  const config = parseSourceConfig(source.config);
  return config.federated === true && config.facts_visibility === 'world';
}

function shouldAssertPrivateRoutingInSources(sources: PrivateSourceRow[], sourceId: string): boolean {
  if (sourceId !== DEFAULT_SOURCE_ID) return false;
  const source = sources.find(s => s.id === sourceId);
  return !!source && isWorldFederated(source);
}

export async function shouldAssertPrivateRouting(engine: BrainEngine, sourceId: string): Promise<boolean> {
  // The D1 seam protects the public/default publication boundary. Federated
  // secondary sources may have their own visibility floor without carrying
  // the brain's private policy documents, so they are not implicitly routed
  // through lg-private.
  if (sourceId !== DEFAULT_SOURCE_ID) return false;
  return shouldAssertPrivateRoutingInSources(await listSources(engine), sourceId);
}

interface ArmedPrivatePolicy {
  source: PrivateSourceRow;
  policy: PolicyDocuments;
  excluded: PolicyEntry[];
  unresolved: PolicyEntry[];
}

function resolveArmedPrivatePolicy(sources: PrivateSourceRow[]): ArmedPrivatePolicy {
  let source: PrivateSourceRow | null = null;
  let policy: PolicyDocuments | null = null;
  for (const candidate of sources) {
    const candidatePolicy = policyFromSource(candidate, { onMismatch: 'throw' });
    if (candidatePolicy) {
      source = candidate;
      policy = candidatePolicy;
      break;
    }
  }
  const excluded = policy ? parseExcludedPeople(policy.excludedPeople) : [];
  if (!source || !policy || excluded.length === 0) {
    if (source && policy && excluded.length === 0) {
      throw new Error(`private-write routing is NOT ARMED: ZERO deny-list entries in ${EXCLUDED_FILE}; Refusing to import until the Family deny-list is restored.`);
    }
    throw new Error(`private-write routing is NOT ARMED: ${PRIVATE_SOURCE_ID} must carry ${EXCLUDED_FILE} with a non-empty Family deny-list and ${FILING_FILE}. Refusing to import.`);
  }
  return {
    source,
    policy,
    excluded,
    unresolved: parseUnresolvedIdentity(policy.excludedPeople),
  };
}

export async function assertPrivateRoutingArmed(engine: BrainEngine): Promise<{ privateSourceId: string; localPath: string; excludedEntryCount: number }> {
  const { source, excluded } = resolveArmedPrivatePolicy(await orderedSources(engine));
  return {
    privateSourceId: source.id,
    localPath: source.local_path ?? `database:${source.id}`,
    excludedEntryCount: excluded.length,
  };
}

export async function resolvePrivateWriteSource(engine: BrainEngine, input: PrivateWriteRouteInput, opts: { sourceSnapshot?: PrivateSourceSnapshot } = {}): Promise<PrivateWriteRoute> {
  const requested = input.requestedSourceId || DEFAULT_SOURCE_ID;
  const source = await findPrivateSource(engine, opts.sourceSnapshot);
  if (!source || requested === source.id) return { sourceId: requested, routed: false, privateSourceId: source?.id };
  const policy = policyFromSource(source);
  if (!policy) return { sourceId: requested, routed: false, privateSourceId: source.id };
  const excluded = parseExcludedPeople(policy.excludedPeople);
  const unresolved = parseUnresolvedIdentity(policy.excludedPeople);
  const keys = candidates(withContentNames(input), await resolveSlugNamespaceRewrites(engine));
  if (matchesEntries(excluded, keys)) return { sourceId: source.id, routed: true, reason: 'excluded_people_policy', privateSourceId: source.id };
  if (matchesEntries(unresolved, keys)) return { sourceId: source.id, routed: true, reason: 'unresolved_identity_policy', privateSourceId: source.id };
  for (const key of keys) {
    if (await engine.getPage(key, { sourceId: source.id })) {
      if (isAllowlistedCollision(requested, input.slug)) {
        return { sourceId: requested, routed: true, reason: 'existing_private_page', privateSourceId: source.id };
      }
      return { sourceId: source.id, routed: true, reason: 'existing_private_page', privateSourceId: source.id };
    }
  }
  return { sourceId: requested, routed: false, privateSourceId: source.id };
}

/** A stored page by the slug as sent (one stored before slugs were normalized), then by the form writes store. */
async function readStoredPage(engine: BrainEngine, sourceId: string, slug: string): Promise<Page | null> {
  const stored = normalizeSlug(slug);
  const read = (key: string) => engine.getPage(key, { sourceId, includeDeleted: true });
  return await read(slug) ?? (stored !== slug ? await read(stored) : null);
}

/** Recheck a screen's source inventory inside the publication transaction. */
export async function assertPrivateSourceStamp(engine: BrainEngine, expected: string): Promise<void> {
  await engine.executeRaw('LOCK TABLE sources IN SHARE MODE');
  const sources = await listSources(engine);
  const configured = await configuredPrivateSource(engine);
  const actual = sourceInventoryStamp(sources, configured);
  if (actual !== expected) throw new Error('private source inventory changed since screen; refusing publication');
}

export async function isPersonishPageWrite(
  engine: BrainEngine,
  slug: string,
  page: { type?: string; title?: string; frontmatter?: unknown } = {},
): Promise<boolean> {
  if (page.type === 'person' || isPersonSlug(slug) || slug.endsWith('/_author')
    || /^(contacts|harvest)\//.test(slug)) return true;
  const source = await findPrivateSource(engine);
  const policy = source && policyFromSource(source);
  if (!policy) return false;
  const keys = candidates({ slug, entityType: page.type, entityName: page.title, frontmatter: page.frontmatter });
  return matchesEntries(parseExcludedPeople(policy.excludedPeople), keys)
    || matchesEntries(parseUnresolvedIdentity(policy.excludedPeople), keys);
}

export interface PrivatePageWriteTarget extends PrivateWriteRouteInput {
  requestedSourceId: string;
  /**
   * Text to name in a refusal instead of `slug`. Set when the page was found only by the unscoped guard read and an
   * ambient read cannot see it, so the caller does not learn the slug.
   */
  refusalLabel?: string;
}

function isPersonishTarget(target: PrivatePageWriteTarget, entityType: string | undefined): boolean {
  return entityType === 'person' || target.slug.endsWith('/_author')
    || /^(people|person|contacts|harvest)\//.test(target.slug);
}

function refusalName(target: PrivatePageWriteTarget): string {
  return target.refusalLabel ?? target.slug;
}

export const PRIVATE_PAGE_WRITE_REFUSAL_CODE = 'private_page_write_refusal';

/** A routed page write the caller must not land in the requested source. Matched by class or `code`, not by message text. */
export class PrivatePageWriteRefusalError extends Error {
  readonly code = PRIVATE_PAGE_WRITE_REFUSAL_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'PrivatePageWriteRefusalError';
  }
}

function privatePageWriteRefusalError(label: string, sourceId: string, reason: PrivateWriteRoute['reason']): PrivatePageWriteRefusalError {
  return new PrivatePageWriteRefusalError(`private-write routing is ARMED: routed page write for '${label}' must land in private source '${sourceId}' (${reason}).`);
}

/** True when the caller's own read can see `pageId`. Does not widen scope: the unscoped guard read is a different path. */
async function callerSeesOwner(engine: BrainEngine, pageId: number): Promise<boolean> {
  const rows = await engine.executeRaw<{ id: number | string }>('SELECT id FROM pages WHERE id=$1', [pageId]);
  return rows.some(row => Number(row.id) === pageId);
}

/**
 * Source-scoped identity rows for one source's slugs, read through `readPageSnapshotsBatch` with `identityOnly`
 * (id, source_id, slug, type, title, frontmatter, deleted_at; no page bodies). Postgres binds the source for RLS. Each
 * statement answers the whole run (`covered`); an absent page has no snapshot, and its absence stands: no
 * per-slug re-read. An engine without the batch member reads each slug.
 */
async function readScopedSnapshots(
  engine: BrainEngine,
  sourceId: string,
  slugs: string[],
  includeDeleted: boolean,
): Promise<Map<string, PageSnapshot>> {
  const out = new Map<string, PageSnapshot>();
  if (typeof engine.readPageSnapshotsBatch !== 'function') {
    for (const slug of slugs) {
      const snapshot = await engine.readPageSnapshot(slug, { sourceId, ...(includeDeleted ? { includeDeleted: true } : {}) });
      if (snapshot) out.set(slug, snapshot);
    }
    return out;
  }
  const refs = slugs.map(slug => ({ slug, sourceId }));
  for (let start = 0; start < refs.length;) {
    const run = refs.slice(start);
    const batch = await engine.readPageSnapshotsBatch(run, { ...(includeDeleted ? { includeDeleted: true } : {}), absentIsNull: true, identityOnly: true });
    const covered = Math.min(run.length, Math.max(1, batch.covered));
    for (const ref of run.slice(0, covered)) {
      const snapshot = batch.snapshots.get(`${sourceId}\u0000${ref.slug}`);
      if (snapshot) out.set(ref.slug, snapshot);
    }
    start += covered;
  }
  return out;
}

async function readRequestedPageMetaBatch(
  engine: BrainEngine,
  sourceId: string,
  slugs: string[],
): Promise<Map<string, Pick<Page, 'type' | 'title' | 'frontmatter'>>> {
  const out = new Map<string, Pick<Page, 'type' | 'title' | 'frontmatter'>>();
  if (slugs.length === 0) return out;
  for (const [slug, snapshot] of await readScopedSnapshots(engine, sourceId, slugs, true)) {
    out.set(slug, snapshot.page);
  }
  return out;
}

async function readLivePageSlugsBatch(
  engine: BrainEngine,
  sourceId: string,
  slugs: string[],
): Promise<Set<string>> {
  if (slugs.length === 0) return new Set<string>();
  return new Set((await readScopedSnapshots(engine, sourceId, slugs, false)).keys());
}

interface TimelinePageIdentity { id: number | null; source_id: string | null; slug: string | null; type?: string | null; title?: string | null; frontmatter?: unknown }

/**
 * Owner identities for an owner-keyed timeline write, read across every source. Ambient `app.scopes` must not decide
 * what the guard sees: under Postgres RLS a raw read of `pages` can hide the owner while the `timeline_entries`
 * UPDATE that follows still runs. `keywordBoundedRead` is the engine's unscoped read transaction (Postgres binds
 * `app.scopes = '*'` in a savepoint when scope binding is on, as `getPage` binds its source); an engine without it
 * reads on itself.
 */
function readOwnerIdentities(engine: BrainEngine, sql: string, params: unknown[]): Promise<Array<TimelinePageIdentity & { owner_id: number }>> {
  const read = (db: Pick<BrainEngine, 'executeRaw'>) => db.executeRaw<TimelinePageIdentity & { owner_id: number }>(sql, params);
  const guardRead = (engine as BrainEngine & { ownerGuardBoundedRead?: BrainEngine['keywordBoundedRead'] }).ownerGuardBoundedRead;
  if (typeof guardRead === 'function') {
    // `.call` does not keep the generic, so the row type is stated here.
    return guardRead.call(engine, read) as Promise<Array<TimelinePageIdentity & { owner_id: number }>>;
  }
  return typeof engine.keywordBoundedRead === 'function' ? engine.keywordBoundedRead(read) : read(engine);
}

/**
 * Fail closed when a timeline row's owner cannot be resolved even by the unscoped read: a row exists, so the page
 * exists, and a guard that cannot see it cannot clear the write.
 */
async function refuseUnresolvedTimelineOwner(engine: BrainEngine, pageId: number): Promise<void> {
  if (!(await shouldAssertPrivateRouting(engine, DEFAULT_SOURCE_ID))) return;
  throw new PrivatePageWriteRefusalError(`private-write routing is ARMED: routed page write for 'page id ${pageId}' cannot be checked: its timeline owner page is not visible (unresolved_timeline_owner).`);
}

async function enforceTimelineOwner(engine: BrainEngine, page: TimelinePageIdentity & { owner_id: number }): Promise<void> {
  if (page.id == null || page.source_id == null || page.slug == null) {
    await refuseUnresolvedTimelineOwner(engine, Number(page.owner_id));
    return;
  }
  try {
    await enforcePrivatePageWrite(engine, {
      requestedSourceId: page.source_id,
      slug: page.slug,
      entityType: page.type ?? undefined,
      entityName: page.title ?? undefined,
      frontmatter: page.frontmatter,
    });
  } catch (error) {
    // The visibility read only renames a refusal. An allowed write does not run it.
    if (!isPrivatePageWriteRefusal(error)) throw error;
    if (await callerSeesOwner(engine, Number(page.id))) throw error;
    if (!(error instanceof PrivatePageWriteRefusalError)) throw error;
    const message = error.message.replace(
      /(routed page write for ')([\s\S]*?)(' must land in private source ')/,
      `$1page id ${page.id}$3`,
    );
    throw message === error.message ? error : new PrivatePageWriteRefusalError(message);
  }
}

/** Guard a timeline owner identified by its page id before an owner-keyed write. */
export async function enforcePrivateTimelinePageOwner(engine: BrainEngine, pageId: number): Promise<void> {
  const [page] = await readOwnerIdentities(engine,
    `SELECT w.want AS owner_id, p.id, p.source_id, p.slug, p.type, p.title, p.frontmatter,
            EXISTS (SELECT 1 FROM timeline_entries t WHERE t.page_id=w.want) AS has_rows
       FROM (SELECT $1::int AS want) w LEFT JOIN pages p ON p.id=w.want`, [pageId]);
  if (!page) return;
  // No page and no rows: nothing owner-keyed can change. No page but rows: the owner is hidden; refuse.
  if (page.id == null && !(page as { has_rows?: unknown }).has_rows) return;
  await enforceTimelineOwner(engine, page);
}

/** Guard every distinct page that owns rows whose event reference is moved. */
export async function enforcePrivateTimelineEventOwners(engine: BrainEngine, eventPageId: number): Promise<void> {
  const pages = await readOwnerIdentities(engine,
    `SELECT DISTINCT t.page_id AS owner_id, p.id, p.source_id, p.slug, p.type, p.title, p.frontmatter
       FROM timeline_entries t LEFT JOIN pages p ON p.id=t.page_id
      WHERE t.event_page_id=$1`, [eventPageId]);
  for (const page of pages) await enforceTimelineOwner(engine, page);
}

export async function enforcePrivatePageWrite(
  engine: BrainEngine,
  given: PrivatePageWriteTarget,
): Promise<PrivateWriteRoute> {
  if (!(await shouldAssertPrivateRouting(engine, given.requestedSourceId))) return { sourceId: given.requestedSourceId, routed: false };
  const target = { ...given, ...withContentNames(given) };
  let entityType = target.entityType;
  let entityName = target.entityName;
  let frontmatter = target.frontmatter;
  if (entityType === undefined || entityName === undefined) {
    const page = await readStoredPage(engine, target.requestedSourceId, target.slug);
    entityType ??= page?.type;
    entityName ??= page?.title;
    frontmatter ??= page?.frontmatter;
  }
  await assertPrivateRoutingArmed(engine);
  const personish = isPersonishTarget(target, entityType);
  const route = await resolvePrivateWriteSource(engine, { ...target, entityType, entityName, frontmatter });
  if (!personish && !route.routed) return route;
  if (route.routed && route.sourceId !== target.requestedSourceId) {
    throw privatePageWriteRefusalError(refusalName(target), route.sourceId, route.reason);
  }
  return route;
}

export async function enforcePrivatePageWriteBatch(
  engine: BrainEngine,
  targets: readonly PrivatePageWriteTarget[],
): Promise<PrivateWriteRoute[]> {
  if (targets.length === 0) return [];
  if (!targets.some(target => target.requestedSourceId === DEFAULT_SOURCE_ID)) {
    return targets.map(target => ({ sourceId: target.requestedSourceId, routed: false }));
  }
  const rawSources = await listSources(engine);
  if (!shouldAssertPrivateRoutingInSources(rawSources, DEFAULT_SOURCE_ID)) {
    return targets.map(target => ({ sourceId: target.requestedSourceId, routed: false }));
  }
  const configured = await configuredPrivateSource(engine);
  const { source, excluded, unresolved } = resolveArmedPrivatePolicy(orderSources(rawSources, configured));

  const missingMetaSlugs = new Set<string>();
  for (const target of targets) {
    if (target.requestedSourceId === DEFAULT_SOURCE_ID && (target.entityType === undefined || target.entityName === undefined)) {
      missingMetaSlugs.add(target.slug).add(normalizeSlug(target.slug));
    }
  }
  const requestedMeta = await readRequestedPageMetaBatch(engine, DEFAULT_SOURCE_ID, [...missingMetaSlugs]);
  const rewrites = await resolveSlugNamespaceRewrites(engine);

  type PendingDecision =
    | { kind: 'resolved'; route: PrivateWriteRoute; personish: boolean }
    | { kind: 'check_private'; requested: string; personish: boolean; keys: Set<string> };

  const decisions: PendingDecision[] = [];
  const allPrivateCandidates = new Set<string>();

  for (const target of targets) {
    if (target.requestedSourceId !== DEFAULT_SOURCE_ID) {
      decisions.push({ kind: 'resolved', route: { sourceId: target.requestedSourceId, routed: false }, personish: false });
      continue;
    }
    const meta = requestedMeta.get(target.slug) ?? requestedMeta.get(normalizeSlug(target.slug));
    const entityType = target.entityType ?? meta?.type;
    const entityName = target.entityName ?? meta?.title;
    const personish = isPersonishTarget(target, entityType);
    const requested = target.requestedSourceId || DEFAULT_SOURCE_ID;
    if (requested === source.id) {
      decisions.push({ kind: 'resolved', route: { sourceId: requested, routed: false, privateSourceId: source.id }, personish });
      continue;
    }
    const keys = candidates({ ...target, entityType, entityName, frontmatter: target.frontmatter ?? meta?.frontmatter }, rewrites);
    if (matchesEntries(excluded, keys)) {
      decisions.push({
        kind: 'resolved',
        route: { sourceId: source.id, routed: true, reason: 'excluded_people_policy', privateSourceId: source.id },
        personish,
      });
      continue;
    }
    if (matchesEntries(unresolved, keys)) {
      decisions.push({
        kind: 'resolved',
        route: { sourceId: source.id, routed: true, reason: 'unresolved_identity_policy', privateSourceId: source.id },
        personish,
      });
      continue;
    }
    for (const key of keys) allPrivateCandidates.add(key);
    decisions.push({ kind: 'check_private', requested, personish, keys });
  }

  const livePrivateSlugs = await readLivePageSlugsBatch(engine, source.id, [...allPrivateCandidates]);
  let allowlistedSlugs: Set<string> | null = null;

  const routes: PrivateWriteRoute[] = [];
  for (let i = 0; i < decisions.length; i++) {
    const target = targets[i]!;
    const decision = decisions[i]!;
    let route: PrivateWriteRoute;
    if (decision.kind === 'resolved') {
      route = decision.route;
    } else {
      let hitPrivate = false;
      for (const key of decision.keys) {
        if (livePrivateSlugs.has(key)) {
          hitPrivate = true;
          break;
        }
      }
      if (hitPrivate) {
        allowlistedSlugs ??= readCollisionAllowlistSlugs();
        const allowlisted = decision.requested === DEFAULT_SOURCE_ID && target.slug !== '' && allowlistedSlugs.has(target.slug);
        route = {
          sourceId: allowlisted ? decision.requested : source.id,
          routed: true,
          reason: 'existing_private_page',
          privateSourceId: source.id,
        };
      } else {
        route = { sourceId: decision.requested, routed: false, privateSourceId: source.id };
      }
    }
    if (!decision.personish && !route.routed) {
      routes.push(route);
      continue;
    }
    if (route.routed && route.sourceId !== target.requestedSourceId) {
      throw privatePageWriteRefusalError(refusalName(target), route.sourceId, route.reason);
    }
    routes.push(route);
  }
  return routes;
}

export function isPrivatePageWriteRefusal(error: unknown): boolean {
  if (error instanceof PrivatePageWriteRefusalError) return true;
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === PRIVATE_PAGE_WRITE_REFUSAL_CODE;
}

export async function enforcePrivateFactWrite(
  engine: BrainEngine,
  target: { sourceId: string; pageSlug?: string | null; entitySlug?: string | null; visibility?: string | null },
): Promise<void> {
  if (!(await shouldAssertPrivateRouting(engine, target.sourceId))) return;
  // Both names count: the page the fact is filed under, and the person it is about.
  const slugs = new Set([target.pageSlug?.trim(), target.entitySlug?.trim()].filter((s): s is string => !!s));
  for (const slug of slugs) {
    const page = await engine.getPage(slug, { sourceId: target.sourceId, includeDeleted: true });
    const route = await enforcePrivatePageWrite(engine, {
      requestedSourceId: target.sourceId, slug, entityType: page?.type, entityName: page?.title, frontmatter: page?.frontmatter,
    });
    if (route.routed && route.sourceId !== target.sourceId) {
      throw new Error(`private-write routing refused fact write for '${slug}' in source '${target.sourceId}'; route it to '${route.sourceId}'.`);
    }
  }
}

/** A page whose identity is routed to the private source: its old copy in the public source must not be read remotely. */
export async function isRoutedAwayPage(engine: BrainEngine, page: Page): Promise<boolean> {
  const sourceId = page.source_id ?? DEFAULT_SOURCE_ID;
  if (!(await shouldAssertPrivateRouting(engine, sourceId))) return false;
  const route = await resolvePrivateWriteSource(engine, { requestedSourceId: sourceId, slug: page.slug, entityType: page.type, entityName: page.title, frontmatter: page.frontmatter });
  return route.routed && route.sourceId !== sourceId;
}

function matchesExcludedPeople(source: { config?: unknown; local_path: string | null }, input: PrivateWriteRouteInput): boolean {
  const policy = policyFromSource({ id: 'lg-private', config: source.config ?? {}, local_path: source.local_path });
  return !!policy && matchesEntries(parseExcludedPeople(policy.excludedPeople), candidates(input));
}

export const __privateSourceRoutingTest = {
  candidates, policyFromSource, findPrivateSource, matchesEntries, matchesExcludedPeople, isAllowlistedCollision,
  parseExcludedPeople, collisionAllowlistPath,
};
