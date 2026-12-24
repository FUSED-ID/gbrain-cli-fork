/**
 * TD-P1-3: jobs handlers read `--flag value` with parseFlag. A `--flag=value`
 * token must never reach such a handler, where it would be dropped and a
 * restriction flag would fail open. The CLI entry (#7619, cliOnlyFlagArgs)
 * refuses it with invalid_params instead; the only `=` tokens kept are the
 * ones EQUALS_READERS names for a jobs path that reads them itself. A strict
 * subcommand (`jobs prune`) passes that gate unread and is refused by the next
 * one (strictArgsRefusal), also before dispatch.
 */
import { describe, expect, test } from 'bun:test';
import { cliOnlyFlagArgs } from '../src/cli/main.ts';
import { strictArgsRefusal } from '../src/cli/strict-args.ts';

const REFUSED: string[][] = [
  ['list', '--status=dead'],
  ['list', '--limit=5'],
  ['work', '--queue=q'],
  ['work', '--only=embed'],
  ['supervisor', 'start', '--queue=q'],
  ['supervisor', 'start', '--max-crashes=3'],
  ['submit', 'embed', '--queue=q'],
  ['prune', '--older-than=7d'],
];

/** Both gates the CLI entry runs before it dispatches a command, in its order. */
async function entryRefusal(argv: string[]) {
  const result = await cliOnlyFlagArgs('jobs', argv);
  return 'refusal' in result ? result.refusal : strictArgsRefusal('jobs', result.args);
}

describe('TD-P1-3 jobs --flag=value fails closed at the CLI entry', () => {
  for (const argv of REFUSED) {
    test(`jobs ${argv.join(' ')} is refused, never passed through`, async () => {
      expect((await entryRefusal(argv))?.code).toBe('invalid_params');
    });
  }

  test('jobs prune with its value as a separate token passes both gates', async () => {
    expect(await entryRefusal(['prune', '--older-than', '7d'])).toBeNull();
  });

  test('an EQUALS_READERS path keeps its token for the handler that reads it', async () => {
    const result = await cliOnlyFlagArgs('jobs', ['submit', 'embed', '--max-usd=off']);
    expect(result).toEqual({ args: ['submit', 'embed', '--max-usd=off'] });
  });
});
