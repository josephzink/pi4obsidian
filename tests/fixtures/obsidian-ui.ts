// Only the public DOM helpers/ItemView surface needed to mount ChatView in jsdom.
// This is a test alias, never a runtime replacement for Obsidian.
export class ItemView {
  contentEl = document.createElement('div');
  app: unknown;
  constructor(leaf: { app: unknown }) { this.app = leaf.app; document.body.append(this.contentEl); }
}

export function installDomHelpers(): void {
  function createEl(this: HTMLElement, tag: string, options: { cls?: string; text?: string; attr?: Record<string, string> } = {}): HTMLElement {
    const el = this.ownerDocument.createElement(tag);
    if (options.cls) el.className = options.cls;
    if (options.text) el.textContent = options.text;
    for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
    this.append(el);
    return el;
  }
  Object.assign(HTMLElement.prototype, {
    createEl,
    createDiv(this: HTMLElement, options: object) { return createEl.call(this, 'div', options); },
    createSpan(this: HTMLElement, options: object) { return createEl.call(this, 'span', options); },
    empty(this: HTMLElement) { this.replaceChildren(); },
    addClass(this: HTMLElement, ...names: string[]) { this.classList.add(...names); },
  });
}
