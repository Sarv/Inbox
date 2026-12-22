import { createLogger, errorDiagnostic, setLogLevel } from '@sarvinbox/core';
import { app, dialog } from 'electron';

import { readSmokeTestRequest } from './services/smoke-test';
import { isReleaseBundle } from './utils/dev-mode';
import { appendLogLineNow } from './utils/file-logger';
import {
  LOG_LEVEL_ENV,
  planReleaseDebugGuard,
  RELAUNCHED_WITHOUT_ENV_SWITCH,
  relaunchMessage,
  relaunchOptions,
  RELEASE_DEBUG_REFUSED_EXIT_CODE,
  refusalDialog,
  refusalDialogAllowed,
  refusalMessage,
} from './utils/release-debug-guard';

/**
 * A release build's debug modes, switched off before anything else runs (CASA
 * 6.2.1), and the switches that turn a certificate or same-origin check off,
 * refused just as early (CASA 4.1.2). main.ts imports this second, right
 * after app-identity.ts, as a bare import: every other module's top level
 * runs after it, so no window, IPC handler, connection or logger sink exists
 * yet, and no module has read a debug variable. What is refused, restarted
 * without, cleared or capped, and the measurements behind each choice, are in
 * utils/release-debug-guard.ts.
 * A dev build is untouched.
 */
const smokeTest = readSmokeTestRequest(process.env, process.argv).enabled;
const plan = planReleaseDebugGuard({
  releaseBundle: isReleaseBundle(),
  hasSwitch: (name) => app.commandLine.hasSwitch(name),
  env: process.env,
  mayRelaunch: !smokeTest && !app.commandLine.hasSwitch(RELAUNCHED_WITHOUT_ENV_SWITCH),
});

const log = createLogger('release-guard');

/**
 * Log one line to the terminal AND to app.log, on every OS: the file sink
 * main.ts installs comes later, and a refused launch is exactly what someone
 * reading a bug report's app.log needs to see. Release redaction (this only
 * runs in a release).
 */
function record(level: 'WARN' | 'ERROR', line: string): void {
  if (level === 'ERROR') log.error(line);
  else log.warn(line);
  appendLogLineNow(level, 'release-guard', line, { redactAddresses: true });
}

/** Refuse to start: one line, the box where one can be shown, exit 78. */
function refuse(names: readonly string[]): void {
  // Before app ready, app.exit ends the process on the spot: the DevTools
  // server, the network service and every window come later in startup.
  record('ERROR', refusalMessage(names));
  // Not silent for someone who double-clicked the app. Electron allows this
  // box before ready; while it is up, startup is still stopped right here, so
  // the DevTools port and pipe stay closed (measured). Skipped in the smoke
  // launch and without a display, so the exit is never held up. On Linux,
  // Electron prints a box before ready to stderr instead of showing it; the
  // box cannot wait for ready either, because the DevTools port is open by
  // then (measured), so there the line in app.log and on stderr is all.
  if (refusalDialogAllowed({ smokeTest, platform: process.platform, env: process.env })) {
    const { title, message } = refusalDialog(names);
    try {
      dialog.showErrorBox(title, message);
    } catch (error) {
      log.warn('Could not show the refusal box', errorDiagnostic(error));
    }
  }
  app.exit(RELEASE_DEBUG_REFUSED_EXIT_CODE);
  // Not reached; kept so a future app.exit that returns before ready still
  // stops here rather than starting the app with the switch.
  process.exit(RELEASE_DEBUG_REFUSED_EXIT_CODE);
}

/**
 * Restart once without the variables a process reads when it starts: delete
 * them, schedule the restart, exit. The restart carries the loop guard, so if
 * it still has one of them it is refused (planReleaseDebugGuard). A restart
 * that cannot be scheduled is a refusal: this process keeps what it read.
 */
function restartWithout(names: readonly string[]): void {
  for (const name of names) delete process.env[name];
  record('WARN', relaunchMessage(names));
  let scheduled = false;
  try {
    // Typed void; Electron answers false when it could not start the helper.
    scheduled = (app.relaunch as (options: ReturnType<typeof relaunchOptions>) => unknown)(
      relaunchOptions({ argv: process.argv, platform: process.platform, env: process.env }),
    ) !== false;
  } catch (error) {
    log.warn('Could not schedule the restart', errorDiagnostic(error));
  }
  if (!scheduled) {
    refuse(names);
    return;
  }
  app.exit(0);
  process.exit(0);
}

if (plan.refused.length > 0) {
  refuse(plan.refused);
} else if (plan.relaunchWithout.length > 0) {
  restartWithout(plan.relaunchWithout);
} else {
  for (const name of plan.clearEnv) delete process.env[name];

  if (plan.logLevel !== null) {
    // Written back as well, so worker threads (which copy this environment)
    // start at the same level instead of the logger's own default of debug.
    process.env[LOG_LEVEL_ENV] = plan.logLevel;
    setLogLevel(plan.logLevel);
  }

  if (plan.clearEnv.length > 0) {
    log.warn(`Ignoring ${plan.clearEnv.join(', ')}: a release build has no debug switches.`);
  }
}
