import type { ChatState } from './chat-session';
import { modelKey, type ChatModel } from './model-settings';
import { groupModels, visibleModels, type VisibleModels } from './plugin-preferences';

let nextPickerId = 0;

/** Composer popover, portalled to the owning window so scroll containers cannot clip it. */
export class ModelPicker {
  private state?: ChatState;
  private selected: VisibleModels = null;
  private card?: HTMLElement;
  private list?: HTMLElement;
  private footer?: HTMLElement;
  private status?: HTMLElement;
  private refresh?: HTMLButtonElement;
  private name: HTMLElement;
  private effort: HTMLElement;
  private listKey = '';
  private footerKey = '';
  private pendingFocus?: string;
  private cancelEffortDrag?: () => void;
  private cleanup: (() => void)[] = [];
  private readonly id = `pi-model-picker-${++nextPickerId}`;

  constructor(private readonly trigger: HTMLButtonElement, private readonly actions: {
    model: (model: ChatModel) => void;
    effort: (level: string) => void;
    refresh: () => void;
  }) {
    trigger.classList.add('pi-chat-model-trigger');
    trigger.disabled = true;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', this.id);
    const label = trigger.createSpan({ cls: 'pi-chat-sr-only', text: '选择模型和 effort：', attr: { id: `${this.id}-label` } });
    this.name = trigger.createSpan({ cls: 'pi-chat-model-name', text: '未连接', attr: { id: `${this.id}-name` } });
    this.effort = trigger.createSpan({ cls: 'pi-chat-model-effort', text: '—', attr: { id: `${this.id}-effort` } });
    trigger.setAttribute('aria-labelledby', `${label.id} ${this.name.id} ${this.effort.id}`);
    this.listen(trigger, 'click', () => this.card ? this.hide() : this.show());
    this.listen(trigger, 'keydown', (event) => {
      if (['ArrowDown', 'ArrowUp'].includes((event as KeyboardEvent).key) && !trigger.disabled) { event.preventDefault(); this.show(); }
    });
    const doc = trigger.ownerDocument;
    this.listen(doc, 'pointerdown', (event) => {
      if (!trigger.contains(event.target as Node) && !this.card?.contains(event.target as Node)) this.hide();
    });
    this.listen(doc, 'focusin', (event) => {
      if (this.card && !trigger.contains(event.target as Node) && !this.card.contains(event.target as Node)) this.hide();
    });
    this.listen(doc, 'keydown', (event) => {
      if (this.card && (event as KeyboardEvent).key === 'Escape') { event.preventDefault(); this.hide(true); }
    });
    this.listen(doc, 'scroll', (event) => { if (this.card && !this.card.contains(event.target as Node)) this.hide(); }, true);
    if (doc.defaultView) {
      this.listen(doc.defaultView, 'resize', () => this.position());
      this.listen(doc.defaultView, 'blur', () => this.hide());
    }
  }

  update(state: ChatState, selected: VisibleModels): void {
    this.state = state;
    this.selected = selected;
    this.name.textContent = state.models.current?.name ?? '未连接';
    this.effort.textContent = state.models.thinkingLevel ?? '—';
    this.trigger.disabled = state.phase !== 'idle';
    if (this.card && state.phase !== 'idle' && !(state.phase === 'configuring' && state.configuration === 'models')) this.hide();
    if (!this.card) return;
    this.render();
    if (state.phase === 'idle' && this.pendingFocus) {
      const target = this.pendingFocus === 'effort' ? this.footer?.querySelector<HTMLInputElement>('input')
        : this.pendingFocus === 'refresh' ? this.refresh : Array.from(this.list!.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.dataset.model === this.pendingFocus);
      if (target && !target.disabled) target.focus();
      else this.refresh?.focus();
      this.pendingFocus = undefined;
    }
  }

  hide(focus = false): void {
    this.cancelEffortDrag?.();
    this.card?.remove();
    this.card = this.list = this.footer = this.status = undefined;
    this.refresh = undefined;
    this.pendingFocus = undefined;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (focus && !this.trigger.disabled) this.trigger.focus();
  }
  destroy(): void { this.hide(); for (const dispose of this.cleanup) dispose(); this.cleanup = []; }

