/** `npm run eval:chat -- --category help`: run only one category of cases (cheaper, focused). */

export function categoryFromArgs(argv: string[]): string | undefined {
  const index = argv.indexOf('--category');
  if (index === -1) {
    return undefined;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error('--category needs a value, e.g. --category help');
  }
  return value;
}

export function selectCases<T extends { category: string }>(
  cases: T[],
  category: string | undefined,
): T[] {
  if (category === undefined) {
    return cases;
  }
  const selected = cases.filter((c) => c.category === category);
  if (selected.length === 0) {
    const categories = [...new Set(cases.map((c) => c.category))].sort().join(', ');
    throw new Error(`No cases in category "${category}". Categories: ${categories}.`);
  }
  return selected;
}
