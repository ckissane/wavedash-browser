/**
 * Mode 1 Bezel Raycaster & Depth Occlusion Culler.
 *
 * Takes all nodes in the force-directed layout relative to the active tab,
 * raycasts them from the center of the viewport onto the 4 edges of the
 * 64px window bezel (top, right, bottom, left), and occludes farther nodes
 * whenever a closer node occupies the same interval on that edge.
 */

export function estimatePillLength(title, { minLength = 94, maxLength = 156 } = {}) {
  const clean = (title || "Tab").trim();
  const est = 40 + Math.min(clean.length, 20) * 5.8;
  return Math.max(minLength, Math.min(maxLength, Math.round(est)));
}

/**
 * Intersect a ray from center (cx, cy) along direction (dx, dy)
 * with the inner viewport rectangle [bezelX, width - bezelX] x [bezelY, height - bezelY].
 * Returns { edge: "top"|"right"|"bottom"|"left", x, y, edgePos, angle }.
 */
export function raycastToEdge(dx, dy, width, height, bezelSize = 64, bezelYOverride = null) {
  const bezelX = typeof bezelSize === "object" ? bezelSize.x : bezelSize;
  const bezelY =
    typeof bezelSize === "object"
      ? bezelSize.y
      : bezelYOverride !== null
        ? bezelYOverride
        : bezelSize;

  const cx = width / 2;
  const cy = height / 2;
  const halfW = Math.max(40, width / 2 - bezelX);
  const halfH = Math.max(40, height / 2 - bezelY);

  // Fallback direction if node sits exactly on origin
  const dirX = Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 ? 0 : dx;
  const dirY = Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 ? -1 : dy;

  const tx = Math.abs(dirX) > 1e-6 ? halfW / Math.abs(dirX) : Infinity;
  const ty = Math.abs(dirY) > 1e-6 ? halfH / Math.abs(dirY) : Infinity;
  const t = Math.min(tx, ty);

  const hitX = cx + dirX * t;
  const hitY = cy + dirY * t;
  const angle = Math.atan2(dirY, dirX);

  if (tx < ty) {
    const edge = dirX > 0 ? "right" : "left";
    return {
      edge,
      x: edge === "left" ? bezelX / 2 : width - bezelX / 2,
      y: hitY,
      edgePos: hitY,
      angle,
    };
  }

  const edge = dirY > 0 ? "bottom" : "top";
  return {
    edge,
    x: hitX,
    y: edge === "top" ? bezelY / 2 : height - bezelY / 2,
    edgePos: hitX,
    angle,
  };
}

/**
 * Raycasts all candidate nodes onto the 4 bezel edges and performs
 * closer-occludes-farther interval culling.
 *
 * Returns {
 *   visible: Array<BezelPill>,
 *   occluded: Array<{ node, occludedById, edge, distance }>,
 *   byEdge: { top: [], right: [], bottom: [], left: [] }
 * }
 */
export function computeBezelRaycast({
  nodes,
  activeNodeId,
  width,
  height,
  bezelSize = 48,
  bezelX = null,
  bezelY = null,
  pillGap = 10,
  cornerPadding = 16,
  includeBookmarks = false,
  includeShadow = true,
}) {
  const bx = bezelX ?? bezelSize;
  const by = bezelY ?? bezelSize;
  const list = Array.isArray(nodes) ? nodes : [...nodes.values()];
  const active = list.find((n) => n.id === activeNodeId) || null;
  const originX = active ? active.x : 0;
  const originY = active ? active.y : 0;

  const candidates = [];
  for (let i = 0; i < list.length; i++) {
    const node = list[i];
    if (node.id === activeNodeId) continue;
    if (node.kind === "bookmark" && !includeBookmarks) continue;
    if (
      node.kind === "shadow" &&
      (!includeShadow || (node.parentId && activeNodeId && node.parentId !== activeNodeId))
    ) {
      continue;
    }

    let dx = node.x - originX;
    let dy = node.y - originY;
    let dist = Math.hypot(dx, dy);

    // Deterministic angular spread if two nodes share exact origin coordinates
    if (dist < 1e-4) {
      const a = (i * 2.39996) % (Math.PI * 2);
      dx = Math.cos(a) * 0.01;
      dy = Math.sin(a) * 0.01;
      dist = 0.01;
    }

    const hit = raycastToEdge(dx, dy, width, height, bx, by);
    const pillLength = estimatePillLength(node.title, {
      minLength: node.kind === "tab" ? 96 : 86,
      maxLength: node.kind === "tab" ? 160 : 140,
    });

    const isHorizontal = hit.edge === "top" || hit.edge === "bottom";
    const axisLen = isHorizontal ? width : height;
    const edgeInset = isHorizontal ? bx : by;
    const minCoord = edgeInset + cornerPadding + pillLength / 2;
    const maxCoord = Math.max(minCoord, axisLen - edgeInset - cornerPadding - pillLength / 2);
    const clampedPos = Math.max(minCoord, Math.min(maxCoord, hit.edgePos));

    // Slight kind tie-breaker only when distances are virtually identical
    const kindRank = node.kind === "tab" ? 0 : node.kind === "shadow" ? 1 : 2;

    candidates.push({
      node,
      edge: hit.edge,
      distance: dist,
      kindRank,
      edgePos: clampedPos,
      pillLength,
      start: clampedPos - pillLength / 2,
      end: clampedPos + pillLength / 2,
      angle: hit.angle,
    });
  }

  // Closest nodes win! Occlude farther nodes that fall behind them on the same edge.
  candidates.sort((a, b) => {
    if (Math.abs(a.distance - b.distance) > 1e-3) {
      return a.distance - b.distance;
    }
    return a.kindRank - b.kindRank;
  });

  const byEdge = { top: [], right: [], bottom: [], left: [] };
  const visible = [];
  const occluded = [];

  for (const cand of candidates) {
    const placedOnEdge = byEdge[cand.edge];
    const blocker = placedOnEdge.find(
      (existing) =>
        cand.start < existing.end + pillGap && cand.end > existing.start - pillGap
    );

    if (blocker) {
      blocker.occludedCount += 1;
      occluded.push({
        node: cand.node,
        occludedById: blocker.id,
        edge: cand.edge,
        distance: cand.distance,
      });
      continue;
    }

    const pill = {
      id: cand.node.id,
      kind: cand.node.kind,
      tabId: cand.node.tabId ?? null,
      url: cand.node.url,
      title: cand.node.title,
      favicon: cand.node.favicon || "",
      clusterColor: cand.node.clusterColor || "#8aa8d6",
      clusterLabel: cand.node.clusterLabel || "",
      edge: cand.edge,
      edgePos: cand.edgePos,
      pillLength: cand.pillLength,
      start: cand.start,
      end: cand.end,
      distance: cand.distance,
      angle: cand.angle,
      occludedCount: 0,
      isDirectChild: cand.node.parentId === activeNodeId,
      isParent: active ? active.parentId === cand.node.id : false,
    };

    placedOnEdge.push(pill);
    visible.push(pill);
  }

  // Normalize relative depth (0 = closest visible, 1 = farthest visible) for subtle visual styling
  const maxDist = visible.reduce((m, p) => Math.max(m, p.distance), 1);
  const minDist = visible.reduce((m, p) => Math.min(m, p.distance), maxDist);
  const span = Math.max(1, maxDist - minDist);
  for (const pill of visible) {
    pill.depthNorm = (pill.distance - minDist) / span;
  }

  return { visible, occluded, byEdge };
}
