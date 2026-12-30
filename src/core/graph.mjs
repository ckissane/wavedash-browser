/**
 * Unified WaveDash Spatial Graph Store.
 * Maintains the Tab Tree (hierarchy), Sequential Visit Attraction weights,
 * Bookmarks, Shadow Potential Tabs, Semantic Clusters, and Force-Directed coordinates.
 */

import { computeSemanticClusters, extractDomain } from "./semantics.mjs";
import { stepForceLayout } from "./physics.mjs";
import { computeBezelRaycast } from "./raycast.mjs";
import { buildShadowPotentialTabs } from "./shadow-links.mjs";

export class WaveDashGraph {
  constructor() {
    this.nodes = new Map(); // id -> Node
    this.visitEdges = new Map(); // "idA|idB" -> { a, b, weight, lastAt }
    this.similarities = new Map();
    this.clusters = [];
    this.activeTabId = null;
    this.semanticsDirty = true;
    this._spawnCounter = 0;
  }

  _edgeKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  _initialPositionNear(parentId) {
    const idx = ++this._spawnCounter;
    const angle = idx * 2.39996;
    if (parentId && this.nodes.has(parentId)) {
      const parent = this.nodes.get(parentId);
      return {
        x: parent.x + Math.cos(angle) * 110,
        y: parent.y + Math.sin(angle) * 110,
      };
    }
    const radius = 140 + (idx % 5) * 32;
    return {
      x: Math.cos(angle) * radius,
      y: Math.sin(angle) * radius,
    };
  }

  upsertTab({ id, url = "", title = "", favicon = "", parentId = null, keywords = [] }) {
    const existing = this.nodes.get(id);
    if (existing) {
      const semanticChanged =
        existing.url !== url ||
        existing.title !== title ||
        (keywords.length > 0 && keywords.join(",") !== (existing.keywords || []).join(","));
      existing.url = url || existing.url;
      existing.title = title || existing.title || extractDomain(existing.url) || "New Tab";
      if (favicon) existing.favicon = favicon;
      if (keywords && keywords.length > 0) existing.keywords = keywords;
      if (parentId && !existing.parentId && parentId !== id && this.nodes.has(parentId)) {
        existing.parentId = parentId;
      }
      if (semanticChanged) this.semanticsDirty = true;
      return existing;
    }

    const validParent = parentId && parentId !== id && this.nodes.has(parentId) ? parentId : null;
    const pos = this._initialPositionNear(validParent);
    const node = {
      id,
      tabId: id,
      kind: "tab",
      parentId: validParent,
      url,
      title: title || extractDomain(url) || "New Tab",
      favicon,
      keywords: Array.isArray(keywords) ? keywords : [],
      x: pos.x,
      y: pos.y,
      vx: 0,
      vy: 0,
      pinned: false,
      clusterId: null,
      clusterColor: "#8aa8d6",
      clusterLabel: "",
      visitCount: 1,
      createdAt: Date.now(),
      lastVisitedAt: Date.now(),
    };
    this.nodes.set(id, node);
    this.semanticsDirty = true;
    return node;
  }

  removeTab(id) {
    const removed = this.nodes.get(id);
    if (!removed) return;

    // Re-parent direct children to the removed tab's parent to preserve tree structure
    const grandParent = removed.parentId && this.nodes.has(removed.parentId) ? removed.parentId : null;
    for (const node of this.nodes.values()) {
      if (node.parentId === id) {
        if (node.kind === "shadow") {
          this.nodes.delete(node.id);
        } else {
          node.parentId = grandParent;
        }
      }
    }

    this.nodes.delete(id);

    // Prune visit edges touching the removed tab
    for (const [key, edge] of this.visitEdges.entries()) {
      if (edge.a === id || edge.b === id) {
        this.visitEdges.delete(key);
      }
    }

    if (this.activeTabId === id) {
      this.activeTabId = null;
    }
    this.semanticsDirty = true;
  }

