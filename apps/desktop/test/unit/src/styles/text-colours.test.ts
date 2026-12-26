import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { describe, expect, it } from 'vitest';

/**
 * The colours of the themes, as numbers.
 *
 * What breaks if this file goes red: words nobody can read. The dark theme's
 * red was made to fill a button, and was also the colour of every error text:
 * why a mail was not sent stood in 2:1 dark red on black.
 */
const DESKTOP = join(__dirname, '../../../..');
const css = readFileSync(join(DESKTOP, 'src/index.css'), 'utf8');

/** The `--name: h s% l%` colours a rule of index.css sets. */
const coloursOf = (selector: string): Record<string, number[]> => {
  const colours: Record<string, number[]> = {};
  postcss.parse(css).walkRules(selector, (rule) => rule.walkDecls(/^--/, ({ prop, value }) => {
    const hsl = /^([\d.]+) ([\d.]+)% ([\d.]+)%$/.exec(value);
    if (hsl) colours[prop.slice(2)] ??= hsl.slice(1).map(Number);
  }));
  return colours;
};

const luminance = ([h, s, l]: number[]): number => {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const value = l / 100 - (s / 100) * Math.min(l / 100, 1 - l / 100) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
};
const contrast = (a: number[], b: number[]): number => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

describe('red text', () => {
  const dark = coloursOf('.dark');

  // THE regression: error texts, Delete icons and refused addresses unreadable in the dark theme.
  it.each(['background', 'card', 'popover', 'muted', 'accent'])('has 4.5:1 on the dark theme\'s %s', (surface) => {
    expect(contrast(dark['destructive-text'], dark[surface])).toBeGreaterThanOrEqual(4.5);
  });

  // Breaks: white on the light red of the text: the words on a Delete button.
  it('leaves the button its own red, under readable words', () => {
    expect(contrast(dark.destructive, dark['destructive-foreground'])).toBeGreaterThanOrEqual(4.5);
  });

  // Breaks: one of the three ways the class is written keeps the red of the button.
  it('is what every text-destructive class means, and no other class', async () => {
    const config = (await import(join(DESKTOP, 'tailwind.config.js'))).default;
    const written = 'text-destructive hover:text-destructive text-destructive/70 text-destructive-foreground bg-destructive border-destructive';
    const { root } = await postcss([tailwindcss({ ...config, content: [{ raw: written }] })]).process('@tailwind utilities', { from: undefined });
    const values: Record<string, string> = {};
    (root as postcss.Root).walkDecls(/color$/, (decl) => { values[(decl.parent as postcss.Rule).selector] = decl.value; });
    expect(values).toEqual({
      '.text-destructive': 'hsl(var(--destructive-text))',
      '.hover\\:text-destructive:hover': 'hsl(var(--destructive-text))',
      '.text-destructive\\/70': 'hsl(var(--destructive-text) / 0.7)',
      '.text-destructive-foreground': 'hsl(var(--destructive-foreground))',
      '.bg-destructive': 'hsl(var(--destructive))',
      '.border-destructive': 'hsl(var(--destructive))',
    });
  });

  // Breaks: a style sheet of our own colours words with the button's red.
  it.each(['styles/chat-view-theme.css', 'components/assistant/assistant-composer.css', 'components/attachment-viewer/attachment-transfer.css'])('is what %s uses for words', (file) => {
    const wrong: string[] = [];
    postcss.parse(readFileSync(join(DESKTOP, 'src', file), 'utf8')).walkDecls(/^(color|--sec-danger)$/, (decl) => {
      if (decl.value.includes('var(--destructive)')) wrong.push(decl.toString());
    });
    expect(wrong).toEqual([]);
  });
});
