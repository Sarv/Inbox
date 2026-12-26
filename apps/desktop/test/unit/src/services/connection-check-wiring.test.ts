import { readFileSync } from 'fs';
import { resolve } from 'path';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * connection-check.test.ts proves what the check does; nothing there notices
 * when App stops using it. App itself is not mounted in a test (it starts the
 * whole window), so these read its source.
 */

const APP = resolve(__dirname, '../../../../src/App.tsx');
const source = ts.createSourceFile(APP, readFileSync(APP, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const all = <T extends ts.Node>(root: ts.Node, is: (node: ts.Node) => node is T): T[] => {
  const found: T[] = [];
  const visit = (node: ts.Node) => { if (is(node)) found.push(node); ts.forEachChild(node, visit); };
  visit(root);
  return found;
};
const callsTo = (name: string) => all(source, ts.isCallExpression).filter((call) => call.expression.getText() === name);
/** Where `name`, as `at` sees it, was read from the store as the account on screen. */
const accountRead = (name: string, at: ts.Node) => all(source, ts.isVariableDeclaration).filter((declaration) => {
  const text = declaration.getText().replace(/\s+/g, ' ');
  const reads = text === `${name} = useEmailStore.getState().activeAccountId`
    || text === `{ activeAccountId: ${name} } = useEmailStore.getState()`;
  const scope = ts.findAncestor(declaration, ts.isBlock);
  return reads && scope !== undefined && ts.findAncestor(at, (node) => node === scope) !== undefined;
}).at(-1); // the innermost one, which is the one `at` sees

describe('App and the connection check', () => {
  // Breaks: nothing asks "still connected?" after a wake, a focus, a network change
  // or by the clock, and Cmd/Ctrl+R reloads the window: the mailbox stays down.
  it('starts it once, on every mount, and stops it with the window', () => {
    const app = source.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === 'App');
    // A statement of App itself: not inside a condition or another effect.
    const own = app!.body!.statements.map((statement) => statement.getText().replace(/\s+/g, ' '));
    expect(own.filter((text) => text === 'useEffect(() => connectionCheck.start(), []);')).toHaveLength(1);
    expect(callsTo('connectionCheck.start')).toHaveLength(1);
  });

  // Breaks: a start-up connect that fails after the user opened another account
  // marks that one, connected and well, as disconnected.
  it('reports a failed start for the account it was started for', () => {
    const [report, ...more] = callsTo('connectionCheck.startFailed');
    expect(more).toEqual([]);
    const read = accountRead(report.arguments[1].getText(), report);
    const connect = callsTo('connect').find((call) => call.arguments[1]?.getText().includes('automatic: true'));
    expect(read, 'the account id is read from the store').toBeDefined();
    expect(connect, 'the start-up connect is an automatic one').toBeDefined();
    expect(read!.getEnd()).toBeLessThan(connect!.getStart());
  });

  // Changed deliberately: the eight-second wait, and which account a drop is
  // about, moved out of App into the check (connection-check.test.ts proves
  // both). Breaks: the bar says "Live" while the server is gone, or
  // "Reconnecting…" after a refused password, because nobody told the check.
  it('tells it every report of main, in the callback the report comes in', () => {
    const told = (event: string, call: string) => {
      const [listener, ...more] = callsTo(`window.electronAPI?.imap?.${event}`);
      expect(more).toEqual([]);
      const inside = all(listener.arguments[0], ts.isCallExpression).map((node) => node.getText().replace(/\s+/g, ' '));
      expect(inside.filter((text) => text.startsWith('connectionCheck.'))).toEqual([expect.stringContaining(call)]);
    };
    told('onDisconnected', 'connectionCheck.dropped(false)');
    told('onReconnecting', 'connectionCheck.dropped(true)');
    told('onReconnected', 'connectionCheck.recovered()');
    told('onAuthError', 'connectionCheck.refused({ needsReauth: true })');
    told('onSecurityError', 'connectionCheck.refused({ connectionSecurityIssue: message');
  });
});
