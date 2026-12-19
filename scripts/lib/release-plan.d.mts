// Type declarations for release-plan.mjs — see the sibling .mjs for the rationale.

export declare const RELEASE_PLATFORMS_IN_REPO: string;
export declare const DEFAULT_RELEASE_PLATFORMS_PATH: string;

export interface SkippablePlatform {
  /** The `platform` key of the matrix legs this skips. */
  leg: string;
  /** The name the run log uses. */
  name: string;
}
export declare const SKIPPABLE_PLATFORMS: Readonly<{ windows: Readonly<SkippablePlatform> }>;

/** One leg of the release build matrix, exactly as release.yml's build job reads it. */
export interface ReleaseLeg {
  name: string;
  id: string;
  os: string;
  platform: string;
  args: string;
  smoke?: string;
  fuses: string;
  unpacked?: string;
}
export declare const RELEASE_MATRIX: ReadonlyArray<Readonly<ReleaseLeg>>;

export interface ReleasePlatforms {
  skip: Partial<Record<keyof typeof SKIPPABLE_PLATFORMS, string>>;
}

export interface ReleasePlan {
  matrix: { include: ReleaseLeg[] };
  windows: boolean;
  skipped: Array<{ platform: string; name: string; reason: string }>;
}

export declare function isWindowsArtifact(name: string): boolean;
export declare function releasePlatformsProblems(raw: unknown): string[];
export declare function loadReleasePlatforms(file?: string): ReleasePlatforms;
export declare function releasePlan(platforms: ReleasePlatforms): ReleasePlan;

export interface PlanIo {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  error?: (message: string) => void;
  configPath?: string;
}
export declare function releasePlanCli(argv: string[], io?: PlanIo): number;
