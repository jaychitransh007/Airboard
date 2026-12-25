/** Longest a request waits for Postgres to count it before going on without. */
export const COUNT_TIMEOUT_MS = 1_500;

/** The answer, or an error once `ms` have passed. The work itself isn't cancelled. */
export function within<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
    Promise.resolve(work)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}
