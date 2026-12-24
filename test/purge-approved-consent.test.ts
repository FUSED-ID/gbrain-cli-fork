import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { makePurgeHandler } from '../src/core/minions/handlers/purge.ts';

const handler = makePurgeHandler({} as BrainEngine);
const attempt = async (job: unknown) => {
  try {
    await handler(job as never);
    return null;
  } catch (error) {
    return error as Error;
  }
};

test('approved purge jobs still require explicit consent', async () => {
  const errors = await Promise.all([attempt({
    name: 'purge-approved',
    data: { scope: 'all', olderThanHours: 0 },
  }), attempt({
    data: { scope: 'pages', olderThanHours: 0, purge_targets: [] },
  })]);
  expect(errors.map(error => error?.message)).toEqual([
    'refusing purge without explicit consent',
    'refusing purge without explicit consent',
  ]);
});
