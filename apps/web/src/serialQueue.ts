/**
 * Wraps an async function so calls run one at a time, in call order: each starts once the previous one has settled
 * (resolved or failed). A failed call fails only its own caller; the next call still runs.
 */
export function serialQueue<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let last: Promise<unknown> = Promise.resolve();
  return (...args: A) => {
    const run = last.then(() => fn(...args));
    last = run.catch(() => undefined);
    return run;
  };
}
