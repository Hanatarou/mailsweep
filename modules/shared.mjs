/**
 * MailSweep — tiny shared helpers (background modules + options page)
 * ---------------------------------------------
 * No side effects, so every context can import it.
 */

export const LOG_PREFIX = "MAILSWEEP:";

/**
 * A queue for read-modify-write operations: each one starts after the
 * previous has settled, successful or not.
 *
 * @returns {(task: () => Promise<*>) => Promise<*>}
 */
export function createQueue() {
  let tail = Promise.resolve();
  return task => {
    const next = tail.then(() => task());
    tail = next.catch(() => {});
    return next;
  };
}

/** accounts.list(), retried while the account manager is still starting. */
export async function listAccounts() {
  let failure;
  for (let tries = 0; tries < 3; tries++) {
    if (tries) {
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    try {
      return await browser.accounts.list(false);
    } catch (ex) {
      failure = ex;
    }
  }
  throw failure;
}
