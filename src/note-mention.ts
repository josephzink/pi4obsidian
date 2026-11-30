interface Mention { start: number; end: number; query: string }
interface MentionActions {
  search(query: string): string[];
  choose(path: string): void;
  error(error: unknown): void;
}
let nextId = 0;

/** An anchored listbox. Focus stays in the composer while the @ query is edited. */
export class NoteMention {
  private popup: HTMLDivElement;
  private list: HTMLDivElement;
  private hint: HTMLDivElement;
  private trigger?: Mention;
  private explicitStart?: number;
  private dismissed?: number;
  private results: string[] = [];
  private selected = 0;
  private disabled = false;
  private composing = false;
  private cleanup: (() => void)[] = [];

  constructor(private readonly input: HTMLTextAreaElement, host: HTMLElement, private readonly actions: MentionActions) {
    const doc = input.ownerDocument;
    this.popup = doc.createElement('div');
    this.popup.className = 'pi-note-picker';
    this.popup.hidden = true;
    this.hint = doc.createElement('div');
    this.hint.className = 'pi-note-picker-hint';
    this.list = doc.createElement('div');
    this.list.id = `pi-note-options-${++nextId}`;
    this.list.setAttribute('role', 'listbox');
    this.hint.id = `${this.list.id}-hint`;
    this.list.setAttribute('aria-labelledby', this.hint.id);
    this.popup.append(this.hint, this.list);
    host.append(this.popup);
    input.setAttribute('aria-controls', this.list.id);
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    this.listen(input, 'input', (event) => { if (!(event as InputEvent).isComposing) this.refresh(); });
    this.listen(input, 'compositionstart', () => { this.composing = true; this.close(); });
    this.listen(input, 'compositionend', () => { this.composing = false; this.refresh(); });
    this.listen(input, 'click', () => this.refresh());
    this.listen(input, 'keyup', (event) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes((event as KeyboardEvent).key)) this.refresh();
    });
    this.listen(input, 'keydown', (event) => this.keydown(event as KeyboardEvent));
    this.listen(input, 'blur', () => this.close(true));
    this.listen(this.popup, 'mousedown', (event) => event.preventDefault());
    this.listen(doc, 'pointerdown', (event) => {
      const target = event.target as Node | null;
      if (target !== input && !this.popup.contains(target)) this.close(true);
    });
  }

  reset(): void {
    this.close();
    this.dismissed = undefined;
  }

  open(): void {
    if (this.disabled || this.composing) return;
    this.input.focus();
    const caret = this.input.selectionEnd;
    this.input.setSelectionRange(caret, caret);
    this.explicitStart = undefined;
    if (!this.mention()) this.explicitStart = caret;
    this.dismissed = undefined;
    this.refresh();
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    if (disabled) this.close(true);
  }

  destroy(): void {
    this.close();
    this.disabled = true;
    for (const dispose of this.cleanup) dispose();
    this.cleanup = [];
    this.popup.remove();
    for (const attr of ['aria-controls', 'aria-autocomplete', 'aria-expanded', 'aria-activedescendant']) this.input.removeAttribute(attr);
  }

  private listen(target: EventTarget, type: string, handler: EventListener): void {
    target.addEventListener(type, handler);
    this.cleanup.push(() => target.removeEventListener(type, handler));
  }

  private mention(): Mention | undefined {
    if (this.input.selectionStart !== this.input.selectionEnd) return undefined;
    const end = this.input.selectionStart;
    const before = this.input.value.slice(0, end);
    if (this.explicitStart !== undefined) {
      const query = before.slice(this.explicitStart);
      return end >= this.explicitStart && !query.includes('\n') ? { start: this.explicitStart, end, query } : undefined;
    }
    const start = before.lastIndexOf('@');
    if (start < 0 || (start > 0 && /[A-Za-z0-9._%+@-]/u.test(before[start - 1]!))) return undefined;
    const query = before.slice(start + 1);
    return query.includes('\n') ? undefined : { start, end, query };
  }

  private refresh(): void {
    if (this.disabled || this.composing) return;
    const trigger = this.mention();
    if (!trigger) { this.dismissed = undefined; this.close(); return; }
    if (trigger.start === this.dismissed) return;
    this.trigger = trigger;
    this.results = this.actions.search(trigger.query).slice(0, 50);
    this.selected = 0;
    this.list.replaceChildren();
    this.hint.textContent = this.results.length ? '选择笔记或目录 · ↑↓ 切换 · Enter 添加 · Esc 取消（最多显示 50 项）' : '没有匹配的笔记或目录';
    for (const [index, path] of this.results.entries()) {
      const option = this.input.ownerDocument.createElement('button');
      option.type = 'button';
      option.tabIndex = -1;
      option.id = `${this.list.id}-${index}`;
      option.setAttribute('role', 'option');
      option.textContent = path;
      option.onclick = () => this.pick(index);
      this.list.append(option);
    }
    this.popup.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    this.highlight();
  }

  private keydown(event: KeyboardEvent): void {
    if (this.popup.hidden || event.isComposing || this.composing) return;
    if (event.key === 'Escape') { event.preventDefault(); this.close(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.selected = (this.selected + (event.key === 'ArrowDown' ? 1 : -1) + this.results.length) % (this.results.length || 1);
      this.highlight();
    } else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey && this.results.length)) {
      event.preventDefault();
      this.pick(this.selected);
    } else if (event.key === 'Tab') this.close(true);
  }

  private highlight(): void {
    const options = Array.from(this.list.children);
    for (const [index, option] of options.entries()) option.setAttribute('aria-selected', String(index === this.selected));
    const active = options[this.selected] as HTMLElement | undefined;
    if (active) {
      this.input.setAttribute('aria-activedescendant', active.id);
      active.scrollIntoView?.({ block: 'nearest' });
    } else this.input.removeAttribute('aria-activedescendant');
  }

  private pick(index: number): void {
    const path = this.results[index];
    const trigger = this.trigger;
    if (this.disabled || !path || !trigger) return;
    // Selection can move programmatically while the popup is open. Never delete unrelated text.
    const current = this.mention();
    if (!current || current.start !== trigger.start || current.end !== trigger.end || current.query !== trigger.query) { this.close(); return; }
    try {
      this.actions.choose(path);
      this.input.setRangeText('', trigger.start, trigger.end, 'end');
      this.input.dispatchEvent(new Event('input', { bubbles: true }));
      this.close();
      this.input.focus();
    } catch (error) { this.actions.error(error); }
  }

  private close(dismiss = false): void {
    if (dismiss && this.trigger) this.dismissed = this.trigger.start;
    this.explicitStart = undefined;
    this.trigger = undefined;
    this.popup.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }
}
