// Stands in for the real reader module at the same path under the scan root.
export async function getConfigValues(_exec: unknown, keys: readonly string[]): Promise<readonly string[]> {
  return keys;
}
