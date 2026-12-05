import { getConfigValues as readCfg } from './core/engine-sql/config.ts';
import { getConfig, getConfigValues as otherValues } from './other/shadow.ts';

type Engine = { getConfig(key: string): Promise<string | null> };

export async function probe(store: Engine, caller: { engine?: { getConfig(key: string): Promise<string | null> } }, exec: unknown): Promise<void> {
  await readCfg(exec, ['fixture.aliased_reader']);
  getConfig('fixture.unrelated_import');
  otherValues(['fixture.unrelated_alias']);
  await store.getConfig('fixture.renamed_engine');
  await caller.engine?.getConfig('fixture.chained_engine');
  const fake = { getConfig: (_key: string) => null };
  fake.getConfig('fixture.object_literal');
  const other = new SettingsCache();
  other.getConfig('fixture.new_non_engine');
}

class SettingsCache {
  getConfig(_key: string): null { return null; }
  run(): null { return this.getConfig('fixture.this_in_non_engine'); }
}

export class FixtureEngine {
  getConfig(_key: string): null { return null; }
  run(): null { return this.getConfig('fixture.this_in_engine'); }
}
