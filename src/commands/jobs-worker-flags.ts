import { parseFlagArgsValueAware } from './jobs/shared.ts';

/** Parse the worker job-name allow-list used by bounded drainers. */
export function parseWorkerOnlyNames(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const raw = parseFlagArgsValueAware(args, '--only', '--only requires a non-empty comma-separated job name list')
    ?? env.GBRAIN_WORKER_ONLY_NAMES;
  if (raw === undefined) return undefined;
  const names = [...new Set(raw.split(',').map(name => name.trim()).filter(Boolean))];
  if (names.length === 0) throw new Error('--only must contain at least one worker job name (comma-separated)');
  return names;
}
