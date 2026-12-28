import { describe, expect, it } from 'vitest';

import { buildCategorizationPrompt } from '../../../src/agent/categorization-utils';
import { categorySlug, generatedCategorySlug, isGeneratedCategorySlug } from '../../../src/utils/category-slug';

// The tag a category is stored under. What breaks if this goes red: a category cannot be
// added because of its name, or the AI is asked about a category it cannot identify.
describe('category slugs', () => {
  it('makes one from the letters and digits of a name', () => {
    expect(['Travel plans', ' Needs-Response! ', 'Réunion', 'Q3 2026', '_'].map(categorySlug))
      .toEqual(['travel_plans', 'needs_response', 'reunion', 'q3_2026', '']);
  });

  // Breaks: a Hindi name gives nothing, and nothing says so.
  it('has none for a name in another script, which gets a generated one', () => {
    expect(categorySlug('यात्रा')).toBe('');
    const slug = generatedCategorySlug('यात्रा');
    expect(isGeneratedCategorySlug(slug)).toBe(true);
    expect(generatedCategorySlug('यात्रा')).toBe(slug);
    expect(isGeneratedCategorySlug('category_plans')).toBe(false);
  });

  // Breaks: the model sees "category_1a2b3c4d" and never uses the category.
  it('names a generated one to the AI, and leaves the text for every other as it was', () => {
    const slug = generatedCategorySlug('यात्रा');
    const prompt = buildCategorizationPrompt([{ slug, name: 'यात्रा', prompt: 'Trips.' }, { slug: 'travel', name: 'Travel', prompt: 'Flights.' }], 'me@example.test');
    expect(prompt).toContain(`1. ${slug}:\nName: यात्रा\nTrips.`);
    expect(prompt).toContain('2. travel:\nFlights.');
  });
});
