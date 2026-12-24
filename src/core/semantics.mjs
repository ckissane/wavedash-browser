/**
 * Lightweight zero-dependency semantic vectorizer & clustering engine
 * for WaveDash Browser's spatial tab tree.
 */

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "com", "for", "from",
  "has", "have", "he", "how", "http", "https", "in", "index", "into", "is",
  "it", "its", "net", "new", "of", "on", "or", "org", "page", "php", "html",
  "htm", "tab", "that", "the", "this", "to", "was", "were", "what", "when",
  "where", "which", "who", "will", "with", "www", "you", "your", "about",
  "home", "login", "sign", "app", "web", "en", "us", "io", "co",
]);

const TOPIC_HINTS = {
  dev: [
    "github", "gitlab", "stackoverflow", "npmjs", "crates", "rust", "python",
    "javascript", "typescript", "mozilla", "mdn", "docker", "kubernetes",
    "linux", "kernel", "api", "sdk", "docs", "documentation", "code", "git",
    "commit", "pull", "issue", "firefox", "gecko", "browser", "terminal",
  ],
  ai: [
    "openai", "anthropic", "claude", "gemini", "huggingface", "arxiv", "llm",
    "model", "neural", "transformer", "pytorch", "machine", "learning", "deep",
    "inference", "agent", "benchmark",
  ],
  media: [
    "youtube", "twitch", "spotify", "netflix", "vimeo", "soundcloud", "video",
    "music", "watch", "stream", "podcast", "playlist", "episode", "movie",
  ],
  social: [
    "reddit", "twitter", "x", "bluesky", "mastodon", "hackernews", "ycombinator",
    "discord", "slack", "linkedin", "instagram", "threads", "forum", "comment",
  ],
  knowledge: [
    "wikipedia", "britannica", "scholar", "nature", "science", "research",
    "paper", "study", "wiki", "encyclopedia", "journal", "math", "physics",
  ],
  shopping: [
    "amazon", "ebay", "etsy", "shopify", "store", "shop", "cart", "price",
    "buy", "deal", "product", "review", "order",
  ],
  work: [
    "google", "docs", "sheets", "slides", "notion", "figma", "linear", "jira",
    "calendar", "mail", "gmail", "drive", "dropbox", "notes", "dashboard",
  ],
};

const CLUSTER_PALETTE = [
  "#8aa8d6", // Steel blue
  "#b39ddb", // Soft violet
  "#d99b82", // Warm terracotta
  "#7cb2c9", // Slate cyan
  "#d492aa", // Dusty rose
  "#c9b27c", // Muted sand
  "#96a4c4", // Periwinkle
  "#c49ad6", // Orchid
  "#b8a596", // Warm taupe
  "#8fa3b8", // Cool pewter
];

function simpleStem(token) {
  if (token.length <= 4) return token;
  if (token.endsWith("ing") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("tion") && token.length > 6) return token.slice(0, -4);
  if (token.endsWith("ment") && token.length > 6) return token.slice(0, -4);
  if (token.endsWith("ies") && token.length > 5) return token.slice(0, -3) + "y";
  if (token.endsWith("es") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 4) {
    return token.slice(0, -1);
  }
  return token;
}

export function extractDomain(urlString) {
  if (!urlString) return "";
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === "about:" || parsed.protocol === "chrome:") {
      return `${parsed.protocol}${parsed.pathname || ""}`;
    }
    return parsed.hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

export function tokenizeText(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !STOP_WORDS.has(t))
    .map(simpleStem);
}

/**
 * Extract weighted raw term frequencies for a single tab/bookmark/shadow node.
 */
export function extractNodeTerms(node) {
  const counts = new Map();
  const add = (term, weight) => {
    if (!term || STOP_WORDS.has(term)) return;
    counts.set(term, (counts.get(term) || 0) + weight);
  };

  const domain = extractDomain(node.url);
  if (domain) {
    // Full host token gives strong same-site grouping without overriding topic
    add(`host:${domain}`, 2.6);
    const domainParts = domain.split(".").filter((p) => p.length >= 2 && !STOP_WORDS.has(p));
    for (const part of domainParts) {
      add(simpleStem(part), 1.7);
    }
    // Registered root domain (e.g. docs.github.com -> github.com)
    if (domainParts.length >= 2) {
      const root = domainParts.slice(-2).join(".");
      add(`root:${root}`, 1.8);
    }
  }

  // URL path tokens
  try {
    const parsed = new URL(node.url);
    const pathTokens = tokenizeText(decodeURIComponent(parsed.pathname + " " + parsed.search));
    for (const token of pathTokens.slice(0, 18)) {
      add(token, 1.0);
    }
  } catch {
    // ignore non-standard URLs
  }

  // Page title tokens carry high semantic weight
  const titleTokens = tokenizeText(node.title);
  for (const token of titleTokens.slice(0, 24)) {
    add(token, 2.2);
  }

  // Extra content keywords (headings / meta description / link context)
  if (Array.isArray(node.keywords)) {
    for (const kw of node.keywords.slice(0, 24)) {
      for (const token of tokenizeText(kw)) {
        add(token, 1.15);
      }
    }
  }

  // Topic bucket enrichment so semantically related sites cluster even across domains
  const presentKeys = new Set(counts.keys());
  for (const [topic, vocab] of Object.entries(TOPIC_HINTS)) {
    let hits = 0;
    for (const word of vocab) {
      if (presentKeys.has(word) || presentKeys.has(simpleStem(word))) {
        hits += 1;
      }
    }
    if (hits > 0) {
      add(`topic:${topic}`, Math.min(2.4, 0.9 + hits * 0.55));
    }
  }

  return counts;
}

