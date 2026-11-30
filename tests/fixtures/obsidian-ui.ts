// Only the public host/DOM surface needed to mount plugin views/settings in jsdom.
// This is a test alias, never a runtime replacement for Obsidian.
import type { App, PluginManifest } from 'obsidian';
export class ItemView {
  contentEl = document.createElement('div');
  app: unknown;
  constructor(leaf: { app: unknown }) { this.app = leaf.app; document.body.append(this.contentEl); }
}

export class Plugin {
  constructor(public app: App, public manifest: PluginManifest) {}
  async loadData(): Promise<unknown> { return undefined; }
  async saveData(_data: unknown): Promise<void> {}
  registerView(_type: string, _factory: unknown): void {}
  addRibbonIcon(_icon: string, _title: string, _callback: unknown): void {}
  addCommand(_command: unknown): void {}
  addSettingTab(_tab: unknown): void {}
  registerEditorExtension(_extension: unknown): void {}
  registerEvent(_event: unknown): void {}
  register(_callback: unknown): void {}
}
export class PluginSettingTab {
  containerEl = document.createElement('div');
  constructor(public app: App, _plugin: unknown) { document.body.append(this.containerEl); }
  hide(): void {}
}
export class FileSystemAdapter {
  constructor(private basePath: string) {}
  getBasePath(): string { return this.basePath; }
}
export class Notice { constructor(_message: string) {} }
export function setIcon(element: HTMLElement, icon: string): void { element.dataset.icon = icon; }
export class MarkdownView {}
export class TFolder { isRoot(): boolean { return false; } }
export class Setting {
  private row: HTMLElement;
  constructor(host: HTMLElement) { this.row = host.createDiv(); }
  setName(name: string): this { this.row.createEl('strong', { text: name }); return this; }
  setDesc(text: string): this { this.row.createDiv({ text }); return this; }
  addText(callback: (input: { setPlaceholder(value: string): unknown; setValue(value: string): unknown; onChange(handler: (value: string) => unknown): unknown }) => void): this {
    const element = this.row.createEl('input', { attr: { type: 'text' } });
    const control = {
      setPlaceholder(value: string) { element.placeholder = value; return control; },
      setValue(value: string) { element.value = value; return control; },
      onChange(handler: (value: string) => unknown) { element.oninput = () => { void handler(element.value); }; return control; },
    };
    callback(control);
    return this;
  }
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
    appendText(this: HTMLElement, text: string) { this.append(this.ownerDocument.createTextNode(text)); },
    empty(this: HTMLElement) { this.replaceChildren(); },
    addClass(this: HTMLElement, ...names: string[]) { this.classList.add(...names); },
  });
}
