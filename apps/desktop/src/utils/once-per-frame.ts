/**
 * Work that many events ask for and one run answers: at most one run per frame,
 * and less often still when a run is slow.
 *
 * Measuring a message's height lays the whole message out. A 5 MB mail with
 * 11,500 blocked pictures asked for that once per picture, 30 ms each time, and
 * the window stood still for two and a half minutes.
 */

/** After a run, this many times its own duration is left to the rest of the window. */
const REST_PER_RUN = 3;

export interface FrameWork {
  /** Ask for a run. Asking again before it has happened changes nothing. */
  request(): void;
  /** Call off a run that is waiting, and refuse every later one. */
  stop(): void;
}

export function oncePerFrame(run: () => void): FrameWork {
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let restUntil = 0;
  let stopped = false;

  const runNow = (): void => {
    frame = null;
    const started = performance.now();
    try {
      run();
    } finally {
      const ended = performance.now();
      restUntil = ended + (ended - started) * REST_PER_RUN;
    }
  };
  const nextFrame = (): void => {
    timer = null;
    frame = requestAnimationFrame(runNow);
  };

  return {
    request() {
      if (stopped || frame !== null || timer !== null) return;
      const rest = restUntil - performance.now();
      if (rest > 0) timer = setTimeout(nextFrame, rest);
      else nextFrame();
    },
    stop() {
      stopped = true;
      if (frame !== null) cancelAnimationFrame(frame);
      if (timer !== null) clearTimeout(timer);
      frame = null;
      timer = null;
    },
  };
}