  private show(): void {
    if (this.trigger.disabled || this.card || !this.state || !this.trigger.isConnected) return;
    const card = this.card = this.trigger.ownerDocument.body.createDiv({ cls: 'pi-model-card', attr: { id: this.id, role: 'dialog', 'aria-labelledby': `${this.id}-heading` } });
    const header = card.createDiv({ cls: 'pi-model-card-header' });
    header.createEl('strong', { text: '选择模型', attr: { id: `${this.id}-heading` } });
    this.refresh = header.createEl('button', { text: '刷新模型', attr: { type: 'button' } });
    this.refresh.onclick = () => { this.pendingFocus = 'refresh'; this.actions.refresh(); };
    this.status = card.createDiv({ cls: 'pi-model-card-status', attr: { role: 'status', 'aria-live': 'polite' } });
    this.list = card.createDiv({ cls: 'pi-model-card-list', attr: { role: 'listbox', 'aria-labelledby': `${this.id}-heading` } });
    this.footer = card.createDiv({ cls: 'pi-model-card-footer' });
    this.listKey = this.footerKey = '';
    this.trigger.setAttribute('aria-expanded', 'true');
    card.onkeydown = (event) => {
      if (!(event.target as HTMLElement).closest('[role=option]')) return;
      const buttons = Array.from(this.list!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : event.key === 'ArrowDown' ? (index + 1) % buttons.length : event.key === 'ArrowUp' ? (index - 1 + buttons.length) % buttons.length : -1;
      if (next >= 0) {
        event.preventDefault();
        buttons.forEach((button, i) => { button.tabIndex = i === next ? 0 : -1; });
        buttons[next]?.focus();
      }
    };
    this.render();
    (this.list.querySelector<HTMLButtonElement>('button[aria-selected=true]:not(:disabled)') ?? this.list.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? this.refresh).focus();
  }

  private render(): void {
    const state = this.state!;
    const models = state.models;
    const groups = groupModels(visibleModels(models.available, this.selected));
    const locked = state.phase !== 'idle' || !!models.error || models.uncertain === true;
    this.refresh!.disabled = state.phase !== 'idle';
    const currentNote = models.current && !groups.some(([, items]) => items.some((item) => modelKey(item) === modelKey(models.current)))
      ? `当前：${models.current.name} · ${models.current.provider}/${models.current.id}（未在此列表中）` : '';
    this.status!.textContent = state.configuration === 'models' ? '正在向 Pi 查询并确认…'
      : [models.scopeError ?? models.error ?? models.notice ?? '拖动预览 effort，松开后应用。', currentNote].filter(Boolean).join('\n');
    this.status!.classList.toggle('pi-chat-error', !!models.error || !!models.scopeError);
    const key = JSON.stringify([groups, models.current, locked]);
    if (key !== this.listKey) {
      this.listKey = key;
      const scroll = this.list!.scrollTop;
      this.list!.empty();
      if (!groups.length) this.list!.createDiv({ cls: 'pi-model-empty', text: models.available.length ? '尚未选择可用模型，请在 Pi for Obsidian 设置中勾选。' : 'Pi 尚未报告可用模型，请检查连接或刷新。' });
      for (const [provider, items] of groups) {
        const group = this.list!.createDiv({ cls: 'pi-model-provider', attr: { role: 'group' } });
        const heading = group.createDiv({ cls: 'pi-model-provider-name', text: provider });
        heading.id = `${this.id}-provider-${group.parentElement!.children.length}`;
        group.setAttribute('aria-labelledby', heading.id);
        for (const model of items) {
          const button = group.createEl('button', { cls: 'pi-model-option', attr: { type: 'button', role: 'option', 'aria-selected': String(modelKey(model) === modelKey(models.current)) } });
          button.dataset.model = modelKey(model);
          button.tabIndex = modelKey(model) === modelKey(models.current) ? 0 : -1;
          button.createSpan({ cls: 'pi-model-option-name', text: model.name });
          if (model.name !== model.id) button.createEl('small', { text: model.id });
          button.disabled = locked;
          button.onclick = () => {
            if (!this.list?.contains(button) || button.disabled) return;
            this.pendingFocus = modelKey(model); this.actions.model(model);
          };
        }
      }
      if (!this.list!.querySelector('button[tabindex="0"]')) this.list!.querySelector<HTMLButtonElement>('button')?.setAttribute('tabindex', '0');
      this.list!.scrollTop = scroll;
    }
    this.renderEffort(locked || !!models.scopeError);
    this.position();
  }

  private renderEffort(locked: boolean): void {
    const { levels, thinkingLevel } = this.state!.models;
    const key = JSON.stringify([modelKey(this.state!.models.current), levels, thinkingLevel, locked]);
    if (key === this.footerKey) return;
    this.footerKey = key;
    this.cancelEffortDrag?.();
    this.footer!.empty();
    this.footer!.createEl('label', { cls: 'pi-effort-heading', text: 'Effort', attr: { id: `${this.id}-effort-label`, for: `${this.id}-range` } });
    const row = this.footer!.createDiv({ cls: 'pi-effort-control' });
    const slider = row.createDiv({ cls: 'pi-effort-slider' });
    slider.dataset.single = String(levels.length < 2);
    slider.dataset.empty = String(!levels.length);
    // The input provides slider semantics and native keyboard behavior. Pointer
    // snapping and all visuals are independent of host range pseudo styles.
    const visual = slider.createDiv({ cls: 'pi-effort-visual', attr: { 'aria-hidden': 'true' } });
    const rail = visual.createDiv({ cls: 'pi-effort-rail' });
    rail.createDiv({ cls: 'pi-effort-fill' });
    const position = (index: number) => `${levels.length > 1 ? Math.max(0, index) / (levels.length - 1) * 100 : 50}%`;
    const nodes = levels.map((level, index) => {
      const node = visual.createSpan({ cls: 'pi-effort-node' });
      node.dataset.level = level;
      node.style.left = position(index);
      return node;
    });
    visual.createSpan({ cls: 'pi-effort-thumb' });
    const range = slider.createEl('input', { cls: 'pi-effort-range', attr: { id: `${this.id}-range`, type: 'range', min: '0', max: String(Math.max(0, levels.length - 1)), step: '1', 'aria-labelledby': `${this.id}-effort-label` } });
    const actual = levels.indexOf(thinkingLevel ?? '');
    range.disabled = locked || levels.length < 2 || actual < 0;
    slider.dataset.disabled = String(range.disabled);
    const readout = row.createDiv({ cls: 'pi-effort-readout' });
    // Overlay hidden labels to reserve their widest *rendered* width, not the
    // longest string length. The rail must not move while preview text changes.
    const size = readout.createSpan({ cls: 'pi-effort-value-size', attr: { 'aria-hidden': 'true' } });
    for (const level of new Set([...levels, thinkingLevel ?? '—'])) size.createSpan({ text: level });
    const value = readout.createEl('output', { cls: 'pi-effort-value', attr: { for: range.id, 'aria-live': 'polite' } });
    const preview = (index: number) => {
      range.value = String(Math.max(0, index));
      const level = levels[index] ?? thinkingLevel ?? '—';
      const pending = index !== actual;
      range.setAttribute('aria-valuetext', pending ? `${level}（松开以应用，当前 ${thinkingLevel}）` : level);
      slider.style.setProperty('--effort-position', position(index));
      nodes.forEach((node, i) => node.classList.toggle('is-preview', i === index));
      value.textContent = level;
      value.dataset.preview = String(pending);
    };
    preview(actual);
    let dragging = false;
    let submitted: number | undefined;
    const submit = () => {
      const index = Number(range.value);
      if (index === submitted) return;
      submitted = index;
      this.commitEffort(index, slider);
    };
    range.oninput = () => { submitted = undefined; preview(Number(range.value)); };
    range.onchange = () => { if (!dragging) submit(); };
    range.addEventListener('pointerdown', (event) => {
      if (!this.card || !this.footer?.contains(slider) || range.disabled || event.button !== 0) return;
      // A range track press can emit change immediately or not start a drag at
      // all. Own pointer snapping; keep native input/change for keyboard/AT.
      event.preventDefault();
      this.cancelEffortDrag?.();
      range.focus({ preventScroll: true });
      dragging = true;
      submitted = undefined;
      const doc = range.ownerDocument;
      const point = (next: PointerEvent) => {
        const bounds = visual.getBoundingClientRect();
        if (bounds.width > 0) preview(Math.round(Math.max(0, Math.min(1, (next.clientX - bounds.left) / bounds.width)) * (levels.length - 1)));
      };
      const move = (next: PointerEvent) => { if (next.pointerId === event.pointerId) point(next); };
      const cleanup = () => {
        dragging = false;
        doc.removeEventListener('pointermove', move, true);
        doc.removeEventListener('pointerup', finish, true);
        doc.removeEventListener('pointercancel', cancelled, true);
        if (this.cancelEffortDrag === cancel) this.cancelEffortDrag = undefined;
      };
      const cancel = () => { cleanup(); preview(actual); };
      const cancelled = (next: PointerEvent) => { if (next.pointerId === event.pointerId) cancel(); };
      const finish = (next: PointerEvent) => {
        if (next.pointerId !== event.pointerId) return;
        point(next); cleanup(); submit();
      };
      doc.addEventListener('pointermove', move, true);
      doc.addEventListener('pointerup', finish, true);
      doc.addEventListener('pointercancel', cancelled, true);
      this.cancelEffortDrag = cancel;
      point(event);
    });
  }

  private commitEffort(index: number, source: HTMLElement): void {
    if (!this.card || !this.footer?.contains(source)) return;
    const state = this.state!;
    const level = state.models.levels[index];
    if (!level || level === state.models.thinkingLevel || state.phase !== 'idle' || state.models.error || state.models.uncertain) return;
    this.pendingFocus = 'effort';
    this.actions.effort(level);
  }
  private position(): void {
    const card = this.card;
    const win = this.trigger.ownerDocument.defaultView;
    if (!card || !win) return;
    const bounds = this.trigger.getBoundingClientRect();
    const above = bounds.top - 16;
    const below = win.innerHeight - bounds.bottom - 16;
    const up = above >= 180 || above >= below;
    card.style.width = `${Math.max(0, Math.min(360, win.innerWidth - 16))}px`;
    card.style.maxHeight = `${Math.max(0, Math.min(480, up ? above : below))}px`;
    const height = card.getBoundingClientRect().height;
    card.style.left = `${Math.max(8, Math.min(bounds.left, win.innerWidth - card.getBoundingClientRect().width - 8))}px`;
    card.style.top = `${Math.max(8, up ? bounds.top - height - 8 : bounds.bottom + 8)}px`;
  }
  private listen(target: EventTarget, name: string, handler: EventListener, capture = false): void {
    target.addEventListener(name, handler, capture);
    this.cleanup.push(() => target.removeEventListener(name, handler, capture));
  }
}
