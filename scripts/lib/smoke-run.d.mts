export declare const SMOKE_TEST_OK_MARKER: string;
export declare function smokeLaunchArgs(platform: string): string[];
export declare const RELEASE_DEBUG_REFUSED_EXIT_CODE: number;
export interface RefusedLaunch {
  readonly name: string;
  readonly arg: string;
  readonly risk: string;
}
export declare const REFUSED_LAUNCHES: readonly RefusedLaunch[];
export declare function refusalLaunchArgs(platform: string, refused: RefusedLaunch): string[];
export declare function reportedElectronVersion(text: string): string | null;
export declare function expectedElectronVersion(desktopPackageJson: { devDependencies?: Record<string, string> }): string;
export declare function evaluateSmokeRun(outcome: {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  output: string;
  markerText: string | null;
  timeoutMs: number;
  expectedElectron: string;
}): { ok: boolean; reason: string };
export declare function evaluateRefusalRun(
  outcome: {
    code: number | null;
    signal: string | null;
    timedOut: boolean;
    output: string;
    markerText: string | null;
    timeoutMs: number;
  },
  refused: RefusedLaunch,
): { ok: boolean; reason: string };
