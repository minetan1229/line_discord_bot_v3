export const AUTOCOMPLETE_LIMIT = 25;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const THIRTY_DAYS_MS = 30 * DAY_MS;
export const FIVE_MINUTES_MS = 5 * 60 * 1000;

export function escapeLikePattern(query: string): string {
  return query.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function buildContainsLikePattern(query: string): string {
  return `%${escapeLikePattern(query)}%`;
}
