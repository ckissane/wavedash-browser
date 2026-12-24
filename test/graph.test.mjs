import test from "node:test";
import assert from "node:assert/strict";
import { WaveDashGraph } from "../src/core/graph.mjs";

test("WaveDashGraph maintains hierarchy, sequential visits, bookmarks, and shadow potential tabs", () => {
  const g = new WaveDashGraph();
  g.upsertTab({ id: "t1", url: "https://github.com/ckissane/wavedash-browser", title: "WaveDash Repo" });
  g.setActiveTab("t1");
  g.upsertTab({ id: "t2", url: "https://github.com/ckissane/wavedash-browser/issues", title: "WaveDash Issues", parentId: "t1" });
  g.upsertTab({ id: "t3", url: "https://news.ycombinator.com/", title: "Hacker News" });

  // Bounce between t1 and t3 to build visit attraction
  g.setActiveTab("t3");
  g.setActiveTab("t1");
  g.setActiveTab("t3");
  g.setActiveTab("t1");

  const visitEdges = g.getVisitEdges();
  assert.equal(visitEdges.length, 1);
  assert.ok(visitEdges[0].weight > 2, "Expected sequential visit attraction weight > 2");

  // Add bookmarks & shadow big links
  g.setBookmarks([
    { guid: "bm1", url: "https://developer.mozilla.org/en-US/", title: "MDN Docs" },
  ]);
  const shadows = g.setShadowLinks("t1", [
    {
      href: "https://github.com/ckissane/wavedash-browser/pulls",
      text: "Pull Requests",
      area: 28000,
      fontSize: 22,
      headingLevel: 2,
      inViewport: true,
      isCard: true,
      rx: 0.82,
      ry: 0.35,
    },
    {
      // Already open as t2 -> should be filtered out
      href: "https://github.com/ckissane/wavedash-browser/issues",
      text: "Issues",
      area: 28000,
      fontSize: 22,
      inViewport: true,
    },
  ]);

  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].kind, "shadow");
  assert.equal(shadows[0].parentId, "t1");

  g.settle(30);
  const bezel = g.computeBezelLayout({ width: 1440, height: 900, bezelSize: 64 });
  assert.ok(bezel.visible.length >= 2);

  // Removing parent re-parents children cleanly without crashing
  g.upsertTab({ id: "t4", url: "https://github.com/ckissane/wavedash-browser/wiki", title: "Wiki", parentId: "t2" });
  g.removeTab("t2");
  assert.equal(g.nodes.get("t4").parentId, "t1");
});
