#!/usr/bin/env node
/*
 * Fail the release build if a packed app ships a source map.
 *
 * Run by .github/workflows/release.yml after electron-builder packs the app,
 * on every platform. A source map is the app's readable source, which a
 * release does not ship (CASA 6.2.1); see scripts/lib/source-maps.mjs for why
 * the build settings alone are not trusted to keep them out.
 *
 * Checks app.asar and every file beside it in the resources folder
 * (app.asar.unpacked, the default extensions, the optional ClamAV scanner,
 * other extra resources): every *.map, and any script or stylesheet ending in
 * an inline map.
 *
 * Usage:
 *   node scripts/verify-no-source-maps.mjs <release-dir> ...
 *
 * Example:
 *   node scripts/verify-no-source-maps.mjs apps/desktop/release
 *
 * A release directory with no packed app in it is an error, not a pass.
 */

import fs from 'node:fs';
import path from 'node:path';

import { extractFile, listPackage } from '@electron/asar';

import { findPackagedApps } from './lib/native-addons.mjs';
import { shippedSourceMaps } from './lib/source-maps.mjs';

/**
 * Every file under a folder, as `/`-separated paths relative to it, leaving
 * out app.asar itself (read through the archive instead).
 * @param {string} root
 * @returns {string[]}
 */
function filesBeside(root) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory */
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return files.filter((file) => file !== 'app.asar');
}

/**
 * @param {string[]} args Release directories to check.
 * @returns {number} Process exit code.
 */
function main(args) {
  if (args.length === 0) {
    console.error('usage: node scripts/verify-no-source-maps.mjs <release-dir> ...');
    return 2;
  }

  /** @type {string[]} */
  const problems = [];

  for (const releaseDir of args) {
    if (!fs.existsSync(releaseDir)) {
      problems.push(`FAIL: ${releaseDir} does not exist -- electron-builder produced no output`);
      continue;
    }

    const apps = findPackagedApps(releaseDir);
    if (apps.length === 0) {
      problems.push(`FAIL: no packed app (no app.asar) found under ${releaseDir}`);
      continue;
    }

    for (const resources of apps) {
      const archive = path.join(resources, 'app.asar');
      const shown = path.relative(releaseDir, resources) || '.';
      const archiveFiles = listPackage(archive, { isPack: false }).map((entry) => entry.split(/[\\/]/).filter(Boolean).join('/'));
      const readArchive = (file) => extractFile(archive, file.split('/').join(path.sep)).toString('utf8');
      const readResource = (file) => fs.readFileSync(path.join(resources, ...file.split('/')), 'utf8');
      const found = shippedSourceMaps({ archiveFiles, readArchive, resourceFiles: filesBeside(resources), readResource });
      for (const file of found) problems.push(`FAIL: ${releaseDir} -> ${shown}: ships ${file}`);
      if (found.length === 0) {
        console.log(`OK:   ${releaseDir} -> ${shown} ships no source maps (${archiveFiles.length} archive entries read)`);
      }
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error('');
    console.error('A release must not ship source maps: they are the app\'s readable source.');
    console.error('Renderer maps are written only to be uploaded to Sentry and deleted after the');
    console.error('upload (apps/desktop/vite.config.ts); a failed upload or a changed build');
    console.error('setting leaves them in the app. Do not publish this build.');
    return 1;
  }

  console.log('OK: no packed app ships a source map');
  return 0;
}

process.exit(main(process.argv.slice(2)));
