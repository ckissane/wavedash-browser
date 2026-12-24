/**
 * Shadow Potential Tabs ("big links") scoring and projection.
 * Converts prominent links observed on the active webpage into
 * shadow potential tab nodes in the WaveDash spatial graph.
 */

export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

export function scoreBigLink(link, viewportArea = 1280 * 800) {
  if (!link || !link.href) return 0;
  const text = (link.text || "").trim();
  if (text.length < 2) return 0;

  const area = Math.max(0, Number(link.area) || 0);
  const areaRatio = Math.min(0.25, area / Math.max(1, viewportArea));
  const fontSize = Math.max(10, Math.min(48, Number(link.fontSize) || 14));
  const headingBonus = link.headingLevel
    ? Math.max(0.4, (7 - Number(link.headingLevel)) * 0.45)
    : 0;
  const cardBonus = link.isCard ? 1.15 : 0;
  const ctaBonus = link.isCTA ? 0.95 : 0;
  const visibleBonus = link.inViewport ? 1.35 : 0.45;
  const imageBonus = link.hasImage ? 0.8 : 0;

  // Prefer concise, meaningful labels (penalize giant paragraph anchors)
  const textQuality =
    text.length >= 4 && text.length <= 72 ? 1.0 : text.length <= 120 ? 0.72 : 0.45;

  return (
    (areaRatio * 48 + (fontSize - 12) * 0.14 + headingBonus + cardBonus + ctaBonus + imageBonus) *
    visibleBonus *
    textQuality
  );
}

/**
 * Selects top prominent "big links" as shadow potential tabs,
 * excluding links already open as real tabs or matching the active page.
 */
export function buildShadowPotentialTabs({
  activeTab,
  rawLinks = [],
  openUrls = new Set(),
  maxShadowTabs = 6,
  viewportArea = 1280 * 800,
}) {
  if (!activeTab || !Array.isArray(rawLinks) || rawLinks.length === 0) return [];

  const activeNorm = normalizeUrl(activeTab.url);
  const seen = new Set();
  if (activeNorm) seen.add(activeNorm);
  for (const u of openUrls) {
    const n = normalizeUrl(u);
    if (n) seen.add(n);
  }

  const scored = [];
  for (const raw of rawLinks) {
    const href = normalizeUrl(raw.href);
    if (!href || seen.has(href)) continue;
    const score = scoreBigLink(raw, viewportArea);
    if (score < 0.75) continue;
    seen.add(href);
    scored.push({
      href,
      title: (raw.text || "").trim().replace(/\s+/g, " ").slice(0, 56),
      score,
      rx: Number.isFinite(raw.rx) ? raw.rx : 0.5, // normalized viewport X [0..1]
      ry: Number.isFinite(raw.ry) ? raw.ry : 0.5, // normalized viewport Y [0..1]
      favicon: raw.favicon || "",
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, maxShadowTabs);

  return top.map((item, idx) => {
    // Derive an intuitive initial direction from where the big link appeared on screen,
    // falling back to golden-angle distribution if clustered near center.
    let dx = item.rx - 0.5;
    let dy = item.ry - 0.5;
    if (Math.hypot(dx, dy) < 0.08) {
      const angle = idx * 2.39996 + 0.45;
      dx = Math.cos(angle);
      dy = Math.sin(angle);
    }
    const len = Math.hypot(dx, dy) || 1;
    const orbitDist = 132 + idx * 14;

    return {
      id: `shadow:${activeTab.id}:${idx}:${item.href}`,
      kind: "shadow",
      parentId: activeTab.id,
      url: item.href,
      title: item.title || item.href,
      favicon: item.favicon,
      prominence: item.score,
      x: (activeTab.x || 0) + (dx / len) * orbitDist,
      y: (activeTab.y || 0) + (dy / len) * orbitDist,
      vx: 0,
      vy: 0,
      pinned: false,
      keywords: [item.title],
    };
  });
}
