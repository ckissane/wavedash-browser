import test from "node:test";
import assert from "node:assert/strict";
import { buildAutocompleteItems, looksLikeUrl, normalizeUrlInput } from "../src/core/autocomplete.mjs";

test("looksLikeUrl identifies domains, schemes, and localhost vs search queries", () => {
  assert.equal(looksLikeUrl("github.com"), true);
  assert.equal(looksLikeUrl("https://news.ycombinator.com/"), true);
  assert.equal(looksLikeUrl("localhost:3000"), true);
  assert.equal(looksLikeUrl("about:preferences"), true);
  assert.equal(looksLikeUrl("force directed graph layout"), false);
  assert.equal(normalizeUrlInput("github.com/ckissane"), "https://github.com/ckissane");
  assert.equal(normalizeUrlInput("localhost:8080"), "http://localhost:8080");
});

test("buildAutocompleteItems ranks open tabs, Places history/bookmarks, and live search suggestions", () => {
  const items = buildAutocompleteItems({
    query: "git",
    openTabs: [
      { id: "tab-1", title: "WaveDash Repo", url: "https://github.com/ckissane/wavedash-browser" },
    ],
    places: [
      { title: "GitHub Dashboard", url: "https://github.com/", frecency: 4200, isBookmark: true },
      { title: "GitLab", url: "https://gitlab.com/", frecency: 800, isBookmark: false },
    ],
    searchSuggestions: ["github", "git rebase interactive"],
    searchEngineName: "Google",
  });

  assert.ok(items.length >= 4);
  assert.ok(items.some((i) => i.kind === "tab" && i.nodeId === "tab-1"));
  assert.ok(items.some((i) => i.kind === "bookmark" && i.url === "https://github.com/"));
  assert.ok(items.some((i) => i.kind === "search" && i.title === "git rebase interactive"));
});