  setActiveTab(nextId) {
    const prevId = this.activeTabId;
    if (nextId && this.nodes.has(nextId)) {
      const node = this.nodes.get(nextId);
      node.visitCount = (node.visitCount || 0) + 1;
      node.lastVisitedAt = Date.now();
    }
    if (prevId && nextId && prevId !== nextId && this.nodes.has(prevId) && this.nodes.has(nextId)) {
      this.recordVisitTransition(prevId, nextId);
    }
    this.activeTabId = nextId;
  }

  /**
   * Adds attraction between tabs visited one right after the other,
   * with gentle exponential decay on older transitions.
   */
  recordVisitTransition(fromId, toId, boost = 1.0) {
    if (!fromId || !toId || fromId === toId) return;
    if (!this.nodes.has(fromId) || !this.nodes.has(toId)) return;

    const now = Date.now();
    for (const edge of this.visitEdges.values()) {
      edge.weight *= 0.96;
      if (edge.weight < 0.05) {
        this.visitEdges.delete(this._edgeKey(edge.a, edge.b));
      }
    }

    const key = this._edgeKey(fromId, toId);
    const existing = this.visitEdges.get(key);
    if (existing) {
      existing.weight = Math.min(18, existing.weight + boost);
      existing.lastAt = now;
    } else {
      const [a, b] = fromId < toId ? [fromId, toId] : [toId, fromId];
      this.visitEdges.set(key, { a, b, weight: boost, lastAt: now });
    }
  }

