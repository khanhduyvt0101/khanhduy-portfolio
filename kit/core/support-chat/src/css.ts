/**
 * Page styles of the chat (launcher, panel) that survive a strict CSP: a constructable stylesheet (CSSOM, not
 * governed by `style-src`) where supported, else a <style> element. One sheet per id; a newer copy replaces an older
 * one (a previous SDK version or a bundled Kit on the same page).
 */
const sheets = new Map<string, CSSStyleSheet>();

export function setPageCss(id: string, text: string): void {
  document.getElementById(id)?.remove();
  const doc = document as Document & { adoptedStyleSheets?: CSSStyleSheet[] };
  if (
    Array.isArray(doc.adoptedStyleSheets) &&
    typeof CSSStyleSheet === "function" &&
    "replaceSync" in CSSStyleSheet.prototype
  ) {
    try {
      const old = sheets.get(id);
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text);
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets.filter((s) => s !== old), sheet];
      sheets.set(id, sheet);
      return;
    } catch {}
  }
  const el = document.createElement("style");
  el.id = id;
  el.textContent = text;
  document.head.appendChild(el);
}
