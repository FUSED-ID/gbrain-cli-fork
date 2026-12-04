function getConfigValues(keys: string[]): string[] {
  return keys;
}

getConfigValues(['config.reader.name_only']);

const unrelated = { getConfig: (_key: string) => 'not the engine reader' };
unrelated.getConfig('config.reader.unrelated');

import { getConfig } from './shadow-reader.ts';
function shadowed(getConfig: (key: string) => string): string {
  return getConfig('config.reader.shadowed');
}
shadowed(getConfig);
