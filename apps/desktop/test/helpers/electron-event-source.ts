import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const typings = readFileSync(join(dirname(createRequire(import.meta.url).resolve('electron/package.json')), 'electron.d.ts'), 'utf8');

/** Every event Electron's own typings declare for one of its classes. */
function eventsOf(name: string): Set<string> {
  const block = new RegExp(`^  (?:class|interface) ${name} extends [^{]*\\{\\n([\\s\\S]*?)^  \\}`, 'm').exec(typings)?.[1];
  if (!block) throw new Error(`electron.d.ts has no ${name}`);
  return new Set([...block.matchAll(/^ {4}on\(event: '([^']+)'/gm)].map((match) => match[1]!));
}

/**
 * A stand-in for an Electron object that refuses a listener for an event that
 * object never emits. A plain EventEmitter takes any name, so a listener on the
 * wrong object (`session-end` on `app`) passes its test and never fires in the
 * app.
 */
export function electronEventSource(name: 'App' | 'AutoUpdater' | 'BrowserWindow' | 'PowerMonitor'): EventEmitter {
  const events = eventsOf(name);
  const source = new EventEmitter();
  const check = (event: string | symbol): void => {
    if (!events.has(String(event))) throw new Error(`Electron's ${name} has no '${String(event)}' event`);
  };
  const { on, emit } = source;
  source.on = (event, listener) => { check(event); return on.call(source, event, listener); };
  source.emit = (event, ...args) => { check(event); return emit.call(source, event, ...args); };
  return source;
}
