import { readFileSync } from 'fs';
import { join } from 'path';

import { describe, expect, it } from 'vitest';

import { appearanceCssVars, defaultAppearance } from '../../../../src/appearance/appearance';

/**
 * The CSS half of the appearance feature.
 *
 * What breaks if this file goes red: density silently stops working. The
 * appearance module keeps writing `--row-h` onto <html>, nothing throws, and
 * every message row just ignores it — because the class that reads it was
 * renamed, or the component stopped using the class. The variable and its
 * consumer live in two different languages, so neither a compiler nor a lint
 * rule can notice.
 */
const read = (...parts: string[]) => readFileSync(join(__dirname, '../../../../', ...parts), 'utf8');

const CSS = read('src/index.css');

describe('index.css appearance defaults', () => {
  // Regression: the app must be fully styled on the FIRST paint, before the
  // appearance bootstrap runs — and in any context that never runs it. Every
  // property the module can write needs a default declared here.
  it('declares a default for every custom property the appearance module emits', () => {
    for (const property of Object.keys(appearanceCssVars(defaultAppearance, 'light'))) {
      expect(CSS, `${property} has no default in index.css`).toMatch(
        new RegExp(`^\\s*${property}:`, 'm'),
      );
    }
  });

  it('routes the body font through --app-font', () => {
    expect(CSS).toMatch(/body\s*\{[^}]*font-family:\s*var\(--app-font\)/);
  });

  it('sizes a list row from the density variables', () => {
    expect(CSS).toMatch(/\.list-row\s*\{[^}]*height:\s*var\(--row-h\)/);
    expect(CSS).toMatch(/\.list-row\s*\{[^}]*var\(--row-px\)/);
    expect(CSS).toMatch(/\.list-card\s*\{[^}]*var\(--card-py\)/);
    expect(CSS).toMatch(/\.nav-row\s*\{[^}]*var\(--nav-py\)/);
  });

  // Regression: the preview clamp is the ONLY thing keeping a whole message
  // body out of a list row. Lose the rule and a two-line setting prints
  // paragraphs into the list.
  it('clamps the list preview to --snippet-lines', () => {
    const rule = CSS.slice(CSS.indexOf('.list-snippet {'));
    expect(rule).toMatch(/-webkit-line-clamp:\s*var\(--snippet-lines\)/);
    expect(rule).toMatch(/overflow:\s*hidden/);
  });

  // Regression: "Off" must stop motion, and "System" must defer to the OS. The
  // durations are near-zero rather than `none` so transitionend/animationend
  // still fire — a component that unmounts on one would otherwise hang.
  it('kills animation for reduced motion, and for system under the OS preference', () => {
    expect(CSS).toMatch(/\[data-motion='reduced'\] \*[^{]*\{[^}]*animation-duration:\s*0\.01ms\s*!important/);
    expect(CSS).toMatch(/\[data-motion='reduced'\] \*[^{]*\{[^}]*transition-duration:\s*0\.01ms\s*!important/);
    const media = CSS.slice(CSS.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(media).toMatch(/\[data-motion='system'\] \*/);
    expect(media).not.toMatch(/animation:\s*none/);
  });

  // Regression: a gradient is a background IMAGE. Written as `background-color`
  // the flat accent still works and the gradient option does nothing at all.
  it('paints the primary fill with `background`, not `background-color`', () => {
    const rule = CSS.slice(CSS.indexOf('.brand-fill {'));
    expect(rule).toMatch(/^\.brand-fill\s*\{\s*\n\s*background:\s*var\(--brand-fill\)/);
  });
});

describe('the components that consume the density classes', () => {
  // Regression: these four are the entire surface density controls. A refactor
  // that reinstates the old Tailwind spacing classes leaves the Density setting
  // visibly doing nothing.
  it('uses .list-row for the compact message row', () => {
    expect(read('src/components/email-list/CompactThreadRow.tsx')).toContain('list-row');
  });

  it('uses .list-card for the thread card', () => {
    expect(read('src/components/email-list/ThreadCard.tsx')).toContain('list-card');
  });

  it('uses .nav-row for the sidebar navigation rows', () => {
    expect(read('src/components/Sidebar.tsx')).toContain('nav-row');
  });

  it('uses .brand-fill for the Compose button', () => {
    expect(read('src/components/Sidebar.tsx')).toContain('brand-fill');
  });

  // Regression: the clamp only applies where the class is used. The card is
  // the layout that can show two lines; the settings preview mirrors it so the
  // reader sees the real effect before leaving the screen.
  it('uses .list-snippet for the thread card preview and the settings preview', () => {
    expect(read('src/components/email-list/ThreadCard.tsx')).toContain('list-snippet');
    expect(read('src/components/settings/AppearanceTab.tsx')).toContain('list-snippet');
  });
});

// THE regression (R-34): in the dark theme the Calendar page was grey inside a
// navy window. It keeps its own names for the colours, so they are set apart.
describe('the calendar in the dark theme', () => {
  const darkBlock = (css: string, selector: string) => css.slice(css.indexOf(selector)).split('}')[0]!;
  const valueOf = (block: string, name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1];

  it('has the colours of the app', () => {
    const app = darkBlock(CSS, '.dark {');
    const calendar = darkBlock(read('src/components/calendar/calendar.css'), '.dark .calendar-workspace {');
    for (const name of ['--background', '--foreground', '--card', '--muted', '--muted-foreground', '--border', '--accent']) {
      expect(valueOf(calendar, name), name).toBe(valueOf(app, name));
    }
    expect(valueOf(calendar, '--cal-surface')).toBe('hsl(var(--background))');
    expect(valueOf(calendar, '--cal-canvas')).toBe('hsl(var(--background))');
  });
});
