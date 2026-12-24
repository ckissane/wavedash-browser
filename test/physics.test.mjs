import test from "node:test";
import assert from "node:assert/strict";
import { stepForceLayout } from "../src/core/physics.mjs";

test("hierarchy connections pull child tabs closer to parent tabs", () => {
  const nodes = [
    { id: "parent", kind: "tab", parentId: null, x: 0, y: 0, vx: 0, vy: 0, pinned: true },
    { id: "child", kind: "tab", parentId: "parent", x: 500, y: 0, vx: 0, vy: 0, pinned: false },
    { id: "unrelated", kind: "tab", parentId: null, x: 500, y: 80, vx: 0, vy: 0, pinned: false },
  ];

  for (let i = 0; i < 60; i++) {
    stepForceLayout({ nodes, activeNodeId: "parent", dt: 1 });
  }

  const dChild = Math.hypot(nodes[1].x - nodes[0].x, nodes[1].y - nodes[0].y);
  const dUnrelated = Math.hypot(nodes[2].x - nodes[0].x, nodes[2].y - nodes[0].y);
  assert.ok(dChild < dUnrelated, `Expected child (${dChild}) closer to parent than unrelated (${dUnrelated})`);
});

test("sequential visit attraction pulls frequently alternating tabs together", () => {
  const nodes = [
    { id: "a", kind: "tab", parentId: null, x: -300, y: 0, vx: 0, vy: 0, pinned: false },
    { id: "b", kind: "tab", parentId: null, x: 300, y: 0, vx: 0, vy: 0, pinned: false },
    { id: "c", kind: "tab", parentId: null, x: 0, y: 300, vx: 0, vy: 0, pinned: false },
  ];

  const visitEdges = [{ a: "a", b: "b", weight: 6 }];
  for (let i = 0; i < 80; i++) {
    stepForceLayout({ nodes, visitEdges, dt: 1 });
  }

  const distAB = Math.hypot(nodes[0].x - nodes[1].x, nodes[0].y - nodes[1].y);
  const distAC = Math.hypot(nodes[0].x - nodes[2].x, nodes[0].y - nodes[2].y);
  assert.ok(distAB < distAC, `Expected alternating tabs a-b (${distAB}) closer than a-c (${distAC})`);
});
