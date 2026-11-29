/**
 * M11 (DEC-26, 781 bump): the production shape of TEMP-SOURCE-URI. A helper
 * writes a page body to a Python temp file and runs
 * `gbrain capture --file /tmp/tmpXXXX.md --slug <in-source slug>`. Before
 * upstream #5622 (v0.60.5.0) capture stored `file://<temp file>` as the
 * page's source_uri, and every later put kept it (source_uri is COALESCEd),
 * so 1,301 live pages pointed at deleted temp files. This pins the fixed
 * behaviour: the temp path never reaches source_uri, the page keeps its
 * in-source source_path, and a page with no file origin gets `cli-file`.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runCapture } from '../src/commands/capture.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
let brainDir: string;
let tempDir: string;
beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); resetGateway(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  brainDir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-m11-brain-'))), 'brain');
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-m11-pytmp-')));
  fs.mkdirSync(path.join(brainDir, 'wiki', 'alex'), { recursive: true });
  await engine.setConfig('sync.repo_path', brainDir);
  await engine.setConfig('schema_pack', 'gbrain-base');
});
async function capture(args: string[]) {
  const log = console.log; console.log = () => {};
  try { await runCapture(engine, [...args, '--quiet']); } finally { console.log = log; }
}
const row = async (slug: string) => (await engine.executeRaw<{ source_path: string | null; source_uri: string | null }>(
  "SELECT source_path,source_uri FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [slug]))[0];

test('a temp-file capture onto an in-source page never records the temp path as source_uri', async () => {
  const owned = path.join(brainDir, 'wiki', 'alex', '_author.md');
  fs.writeFileSync(owned, '# Alex\n\nThe in-source author page.\n');
  await capture(['--file', owned, '--slug', 'wiki/alex/_author']);
  expect((await row('wiki/alex/_author'))?.source_path).toBe('wiki/alex/_author.md');

  const temp = path.join(tempDir, 'tmp83knau8l.md');
  fs.writeFileSync(temp, '# Alex\n\nThe in-source author page.\n\nA line a helper appended through a temp file.\n');
  await capture(['--file', temp, '--slug', 'wiki/alex/_author']);
  const after = await row('wiki/alex/_author');
  expect(after?.source_path).toBe('wiki/alex/_author.md');
  expect(after?.source_uri ?? '').not.toContain(tempDir);
  expect(after?.source_uri ?? '').not.toContain('tmp83knau8l');
});

test('a temp-file capture onto a new slug records cli-file, not the temp path', async () => {
  const temp = path.join(tempDir, 'tmp7j1sx43w.md');
  fs.writeFileSync(temp, '# Note\n\nA note captured from a temp file.\n');
  await capture(['--file', temp, '--slug', 'notes/markdreyfus']);
  const after = await row('notes/markdreyfus');
  expect(after?.source_uri).toBe('cli-file');
  expect(JSON.stringify(after)).not.toContain(tempDir);
});
