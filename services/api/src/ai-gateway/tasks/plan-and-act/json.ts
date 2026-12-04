/**
 * Parses a model reply that must be ONE JSON object. Whitespace and a single
 * ```json fence are tolerated (models often add one); anything else —
 * surrounding text, arrays, invalid JSON — returns undefined.
 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text.trim());
  const body = fenced?.[1] ?? text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}
