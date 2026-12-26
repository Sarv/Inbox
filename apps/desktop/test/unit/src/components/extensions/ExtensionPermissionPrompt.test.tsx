// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import {
  ExtensionPermissionPrompt,
  type PermissionPromptExtension,
} from '../../../../../src/components/extensions/ExtensionPermissionPrompt';
import { cleanup, render } from '../../../../helpers/render';

/**
 * The registry install prompt tells the user what an extension IS, not only
 * what it asks for (CASA audit L-9).
 *
 * What breaks if this file goes red: the consent screen goes back to implying a
 * sandbox. An extension's code runs with full Node in the extension process —
 * it can read the app's database key, mail databases and logs whatever its
 * manifest says — and its permissions only gate the app APIs it can call. A
 * prompt that shows the trust warning only for "sensitive" permissions, or says
 * an extension with none can do "Nothing", tells the user the opposite.
 */

const extension = (permissions: string[]): PermissionPromptExtension => ({
  id: 'com.example.otp',
  name: 'OTP Finder',
  version: '1.2.0',
  author: 'Example',
  description: 'Surfaces verification codes',
  permissions,
  sourceUrl: 'https://example.test/otp',
  download: { url: 'https://example.test/otp.zip', sha256: 'a'.repeat(64), size: 2048 },
});

const mount = (permissions: string[]) =>
  render(<ExtensionPermissionPrompt extension={extension(permissions)} onConfirm={() => {}} onCancel={() => {}} />);

/** The always-on trust notice, as rendered. */
const notice = (view: ReturnType<typeof mount>) => view.find('[role="note"]')?.textContent ?? '';

afterEach(() => cleanup());

describe('ExtensionPermissionPrompt trust notice', () => {
  // Regression (L-9): the warning lived behind `sensitive &&`, so an extension
  // asking for nothing got no warning at all — exactly the one a user would
  // assume is harmless.
  it('says what confines it and what does not, even when it asks for no permissions', () => {
    const view = mount([]);

    expect(notice(view)).toContain('runs in a sandbox');
    expect(notice(view)).toContain('cannot read your files or reach the internet by itself');
    // The honest half: the sandbox limits access, and says nothing about intentions.
    expect(notice(view)).toContain('sending your mail elsewhere');
    expect(notice(view)).toContain('Only install extensions you trust');
  });

  // Regression (L-9): "Nothing — it asks for no permissions at all." and a
  // "will be able to" heading presented the permission list as everything the
  // extension can do.
  it('frames the list as what it asks the app for, not as everything it can do', () => {
    const view = mount([]);
    const text = view.container.textContent ?? '';

    expect(text).toContain('What it asks the app for:');
    expect(text).toContain('No app permissions.');
    expect(text).not.toContain('will be able to');
    expect(text).not.toMatch(/Nothing/);
  });

  // Regression: the notice must not depend on which permissions are present —
  // a low-risk list is no safer than an empty one.
  it('shows the notice for a low-risk list too, without the sensitive line', () => {
    const view = mount(['ui:notify']);

    expect(notice(view)).toContain('runs in a sandbox');
    expect(notice(view)).not.toContain('sensitive permissions');
  });

  // Regression: a sensitive permission still gets called out on top of the
  // notice, so the riskiest grants are not lost in the general warning.
  it('adds the sensitive-permission line when one is asked for', () => {
    const view = mount(['email:read', 'ui:notify']);

    expect(notice(view)).toContain('runs in a sandbox');
    expect(notice(view)).toContain('It also asks for sensitive permissions, marked above.');
  });

  // L-9: the checksum comes from the same registry as the package, so it is
  // not a publisher check. Breaks: a green "Verified download" shield tells
  // the user the extension itself was vetted.
  it('presents the checksum as damage detection, not as verification of the author', () => {
    const view = mount([]);
    const text = view.container.textContent ?? '';

    expect(text).toContain('Download checksum');
    expect(text).toContain('catches a damaged download, not a malicious author');
    expect(text).not.toContain('Verified');
  });

  // network:fetch is enforced since extensions run confined: without it there is no way
  // to the network. Breaks: the prompt goes back to calling a real grant a declaration,
  // and a reader waves through the one permission that lets their mail leave.
  it('describes network access as what it now is, a grant', () => {
    const view = mount(['network:fetch']);
    expect(view.container.textContent).toContain('Send and receive data over the internet');
    expect(view.container.textContent).not.toContain('Says it will');
  });
});

