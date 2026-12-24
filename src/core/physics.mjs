/**
 * 2D Force-Directed Layout Engine for WaveDash Browser.
 * Combines:
 *   1. Pairwise node repulsion + collision separation
 *   2. Hierarchy tree parent-child springs
 *   3. Sequential visit-transition attraction (tabs visited back-to-back pull together)
 *   4. Semantic similarity attraction (topically similar tabs cluster together)
 *   5. Soft shadow-link orbital springs around the active tab
 */

export const DEFAULT_PHYSICS_CONFIG = {
  repulsion: 48000,
  softening: 480,
  centerGravity: 0.0045,
  hierarchyStrength: 0.095,
  hierarchyRestLength: 195,
  visitAttractionStrength: 0.072,
  visitRestLength: 175,
  semanticAttractionStrength: 0.036,
  semanticRestLength: 235,
  shadowOrbitStrength: 0.095,
  shadowOrbitRadius: 190,
  collisionRadiusTab: 102,
  collisionRadiusBookmark: 74,
  collisionRadiusShadow: 76,
  damping: 0.84,
  maxVelocity: 28,
};

function getCollisionRadius(node, cfg) {
  if (node.kind === "shadow") return cfg.collisionRadiusShadow;
  if (node.kind === "bookmark") return cfg.collisionRadiusBookmark;
  return cfg.collisionRadiusTab;
}

/**
 * Advances the force-directed simulation by one step.
 * Mutates node.x, node.y, node.vx, node.vy in place for speed.
 * Returns total kinetic energy so callers can sleep/idle if settled.
 */
