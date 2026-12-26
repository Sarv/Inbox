/**
 * A stand-in for the account's operation queue, as far as its callers see it:
 * the action is on disk, the caller makes its change here (`hooks.file`), then
 * the server answers. A mock that skips the middle step tests a queue that does
 * not exist. To act out an action that could not be stored, let the mock reject
 * by itself.
 */
export function queueAnswers(answer: unknown = 'success'): (...args: any[]) => Promise<any> {
  return async (...args) => {
    await args.find((arg) => typeof arg?.file === 'function')?.file();
    return typeof answer === 'function' ? answer(...args) : answer;
  };
}
