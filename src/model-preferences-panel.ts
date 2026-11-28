import type { ChatSession, ChatState } from './chat-session';
import { modelKey, type ChatModel } from './model-settings';
import { groupModels, PluginPreferences, visibleModels, type VisibleModels } from './plugin-preferences';

let nextPanelId = 0;

/** Settings-only presentation preferences; never starts a process or edits Pi configuration. */
export class ModelPreferencesPanel {
  private root: HTMLElement;
  private search: HTMLInputElement;
  private list: HTMLElement;
  private summary: HTMLElement;
  private status: HTMLElement;
  private errors: HTMLElement;
  private refresh: HTMLButtonElement;
  private catalog: ChatModel[] = [];
  private state?: ChatState;
  private chat?: ChatSession;
  private unsubscribeChat?: () => void;
  private cleanup: (() => void)[] = [];
  private key = '';
  private closed = false;
  private saving = 0;

  constructor(host: HTMLElement, private readonly preferences: PluginPreferences, options: {
    session: () => ChatSession | undefined;
    subscribeSession: (listener: () => void) => () => void;
    openChat: () => Promise<void>;
  }) {
    const id = `pi-model-preferences-${++nextPanelId}`;
    this.root = host.createDiv({ cls: 'pi-model-preferences' });
    this.root.createEl('h3', { text: '模型配置' });
    this.root.createEl('p', { text: '勾选要在聊天模型 card 中显示的模型。仅保存展示偏好，不切换当前模型、不修改 Pi 供应商、登录或密钥配置。' });
    this.root.createEl('label', { text: '搜索模型名称', attr: { for: id } });
    this.search = this.root.createEl('input', { cls: 'pi-model-search', attr: { id, type: 'search', placeholder: '搜索模型名称、ID 或 provider…' } });
    this.search.oninput = () => this.render();
    const actions = this.root.createDiv({ cls: 'pi-model-preference-actions' });
    this.refresh = actions.createEl('button', { text: '刷新可用模型', attr: { type: 'button' } });
    this.refresh.onclick = () => {
      this.errors.textContent = '';
      void this.chat?.refreshModels().catch((error: unknown) => this.showError(error));
    };
    actions.createEl('button', { text: '打开 Pi 聊天', attr: { type: 'button' } }).onclick = () => { void options.openChat().catch((error: unknown) => this.showError(error)); };
    actions.createEl('button', { text: '显示全部模型', attr: { type: 'button' } }).onclick = () => this.save(null);
    actions.createEl('button', { text: '清空选择', attr: { type: 'button' } }).onclick = () => this.save([]);
    this.status = this.root.createDiv({ cls: 'pi-model-preference-status', attr: { role: 'status' } });
    this.errors = this.root.createDiv({ cls: 'pi-chat-error', attr: { role: 'alert' } });
    this.summary = this.root.createDiv({ cls: 'pi-model-preference-summary', attr: { role: 'status' } });
    this.list = this.root.createDiv({ cls: 'pi-model-preference-list' });
    this.cleanup.push(preferences.subscribe(() => this.render()));
    this.cleanup.push(options.subscribeSession(() => this.bind(options.session())));
    this.bind(options.session());
  }

  destroy(): void {
    this.closed = true;
    this.unsubscribeChat?.();
    for (const dispose of this.cleanup) dispose();
    this.cleanup = [];
    this.root.remove();
  }

  private bind(chat: ChatSession | undefined): void {
    this.unsubscribeChat?.();
    this.chat = chat;
    this.state = undefined;
    this.catalog = [];
    if (chat) this.unsubscribeChat = chat.subscribe((state) => {
      if (this.closed) return;
      this.state = state;
      // Do not erase the last reported catalog during an in-flight snapshot query.
      if (state.models.available.length || !['connecting', 'configuring'].includes(state.phase)) this.catalog = state.models.available;
      this.render();
    });
    else { this.unsubscribeChat = undefined; this.render(); }
  }

  private render(): void {
    if (this.closed) return;
    const state = this.state;
    const selected = this.preferences.visibleModels;
    this.refresh.disabled = state?.phase !== 'idle';
    this.status.textContent = !state || ['disconnected', 'error'].includes(state.phase)
      ? '请先在 Pi 聊天中连接，再返回此页刷新。设置页不会另启 Pi 会话；断开后显示的仅是本次加载期间的最后快照。'
      : state.phase === 'configuring' || state.phase === 'connecting' ? '正在读取 Pi 模型…'
        : state.models.error ?? (state.phase !== 'idle' ? 'Pi 正在忙碌，停止或等待空闲后可刷新；仍可调整展示偏好。' : '模型来源：当前 Pi 进程的可用快照。终端配置尚未被 Pi 加载时，请断开重连。');
    const known = new Set(this.catalog.map(modelKey));
    const missing = selected?.filter((key) => !known.has(key)).length ?? 0;
    this.summary.textContent = `${visibleModels(this.catalog, selected).length} / ${this.catalog.length} 个可用模型已选${selected === null ? ' · 默认显示全部（含以后可用的模型）' : ''}${missing ? ` · 保留 ${missing} 个暂不可用的已选项` : ''}`;
    const key = JSON.stringify([this.catalog, selected, this.search.value]);
    if (key === this.key) return;
    this.key = key;
    const focusedKey = (this.root.ownerDocument.activeElement as HTMLElement | null)?.dataset.model;
    this.list.empty();
    const groups = groupModels(this.catalog, this.search.value);
    if (!groups.length) this.list.createEl('p', { text: this.catalog.length ? '没有匹配的模型。' : '暂无 Pi 模型列表。请连接 Pi 后刷新；不会使用插件自建模型目录。' });
    for (const [provider, models] of groups) {
      const group = this.list.createEl('fieldset', { cls: 'pi-model-preference-provider' });
      group.createEl('legend', { text: provider });
      for (const model of models) {
        const label = group.createEl('label', { cls: 'pi-model-preference-option' });
        const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
        checkbox.dataset.model = modelKey(model);
        checkbox.checked = selected === null || selected.includes(modelKey(model));
        const description = label.createSpan();
        description.createSpan({ text: model.name });
        description.createEl('small', { text: model.id });
        checkbox.onchange = () => {
          const keys = new Set(this.preferences.visibleModels ?? this.catalog.map(modelKey));
          if (checkbox.checked) keys.add(modelKey(model)); else keys.delete(modelKey(model));
          this.save([...keys]);
        };
      }
    }
    if (focusedKey) Array.from(this.list.querySelectorAll<HTMLInputElement>('input')).find((input) => input.dataset.model === focusedKey)?.focus();
  }

  private save(keys: VisibleModels): void {
    const generation = ++this.saving;
    this.errors.textContent = '';
    void this.preferences.setVisibleModels(keys).catch((error: unknown) => {
      if (generation === this.saving) this.showError(error);
    });
  }
  private showError(error: unknown): void {
    if (!this.closed) this.errors.textContent = `模型展示偏好未能保存或刷新：${error instanceof Error ? error.message : '操作失败，请重试。'}`;
  }
}
