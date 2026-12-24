/**
 * WaveDash Ctrl+T Command Box Autocomplete Ranking & Formatting Engine.
 * Merges and deduplicates:
 *   1. Open tabs (switch-to-tab)
 *   2. Direct URL navigation (when input looks like a URL/domain)
 *   3. Firefox Places history & bookmarks (ordered by frecency)
 *   4. Default search engine query + live search suggestions
 */

export function looksLikeUrl(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^(https?|about|chrome|file|moz-extension):/i.test(trimmed)) return true;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(trimmed)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+([:/?#].*)?$/i.test(trimmed);
}

export function normalizeUrlInput(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "about:blank";
  if (/^(https?|about|chrome|file|moz-extension):/i.test(trimmed)) {
    return trimmed;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(trimmed) || /^\d{1,3}(\.\d{1,3}){3}/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

export function stripUrlScheme(url) {
  return String(url || "")
    .replace(/^https?:\/\/(www\.)?/i, "")
    .replace(/\/$/, "");
}

function matchScore(queryLower, text) {
  const hay = (text || "").toLowerCase();
  if (!hay || !queryLower) return 0;
  if (hay === queryLower) return 100;
  if (hay.startsWith(queryLower)) return 75;
  const idx = hay.indexOf(queryLower);
  if (idx === -1) return 0;
  // Bonus for word/segment boundary match
  const prev = idx > 0 ? hay[idx - 1] : " ";
  const boundary = /[\s/.\-_?]/.test(prev) ? 20 : 0;
  return Math.max(10, 50 + boundary - idx * 0.4);
}

/**
 * Merges open tabs, places history/bookmarks, and live search suggestions
 * into a deduplicated, ranked list for the Ctrl+T autocomplete popup.
 */
export function buildAutocompleteItems({
  query,
  openTabs = [],
  places = [],
  searchSuggestions = [],
  searchEngineName = "Search",
  maxItems = 8,
}) {
  const raw = (query || "").trim();
  const q = raw.toLowerCase();
  const items = [];
  const seenUrls = new Set();
  const seenSearches = new Set();

  const normKey = (u) => stripUrlScheme(u).toLowerCase();

  // 1. If input is empty, return top frecent places (triggered by Down Arrow)
  if (!q) {
    for (const p of places.slice(0, maxItems)) {
      if (!p.url) continue;
      const key = normKey(p.url);
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
      items.push({
        kind: p.isBookmark ? "bookmark" : "history",
        title: p.title || stripUrlScheme(p.url),
        subtitle: stripUrlScheme(p.url),
        url: p.url,
        fillText: stripUrlScheme(p.url),
        badge: p.isBookmark ? "Bookmark" : "Top Site",
      });
    }
    return items;
  }

  // 2. Direct URL candidate if user typed a URL/domain
  if (looksLikeUrl(raw)) {
    const url = normalizeUrlInput(raw);
    seenUrls.add(normKey(url));
    items.push({
      kind: "url",
      title: stripUrlScheme(url),
      subtitle: url,
      url,
      fillText: stripUrlScheme(url),
      badge: "Visit",
      score: 1000,
    });
  }

  // 3. Matching open tabs (switch-to-tab directly in the FDL!)
  const tabMatches = [];
  for (const tab of openTabs) {
    if (!tab || !tab.url) continue;
    const sTitle = matchScore(q, tab.title);
    const sUrl = matchScore(q, stripUrlScheme(tab.url));
    const best = Math.max(sTitle, sUrl);
    if (best <= 0) continue;
    tabMatches.push({
      kind: "tab",
      nodeId: tab.id,
      title: tab.title || stripUrlScheme(tab.url),
      subtitle: stripUrlScheme(tab.url),
      url: tab.url,
      favicon: tab.favicon || "",
      fillText: stripUrlScheme(tab.url),
      badge: "Switch to Tab",
      score: best + 45,
    });
  }
  tabMatches.sort((a, b) => b.score - a.score);
  for (const m of tabMatches.slice(0, 3)) {
    const key = normKey(m.url);
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    items.push(m);
  }

  // 4. Matching Firefox Places history & bookmarks (weighted by frecency + prefix match)
  const placeMatches = [];
  for (const p of places) {
    if (!p || !p.url) continue;
    const key = normKey(p.url);
    if (seenUrls.has(key)) continue;
    const sTitle = matchScore(q, p.title);
    const sUrl = matchScore(q, key);
    const base = Math.max(sTitle, sUrl);
    const frecencyBoost = Math.min(45, Math.log1p(Math.max(0, p.frecency || 0)) * 5);
    const bmBoost = p.isBookmark ? 12 : 0;
    placeMatches.push({
      kind: p.isBookmark ? "bookmark" : "history",
      title: p.title || key,
      subtitle: key,
      url: p.url,
      fillText: key,
      badge: p.isBookmark ? "Bookmark" : "History",
      score: base + frecencyBoost + bmBoost,
    });
  }
  placeMatches.sort((a, b) => b.score - a.score);
  for (const m of placeMatches.slice(0, 5)) {
    const key = normKey(m.url);
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    items.push(m);
  }

  // 5. Primary search action (if input is not already a direct URL)
  if (!looksLikeUrl(raw)) {
    seenSearches.add(q);
    items.push({
      kind: "search",
      title: raw,
      subtitle: `Search with ${searchEngineName}`,
      query: raw,
      fillText: raw,
      badge: searchEngineName,
      score: 95,
    });
  }

  // 6. Live search suggestions
  for (const sugg of searchSuggestions) {
    const text = String(sugg || "").trim();
    if (!text) continue;
    const low = text.toLowerCase();
    if (seenSearches.has(low)) continue;
    seenSearches.add(low);
    items.push({
      kind: "search",
      title: text,
      subtitle: `${searchEngineName} suggestion`,
      query: text,
      fillText: text,
      badge: "Suggestion",
      score: 60,
    });
  }

  // Sort non-pinned items cleanly: direct URL first, then strong prefix matches / search / suggestions
  items.sort((a, b) => (b.score || 0) - (a.score || 0));
  return items.slice(0, maxItems);
}
