/** Runs jobs that write to the ledger from one wallet strictly one after another, so nonces never race. */
let tail: Promise<unknown> = Promise.resolve();

export function withLedgerLock<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job, job);
  tail = run.catch(() => undefined);
  return run;
}