describe('ExtensionPermissionPrompt for an extension that is installed', () => {
  const replace = (replaces: { version: string; grantedPermissions: string[] }, permissions: string[], installing = false) =>
    render(
      <ExtensionPermissionPrompt
        extension={extension(permissions)}
        replaces={replaces}
        installing={installing}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );
  const buttons = (view: ReturnType<typeof mount>) => view.all('button').map((node) => node.textContent?.trim());

  // Regression: an update asked "Install OTP Finder?" with the whole list and no word about
  // which part is new, so the reader either agreed blindly or read what they had agreed to.
  it('names the version it moves to and marks only what is new', () => {
    const view = replace({ version: '1.1.0', grantedPermissions: ['ui:notify'] }, ['email:read', 'ui:notify']);
    const text = view.container.textContent ?? '';

    expect(text).toContain('Update OTP Finder to 1.2.0?');
    expect(text).toContain('v1.1.0 is installed');
    expect(text).toContain('One of these is new, and is marked.');
    expect(buttons(view)).toContain('Update');
    const marked = view.all('span').filter((node) => node.textContent?.trim() === 'New');
    expect(marked).toHaveLength(1);
  });

  // Regression: an update that asks for nothing more still reads like a fresh request.
  it.each([
    [['email:read', 'ui:notify'], 'Nothing new: it already has all of these.'],
    [[], '2 of these are new, and are marked.'],
  ])('says how much of the list is new when it already has %j', (granted, line) => {
    const view = replace({ version: '1.1.0', grantedPermissions: granted }, ['email:read', 'ui:notify']);
    expect(view.container.textContent).toContain(line);
  });

  // Regression: "Update OTP Finder to 1.2.0?" when 1.2.0 is what is installed.
  it('asks to install the same version again when a file of it is missing', () => {
    const view = replace({ version: '1.2.0', grantedPermissions: [] }, []);
    expect(view.container.textContent).toContain('Install OTP Finder again?');
    expect(view.container.textContent).toContain('Part of the installed copy is missing');
    expect(buttons(view)).toContain('Install again');
  });

  // Regression: "Installing..." while an update runs.
  it('says it is updating while it does', () => {
    const view = replace({ version: '1.1.0', grantedPermissions: [] }, [], true);
    expect(buttons(view)).toContain('Updating...');
  });

  // Regression: a first install says "Update" or marks its whole list as new.
  it('keeps a first install as it was', () => {
    const view = mount(['email:read']);
    expect(view.container.textContent).toContain('Install OTP Finder?');
    expect(view.all('span').some((node) => node.textContent?.trim() === 'New')).toBe(false);
  });
});

describe('ExtensionPermissionPrompt when the install fails', () => {
  // Regression: the reason was the last thing in the scrolling list, below the fold of a long
  // one, so pressing Install looked like nothing happened and was pressed again.
  it('says so outside the scrolling part, right above the buttons', () => {
    const view = render(
      <ExtensionPermissionPrompt extension={extension(['email:read'])} error="It could not start." onConfirm={() => {}} onCancel={() => {}} />
    );
    const alert = view.find('[role="alert"]')!;

    expect(alert.textContent).toBe('It could not start.');
    expect(alert.closest('.overflow-y-auto')).toBeNull();
    const footer = alert.nextElementSibling;
    expect(Array.from(footer?.querySelectorAll('button') ?? []).map((node) => node.textContent?.trim())).toEqual(['Cancel', 'Install']);
  });
});
