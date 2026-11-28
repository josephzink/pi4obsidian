import { ItemView, type WorkspaceLeaf } from 'obsidian';
import { renderChatMarkdown } from './markdown';
import { ChatSession, type ChatDialog, type ChatEntry, type ChatState, type DialogAnswer } from './chat-session';
import type PiPlugin from './main';
import { contextLabel } from './note-context';
import { NoteMention } from './note-mention';
import { ContextPathCard } from './context-path-card';
import { isPermissionMode, permissionLabels, permissionModes } from './permission-policy';
import { modelKey } from './model-settings';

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
  private unsubscribe?: () => void;
  private log!: HTMLElement;
  private status!: HTMLElement;
  private errors!: HTMLElement;
  private connectButton!: HTMLButtonElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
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
  private sessionTitle!: HTMLElement;
  private permissionSelect!: HTMLSelectElement;
  private permissionStatus!: HTMLElement;
  private modelSelect!: HTMLSelectElement;
  private thinkingSelect!: HTMLSelectElement;
  private refreshModelsButton!: HTMLButtonElement;
  private modelStatus!: HTMLElement;
  private modelOptionsKey?: string;
  private historyKey?: string;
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
    this.localError = undefined;
    this.contextKey = undefined;
    this.historyKey = undefined;
    this.modelOptionsKey = undefined;
    this.contextPathCard?.destroy();
    this.contentEl.empty();
    this.contentEl.addClass('pi4obsidian-chat');
    this.contentEl.setAttribute('title', ''); // Do not inherit a native tooltip from the host pane.
    const id = `pi-chat-${++nextViewId}`;
    const header = this.contentEl.createDiv({ cls: 'pi-chat-header' });
    header.createEl('strong', { text: 'Pi' });
    this.status = header.createEl('span', { attr: { role: 'status', 'aria-live': 'polite' } });
    this.connectButton = header.createEl('button', { text: '连接 Pi' });
    const sessions = this.contentEl.createDiv({ cls: 'pi-chat-session-controls' });
    this.sessionTitle = sessions.createSpan({ cls: 'pi-chat-session-title', text: '新会话' });
    this.historyButton = sessions.createEl('button', { text: '会话列表', attr: { type: 'button', 'aria-expanded': 'false' } });
    this.newSessionButton = sessions.createEl('button', { text: '新建会话', attr: { type: 'button' } });
    this.historyPanel = this.contentEl.createDiv({ cls: 'pi-chat-history' });
    this.historyPanel.hidden = true;
    this.refreshButton = this.historyPanel.createEl('button', { text: '刷新列表', attr: { type: 'button' } });
    this.historyStatus = this.historyPanel.createDiv({ cls: 'pi-chat-history-status', attr: { role: 'status' } });
    this.historyList = this.historyPanel.createDiv({ cls: 'pi-chat-history-list' });
    const modelControls = this.contentEl.createDiv({ cls: 'pi-chat-model-controls' });
    modelControls.createEl('label', { text: '模型', attr: { for: `${id}-model` } });
    this.modelSelect = modelControls.createEl('select', { attr: { id: `${id}-model` } });
    modelControls.createEl('label', { text: '思考等级', attr: { for: `${id}-thinking` } });
    this.thinkingSelect = modelControls.createEl('select', { attr: { id: `${id}-thinking` } });
    this.refreshModelsButton = modelControls.createEl('button', { text: '刷新模型', attr: { type: 'button' } });
    this.modelStatus = this.contentEl.createDiv({ cls: 'pi-chat-model-status', attr: { role: 'status', 'aria-live': 'polite' } });
    const permissions = this.contentEl.createDiv({ cls: 'pi-chat-permissions' });
    permissions.createEl('label', { text: '权限模式', attr: { for: `${id}-permission` } });
    this.permissionSelect = permissions.createEl('select', { attr: { id: `${id}-permission` } });
    for (const mode of permissionModes) this.permissionSelect.createEl('option', { text: permissionLabels[mode], attr: { value: mode } });
    this.permissionStatus = permissions.createSpan({ attr: { role: 'status' } });
    const warning = this.contentEl.createEl('details', { cls: 'pi-chat-warning' });
    warning.createEl('summary', { text: '工具级权限 · Vault 不是沙箱' });
    warning.createEl('p', { text: '每次连接/恢复从 Pi 默认开始，不额外审批。只读仅放行 Pi 内置读取/搜索工具；逐次确认对其他工具逐次批准。受信任扩展仍可在工具调用之外执行代码；读取不限制为 Vault 内路径。这不是文件、进程或网络沙箱。Vault 信任另行决定。' });
    warning.createEl('p', { text: '会话保存到 Vault 根目录的 .pi4obsidian/sessions/。历史可能含笔记和工具输出；请检查同步和版本管理规则。TUI 专属扩展界面不受支持。' });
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
    const form = this.contentEl.createEl('form', { cls: 'pi-chat-composer' });
    form.createSpan({ cls: 'pi-chat-sr-only', text: '已添加的笔记上下文', attr: { id: `${id}-context-label` } });
    this.contextList = form.createDiv({ cls: 'pi-chat-context', attr: { role: 'group', 'aria-labelledby': `${id}-context-label` } });
    this.contextPathCard = new ContextPathCard(this.contextList);
    this.removeLabelId = `${id}-remove-label`;
    form.createSpan({ cls: 'pi-chat-sr-only', text: '移除上下文', attr: { id: this.removeLabelId } });
    const inputArea = form.createDiv({ cls: 'pi-chat-input-area' });
    form.createEl('label', { cls: 'pi-chat-sr-only', text: '任务内容', attr: { for: `${id}-task` } });
    this.composer = inputArea.createEl('textarea', { attr: { id: `${id}-task`, rows: '4', placeholder: '向 Pi 下达任务…输入 @ 选择笔记或目录' } });
    const actions = form.createDiv({ cls: 'pi-chat-actions' });
    this.stopButton = actions.createEl('button', { text: '停止', attr: { type: 'button' } });
    this.sendButton = actions.createEl('button', { text: '发送', cls: 'mod-cta', attr: { type: 'submit' } });
    try {
      this.chat = this.plugin.acquire(this);
      this.unsubscribe = this.chat.subscribe((state) => this.update(state));
    } catch (error) {
      this.showError(error);
      for (const button of [this.connectButton, this.sendButton, this.stopButton, this.historyButton, this.newSessionButton, this.permissionSelect, this.modelSelect, this.thinkingSelect, this.refreshModelsButton]) button.disabled = true;
      return;
    }
    this.notePicker = new NoteMention(this.composer, inputArea, {
      search: (query) => this.chat!.searchContextPaths(query),
      choose: (path) => { this.localError = undefined; this.chat!.addContextPath(path); },
      error: (error) => this.showError(error),
    });
    this.notePicker.setDisabled(this.composer.readOnly);
    this.historyButton.onclick = () => {
      this.historyPanel.hidden = !this.historyPanel.hidden;
      this.historyButton.setAttribute('aria-expanded', String(!this.historyPanel.hidden));
      if (!this.historyPanel.hidden) this.run(() => this.chat!.refreshSessions());
    };
    this.modelSelect.onchange = () => {
      const selected = this.chat!.state.models.available.find((model) => modelKey(model) === this.modelSelect.value);
      this.modelSelect.value = modelKey(this.chat!.state.models.current);
      if (selected) this.run(() => this.chat!.setModel(selected.provider, selected.id));
    };
    this.thinkingSelect.onchange = () => {
      const level = this.thinkingSelect.value;
      this.thinkingSelect.value = this.chat!.state.models.thinkingLevel ?? '';
      this.run(() => this.chat!.setThinkingLevel(level));
    };
    this.refreshModelsButton.onclick = () => this.run(() => this.chat!.refreshModels());
    this.permissionSelect.onchange = () => {
      const mode = this.permissionSelect.value;
      this.permissionSelect.value = this.chat!.state.permissionMode;
      if (isPermissionMode(mode)) this.run(() => this.chat!.setPermissionMode(mode));
    };
    this.refreshButton.onclick = () => this.run(() => this.chat!.refreshSessions());
    this.newSessionButton.onclick = () => this.run(async () => {
      await this.chat!.newSession(this.plugin.piPath || undefined);
      if (!this.historyPanel.hidden) await this.chat!.refreshSessions();
    });
    this.connectButton.onclick = () => {
      const chat = this.chat!;
      this.run(() => ['disconnected', 'error'].includes(chat.state.phase) ? chat.connect(this.plugin.piPath || undefined) : chat.close());
    };
    form.onsubmit = (event) => { event.preventDefault(); this.submit(); };
    this.composer.onkeydown = (event) => {
      if (!event.defaultPrevented && event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); this.submit(); }
    };
    this.stopButton.onclick = () => this.run(() => this.chat!.stop());
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.notePicker?.destroy();
    this.notePicker = undefined;
    this.contextPathCard?.destroy();
    this.contextPathCard = undefined;
    this.unsubscribe?.();
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.entries.clear();
    this.dialogs.clear();
    await this.plugin.release(this);
  }

  private submit(): void {
    if (this.chat?.state.phase !== 'idle' || !this.composer.value.trim()) return;
    const composer = this.composer;
    const value = composer.value;
    this.notePicker?.reset();
    composer.value = '';
    this.run(async () => {
      try { await this.chat!.send(value); }
      catch (error) { if (!this.closed && this.composer === composer && !composer.value) composer.value = value; throw error; }
    });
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
    this.sendButton.disabled = state.phase !== 'idle' || state.models.uncertain === true || !state.models.current;
    this.stopButton.disabled = !['preparing', 'running'].includes(state.phase) && !(state.phase === 'waiting' && state.sessionFile);
    this.permissionSelect.value = state.permissionMode;
    this.permissionSelect.disabled = state.phase !== 'idle';
    this.permissionStatus.textContent = state.configuration === 'permission' ? '等待 Pi 确认…'
      : ['disconnected', 'error', 'closing'].includes(state.phase) ? '未生效 · 未连接'
        : state.phase === 'switching' || !state.sessionFile ? '等待连接确认…' : `已生效：${permissionLabels[state.permissionMode]}`;
    const contextLocked = ['preparing', 'closing', 'switching', 'configuring'].includes(state.phase);
    this.composer.readOnly = contextLocked;
    this.notePicker?.setDisabled(contextLocked);
    this.renderContexts(state.contexts, contextLocked);
    this.renderModels(state);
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

  private renderModels(state: ChatState): void {
    const models = state.models;
    const key = JSON.stringify([models.current, models.available, models.levels, models.thinkingLevel]);
    if (key !== this.modelOptionsKey) {
      this.modelOptionsKey = key;
      this.modelSelect.empty();
      if (!models.current && !models.available.length) this.modelSelect.createEl('option', { text: '尚未读取模型', attr: { value: '' } });
      const choices = [...models.available];
      if (models.current && !choices.some((model) => modelKey(model) === modelKey(models.current))) choices.unshift(models.current);
      for (const model of choices) {
        const listed = models.available.some((item) => modelKey(item) === modelKey(model));
        const option = this.modelSelect.createEl('option', {
          text: `${model.name} · ${model.provider}/${model.id}${listed ? '' : '（当前，不在可用列表）'}`,
          attr: { value: modelKey(model) },
        });
        option.disabled = !listed;
      }
      this.thinkingSelect.empty();
      const levels = models.levels.includes(models.thinkingLevel ?? '') ? models.levels : [models.thinkingLevel ?? '', ...models.levels];
      for (const level of levels) {
        const option = this.thinkingSelect.createEl('option', { text: level || 'Pi 未报告', attr: { value: level } });
        option.disabled = !models.levels.includes(level);
      }
    }
    this.modelSelect.value = modelKey(models.current);
    this.thinkingSelect.value = models.thinkingLevel ?? '';
    const locked = state.phase !== 'idle' || !!models.error || models.uncertain === true;
    this.modelSelect.disabled = locked || !models.available.length;
    this.thinkingSelect.disabled = locked || models.levels.length < 2;
    this.refreshModelsButton.disabled = state.phase !== 'idle';
    const connected = !['disconnected', 'error', 'closing'].includes(state.phase) && !!state.sessionFile;
    this.modelStatus.textContent = !connected ? '连接后读取 Pi 的模型与思考等级。'
      : state.configuration === 'models' ? '正在向 Pi 查询并确认模型设置…'
        : models.error ?? models.notice ?? (models.levels.length === 1 ? `Pi 已确认 · 思考等级仅支持 ${models.levels[0]}` : 'Pi 已确认模型与思考等级。');
    this.modelStatus.classList.toggle('pi-chat-error', !!models.error && connected);
  }

  private renderSessions(state: ChatState): void {
    const idle = ['idle', 'disconnected', 'error'].includes(state.phase);
    this.newSessionButton.disabled = !idle;
    this.refreshButton.disabled = state.historyLoading === true;
    const first = state.entries.find((entry) => entry.role === 'user');
    this.sessionTitle.textContent = state.sessions.find((item) => item.file === state.sessionFile)?.title
      ?? (first && first.role !== 'tool' ? first.text.replace(/\s+/gu, ' ').slice(0, 48) : '新会话');
    const key = JSON.stringify([idle, state.historyLoading, state.historyError, state.sessionFile, state.sessions]);
    if (key === this.historyKey) return;
    this.historyKey = key;
    this.historyList.empty();
    this.historyStatus.textContent = state.historyError ?? (state.historyLoading ? '正在读取当前 Vault 的历史…'
      : !idle ? '请先停止当前任务并等待空闲，再新建或恢复。'
        : !state.sessions.length ? '当前 Vault 尚无已保存会话。发送消息后将由 Pi 保存原生 JSONL。' : '选择会话恢复，不会重新执行历史任务。');
    for (const session of state.sessions) {
      const row = this.historyList.createDiv({ cls: 'pi-chat-history-row' });
      const open = row.createEl('button', { cls: 'pi-chat-history-open', attr: { type: 'button' } });
      open.createSpan({ cls: 'pi-chat-history-name', text: session.title });
      open.createEl('small', { text: [session.updatedAt ? new Date(session.updatedAt).toLocaleString() : '', session.messageCount !== undefined ? `${session.messageCount} 条记录` : '', session.id?.slice(0, 8)].filter(Boolean).join(' · ') });
      if (session.file === state.sessionFile) open.setAttribute('aria-current', 'true');
      open.disabled = !idle || Boolean(session.error) || state.historyLoading === true;
      if (session.error) row.createDiv({ cls: 'pi-chat-error', text: session.error });
      open.onclick = () => this.run(async () => {
        await this.chat!.restoreSession(session.file, this.plugin.piPath || undefined);
        await this.chat!.refreshSessions();
      });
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
    const finish = (answer: DialogAnswer) => this.run(() => this.chat!.respond(dialog.id, { ...answer, remember: remember?.checked }));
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
