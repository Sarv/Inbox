import { fnv1a32Hex } from './fnv1a';

/**
 * The tag an AI category is stored under on a message, made from the name the user gave
 * it. The name is what they see; this never is.
 */

/** 'Travel plans' is 'travel_plans'; '' for a name with no Latin letter or digit in it. */
export function categorySlug(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_/, '').replace(/_$/, '');
}

const GENERATED = 'category_';

/** For a name that gives no slug of its own (Hindi, Arabic), or one that means something else. */
export function generatedCategorySlug(name: string): string {
  return `${GENERATED}${fnv1a32Hex(name.normalize('NFC').toLowerCase())}`;
}

/** Whether a slug says nothing to a reader, so that the category's name has to go with it. */
export const isGeneratedCategorySlug = (slug: string): boolean => /^category_[0-9a-f]{8}$/.test(slug);
