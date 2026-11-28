import { ItemView, type WorkspaceLeaf } from 'obsidian';
import { renderChatMarkdown } from './markdown';
import { ChatSession, type ChatDialog, type ChatEntry, type ChatState, type DialogAnswer } from './chat-session';
import type PiPlugin from './main';
import { contextLabel } from './note-context';
import { NoteMention } from './note-mention';
import { ContextPathCard } from './context-path-card';
import { PermissionPicker } from './permission-picker';
import { ModelPicker } from './model-picker';
import { SessionTabs, tabTitle } from './session-tabs';

let nextViewId = 0;

export const VIEW_TYPE = 'pi4obsidian-chat';
const phases: Record<ChatState['phase'], string> = {
  disconnected: '未连接', connecting: '启动中', idle: '可输入', preparing: '正在准备上下文', running: '运行中', waiting: '等待交互', stopping: '停止中', error: '连接失败', closing: '断开中', switching: '切换会话中', configuring: '调整会话设置中',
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
  private tabs?: SessionTabs;
  private activeTabId?: string;
  private tabList!: HTMLElement;
  private tabElements = new Map<string, { row: HTMLElement; select: HTMLButtonElement; label: HTMLElement; status: HTMLElement; close: HTMLButtonElement }>();
  private empty!: HTMLElement;
  private closeArea!: HTMLElement;
  private pendingClose?: string;
  private composerForm!: HTMLFormElement;
  private unsubscribe?: () => void;
  private log!: HTMLElement;
  private status!: HTMLElement;
  private errors!: HTMLElement;
  private connectButton!: HTMLButtonElement;
  private taskButton!: HTMLButtonElement;
  private composer!: HTMLTextAreaElement;
  private contextList!: HTMLElement;
  private contextKey?: string;
  private contextPathCard?: ContextPathCard;
  private removeLabelId = '';
  private notePicker?: NoteMention;
  private dialogArea!: HTMLElement;
  private historyPanel!: HTMLElement;
  private historyStatus!: HTMLElement;
  private historyList!: HTMLElement;
  private historyButton!: HTMLButtonElement;
  private refreshButton!: HTMLButtonElement;
  private newSessionButton!: HTMLButtonElement;
  private permissionPicker?: PermissionPicker;
  private modelPicker?: ModelPicker;
  private unsubscribePreferences?: () => void;
  private historyKey?: string;
  private entries = new Map<string, EntryElements>();
  private dialogs = new Map<string, HTMLElement>();
  private latest?: ChatState;
  private renderTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private localError?: string;
  private actionGenerations = new Map<string, number>();
  private viewGeneration = 0;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: PiPlugin) { super(leaf); }
  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return 'Pi chat'; }
  getIcon(): string { return 'message-square'; }

  async onOpen(): Promise<void> {
    this.viewGeneration++;
    this.closed = false;
    this.localError = undefined;
    this.activeTabId = undefined;
    this.tabElements.clear();
    this.pendingClose = undefined;
    this.contextKey = undefined;
    this.historyKey = undefined;
    this.modelPicker?.destroy();
    this.permissionPicker?.destroy();
    this.unsubscribePreferences?.();
    this.contextPathCard?.destroy();
    this.contentEl.empty();
    this.contentEl.addClass('pi4obsidian-chat');
    this.contentEl.setAttribute('title', ''); // Do not inherit a native tooltip from the host pane.
    const id = `pi-chat-${++nextViewId}`;
    const header = this.contentEl.createDiv({ cls: 'pi-chat-header' });
    header.createEl('strong', { text: 'Pi' });
    this.status = header.createEl('span', { attr: { role: 'status', 'aria-live': 'polite' } });
    this.connectButton = header.createEl('button', { text: '重试连接', attr: { type: 'button' } });
    this.connectButton.hidden = true;
    const bar = this.contentEl.createDiv({ cls: 'pi-chat-tabs' });
    this.tabList = bar.createDiv({ cls: 'pi-chat-tab-list', attr: { role: 'tablist', 'aria-label': 'Pi 会话' } });
    this.newSessionButton = bar.createEl('button', { text: '+', cls: 'pi-chat-new-tab', attr: { type: 'button', 'aria-label': '新建会话' } });
    this.tabList.onkeydown = (event) => this.navigateTabs(event);
    this.closeArea = this.contentEl.createDiv({ cls: 'pi-chat-close-area' });
    this.empty = this.contentEl.createDiv({ cls: 'pi-chat-empty', text: '没有打开的会话。点击 + 新建；关闭标签不会删除历史。' });
    const sessions = this.contentEl.createDiv({ cls: 'pi-chat-session-controls' });
    this.historyButton = sessions.createEl('button', { text: '会话列表', attr: { type: 'button', 'aria-expanded': 'false' } });
    this.historyPanel = this.contentEl.createDiv({ cls: 'pi-chat-history' });
    this.historyPanel.hidden = true;
    this.refreshButton = this.historyPanel.createEl('button', { text: '刷新列表', attr: { type: 'button' } });
    this.historyStatus = this.historyPanel.createDiv({ cls: 'pi-chat-history-status', attr: { role: 'status' } });
    this.historyList = this.historyPanel.createDiv({ cls: 'pi-chat-history-list' });
    const warning = this.contentEl.createEl('details', { cls: 'pi-chat-warning' });
    warning.createEl('summary', { text: '工具级权限 · Vault 不是沙箱' });
    warning.createEl('p', { text: '每次连接/恢复从 Pi 默认开始，不额外审批。只读仅放行 Pi 内置读取/搜索工具；逐次确认对其他工具逐次批准。受信任扩展仍可在工具调用之外执行代码；读取不限制为 Vault 内路径。这不是文件、进程或网络沙箱。Vault 信任另行决定。' });
    warning.createEl('p', { text: '会话保存到 Vault 根目录的 .pi4obsidian/sessions/。历史可能含笔记和工具输出；请检查同步和版本管理规则。TUI 专属扩展界面不受支持。' });
    warning.createEl('p', { text: '多个会话标签共享 Vault，不提供同笔记写入锁或隔离。请避免并行任务修改同一笔记。' });
    this.errors = this.contentEl.createDiv({ cls: 'pi-chat-error', attr: { role: 'alert' } });
    this.contentEl.createSpan({ cls: 'pi-chat-sr-only', text: 'Pi 对话', attr: { id: `${id}-log-label` } });
    this.log = this.contentEl.createDiv({ cls: 'pi-chat-log', attr: { role: 'log', 'aria-labelledby': `${id}-log-label` } });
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
    const form = this.composerForm = this.contentEl.createEl('form', { cls: 'pi-chat-composer' });
    form.createSpan({ cls: 'pi-chat-sr-only', text: '已添加的笔记上下文', attr: { id: `${id}-context-label` } });
    this.contextList = form.createDiv({ cls: 'pi-chat-context', attr: { role: 'group', 'aria-labelledby': `${id}-context-label` } });
    this.contextPathCard = new ContextPathCard(this.contextList);
    this.removeLabelId = `${id}-remove-label`;
    form.createSpan({ cls: 'pi-chat-sr-only', text: '移除上下文', attr: { id: this.removeLabelId } });
    const inputArea = form.createDiv({ cls: 'pi-chat-input-area' });
    form.createEl('label', { cls: 'pi-chat-sr-only', text: '任务内容', attr: { for: `${id}-task` } });
    this.composer = inputArea.createEl('textarea', { attr: { id: `${id}-task`, rows: '4', placeholder: '向 Pi 下达任务…输入 @ 选择笔记或目录' } });
    const actions = form.createDiv({ cls: 'pi-chat-actions' });
    const modelTrigger = actions.createEl('button', { attr: { type: 'button' } });
    this.modelPicker = new ModelPicker(modelTrigger, {
      model: (model) => this.run(() => this.chat!.setModel(model.provider, model.id)),
      effort: (level) => this.run(() => this.chat!.setThinkingLevel(level)),
      refresh: () => this.run(() => this.chat!.refreshModels()),
    });
    const permissionTrigger = actions.createEl('button', { attr: { type: 'button' } });
    this.permissionPicker = new PermissionPicker(permissionTrigger, `${id}-permission`, (mode) => this.run(() => this.chat!.setPermissionMode(mode)));
    this.taskButton = actions.createEl('button', { text: '发送', cls: 'pi-chat-task-button mod-cta', attr: { type: 'submit' } });
    try {
      this.tabs = this.plugin.acquire(this);
      this.unsubscribe = this.tabs.subscribe(() => this.updateTabs());
      this.unsubscribePreferences = this.plugin.preferences.subscribe(() => this.updateTabs());
    } catch (error) {
      this.showError(error);
      for (const button of [this.connectButton, this.taskButton, this.historyButton, this.newSessionButton, permissionTrigger, modelTrigger]) button.disabled = true;
      return;
    }
    this.notePicker = new NoteMention(this.composer, inputArea, {
      search: (query) => this.chat!.searchContextPaths(query),
      choose: (path) => { this.tabs?.setError(this.activeTabId!); this.chat!.addContextPath(path); },
      error: (error) => this.showError(error),
    });
    this.notePicker.setDisabled(!this.chat || this.composer.readOnly);
    this.historyButton.onclick = () => {
      this.historyPanel.hidden = !this.historyPanel.hidden;
      this.historyButton.setAttribute('aria-expanded', String(!this.historyPanel.hidden));
      if (!this.historyPanel.hidden) this.run(() => this.chat!.refreshSessions());
    };
    this.refreshButton.onclick = () => this.run(() => this.chat!.refreshSessions());
    this.newSessionButton.onclick = () => {
      try { this.tabs!.create(); }
      catch (error) { this.showError(error); }
    };
    this.connectButton.onclick = () => {
      const chat = this.chat;
      if (chat?.state.phase === 'error') this.run(() => chat.connect(this.plugin.piPath || undefined));
    };
    form.onsubmit = (event) => { event.preventDefault(); this.submit(); };
    this.composer.onkeydown = (event) => {
      if (!event.defaultPrevented && event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); this.submit(); }
    };
    this.composer.oninput = () => {
      if (this.activeTabId) this.tabs?.setDraft(this.activeTabId, this.composer.value);
      this.updateTaskButton(this.latest);
    };
    this.taskButton.onclick = () => {
      const chat = this.chat;
      if (chat && !this.closed && this.taskButton.type === 'button' && this.canStop(chat.state)) this.run(() => chat.stop());
    };
  }

  async onClose(): Promise<void> {
    this.viewGeneration++;
    this.closed = true;
    this.notePicker?.destroy();
    this.notePicker = undefined;
    this.contextPathCard?.destroy();
    this.contextPathCard = undefined;
    this.modelPicker?.destroy();
    this.modelPicker = undefined;
    this.permissionPicker?.destroy();
    this.permissionPicker = undefined;
    this.unsubscribePreferences?.();
    this.unsubscribe?.();
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.entries.clear();
    this.dialogs.clear();
    this.pendingClose = undefined;
    this.closeArea.empty();
    await this.plugin.release(this);
  }

  private updateTabs(): void {
    if (this.closed || !this.tabs) return;
    const active = this.tabs.active;
    const ids = new Set(this.tabs.tabs.map((tab) => tab.id));
    for (const [id, elements] of this.tabElements) if (!ids.has(id)) {
      elements.row.remove(); this.tabElements.delete(id); this.actionGenerations.delete(id);
    }
    for (const tab of this.tabs.tabs) {
      let elements = this.tabElements.get(tab.id);
      if (!elements) {
        const row = this.tabList.createDiv({ cls: 'pi-chat-tab', attr: { role: 'presentation' } });
        const select = row.createEl('button', { cls: 'pi-chat-tab-select', attr: { type: 'button', role: 'tab' } });
        select.dataset.tab = tab.id;
        const label = select.createSpan({ cls: 'pi-chat-tab-title' });
        const status = select.createSpan({ cls: 'pi-chat-tab-status' });
        const close = row.createEl('button', { text: '×', cls: 'pi-chat-tab-close', attr: { type: 'button' } });
        select.onclick = () => this.tabs?.select(tab.id);
        close.onclick = () => this.requestClose(tab.id);
        elements = { row, select, label, status, close };
        this.tabElements.set(tab.id, elements);
      }
      const state = tab.session.state;
      const title = tabTitle(tab);
      const status = tab.closing ? '关闭中' : state.dialogs.length ? '待处理交互' : phases[state.phase];
      elements.label.textContent = title;
      elements.status.textContent = status;
      elements.row.dataset.attention = String(state.dialogs.length > 0);
      elements.row.classList.toggle('is-active', tab === active);
      elements.select.setAttribute('aria-selected', String(tab === active));
      elements.select.setAttribute('aria-label', `${title} · ${status}`);
      elements.select.tabIndex = tab === active ? 0 : -1;
      elements.close.setAttribute('aria-label', `关闭会话：${title}`);
      elements.close.disabled = tab.closing || this.tabs.disposed;
    }
    this.newSessionButton.disabled = this.tabs.disposed;
    this.empty.hidden = !!active;
    this.composerForm.hidden = this.log.hidden = this.dialogArea.hidden = !active;
    this.historyButton.disabled = !active;
    if (active?.id !== this.activeTabId) {
      this.activeTabId = active?.id;
      this.chat = active?.session;
      this.latest = undefined;
      this.localError = undefined;
      this.contextKey = this.historyKey = undefined;
      clearTimeout(this.renderTimer); this.renderTimer = undefined;
      this.notePicker?.reset(); this.modelPicker?.hide(); this.permissionPicker?.hide(); this.contextPathCard?.hide();
      this.log.empty(); this.entries.clear(); this.dialogArea.empty(); this.dialogs.clear(); this.contextList.empty();
      this.historyList.empty(); this.historyStatus.textContent = '';
    }
    if (this.pendingClose && !this.tabs.get(this.pendingClose)) { this.pendingClose = undefined; this.closeArea.empty(); }
    if (active) {
      if (this.composer.value !== active.draft) this.composer.value = active.draft;
      this.update(active.session.state);
    } else {
      this.chat = undefined;
      this.composer.value = '';
      this.status.textContent = '无打开的会话';
      this.errors.textContent = this.localError ?? '';
      this.connectButton.hidden = true;
      this.taskButton.disabled = true;
      this.historyPanel.hidden = true;
      this.historyButton.setAttribute('aria-expanded', 'false');
      this.notePicker?.setDisabled(true);
    }
  }

  private navigateTabs(event: KeyboardEvent): void {
    const buttons = Array.from(this.tabList.querySelectorAll<HTMLButtonElement>('[role=tab]'));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]!;
    this.tabs?.select(target.dataset.tab!);
    target.focus();
  }

  private requestClose(id: string): void {
    if (!this.tabs?.get(id) || this.tabs.get(id)!.closing) return;
    const viewGeneration = this.viewGeneration;
    void this.tabs.close(id).then((closed) => {
      if (closed || this.closed || viewGeneration !== this.viewGeneration || !this.tabs?.get(id)) return;
      this.pendingClose = id;
      this.closeArea.empty();
      const prompt = this.closeArea.createDiv({ cls: 'pi-chat-close-confirm', attr: { role: 'alertdialog', 'aria-label': '关闭会话确认' } });
      prompt.createEl('p', { text: `「${tabTitle(this.tabs.get(id)!)}」尚未空闲。停止并关闭这个会话？其他标签继续运行，历史不会删除。` });
      const cancel = prompt.createEl('button', { text: '取消', attr: { type: 'button' } });
      const dismiss = () => { this.pendingClose = undefined; this.closeArea.empty(); };
      cancel.onclick = dismiss;
      prompt.createEl('button', { text: '停止并关闭', attr: { type: 'button' } }).onclick = () => {
        if (this.pendingClose !== id || !this.closeArea.contains(prompt)) return;
        dismiss();
        this.run(() => this.tabs!.close(id, true), id);
      };
      prompt.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); dismiss(); } };
      cancel.focus();
    }).catch((error: unknown) => this.tabs?.setError(id, error instanceof Error ? error.message : '关闭失败。'));
  }

  private canSend(state: ChatState): boolean {
    return state.phase === 'idle' && !!state.models.current && !state.models.uncertain && !state.models.scopeError && !!this.composer.value.trim();
  }

  private canStop(state: ChatState): boolean {
    return state.phase === 'preparing' || state.phase === 'running' || (state.phase === 'waiting' && !!state.sessionFile);
  }

  private updateTaskButton(state: ChatState | undefined): void {
    if (this.closed || !state) return;
    const canStop = this.canStop(state);
    const stopping = state.phase === 'stopping';
    const send = !canStop && !stopping;
    const text = send ? '发送' : '停止';
    if (this.taskButton.textContent !== text) this.taskButton.textContent = text;
    this.taskButton.type = send ? 'submit' : 'button';
    this.taskButton.classList.toggle('mod-cta', send);
    this.taskButton.setAttribute('aria-busy', String(stopping));
    this.taskButton.disabled = send ? !this.canSend(state) : !canStop;
  }

  private submit(): void {
    const chat = this.chat;
    if (!chat || this.closed || !this.canSend(chat.state)) return;
    const id = this.activeTabId!;
    const value = this.composer.value;
    this.notePicker?.reset();
    const version = this.tabs!.setDraft(id, '');
    this.run(async () => {
      try { await chat.send(value); }
      catch (error) {
        // Preparation may finish after a tab switch. Restore only its own draft,
        // and never overwrite text the user has since edited in that tab.
        if (this.tabs?.get(id)?.draftVersion === version) this.tabs?.setDraft(id, value);
        throw error;
      }
    }, id);
  }

  private run(action: () => Promise<unknown>, id = this.activeTabId): void {
    if (!id || this.closed) return;
    const generation = (this.actionGenerations.get(id) ?? 0) + 1;
    const viewGeneration = this.viewGeneration;
    this.actionGenerations.set(id, generation);
    this.tabs?.setError(id);
    void action().catch((error: unknown) => {
      if (!this.closed && viewGeneration === this.viewGeneration && generation === this.actionGenerations.get(id)) this.tabs?.setError(id, error instanceof Error ? error.message : '操作失败。');
    });
  }
  private showError(error: unknown): void {
    const message = error instanceof Error ? error.message : '操作失败。';
    if (this.activeTabId) this.tabs?.setError(this.activeTabId, message);
    else { this.localError = message; this.errors.textContent = message; }
  }

  private update(state: ChatState): void {
    if (this.closed) return;
    this.latest = state;
    this.status.textContent = state.dialogs.some((dialog) => dialog.source === 'trust') ? '等待 Vault 信任确认' : phases[state.phase];
    this.errors.textContent = this.tabs?.active?.error ?? state.error ?? state.models.scopeError ?? state.models.error ?? '';
    this.connectButton.hidden = state.phase !== 'error';
    this.connectButton.disabled = state.phase !== 'error';
    this.updateTaskButton(state);
    this.permissionPicker?.update(state);
    const contextLocked = ['preparing', 'closing', 'switching', 'configuring'].includes(state.phase);
    this.composer.readOnly = contextLocked;
    this.notePicker?.setDisabled(contextLocked);
    this.renderContexts(state.contexts, contextLocked);
    this.modelPicker?.update(state, this.plugin.preferences.visibleModels);
    this.renderSessions(state);
    for (const [id, element] of this.dialogs) {
      if (!state.dialogs.some((dialog) => dialog.id === id)) { element.remove(); this.dialogs.delete(id); }
    }
    for (const dialog of state.dialogs) if (!this.dialogs.has(dialog.id)) this.renderDialog(dialog);
    if (!this.renderTimer) this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (this.latest && !this.closed) this.renderEntries(this.latest.entries);
    }, 50);
  }

  private renderSessions(state: ChatState): void {
    const idle = ['idle', 'disconnected', 'error'].includes(state.phase);
    this.refreshButton.disabled = state.historyLoading === true;
    const key = JSON.stringify([idle, state.historyLoading, state.historyError, state.sessionFile, state.sessions]);
    if (key === this.historyKey) return;
    this.historyKey = key;
    this.historyList.empty();
    this.historyStatus.textContent = state.historyError ?? (state.historyLoading ? '正在读取当前 Vault 的历史…'
      : !idle ? '当前标签请先停止任务并等待空闲，再恢复历史；可点击 + 新建并行会话。'
        : !state.sessions.length ? '当前 Vault 尚无已保存会话。发送消息后将由 Pi 保存原生 JSONL。' : '选择会话恢复，不会重新执行历史任务。');
    for (const session of state.sessions) {
      const row = this.historyList.createDiv({ cls: 'pi-chat-history-row' });
      const open = row.createEl('button', { cls: 'pi-chat-history-open', attr: { type: 'button' } });
      open.createSpan({ cls: 'pi-chat-history-name', text: session.title });
      open.createEl('small', { text: [session.updatedAt ? new Date(session.updatedAt).toLocaleString() : '', session.messageCount !== undefined ? `${session.messageCount} 条记录` : '', session.id?.slice(0, 8)].filter(Boolean).join(' · ') });
      if (session.file === state.sessionFile) open.setAttribute('aria-current', 'true');
      open.disabled = !idle || Boolean(session.error) || state.historyLoading === true;
      if (session.error) row.createDiv({ cls: 'pi-chat-error', text: session.error });
      const chat = this.chat!;
      const id = this.activeTabId!;
      open.onclick = () => this.run(async () => {
        await this.tabs!.restore(id, session.file);
        await chat.refreshSessions();
      }, id);
    }
  }

  private renderContexts(contexts: ChatState['contexts'], locked: boolean): void {
    const key = `${locked}:${contexts.map(({ id }) => id).join(',')}`;
    if (key === this.contextKey) return;
    this.contextKey = key;
    this.contextPathCard?.hide();
    this.contextList.empty();
    if (!contexts.length) return;
    const chips = this.contextList.createDiv({ cls: 'pi-chat-context-chips' });
    for (const item of contexts) {
      const row = chips.createDiv({ cls: `pi-chat-context-chip pi-chat-context-${item.kind}` });
      this.contextPathCard?.bind(row, item);
      const text = item.kind === 'selection' ? item.text.replace(/\s+/gu, ' ').trim()
        : `${item.path.split('/').at(-1) ?? item.path}${item.kind === 'directory' ? '/' : ''}`;
      const sourceId = `${this.removeLabelId}-${item.id}`;
      row.createSpan({ cls: 'pi-chat-chip-source', text, attr: { id: sourceId } });
      const remove = row.createEl('button', { text: '×', attr: { type: 'button', 'aria-labelledby': `${this.removeLabelId} ${sourceId}` } });
      remove.disabled = locked;
      const chat = this.chat!;
      const id = this.activeTabId!;
      remove.onclick = () => {
        if (this.chat === chat && this.contextList.contains(row)) this.run(async () => chat.removeContext(item.id), id);
      };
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
        element.label.textContent = `${entry.name}${entry.historical ? ' · 历史' : ''} · ${{ running: '执行中', success: '完成', error: '错误 / 已中断' }[entry.status]}`;
        element.args!.textContent = JSON.stringify(entry.args, null, 2) ?? '';
        element.body.addClass('pi-chat-tool-output');
        element.body.textContent = entry.output;
      } else {
        element.label.textContent = (entry.role === 'user' ? '你' : entry.role === 'assistant' ? (entry.pending ? 'Pi · 生成中' : 'Pi') : '提示') + (entry.historical ? ' · 历史' : '');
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
    const chat = this.chat!;
    const id = this.activeTabId!;
    const finish = (answer: DialogAnswer) => {
      if (this.chat === chat && this.dialogArea.contains(form)) this.run(() => chat.respond(dialog.id, { ...answer, remember: remember?.checked }), id);
    };
    const buttons = form.createDiv({ cls: 'pi-chat-actions' });
    const cancelButton = buttons.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancelButton.onclick = () => finish({ cancelled: true });
    if (dialog.method === 'confirm') {
      buttons.createEl('button', { text: '拒绝', attr: { type: 'button' } }).onclick = () => finish({ confirmed: false });
      buttons.createEl('button', { text: '允许', attr: { type: 'button' } }).onclick = () => finish({ confirmed: true });
    } else buttons.createEl('button', { text: '提交', attr: { type: 'submit' } });
    form.onsubmit = (event) => { event.preventDefault(); if (dialog.method !== 'confirm') finish({ value: field?.value ?? '' }); };
    form.onkeydown = (event) => { if (event.key === 'Escape') { event.preventDefault(); finish({ cancelled: true }); } };
    if (field) field.focus();
    else if (dialog.source === 'permission') cancelButton.focus();
  }
}
