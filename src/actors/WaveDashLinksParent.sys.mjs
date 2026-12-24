/**
 * WaveDashLinksParent (JSWindowActorParent)
 * Receives "big links" and semantic page keywords from content processes
 * and dispatches them to the owning browser window's WaveDash controller.
 */

export class WaveDashLinksParent extends JSWindowActorParent {
  receiveMessage(message) {
    if (message.name !== "WaveDash:PageSignals") return;
    const browser = this.browsingContext?.top?.embedderElement;
    if (!browser) return;
    const win = browser.ownerGlobal;
    if (!win || !win.__wavedashController) return;
    try {
      win.__wavedashController.onPageSignals(browser, message.data);
    } catch (err) {
      console.error("[WaveDash] Failed handling page signals:", err);
    }
  }
}
