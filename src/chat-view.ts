import { ItemView, SuggestModal, type App, type WorkspaceLeaf } from 'obsidian';
import { renderChatMarkdown } from './markdown';
import { ChatSession, type ChatDialog, type ChatEntry, type ChatState, type DialogAnswer } from './chat-session';
import type PiPlugin from './main';
import { contextLabel } from './note-context';

export const VIEW_TYPE = 'pi4obsidian-chat';
const phases: Record<ChatState['phase'], string> = {
  disconnected: '未连接', connecting: '启动中', idle: '可输入', preparing: '正在准备上下文', running: '运行中', waiting: '等待交互', stopping: '停止中', error: '连接失败', closing: '断开中',
};
interface EntryElements {
  row: HTMLElement;
  body: HTMLElement;
  label: HTMLElement;
  args?: HTMLElement;
  rendered?: string;
}

export class ChatView extends ItemView {
  private chat?: ChatSession;
  private unsubscribe?: () => void;
  private log!: HTMLElement;
  private status!: HTMLElement;
  private errors!: HTMLElement;
  private connectButton!: HTMLButtonElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private composer!: HTMLTextAreaElement;
  private contextList!: HTMLElement;
  private contextButtons: HTMLButtonElement[] = [];
  private contextKey?: string;
  private notePicker?: NotePicker;
  private dialogArea!: HTMLElement;
  private entries = new Map<string, EntryElements>();
  private dialogs = new Map<string, HTMLElement>();
  private latest?: ChatState;
  private renderTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private localError?: string;
  private actionGeneration = 0;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: PiPlugin) { super(leaf); }
  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return 'Pi chat'; }
  getIcon(): string { return 'message-square'; }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.contextKey = undefined;
    this.contentEl.empty();
    this.contentEl.addClass('pi4obsidian-chat');
    const header = this.contentEl.createDiv({ cls: 'pi-chat-header' });
    header.createEl('strong', { text: 'Pi' });
    this.status = header.createEl('span', { attr: { role: 'status', 'aria-live': 'polite' } });
    this.connectButton = header.createEl('button', { text: '连接 Pi' });
    const warning = this.contentEl.createEl('details', { cls: 'pi-chat-warning' });
    warning.createEl('summary', { text: 'Pi 默认权限 · Vault 不是沙箱' });
    warning.createEl('p', { text: '点击连接将使用本机 Pi 配置。Pi 可直接修改文件、执行命令，也可能访问 Vault 之外的内容。此版本尚无只读或逐次确认模式。' });
    warning.createEl('p', { text: '会话保存到 Vault 根目录的 .pi4obsidian/sessions/。历史可能含笔记和工具输出；请检查同步和版本管理规则。TUI 专属扩展界面不受支持。' });
    this.errors = this.contentEl.createDiv({ cls: 'pi-chat-error', attr: { role: 'alert' } });
    this.log = this.contentEl.createDiv({ cls: 'pi-chat-log', attr: { role: 'log', 'aria-label': 'Pi 对话' } });
    this.log.onclick = (event) => {
      const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>('a');
      if (!anchor) return;
      event.preventDefault();
      const note = anchor.dataset.piNote;
      const href = anchor.getAttribute('href') ?? '';
      if (note) void this.app.workspace.openLinkText(note, '', event.ctrlKey || event.metaKey);
      else if (/^(https?:|mailto:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
      else if (href && !href.startsWith('#')) void this.app.workspace.openLinkText(href, '');
    };
    this.dialogArea = this.contentEl.createDiv({ cls: 'pi-chat-dialogs' });
    const form = this.contentEl.createEl('form', { cls: 'pi-chat-composer' });
    this.composer = form.createEl('textarea', { attr: { rows: '4', placeholder: '向 Pi 下达任务…（@ 选笔记，⌘ / Ctrl + Enter 发送）', 'aria-label': '任务内容' } });
    const contextActions = form.createDiv({ cls: 'pi-chat-context-actions', attr: { role: 'group', 'aria-label': '添加笔记上下文' } });
    const currentNote = contextActions.createEl('button', { text: '添加当前笔记', attr: { type: 'button' } });
    const selection = contextActions.createEl('button', { text: '添加选区', attr: { type: 'button' } });
    const pickNote = contextActions.createEl('button', { text: '@笔记', attr: { type: 'button', 'aria-label': '搜索并添加 Vault 笔记' } });
    this.contextButtons = [currentNote, selection, pickNote];
    this.contextList = form.createDiv({ cls: 'pi-chat-context', attr: { role: 'group', 'aria-label': '已添加的笔记上下文' } });
    const actions = form.createDiv({ cls: 'pi-chat-actions' });
    this.stopButton = actions.createEl('button', { text: '停止', attr: { type: 'button' } });
    this.sendButton = actions.createEl('button', { text: '发送', cls: 'mod-cta', attr: { type: 'submit' } });
    try {
      this.chat = this.plugin.acquire(this);
      this.unsubscribe = this.chat.subscribe((state) => this.update(state));
    } catch (error) {
      this.showError(error);
      for (const button of [this.connectButton, this.sendButton, this.stopButton, ...this.contextButtons]) button.disabled = true;
      return;
    }
    currentNote.onclick = () => this.run(async () => this.chat!.addCurrentNote());
    selection.onclick = () => this.run(async () => this.chat!.addSelection());
    pickNote.onclick = () => this.openNotePicker();
    this.composer.oninput = (event) => {
      const input = event as InputEvent;
      if (input.isComposing || input.inputType !== 'insertText' || input.data !== '@') return;
      const value = this.composer.value;
      const start = this.composer.selectionStart - 1;
      if (start >= 0 && (start === 0 || /\s/u.test(value[start - 1]!))) this.openNotePicker({ value, start });
    };
    this.connectButton.onclick = () => {
      const chat = this.chat!;
      this.run(() => ['disconnected', 'error'].includes(chat.state.phase) ? chat.connect(this.plugin.piPath || undefined) : chat.close());
    };
    form.onsubmit = (event) => { event.preventDefault(); this.submit(); };
    this.composer.onkeydown = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); this.submit(); }
    };
    this.stopButton.onclick = () => this.run(() => this.chat!.stop());
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.notePicker?.close();
    this.unsubscribe?.();
    clearTimeout(this.renderTimer);
    this.entries.clear();
    this.dialogs.clear();
    await this.plugin.release(this);
  }

  private submit(): void {
    if (this.chat?.state.phase !== 'idle' || !this.composer.value.trim()) return;
    const composer = this.composer;
    const value = composer.value;
    composer.value = '';
    this.run(async () => {
      try { await this.chat!.send(value); }
      catch (error) { if (!this.closed && this.composer === composer && !composer.value) composer.value = value; throw error; }
    });
  }

  private openNotePicker(trigger?: { value: string; start: number }): void {
    const chat = this.chat;
    if (!chat || this.notePicker || ['preparing', 'closing'].includes(chat.state.phase)) return;
    this.notePicker = new NotePicker(this.app, chat, (path) => {
      if (this.closed) return;
      this.run(async () => {
        chat.addNote(path);
        if (trigger && this.composer.value === trigger.value) this.composer.setRangeText('', trigger.start, trigger.start + 1, 'end');
      });
    }, () => { this.notePicker = undefined; });
    this.notePicker.open();
  }

  private run(action: () => Promise<void>): void {
    const generation = ++this.actionGeneration;
    this.localError = undefined;
    void action().catch((error: unknown) => { if (!this.closed && generation === this.actionGeneration) this.showError(error); });
  }
  private showError(error: unknown): void {
    this.localError = error instanceof Error ? error.message : '操作失败。';
    this.errors.textContent = this.localError;
  }

  private update(state: ChatState): void {
    if (this.closed) return;
    this.latest = state;
    this.status.textContent = phases[state.phase];
    this.errors.textContent = this.localError ?? state.error ?? '';
    this.connectButton.textContent = ['disconnected', 'error'].includes(state.phase) ? '连接 Pi（默认权限）' : '断开';
    this.connectButton.disabled = state.phase === 'closing';
    this.sendButton.disabled = state.phase !== 'idle';
    this.stopButton.disabled = !['preparing', 'running'].includes(state.phase) && !(state.phase === 'waiting' && state.sessionFile);
    const contextLocked = ['preparing', 'closing'].includes(state.phase);
    this.composer.readOnly = contextLocked;
    for (const button of this.contextButtons) button.disabled = contextLocked;
    this.renderContexts(state.contexts, contextLocked);
    for (const [id, element] of this.dialogs) {
      if (!state.dialogs.some((dialog) => dialog.id === id)) { element.remove(); this.dialogs.delete(id); }
    }
    for (const dialog of state.dialogs) if (!this.dialogs.has(dialog.id)) this.renderDialog(dialog);
    if (!this.renderTimer) this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (this.latest && !this.closed) this.renderEntries(this.latest.entries);
    }, 50);
  }

  private renderContexts(contexts: ChatState['contexts'], locked: boolean): void {
    const key = `${locked}:${contexts.map(({ id }) => id).join(',')}`;
    if (key === this.contextKey) return;
    this.contextKey = key;
    this.contextList.empty();
    if (!contexts.length) return;
    this.contextList.createDiv({ cls: 'pi-chat-context-help', text: '正文在发送时读取；选区保留添加时的原文。' });
    for (const item of contexts) {
      const row = this.contextList.createDiv({ cls: 'pi-chat-context-row' });
      const label = contextLabel(item);
      if (item.kind === 'selection') {
        const details = row.createEl('details');
        details.createEl('summary', { text: label });
        details.createEl('pre', { text: item.text });
      } else row.createSpan({ text: label });
      const remove = row.createEl('button', { text: '移除', attr: { type: 'button', 'aria-label': `移除 ${label}` } });
      remove.disabled = locked;
      remove.onclick = () => this.run(async () => this.chat!.removeContext(item.id));
    }
  }

  private renderEntries(entries: ChatEntry[]): void {
    const follow = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 80;
    const ids = new Set(entries.map((entry) => entry.id));
    for (const [id, element] of this.entries) if (!ids.has(id)) {
      element.row.remove(); this.entries.delete(id);
    }
    for (const entry of entries) {
      let element = this.entries.get(entry.id);
      if (!element) {
        const row = this.log.createEl(entry.role === 'tool' ? 'details' : 'article', { cls: `pi-chat-entry pi-chat-${entry.role}` });
        const label = row.createEl(entry.role === 'tool' ? 'summary' : 'strong');
        const args = entry.role === 'tool' ? row.createEl('pre', { cls: 'pi-chat-tool-args' }) : undefined;
        if (entry.role === 'user' && entry.contexts?.length) {
          const materials = row.createEl('details', { cls: 'pi-chat-sent-context' });
          materials.createEl('summary', { text: `附加上下文（${entry.contexts.length} 项）` });
          const list = materials.createEl('ul');
          for (const item of entry.contexts) list.createEl('li', { text: contextLabel(item) });
        }
        const body = row.createDiv();
        element = { row, label, body, args };
        this.entries.set(entry.id, element);
      }
      if (entry.role === 'tool') {
        element.label.textContent = `${entry.name} · ${{ running: '执行中', success: '完成', error: '错误 / 已中断' }[entry.status]}`;
        element.args!.textContent = JSON.stringify(entry.args, null, 2) ?? '';
        element.body.addClass('pi-chat-tool-output');
        element.body.textContent = entry.output;
      } else {
        element.label.textContent = entry.role === 'user' ? '你' : entry.role === 'assistant' ? (entry.pending ? 'Pi · 生成中' : 'Pi') : '提示';
        if (element.rendered !== entry.text) {
          element.rendered = entry.text;
          if (entry.role === 'notice') element.body.textContent = entry.text;
          // Only our HTML-disabled parser supplies this markup; no Obsidian post-processors.
          else element.body.innerHTML = renderChatMarkdown(entry.text);
        }
      }
    }
    if (follow) this.log.scrollTop = this.log.scrollHeight;
  }

  private renderDialog(dialog: ChatDialog): void {
    const form = this.dialogArea.createEl('form', { cls: 'pi-chat-dialog', attr: { 'aria-label': dialog.title } });
    this.dialogs.set(dialog.id, form);
    form.createEl('strong', { text: dialog.title });
    if (dialog.message) form.createEl('p', { text: dialog.message });
    let field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | undefined;
    if (dialog.method === 'select') {
      const select = form.createEl('select', { attr: { 'aria-label': dialog.title } });
      select.createEl('option', { text: '请选择…', value: '' });
      for (const option of dialog.options ?? []) select.createEl('option', { text: option, value: option });
      field = select;
    } else if (dialog.method === 'editor') {
      field = form.createEl('textarea', { attr: { rows: '6', 'aria-label': dialog.title } });
      field.value = dialog.prefill ?? '';
    } else if (dialog.method === 'input') {
      field = form.createEl('input', { attr: { type: 'text', placeholder: dialog.placeholder ?? '', 'aria-label': dialog.title } });
    }
    let remember: HTMLInputElement | undefined;
    if (dialog.source === 'trust') {
      const label = form.createEl('label');
      remember = label.createEl('input', { attr: { type: 'checkbox' } });
      label.appendText('记住此 Vault 的决定（保存到 Pi 信任记录）');
    }
    const finish = (answer: DialogAnswer) => this.run(() => this.chat!.respond(dialog.id, { ...answer, remember: remember?.checked }));
    const buttons = form.createDiv({ cls: 'pi-chat-actions' });
    buttons.createEl('button', { text: '取消', attr: { type: 'button' } }).onclick = () => finish({ cancelled: true });
    if (dialog.method === 'confirm') {
      buttons.createEl('button', { text: '拒绝', attr: { type: 'button' } }).onclick = () => finish({ confirmed: false });
      buttons.createEl('button', { text: '允许', attr: { type: 'button' } }).onclick = () => finish({ confirmed: true });
    } else buttons.createEl('button', { text: '提交', attr: { type: 'submit' } });
    form.onsubmit = (event) => { event.preventDefault(); if (dialog.method !== 'confirm') finish({ value: field?.value ?? '' }); };
    form.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); finish({ cancelled: true }); } };
    field?.focus();
  }
}

class NotePicker extends SuggestModal<string> {
  constructor(app: App, private readonly chat: ChatSession, private readonly choose: (path: string) => void, private readonly closed: () => void) {
    super(app);
    this.setPlaceholder('搜索 Vault 笔记名称或路径…');
    this.emptyStateText = '没有匹配的 Markdown 笔记';
  }
  getSuggestions(query: string): string[] { return this.chat.searchNotes(query); }
  renderSuggestion(path: string, el: HTMLElement): void { el.createDiv({ text: path }); }
  onChooseSuggestion(path: string): void { this.choose(path); }
  onClose(): void { super.onClose(); this.closed(); }
}
