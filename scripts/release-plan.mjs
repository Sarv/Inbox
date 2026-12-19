#!/usr/bin/env node
/*
 * Which platforms a release tag builds (.github/workflows/release.yml).
 *
 *   node scripts/release-plan.mjs plan [--github-output]
 *     Read .github/release-platforms.json and log what this tag builds. With
 *     --github-output, writes `matrix` (the build job's matrix, one JSON line)
 *     and `windows` (true/false) to $GITHUB_OUTPUT. Exits 1 if the file is
 *     missing or invalid: the release stops rather than guess.
 *
 *   node scripts/release-plan.mjs check-artifacts <dir>
 *     For a release without Windows: exits 1 if any Windows file (installer,
 *     blockmap, latest.yml) is in <dir>, or if the switch builds Windows.
 *
 * Runs before anything is installed, so it imports nothing outside Node.
 * See scripts/lib/release-plan.mjs and docs/RELEASING.md.
 */

import { releasePlanCli } from './lib/release-plan.mjs';

process.exit(releasePlanCli(process.argv.slice(2)));
