import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';

/**
 * `lasting`: runs, debug sessions, live feeds and provider services, which keep
 * the environment in use until the user stops them. `query`: short, time-boxed
 * inspections (verification, plugin listing, input/security inspection) that a
 * package change waits out instead of refusing.
 */
export type InterpreterUse = 'lasting' | 'query';

interface Usage {
  lasting: number;
  query: number;
  queriesDone: (() => void)[];
}

const usages = new Map<string, Usage>();
const key = (executable: string): string => path.dirname(path.resolve(executable));

/** Python and its console scripts share the environment's bin/Scripts directory. */
export function interpreterInUse(executable: string): boolean {
  return (usages.get(key(executable))?.lasting ?? 0) > 0;
}

/**
 * Waits until no query process of the environment of `executable` runs.
 * Resolves false when one still runs after `timeoutMs`.
 */
export function interpreterQueriesDone(executable: string, timeoutMs: number): Promise<boolean> {
  const usage = usages.get(key(executable));
  if (!usage?.query) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      const index = usage.queriesDone.indexOf(done);
      if (index >= 0) usage.queriesDone.splice(index, 1);
      resolve(false);
    }, timeoutMs);
    usage.queriesDone.push(done);
  });
}

export function trackInterpreter(child: ChildProcess, executable: string, use: InterpreterUse = 'lasting'): void {
  const directory = key(executable);
  let usage = usages.get(directory);
  if (!usage) {
    usage = { lasting: 0, query: 0, queriesDone: [] };
    usages.set(directory, usage);
  }
  usage[use]++;
  const tracked = usage;
  child.once('close', () => {
    tracked[use]--;
    if (!tracked.query) for (const resolve of tracked.queriesDone.splice(0)) resolve();
    if (!tracked.lasting && !tracked.query && usages.get(directory) === tracked) usages.delete(directory);
  });
}
