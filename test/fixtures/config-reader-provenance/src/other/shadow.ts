// Same names as the readers, unrelated module.
export function getConfig(_key: string): string {
  return 'not the engine reader';
}
export function getConfigValues(keys: string[]): string[] {
  return keys;
}
