import test from "node:test";
import assert from "node:assert/strict";
import { raycastToEdge, computeBezelRaycast } from "../src/core/raycast.mjs";

test("raycastToEdge hits all four bezel edges accurately", () => {
  const W = 1200;
  const H = 800;
  assert.equal(raycastToEdge(0, -100, W, H, 64).edge, "top");
  assert.equal(raycastToEdge(0, 100, W, H, 64).edge, "bottom");
  assert.equal(raycastToEdge(-100, 0, W, H, 64).edge, "left");
  assert.equal(raycastToEdge(100, 0, W, H, 64).edge, "right");
});

test("closer tabs occlude farther tabs along the same ray on the bezel", () => {
  const nodes = [
    { id: "active", kind: "tab", title: "Current", x: 0, y: 0 },
    { id: "near-top", kind: "tab", title: "Near Top", x: 0, y: -120 },
    { id: "far-top", kind: "tab", title: "Far Top", x: 5, y: -520 },
    { id: "left-tab", kind: "tab", title: "Left Tab", x: -200, y: 0 },
    { id: "right-shadow", kind: "shadow", title: "Big Link", x: 180, y: 10 },
    { id: "bottom-bm", kind: "bookmark", title: "Saved Bookmark", x: 0, y: 160 },
  ];

  const result = computeBezelRaycast({
    nodes,
    activeNodeId: "active",
    width: 1280,
    height: 800,
    bezelSize: 64,
  });

  const visibleIds = new Set(result.visible.map((p) => p.id));
  assert.ok(visibleIds.has("near-top"), "Closer tab should be visible");
  assert.ok(!visibleIds.has("far-top"), "Farther tab along same ray should be occluded");
  assert.ok(visibleIds.has("left-tab"), "Left tab should be visible");
  assert.ok(visibleIds.has("right-shadow"), "Right shadow potential tab should be visible");
  assert.ok(!visibleIds.has("bottom-bm"), "Bookmarks should not appear in the bezel ring by default");

  const nearPill = result.visible.find((p) => p.id === "near-top");
  assert.equal(nearPill.edge, "top");
  assert.equal(nearPill.occludedCount, 1);
  assert.equal(result.occluded.length, 1);
  assert.equal(result.occluded[0].node.id, "far-top");
  assert.equal(result.occluded[0].occludedById, "near-top");
});
