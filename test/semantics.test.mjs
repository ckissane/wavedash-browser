import test from "node:test";
import assert from "node:assert/strict";
import { computeSemanticClusters, cosineSimilarity, buildSemanticVectors } from "../src/core/semantics.mjs";

test("semantically similar tabs cluster together and dissimilar tabs separate", () => {
  const nodes = [
    { id: "t1", url: "https://github.com/mozilla/gecko-dev", title: "Mozilla Gecko Dev Repository" },
    { id: "t2", url: "https://developer.mozilla.org/en-US/docs/Web/API", title: "MDN Web Docs Mozilla API" },
    { id: "t3", url: "https://www.youtube.com/watch?v=abc", title: "Lofi Hip Hop Radio Music Stream" },
    { id: "t4", url: "https://open.spotify.com/playlist/123", title: "Chill Music Playlist Radio" },
  ];

  const vectors = buildSemanticVectors(nodes);
  const devSim = cosineSimilarity(vectors.get("t1"), vectors.get("t2"));
  const mediaSim = cosineSimilarity(vectors.get("t3"), vectors.get("t4"));
  const crossSim = cosineSimilarity(vectors.get("t1"), vectors.get("t3"));

  assert.ok(devSim > crossSim, `Expected dev similarity (${devSim}) > cross similarity (${crossSim})`);
  assert.ok(mediaSim > crossSim, `Expected media similarity (${mediaSim}) > cross similarity (${crossSim})`);

  const { nodeClusterMap } = computeSemanticClusters(nodes, { threshold: 0.2 });
  assert.equal(nodeClusterMap.get("t1").id, nodeClusterMap.get("t2").id);
  assert.equal(nodeClusterMap.get("t3").id, nodeClusterMap.get("t4").id);
  assert.notEqual(nodeClusterMap.get("t1").id, nodeClusterMap.get("t3").id);
});
