import { failureCause } from '@sarvinbox/core/error-diagnostic';

/**
 * Why something main was asked for failed, as one word for a log line: the code
 * of its answer, or of the error made from it. An answer without one is a plain
 * object or a plain Error, and its class says nothing ("reconnect failed: Error").
 */
export const answerCause = (error: unknown): string => {
  const cause = failureCause(error);
  return cause === 'Error' || cause === 'object' ? 'no code given' : cause;
};
