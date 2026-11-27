import { PlanInputError, digestOf, indexItems, itemCategory, itemContent } from './canonical.mjs';

export function normalizeCategories(categories) {
  if (categories === undefined || categories === null) return null;
  if (!Array.isArray(categories)) {
    throw new PlanInputError('invalid-categories', 'categories must be an array of strings');
  }

  const seen = new Set();
  for (const category of categories) {
    if (typeof category !== 'string' || category.length === 0) {
      throw new PlanInputError('invalid-categories', 'categories must contain non-empty strings');
    }
    if (seen.has(category)) {
      throw new PlanInputError('duplicate-category', `duplicate category ${category}`);
    }
    seen.add(category);
  }
  return [...seen].sort();
}

export function filterItems(byKey, categories, excludedKeys = null) {
  if (!categories && !excludedKeys) return new Map(byKey);
  const scoped = new Map();
  for (const [key, item] of byKey) {
    if (excludedKeys && excludedKeys.has(key)) continue;
    if (categories && !categories.includes(itemCategory(item))) continue;
    scoped.set(key, item);
  }
  return scoped;
}

function keyOrder(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function digestMap(byKey) {
  const rows = [...byKey.entries()]
    .sort(([left], [right]) => keyOrder(left, right))
    .map(([key, item]) => [key, itemContent(item)]);
  return digestOf(rows);
}

export function stateDigest(items, options = {}) {
  const categories = normalizeCategories(options.categories ?? null);
  return digestMap(filterItems(indexItems(items, 'state'), categories));
}
