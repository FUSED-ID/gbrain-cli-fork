/**
 * The names a page gives itself, as private routing (private-source-routing.ts) compares them with the deny-list. One rule
 * for every write door, read from the page as the parser stores it and never from its text: its type, its title wherever
 * that came from (the frontmatter, a heading, a capture's first line), and every string value of title, full_name, name
 * and aliases in its frontmatter.
 */
import { frontmatterStrings } from './frontmatter-strings.ts';
import type { ParsedMarkdown } from './markdown.ts';

const NAME_KEYS = ['title', 'full_name', 'name', 'aliases'] as const;

export interface PageNames {
  entityType?: string;
  /** The title as stored. */
  entityName?: string;
  /** The items of a list title, which is stored as one joined title. */
  titleValues?: readonly string[];
  /** Parsed or stored frontmatter. */
  frontmatter?: unknown;
}

/** Every string value of the name keys of parsed or stored frontmatter. */
export function frontmatterNames(frontmatter: unknown): string[] {
  if (!frontmatter || typeof frontmatter !== 'object') return [];
  return NAME_KEYS.flatMap(key => frontmatterStrings((frontmatter as Record<string, unknown>)[key]));
}

/** The names of a parsed page. */
export function pageNames(parsed: Pick<ParsedMarkdown, 'type' | 'title' | 'titleValues' | 'frontmatter'>): PageNames {
  return { entityType: parsed.type, entityName: parsed.title, titleValues: parsed.titleValues, frontmatter: parsed.frontmatter };
}
