import { createLogger, errorDiagnostic, type ActionHooks } from '@sarvinbox/core';

const logger = createLogger('file-then-send');

/**
 * Make one change in the order that survives a quit: stored for the server,
 * made here (`file`), sent. Resolves once it is made here; `accepted` tells
 * later whether the server took it (or it waits for a connection). Rejects, with
 * nothing changed, when it could not be stored or made here.
 */
export async function fileThenSend(
  send: (hooks: ActionHooks) => Promise<unknown>, file: () => Promise<void>,
): Promise<{ accepted: Promise<boolean> }> {
  let isFiled = false;
  let noteFiled = () => {};
  const filed = new Promise<void>((resolve) => { noteFiled = resolve; });
  const fileNow = async () => {
    await file();
    isFiled = true;
    noteFiled();
  };
  const sent = (async () => {
    const outcome = await send({ file: fileNow });
    if (!isFiled) await fileNow(); // nothing the server can be told about
    return outcome !== 'failed';
  })();
  await Promise.race([filed, sent]);
  return {
    accepted: sent.catch((error: unknown) => {
      logger.error('The mail server did not take a change:', errorDiagnostic(error));
      return false;
    }),
  };
}
