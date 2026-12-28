import { copyFileSync, mkdirSync, readFileSync } from 'fs';
import { resolve } from 'path';

import { sentryVitePlugin } from '@sentry/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig, type PluginOption } from 'vite';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';


import { injectCspMeta } from './vite/app-csp';
import { browserSafeBuiltinsPlugin } from './vite/browser-safe-builtins';
import { buildDefines, loadBuildEnv, type DefineTarget } from './vite/build-defines';
import { forbidNodeOnlyInRenderer } from './vite/forbid-node-only-renderer';
import { forbidSecretsInRenderer, rendererForbiddenSecrets } from './vite/forbid-secrets-in-renderer';
import {
  linkedCjsDepsToPrebundle,
  linkedDepsToExclude,
  linkedDepsToWatch,
} from './vite/linked-packages';
import { rendererAliases } from './vite/renderer-aliases';

const isProduction = process.env.NODE_ENV === 'production';

const APP_VERSION: string = JSON.parse(
  readFileSync(resolve(__dirname, 'package.json'), 'utf-8')
).version;
// Sentry groups events by release; keep this string identical in the main and
// renderer SDK config and in the source-map upload below.
const SENTRY_RELEASE = `sarvinbox@${APP_VERSION}`;

// Where the SARVINBOX_* .env files live.
const REPO_ROOT = resolve(__dirname, '../..');

// Build-time `process.env.*` replacements for one bundle: only the names that
// bundle's own code reads, so the OAuth client secret reaches main and never
// the renderer (CASA I-3). The table, and why each name goes where it does,
// is in vite/build-defines.ts.
function definesFor(target: DefineTarget, mode: string): Record<string, string> {
  return buildDefines(target, { env: loadBuildEnv(mode, REPO_ROOT), mode, appVersion: APP_VERSION });
}

// Whether this build uploads renderer source maps to Sentry: only when
// SENTRY_AUTH_TOKEN is set (release builds / CI) — a plain local build with no
// token is a no-op, so contributors aren't forced to configure Sentry. Requires
// SENTRY_ORG and SENTRY_PROJECT alongside the token.
const uploadsSourceMaps = Boolean(process.env.SENTRY_AUTH_TOKEN);

// Upload renderer source maps to Sentry so minified stack traces symbolicate.
// The maps are deleted after upload so they never ship inside the app; with no
// upload, none are written at all (build.sourcemap below). The release
// workflow refuses a packaged app that carries any .map
// (scripts/verify-no-source-maps.mjs), whichever way one got there.
function sentrySourceMapPlugins(): PluginOption[] {
  if (!uploadsSourceMaps) return [];
  return [
    sentryVitePlugin({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      release: { name: SENTRY_RELEASE },
      sourcemaps: { filesToDeleteAfterUpload: ['dist/**/*.map'] },
    }),
  ];
}

