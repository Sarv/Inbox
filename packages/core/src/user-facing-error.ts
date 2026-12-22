// `@sarvinbox/core/user-facing-error` — a separate entry point, so code shared by
// the renderer and the main process (apps/desktop/src/utils/local-calendar.ts)
// can import the class by one package path: the renderer aliases it to this
// module's source, and main resolves it through this package's exports. It has
// no imports, and its brand (`Symbol.for`) is recognised across the copies.
export * from './utils/user-facing-error';