/**
 * Compute normalized TF-IDF vectors for a collection of nodes.
 * Returns Map<nodeId, Map<term, normalizedWeight>>
 */
export function buildSemanticVectors(nodes) {
  const rawByNode = new Map();
  const docFreq = new Map();

  for (const node of nodes) {
    const terms = extractNodeTerms(node);
    rawByNode.set(node.id, terms);
    for (const term of terms.keys()) {
      docFreq.set(term, (docFreq.get(term) || 0) + 1);
    }
  }

  const totalDocs = Math.max(1, nodes.length);
  const vectors = new Map();

  for (const [id, terms] of rawByNode.entries()) {
    const vec = new Map();
    let normSq = 0;
    for (const [term, tf] of terms.entries()) {
      const df = docFreq.get(term) || 1;
      // Smooth IDF so shared terms among small tab sets still retain signal
      const idf = Math.log((totalDocs + 1.5) / (df + 0.5)) + 0.65;
      const w = tf * idf;
      vec.set(term, w);
      normSq += w * w;
    }
    const norm = Math.sqrt(normSq) || 1;
    for (const [term, w] of vec.entries()) {
      vec.set(term, w / norm);
    }
    vectors.set(id, vec);
  }

  return vectors;
}

export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.size === 0 || vecB.size === 0) return 0;
  const [small, large] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [term, weight] of small.entries()) {
    const other = large.get(term);
    if (other !== undefined) {
      dot += weight * other;
    }
  }
  return Math.max(0, Math.min(1, dot));
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Cluster nodes semantically using similarity graph components + deterministic labels & colors.
 * Returns { vectors, similarities, clusters, nodeClusterMap }
 */
export function computeSemanticClusters(nodes, { threshold = 0.22 } = {}) {
  const vectors = buildSemanticVectors(nodes);
  const similarities = new Map(); // "idA|idB" -> score
  const adjacency = new Map();

  for (const node of nodes) {
    adjacency.set(node.id, new Set());
  }

  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    const vecA = vectors.get(a.id);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const sim = cosineSimilarity(vecA, vectors.get(b.id));
      if (sim > 0.08) {
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        similarities.set(key, sim);
      }
      if (sim >= threshold) {
        adjacency.get(a.id).add(b.id);
        adjacency.get(b.id).add(a.id);
      }
    }
  }

  const visited = new Set();
  const clusters = [];
  const nodeClusterMap = new Map();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  for (const node of nodes) {
    if (visited.has(node.id)) continue;
    const members = [];
    const queue = [node.id];
    visited.add(node.id);
    while (queue.length > 0) {
      const curr = queue.shift();
      members.push(curr);
      for (const next of adjacency.get(curr) || []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    // Aggregate top descriptive terms for the cluster label
    const termScores = new Map();
    for (const memberId of members) {
      const vec = vectors.get(memberId);
      if (!vec) continue;
      for (const [term, w] of vec.entries()) {
        if (term.startsWith("host:") || term.startsWith("root:") || term.startsWith("topic:")) {
          continue;
        }
        termScores.set(term, (termScores.get(term) || 0) + w);
      }
    }
    const topTerms = [...termScores.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 2)
      .map(([t]) => t);

    const fallbackDomain = extractDomain(nodeById.get(members[0])?.url || "")
      .split(".")[0] || "workspace";
    const label = topTerms.length > 0 ? topTerms.join(" · ") : fallbackDomain;
    const clusterId = `cluster-${hashString(label) % 9973}`;
    const color = CLUSTER_PALETTE[hashString(label) % CLUSTER_PALETTE.length];

    const cluster = { id: clusterId, label, color, memberIds: members };
    clusters.push(cluster);
    for (const memberId of members) {
      nodeClusterMap.set(memberId, cluster);
    }
  }

  return { vectors, similarities, clusters, nodeClusterMap };
}
