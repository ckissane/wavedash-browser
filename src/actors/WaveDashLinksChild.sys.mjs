/**
 * WaveDashLinksChild (JSWindowActorChild)
 * Scans active webpages in content processes for:
 *  - Prominent "big links" -> Shadow Potential Tabs
 *  - Page semantic keywords (meta description + main headings)
 */

export class WaveDashLinksChild extends JSWindowActorChild {
  constructor() {
    super();
    this._timer = null;
    this._lastSentSig = "";
  }

  handleEvent(event) {
    if (!this.contentWindow || this.contentWindow !== this.contentWindow.top) {
      return;
    }
    const delay = event.type === "scroll" ? 320 : 180;
    this._scheduleScan(delay);
  }

  receiveMessage(message) {
    if (message.name === "WaveDash:RequestScan") {
      this._scanAndSend(true);
    }
  }

  didDestroy() {
    if (this._timer && this.contentWindow) {
      try {
        this.contentWindow.clearTimeout(this._timer);
      } catch {
        // window already torn down
      }
    }
    this._timer = null;
  }

  _scheduleScan(delayMs) {
    const win = this.contentWindow;
    if (!win) return;
    if (this._timer) {
      win.clearTimeout(this._timer);
    }
    this._timer = win.setTimeout(() => {
      this._timer = null;
      this._scanAndSend(false);
    }, delayMs);
  }

  _extractKeywords(doc) {
    const keywords = [];
    try {
      const metaDesc =
        doc.querySelector('meta[name="description"]')?.getAttribute("content") ||
        doc.querySelector('meta[property="og:description"]')?.getAttribute("content");
      if (metaDesc) keywords.push(metaDesc.slice(0, 180));

      const headings = doc.querySelectorAll("h1, h2");
      let count = 0;
      for (const h of headings) {
        const text = (h.textContent || "").trim().replace(/\s+/g, " ");
        if (text.length >= 3) {
          keywords.push(text.slice(0, 90));
          count++;
          if (count >= 6) break;
        }
      }
    } catch {
      // ignore restricted docs
    }
    return keywords;
  }

  _scanAndSend(force = false) {
    const win = this.contentWindow;
    const doc = this.document;
    if (!win || !doc || !doc.body) return;
    if (!/^https?:$/i.test(win.location?.protocol || "")) return;

    const vw = Math.max(1, win.innerWidth || 1280);
    const vh = Math.max(1, win.innerHeight || 800);
    const anchors = doc.querySelectorAll("a[href]");
    const links = [];
    const seenHref = new Set();
    const maxInspect = Math.min(anchors.length, 280);

    for (let i = 0; i < maxInspect; i++) {
      const a = anchors[i];
      const href = a.href;
      if (!href || seenHref.has(href) || !/^https?:\/\//i.test(href)) continue;

      let rect;
      try {
        rect = a.getBoundingClientRect();
      } catch {
        continue;
      }

      if (rect.width < 28 || rect.height < 14) continue;
      const area = rect.width * rect.height;
      // Ignore tiny footer/icon links unless they're inside a heading
      const headingEl = a.closest("h1, h2, h3, h4") || a.querySelector("h1, h2, h3, h4");
      const headingLevel = headingEl ? Number(headingEl.tagName.slice(1)) : 0;
      if (area < 1600 && !headingLevel) continue;

      const text = (
        a.getAttribute("aria-label") ||
        a.textContent ||
        a.querySelector("img")?.getAttribute("alt") ||
        ""
      )
        .trim()
        .replace(/\s+/g, " ");

      if (text.length < 2) continue;

      let fontSize = 14;
      try {
        const style = win.getComputedStyle(headingEl || a);
        if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") {
          continue;
        }
        fontSize = parseFloat(style.fontSize) || 14;
      } catch {
        // fallback
      }

      const inViewport =
        rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      const hasImage = Boolean(a.querySelector("img, picture, svg, video"));
      const isCard = area >= 14000 || (hasImage && area >= 6000);
      const isCTA =
        a.getAttribute("role") === "button" ||
        /\b(btn|button|cta|primary|hero|featured)\b/i.test(a.className || "");

      const cx = (rect.left + rect.right) / 2;
      const cy = (rect.top + rect.bottom) / 2;

      seenHref.add(href);
      links.push({
        href,
        text: text.slice(0, 96),
        area: Math.round(area),
        fontSize: Math.round(fontSize * 10) / 10,
        headingLevel,
        inViewport,
        hasImage,
        isCard,
        isCTA,
        rx: Math.max(0, Math.min(1, cx / vw)),
        ry: Math.max(0, Math.min(1, cy / vh)),
      });
    }

    const keywords = this._extractKeywords(doc);
    const sig = `${win.location.href}|${links.length}|${links
      .slice(0, 6)
      .map((l) => l.href)
      .join(",")}`;
    if (!force && sig === this._lastSentSig) return;
    this._lastSentSig = sig;

    try {
      this.sendAsyncMessage("WaveDash:PageSignals", {
        url: win.location.href,
        viewportArea: vw * vh,
        links,
        keywords,
      });
    } catch {
      // actor torn down
    }
  }
}