  setBookmarks(bookmarks = [], maxBookmarks = 24) {
    const openUrls = new Set();
    for (const n of this.nodes.values()) {
      if (n.kind === "tab" && n.url) openUrls.add(n.url);
    }

    const incomingIds = new Set();
    const filtered = bookmarks
      .filter((b) => b && b.url && /^https?:\/\//i.test(b.url) && !openUrls.has(b.url))
      .slice(0, maxBookmarks);

    for (const bm of filtered) {
      const id = `bm:${bm.guid || bm.url}`;
      incomingIds.add(id);
      const existing = this.nodes.get(id);
      if (existing) {
        existing.title = bm.title || existing.title;
        existing.url = bm.url;
        if (bm.favicon) existing.favicon = bm.favicon;
      } else {
        const pos = this._initialPositionNear(null);
        this.nodes.set(id, {
          id,
          tabId: null,
          kind: "bookmark",
          parentId: null,
          url: bm.url,
          title: bm.title || extractDomain(bm.url) || "Bookmark",
          favicon: bm.favicon || "",
          keywords: bm.tags || [],
          x: pos.x * 1.35,
          y: pos.y * 1.35,
          vx: 0,
          vy: 0,
          pinned: false,
          clusterId: null,
          clusterColor: "#f6ad55",
          clusterLabel: "",
          createdAt: Date.now(),
        });
      }
    }

    // Remove bookmarks no longer present or now open as real tabs
    for (const [id, node] of this.nodes.entries()) {
      if (node.kind === "bookmark" && !incomingIds.has(id)) {
        this.nodes.delete(id);
      }
    }

    this.semanticsDirty = true;
  }

  setShadowLinks(activeTabId, rawLinks = [], { viewportArea = 1280 * 800, maxShadowTabs = 6 } = {}) {
    // Clear previous shadow nodes belonging to this tab/window
    for (const [id, node] of this.nodes.entries()) {
      if (node.kind === "shadow" && node.parentId === activeTabId) {
        this.nodes.delete(id);
      }
    }

    const active = this.nodes.get(activeTabId);
    if (!active) return [];

    const openUrls = new Set();
    for (const n of this.nodes.values()) {
      if (n.kind === "tab" && n.url) openUrls.add(n.url);
    }

    const shadows = buildShadowPotentialTabs({
      activeTab: active,
      rawLinks,
      openUrls,
      maxShadowTabs,
      viewportArea,
    });

    for (const s of shadows) {
      this.nodes.set(s.id, s);
    }

    this.semanticsDirty = true;
    return shadows;
  }

  pinNode(id, x, y, pinned = true) {
    const node = this.nodes.get(id);
    if (!node) return;
    if (Number.isFinite(x)) node.x = x;
    if (Number.isFinite(y)) node.y = y;
    node.vx = 0;
    node.vy = 0;
    node.pinned = pinned;
  }

  recomputeSemantics() {
    const list = [...this.nodes.values()];
    const { similarities, clusters, nodeClusterMap } = computeSemanticClusters(list);
    this.similarities = similarities;
    this.clusters = clusters;
    for (const node of list) {
      const cluster = nodeClusterMap.get(node.id);
      if (cluster) {
        node.clusterId = cluster.id;
        node.clusterColor = cluster.color;
        node.clusterLabel = cluster.label;
      }
    }
    this.semanticsDirty = false;
  }

  step(dt = 1, physicsConfig) {
    if (this.semanticsDirty) {
      this.recomputeSemantics();
    }
    return stepForceLayout({
      nodes: this.nodes,
      activeNodeId: this.activeTabId,
      visitEdges: [...this.visitEdges.values()],
      similarities: this.similarities,
      dt,
      config: physicsConfig,
    });
  }

  settle(iterations = 24, physicsConfig) {
    if (this.semanticsDirty) {
      this.recomputeSemantics();
    }
    let energy = 0;
    for (let i = 0; i < iterations; i++) {
      energy = this.step(1, physicsConfig);
      if (energy < 0.01) break;
    }
    return energy;
  }

  getHierarchyEdges() {
    const edges = [];
    for (const node of this.nodes.values()) {
      if (node.parentId && this.nodes.has(node.parentId)) {
        edges.push({
          from: node.parentId,
          to: node.id,
          kind: node.kind === "shadow" ? "shadow" : "hierarchy",
        });
      }
    }
    return edges;
  }

  getVisitEdges() {
    return [...this.visitEdges.values()].filter(
      (e) => this.nodes.has(e.a) && this.nodes.has(e.b) && e.weight > 0.1
    );
  }

  computeBezelLayout({
    width,
    height,
    activeNodeId = null,
    bezelSize = 48,
    bezelX = null,
    bezelY = null,
    includeBookmarks = false,
    includeShadow = true,
  }) {
    if (this.semanticsDirty) {
      this.recomputeSemantics();
    }
    return computeBezelRaycast({
      nodes: this.nodes,
      activeNodeId: activeNodeId || this.activeTabId,
      width,
      height,
      bezelSize,
      bezelX,
      bezelY,
      includeBookmarks,
      includeShadow,
    });
  }

  serialize() {
    const positions = {};
    for (const node of this.nodes.values()) {
      if (node.kind === "shadow") continue;
      positions[node.url || node.id] = {
        x: Math.round(node.x * 10) / 10,
        y: Math.round(node.y * 10) / 10,
        pinned: !!node.pinned,
      };
    }
    const visitPairs = [];
    for (const edge of this.visitEdges.values()) {
      const a = this.nodes.get(edge.a);
      const b = this.nodes.get(edge.b);
      if (a?.url && b?.url && edge.weight > 0.15) {
        visitPairs.push({ urlA: a.url, urlB: b.url, weight: Math.round(edge.weight * 100) / 100 });
      }
    }
    return { positions, visitPairs };
  }

  hydrate(snapshot) {
    if (!snapshot) return;
    const byUrl = new Map();
    for (const node of this.nodes.values()) {
      if (node.url) byUrl.set(node.url, node);
    }
    if (snapshot.positions) {
      for (const node of this.nodes.values()) {
        const saved = snapshot.positions[node.url || node.id];
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
          node.x = saved.x;
          node.y = saved.y;
          node.pinned = !!saved.pinned;
        }
      }
    }
    if (Array.isArray(snapshot.visitPairs)) {
      for (const pair of snapshot.visitPairs) {
        const a = byUrl.get(pair.urlA);
        const b = byUrl.get(pair.urlB);
        if (a && b && a.id !== b.id) {
          this.recordVisitTransition(a.id, b.id, pair.weight);
        }
      }
    }
  }
}
