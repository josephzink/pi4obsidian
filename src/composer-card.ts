/** Body-mounted composer card with shared dismissal and viewport alignment. */
export class ComposerCard {
  element?: HTMLElement;
  private cleanup: (() => void)[] = [];

  constructor(private readonly trigger: HTMLButtonElement, private readonly options: {
    id: string;
    width: number;
    align?: 'start' | 'end';
    show: () => void;
    onHide?: () => void;
  }) {
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', options.id);
    this.listen(trigger, 'click', () => this.element ? this.hide() : this.show());
    this.listen(trigger, 'keydown', (event) => {
      if (['ArrowDown', 'ArrowUp'].includes((event as KeyboardEvent).key) && !trigger.disabled) { event.preventDefault(); this.show(); }
    });
    const doc = trigger.ownerDocument;
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (this.element && !trigger.contains(target) && !this.element.contains(target)) this.hide();
    };
    this.listen(doc, 'pointerdown', outside);
    this.listen(doc, 'focusin', outside);
    this.listen(doc, 'keydown', (event) => {
      if (this.element && (event as KeyboardEvent).key === 'Escape') { event.preventDefault(); this.hide(true); }
    });
    this.listen(doc, 'scroll', (event) => { if (this.element && !this.element.contains(event.target as Node)) this.hide(); }, true);
    if (doc.defaultView) {
      this.listen(doc.defaultView, 'resize', () => this.position());
      this.listen(doc.defaultView, 'blur', () => this.hide());
    }
  }

  mount(cls: string): HTMLElement {
    const { id } = this.options;
    const card = this.element = this.trigger.ownerDocument.body.createDiv({ cls: `pi-composer-card ${cls}`, attr: { id, role: 'dialog', 'aria-labelledby': `${id}-heading` } });
    this.trigger.setAttribute('aria-expanded', 'true');
    return card;
  }

  hide(focus = false): void {
    if (!this.element) return;
    this.options.onHide?.();
    this.element.remove();
    this.element = undefined;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (focus && !this.trigger.disabled) this.trigger.focus();
  }

  destroy(): void { this.hide(); for (const dispose of this.cleanup) dispose(); this.cleanup = []; }

  position(): void {
    const card = this.element;
    const win = this.trigger.ownerDocument.defaultView;
    if (!card || !win) return;
    const bounds = this.trigger.getBoundingClientRect();
    const above = bounds.top - 16;
    const below = win.innerHeight - bounds.bottom - 16;
    const up = above >= 180 || above >= below;
    const width = Math.max(0, Math.min(this.options.width, win.innerWidth - 16));
    card.style.width = `${width}px`;
    card.style.maxHeight = `${Math.max(0, Math.min(480, up ? above : below))}px`;
    const height = card.getBoundingClientRect().height;
    const left = this.options.align === 'end' ? bounds.right - width : bounds.left;
    card.style.left = `${Math.max(8, Math.min(left, win.innerWidth - width - 8))}px`;
    card.style.top = `${Math.max(8, up ? bounds.top - height - 8 : bounds.bottom + 8)}px`;
  }

  private show(): void {
    if (!this.trigger.disabled && !this.element && this.trigger.isConnected) this.options.show();
  }

  private listen(target: EventTarget, name: string, handler: EventListener, capture = false): void {
    target.addEventListener(name, handler, capture);
    this.cleanup.push(() => target.removeEventListener(name, handler, capture));
  }
}

export function navigateCardOptions(event: KeyboardEvent, list: HTMLElement): void {
  const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('button[role=option]:not(:disabled)'));
  const current = buttons.indexOf(event.target as HTMLButtonElement);
  if (current === -1) return;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : event.key === 'ArrowDown' ? (current + 1) % buttons.length : event.key === 'ArrowUp' ? (current - 1 + buttons.length) % buttons.length : -1;
  if (next === -1) return;
  event.preventDefault();
  buttons.forEach((button, i) => { button.tabIndex = i === next ? 0 : -1; });
  buttons[next]?.focus();
}
