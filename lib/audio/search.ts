/**
 * Pure text normalization, tokenization and prefix-key helpers for audio library search (Section 3).
 * Uses zero external imports so tests run directly under Node.
 */

export const MAX_SEARCH_QUERY_LENGTH = 100;
export const MAX_SEARCH_TOKENS = 12;
export const MAX_KEY_PREFIX_LENGTH = 15;

export function normalizeText(s: string): string {
  return s
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function tokenize(s: string): string[] {
  const norm = normalizeText(s);
  if (!norm) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of norm.split(' ')) {
    if (part.length < 2 || seen.has(part)) continue;
    seen.add(part);
    out.push(part);
    if (out.length >= MAX_SEARCH_TOKENS) break;
  }
  return out;
}

export function buildSearchKeys(tokens: string[]): string[] {
  const seen = new Set<string>();
  for (const token of tokens) {
    const maxLen = Math.min(token.length, MAX_KEY_PREFIX_LENGTH);
    for (let len = 2; len <= maxLen; len++) {
      seen.add(token.slice(0, len));
    }
  }
  return [...seen];
}

export function buildAssetSearchFields(title: string, artist: string): {
  searchTokens: string[];
  searchKeys: string[];
} {
  const searchTokens = tokenize(`${title} ${artist}`);
  const searchKeys = buildSearchKeys(searchTokens);
  return { searchTokens, searchKeys };
}

/**
 * Picks the longest query token (first on ties) and caps it at 15 characters for Firestore `array-contains`.
 */
export function selectPrimaryQueryKey(queryTokens: string[]): string {
  let best = '';
  for (const token of queryTokens) {
    if (token.length > best.length) best = token;
  }
  return best.slice(0, MAX_KEY_PREFIX_LENGTH);
}

/**
 * In-memory post-filter: every query token must be a prefix of at least one asset token.
 */
export function matchesQueryTokens(assetTokens: unknown, queryTokens: string[]): boolean {
  if (queryTokens.length === 0) return true;
  if (!Array.isArray(assetTokens)) return false;
  const normalizedAssetTokens = assetTokens.filter((t): t is string => typeof t === 'string');
  return queryTokens.every((qt) => normalizedAssetTokens.some((at) => at.startsWith(qt)));
}