// In dev: externalize all deps (fast rebuilds, node_modules accessible)
// In production: only externalize native/electron modules (bundle everything else into asar)
const mainExternals = isProduction
  ? ['electron', 'better-sqlite3']
  : [
      'electron',
      'better-sqlite3',
      '@sarvinbox/core',
      '@sarvinbox/storage-node',
      'imap',
      'mailparser',
      'turndown',
      'zod',
      'date-fns',
    ];

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    electron([
      {
        // Main process entry
        entry: 'electron/main.ts',
        onstart(options) {
          // `INBOX_DEBUG_PORT=9222 pnpm dev:desktop` opens the RENDERER's
          // inspector so a CPU profile can name the function behind a UI
          // stall. Electron only reads the switch from its own argv, and
          // vite-plugin-electron spawns it for us, so the flag has to be
          // threaded through here; `['.', '--no-sandbox']` is the plugin's
          // own default argv, repeated because passing any argv replaces it.
          // Unset, nothing changes: no port is opened in a normal dev run.
          const port = process.env.INBOX_DEBUG_PORT;
          // `INBOX_USER_DATA_DIR=/some/empty/folder pnpm dev:desktop` runs
          // against that folder instead of the real dev profile, which is how
          // the first-run screens are tested without touching a real mailbox.
          const profileDir = process.env.INBOX_USER_DATA_DIR;
          const extra = [
            ...(port ? [`--remote-debugging-port=${port}`] : []),
            ...(profileDir ? [`--user-data-dir=${resolve(profileDir)}`] : []),
          ];
          options.startup(extra.length > 0 ? ['.', '--no-sandbox', ...extra] : undefined);
        },
        vite: {
          define: definesFor('main', mode),
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: mainExternals,
            },
          },
          plugins: [{
            name: 'copy-schema-sql',
            closeBundle() {
              mkdirSync(resolve(__dirname, 'dist-electron'), { recursive: true });
              copyFileSync(
                resolve(__dirname, '../../packages/storage-node/src/schema.sql'),
                resolve(__dirname, 'dist-electron/schema.sql')
              );
            },
          }],
        },
      },
      {
        // VACUUM worker. A separate entry because it runs on its own thread and
        // is loaded by path at runtime (`new Worker('db-compact.worker.js')`),
        // so it has to exist as its own file beside the main bundle rather than
        // be inlined into it. Same externals: it loads better-sqlite3's native
        // binding, which cannot be bundled.
        entry: 'electron/workers/db-compact.worker.ts',
        onstart() {
          // Deliberately no startup()/reload() — a worker entry rebuilding must
          // not restart the main process or reload the window.
        },
        vite: {
          define: definesFor('worker', mode),
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: mainExternals,
            },
          },
        },
      },
      {
        // Text-only evidence extraction runs outside the main/UI thread. Keep
        // its parser imports in one file so it also runs from app.asar.unpacked.
        entry: 'electron/services/assistant-attachment-extract.worker.ts',
        onstart() {},
        vite: {
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: ['electron', 'better-sqlite3'],
              output: { codeSplitting: false },
            },
          },
        },
      },
      {
        // What runs in an extension's Web Worker, served by the main process from
        // this file (extension-runtime.ts), so it stays inside app.asar: not a
        // `.worker.js`, which asarUnpack would move out from under the asar's
        // integrity check. Bundles everything, because a Worker has no modules to
        // resolve. A test proves nothing in it reaches a Node module.
        entry: 'electron/extension-sandbox/extension-sandbox-guest.ts',
        onstart() {
          // Deliberately no startup()/reload(): this entry rebuilding must not
          // restart the main process or reload the window.
        },
        vite: {
          define: definesFor('worker', mode),
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: [],
              output: { codeSplitting: false },
            },
          },
        },
      },
      {
        // The preload of the page that Worker starts in. Its own entry: it must
        // hold nothing of the app's preload, whose bridge reaches every IPC channel.
        entry: 'electron/extension-sandbox/extension-sandbox-preload.ts',
        onstart() {
          // Same: a new sandbox picks this up on its next start.
        },
        vite: {
          build: {
            outDir: 'dist-electron',
          },
        },
      },
      {
        // Preload script
        entry: 'electron/preload.ts',
        onstart(options) {
          options.reload();
        },
        vite: {
          build: {
            outDir: 'dist-electron',
          },
        },
      },
    ]),
    // MUST precede renderer(): it gives postcss the empty `path`/`fs` its own
    // package.json asks for, beating the Electron plugin's require() shim, which
    // a sandboxed renderer cannot evaluate. See vite/browser-safe-builtins.ts.
    browserSafeBuiltinsPlugin(__dirname),
    renderer(),
    // HARD guard: fail the build if any Node-only module (mailparser / imapflow /
    // nodemailer / better-sqlite3 / …) is pulled into the renderer bundle. Top-
    // level plugins run for the renderer build ONLY, so the Electron main/preload
    // builds (which legitimately use these) are unaffected. This is what stops the
    // "Dynamic require of \"stream\" is not supported" startup crash from shipping.
    forbidNodeOnlyInRenderer(),
    // HARD guard: fail the build if the renderer bundle carries the Google client
    // secret (the configured value, or any "GOCSPX-" string). Renderer-only for
    // the same reason as the guard above; main legitimately holds the secret.
    forbidSecretsInRenderer(rendererForbiddenSecrets(loadBuildEnv(mode, REPO_ROOT))),
    // Inject the app document's Content-Security-Policy (production only).
    // Lives in vite/app-csp.ts — its img-src is load-bearing for the email body
    // iframe, which inherits this policy and can only narrow it.
    injectCspMeta(mode),
    // Keep the Sentry plugin last so it sees the final emitted bundle + maps.
    ...sentrySourceMapPlugins(),
  ],
  define: definesFor('renderer', mode),
  resolve: {
    // Deep-import the renderer-safe SUBPATHS, never the '@sarvinbox/core' barrel
    // (which re-exports imapflow/mailparser/nodemailer and breaks the renderer).
    // Shared with the vitest run and the CI bundle-guard build — see
    // vite/renderer-aliases.ts.
    alias: rendererAliases(__dirname),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Renderer source maps exist only to be uploaded to Sentry, which
    // symbolicates minified stack traces with them; sentrySourceMapPlugins()
    // deletes them after the upload. 'hidden': the shipped bundles carry no
    // `sourceMappingURL` pointing at a file that is gone (Sentry matches by the
    // debug ID its plugin injects). Without an upload there is no reason to
    // write them, and a build that wrote them used to ship them in app.asar.
    // `vite` (dev) serves its own inline maps and is unaffected.
    sourcemap: uploadsSourceMaps ? 'hidden' : false,
    // This is a desktop app — bundles load from local disk, not the network —
    // so the default 500 kB "large chunk" hint is noise. Raise it to keep the
    // build output clean.
    chunkSizeWarningLimit: 3000,
  },
  // Packages installed by `file:` path and edited alongside this app. Without
  // these two, a rebuild of the library is invisible to a running dev server —
  // see vite/linked-packages.ts for why, and why it fails silently.
  optimizeDeps: {
    exclude: linkedDepsToExclude(),
    // ...and the CommonJS packages those linked ones import, which the
    // exclusion above would otherwise leave for the browser to choke on.
    include: linkedCjsDepsToPrebundle(),
  },
  server: {
    port: 5173,
    watch: {
      ignored: linkedDepsToWatch(),
    },
  },
}));
