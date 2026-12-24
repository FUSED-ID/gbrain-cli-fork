/** The string values of a frontmatter value: itself, or those of a list at any depth. A list that YAML aliases repeat, or put inside itself, is read once. */
export function frontmatterStrings(value: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const add = (item: unknown): void => {
    if (typeof item === 'string') out.push(item);
    else if (Array.isArray(item) && !seen.has(item)) { seen.add(item); item.forEach(add); }
  };
  add(value);
  return out;
}
