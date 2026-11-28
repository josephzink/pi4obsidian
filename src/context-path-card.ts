import type { ContextLabel } from './note-context';

let nextCardId = 0;

/** A hover surface portalled out of the scrolling chip list, never a native title tooltip. */
export class ContextPathCard {
  private sources = new WeakMap<HTMLElement, ContextLabel>();
  private anchor?: HTMLElement;
  private card?: HTMLElement;
  private described?: HTMLElement;
  private previousDescription: string | null = null;
  private cleanup: (() => void)[] = [];

  constructor(private readonly host: HTMLElement) {
    this.listen(host, 'mouseover', (event) => this.enter(event as MouseEvent));
    this.listen(host, 'mouseout', (event) => this.leave(event as MouseEvent));
    this.listen(host, 'focusin', (event) => this.enter(event as FocusEvent));
    this.listen(host, 'focusout', (event) => this.leave(event as FocusEvent));
    const doc = host.ownerDocument;
    this.listen(doc, 'keydown', (event) => {
      if (this.card && (event as KeyboardEvent).key === 'Escape') {
        this.hide(); event.preventDefault(); event.stopPropagation();
      }
    });
    this.listen(doc, 'pointerdown', (event) => {
      const target = event.target as Node | null;
      if (!this.anchor?.contains(target) && !this.card?.contains(target)) this.hide();
    });
    this.listen(doc, 'scroll', (event) => {
      if (!this.card?.contains(event.target as Node | null)) this.hide();
    }, true);
    if (doc.defaultView) {
      this.listen(doc.defaultView, 'resize', () => this.hide());
      this.listen(doc.defaultView, 'blur', () => this.hide());
    }
  }

  bind(anchor: HTMLElement, source: ContextLabel): void {
    this.sources.set(anchor, { kind: source.kind, path: source.path, lines: source.lines });
  }

  hide(): void {
    this.restoreDescription();
    this.card?.remove();
    this.card = undefined;
    this.anchor = undefined;
  }

  destroy(): void {
    this.hide();
    for (const dispose of this.cleanup) dispose();
    this.cleanup = [];
  }

  private listen(target: EventTarget, name: string, handler: EventListener, capture = false): void {
    target.addEventListener(name, handler, capture);
    this.cleanup.push(() => target.removeEventListener(name, handler, capture));
  }

  private enter(event: MouseEvent | FocusEvent): void {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest<HTMLElement>('.pi-chat-context-chip');
    if (!anchor || !this.host.contains(anchor) || (event.type === 'mouseover' && anchor.contains(event.relatedTarget as Node | null))) return;
    const source = this.sources.get(anchor);
    if (!source) return;
    if (this.anchor !== anchor || !this.card) this.show(anchor, source);
    if (this.card) this.describe(event.type === 'focusin' && target ? target : anchor);
  }

  private leave(event: MouseEvent | FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (!this.anchor?.contains(next) && !this.card?.contains(next)) this.hide();
  }

  private show(anchor: HTMLElement, source: ContextLabel): void {
    this.hide();
    if (!anchor.isConnected) return;
    const doc = this.host.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    this.anchor = anchor;
    const card = this.card = doc.createElement('div');
    card.className = 'pi-context-path-card';
    card.id = `pi-context-path-card-${++nextCardId}`;
    card.setAttribute('role', 'tooltip');
    const surface = doc.createElement('div');
    surface.className = 'pi-context-path-surface';
    const heading = doc.createElement('div');
    heading.className = 'pi-context-path-heading';
    heading.textContent = source.kind === 'directory' ? '目录路径' : source.kind === 'selection' ? '选区来源' : '笔记路径';
    const path = doc.createElement('div');
    path.className = 'pi-context-path-value';
    path.textContent = source.path + (source.kind === 'directory' ? '/' : '');
    surface.append(heading, path);
    if (source.kind === 'selection' && source.lines) {
      const lines = doc.createElement('div');
      lines.className = 'pi-context-path-heading';
      lines.textContent = `行 ${source.lines}`;
      surface.append(lines);
    }
    card.append(surface);
    card.onmouseout = (event) => this.leave(event);
    doc.body.append(card);
    const bounds = anchor.getBoundingClientRect();
    card.style.maxHeight = `${Math.max(0, bounds.top - 8)}px`;
    const size = card.getBoundingClientRect();
    card.style.left = `${Math.max(8, Math.min(bounds.left, win.innerWidth - size.width - 8))}px`;
    card.style.top = `${Math.max(8, bounds.top - size.height)}px`;
  }

  private describe(target: HTMLElement): void {
    if (this.described === target || !this.card) return;
    this.restoreDescription();
    this.described = target;
    this.previousDescription = target.getAttribute('aria-describedby');
    target.setAttribute('aria-describedby', [this.previousDescription, this.card.id].filter(Boolean).join(' '));
  }

  private restoreDescription(): void {
    if (this.described) {
      if (this.previousDescription === null) this.described.removeAttribute('aria-describedby');
      else this.described.setAttribute('aria-describedby', this.previousDescription);
    }
    this.described = undefined;
    this.previousDescription = null;
  }
}