export function stepForceLayout({
  nodes,
  activeNodeId = null,
  visitEdges = [],
  similarities = new Map(),
  dt = 1,
  config = DEFAULT_PHYSICS_CONFIG,
}) {
  const cfg = { ...DEFAULT_PHYSICS_CONFIG, ...config };
  const list = Array.isArray(nodes) ? nodes : [...nodes.values()];
  const count = list.length;
  if (count === 0) return 0;

  const byId = new Map();
  const fx = new Float64Array(count);
  const fy = new Float64Array(count);
  const indexById = new Map();

  for (let i = 0; i < count; i++) {
    const n = list[i];
    byId.set(n.id, n);
    indexById.set(n.id, i);
    if (!Number.isFinite(n.x)) n.x = (Math.cos(i * 2.39996) * 80);
    if (!Number.isFinite(n.y)) n.y = (Math.sin(i * 2.39996) * 80);
    if (!Number.isFinite(n.vx)) n.vx = 0;
    if (!Number.isFinite(n.vy)) n.vy = 0;
  }

  // 1. Pairwise repulsion, collision resolution, and semantic attraction
  for (let i = 0; i < count; i++) {
    const a = list[i];
    const radA = getCollisionRadius(a, cfg);
    for (let j = i + 1; j < count; j++) {
      const b = list[j];
      const radB = getCollisionRadius(b, cfg);

      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let distSq = dx * dx + dy * dy;

      // Break exact overlap deterministically
      if (distSq < 0.01) {
        const angle = ((i * 31 + j * 17) % 360) * (Math.PI / 180);
        dx = Math.cos(angle) * 2;
        dy = Math.sin(angle) * 2;
        distSq = 4;
      }

      const dist = Math.sqrt(distSq);
      const nx = dx / dist;
      const ny = dy / dist;

      // Repulsion (slightly gentler for bookmarks/shadows so they don't blow open tabs away)
      const kindScale =
        (a.kind === "tab" ? 1 : 0.62) * (b.kind === "tab" ? 1 : 0.62);
      const repForce = (cfg.repulsion * kindScale) / (distSq + cfg.softening);
      fx[i] -= nx * repForce;
      fy[i] -= ny * repForce;
      fx[j] += nx * repForce;
      fy[j] += ny * repForce;

      // Overlap collision push
      const minDist = radA + radB + 12;
      if (dist < minDist) {
        const overlap = (minDist - dist) * 0.22;
        fx[i] -= nx * overlap;
        fy[i] -= ny * overlap;
        fx[j] += nx * overlap;
        fy[j] += ny * overlap;
      }

      // Semantic attraction
      const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      const sim = similarities.get(key) || 0;
      if (sim > 0.14) {
        const targetDist = cfg.semanticRestLength * (1.2 - sim * 0.55);
        const pull = (dist - targetDist) * cfg.semanticAttractionStrength * sim;
        if (pull > 0) {
          fx[i] += nx * pull;
          fy[i] += ny * pull;
          fx[j] -= nx * pull;
          fy[j] -= ny * pull;
        }
      }
    }
  }

  // 2. Hierarchy tree parent-child springs (strong structural connections)
  for (let i = 0; i < count; i++) {
    const child = list[i];
    if (!child.parentId) continue;
    const pIdx = indexById.get(child.parentId);
    if (pIdx === undefined) continue;
    const parent = list[pIdx];

    const dx = child.x - parent.x;
    const dy = child.y - parent.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = dx / dist;
    const ny = dy / dist;

    if (child.kind === "shadow") {
      // Shadow potential tabs orbit gently around their parent (active tab)
      const delta = dist - cfg.shadowOrbitRadius;
      const force = delta * cfg.shadowOrbitStrength;
      fx[i] -= nx * force;
      fy[i] -= ny * force;
      // Very light reaction on parent so shadow links don't shove real tabs
      fx[pIdx] += nx * force * 0.08;
      fy[pIdx] += ny * force * 0.08;
    } else {
      const delta = dist - cfg.hierarchyRestLength;
      const force = delta * cfg.hierarchyStrength;
      fx[i] -= nx * force;
      fy[i] -= ny * force;
      fx[pIdx] += nx * force * 0.55;
      fy[pIdx] += ny * force * 0.55;
    }
  }

  // 3. Sequential visit-transition attraction (tabs visited one after the other)
  for (const edge of visitEdges) {
    const idxA = indexById.get(edge.a);
    const idxB = indexById.get(edge.b);
    if (idxA === undefined || idxB === undefined || idxA === idxB) continue;
    const a = list[idxA];
    const b = list[idxB];
    const weight = Math.max(0, edge.weight || 0);
    if (weight <= 0.01) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = dx / dist;
    const ny = dy / dist;

    const strengthFactor = Math.log1p(weight);
    const rest = Math.max(78, cfg.visitRestLength - Math.min(30, strengthFactor * 8));
    const delta = dist - rest;
    if (delta > 0) {
      const force = delta * cfg.visitAttractionStrength * strengthFactor;
      fx[idxA] += nx * force;
      fy[idxA] += ny * force;
      fx[idxB] -= nx * force;
      fy[idxB] -= ny * force;
    }
  }

  // 4. Gentle gravity toward origin (or active tab anchor bias) + integration
  const clampedDt = Math.max(0.25, Math.min(2.0, dt));
  let energy = 0;

  for (let i = 0; i < count; i++) {
    const n = list[i];
    if (n.pinned) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }

    const gravity = n.id === activeNodeId ? cfg.centerGravity * 1.45 : cfg.centerGravity;
    fx[i] -= n.x * gravity;
    fy[i] -= n.y * gravity;

    n.vx = (n.vx + fx[i] * clampedDt) * cfg.damping;
    n.vy = (n.vy + fy[i] * clampedDt) * cfg.damping;

    const speed = Math.hypot(n.vx, n.vy);
    if (speed > cfg.maxVelocity) {
      const scale = cfg.maxVelocity / speed;
      n.vx *= scale;
      n.vy *= scale;
    }

    n.x += n.vx * clampedDt;
    n.y += n.vy * clampedDt;
    energy += n.vx * n.vx + n.vy * n.vy;
  }

  return energy / count;
}
