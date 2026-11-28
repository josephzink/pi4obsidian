import type { ChatSession, ChatState } from './chat-session';
import { modelKey, type ChatModel } from './model-settings';
import { groupModels, PluginPreferences, visibleModels, type VisibleModels } from './plugin-preferences';

type ModelSession = Pick<ChatSession, 'subscribe' | 'modelLevels' | 'refreshModels'>;
let nextPanelId = 0;

/** Plugin model range/default; never starts a process or edits Pi configuration. */
export class ModelPreferencesPanel {
  private root: HTMLElement;
  private search: HTMLInputElement;
  private defaultSelect: HTMLSelectElement;
  private effortSelect: HTMLSelectElement;
  private effortHint: HTMLElement;
  private clearEffort: HTMLButtonElement;
  private defaultKey = '';
  private effortKey = '';
  private groupQuery = '';
  private groupOpen = new Map<string, boolean>();
  private searchGroupOpen = new Map<string, boolean>();
  private list: HTMLElement;
  private summary: HTMLElement;
  private status: HTMLElement;
  private errors: HTMLElement;
  private refresh: HTMLButtonElement;
  private catalog: ChatModel[] = [];
  private state?: ChatState;
  private chat?: ModelSession;
  private unsubscribeChat?: () => void;
  private cleanup: (() => void)[] = [];
  private key = '';
  private closed = false;
  private saving = 0;

  constructor(host: HTMLElement, private readonly preferences: PluginPreferences, options: {
    session: () => ModelSession | undefined;
    subscribeSession: (listener: () => void) => () => void;
    openChat: () => Promise<void>;
  }) {
    const id = `pi-model-preferences-${++nextPanelId}`;
    this.root = host.createDiv({ cls: 'pi-model-preferences' });
    this.root.createEl('h3', { text: '模型配置' });
    this.root.createEl('p', { text: '勾选本插件可用的模型范围，并从中选择默认模型。连接/新建会话时应用，不修改 Pi 全局默认、供应商、登录或密钥配置。调整范围不会打断正在运行的任务；范围外模型不能发送下一条任务。' });
    this.defaultSelect = this.createSelect('默认模型', `${id}-default`);
    this.defaultSelect.onchange = () => this.persist(() => preferences.setDefaultModel(this.defaultSelect.value || null));
    this.effortSelect = this.createSelect('默认 effort', `${id}-effort`);
    this.effortSelect.setAttribute('aria-describedby', `${id}-effort-hint`);
    this.effortSelect.onchange = () => this.persist(() => preferences.setDefaultEffort(this.effortSelect.value));
    const effortHelp = this.root.createDiv({ cls: 'pi-model-effort-help' });
    this.effortHint = effortHelp.createSpan({ attr: { id: `${id}-effort-hint` } });
    this.clearEffort = effortHelp.createEl('button', { text: '清除默认档位', attr: { type: 'button' } });
    this.clearEffort.onclick = () => {
      this.persist(() => preferences.setDefaultEffort(null));
      (this.effortSelect.disabled ? this.defaultSelect : this.effortSelect).focus();
    };
    this.root.createEl('p', { cls: 'pi-model-preference-status', text: '默认值仅用于下次连接或新建会话，不覆盖历史。自动模型优先保留范围内的 Pi 当前模型，否则选范围内首个可用模型。指定的默认模型或 effort 不可用时会报错，不回退；取消勾选默认模型会恢复自动并清除默认 effort。' });
    const searchField = this.root.createDiv({ cls: 'pi-model-setting-field' });
    searchField.createEl('label', { text: '搜索模型', attr: { for: id } });
    this.search = searchField.createEl('input', { cls: 'pi-model-search pi-model-setting-control', attr: { id, type: 'search', placeholder: '搜索模型名称、ID 或 provider…' } });
    this.search.oninput = () => this.render();
    const actions = this.root.createDiv({ cls: 'pi-model-preference-actions' });
    this.refresh = actions.createEl('button', { text: '刷新可用模型', attr: { type: 'button' } });
    this.refresh.onclick = () => {
      this.errors.textContent = '';
      void this.chat?.refreshModels().catch((error: unknown) => this.showError(error));
    };
    actions.createEl('button', { text: '打开 Pi 聊天', attr: { type: 'button' } }).onclick = () => { void options.openChat().catch((error: unknown) => this.showError(error)); };
    actions.createEl('button', { text: '选择全部模型', attr: { type: 'button' } }).onclick = () => this.save(null);
    actions.createEl('button', { text: '清空选择', attr: { type: 'button' } }).onclick = () => this.save([]);
    this.status = this.root.createDiv({ cls: 'pi-model-preference-status', attr: { role: 'status' } });
    this.errors = this.root.createDiv({ cls: 'pi-chat-error', attr: { role: 'alert' } });
    this.summary = this.root.createDiv({ cls: 'pi-model-preference-summary', attr: { role: 'status' } });
    this.list = this.root.createDiv({ cls: 'pi-model-preference-list' });
    this.cleanup.push(preferences.subscribe(() => this.render()));
    this.cleanup.push(options.subscribeSession(() => this.bind(options.session())));
    this.bind(options.session());
  }

  private createSelect(label: string, id: string): HTMLSelectElement {
    const field = this.root.createDiv({ cls: 'pi-model-setting-field' });
    field.createEl('label', { text: label, attr: { for: id } });
    return field.createDiv({ cls: 'pi-model-setting-select' })
      .createEl('select', { cls: 'pi-model-default pi-model-setting-control', attr: { id } });
  }

  destroy(): void {
    this.closed = true;
    this.unsubscribeChat?.();
    for (const dispose of this.cleanup) dispose();
    this.cleanup = [];
    this.root.remove();
  }

  private bind(chat: ModelSession | undefined): void {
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
      ? 'Pi 会在工作区就绪后自动连接；请打开聊天完成信任决定或重试，再返回刷新。设置页不会另启 Pi 会话；断开后显示的仅是本次加载期间的最后快照。'
      : state.phase === 'configuring' || state.phase === 'connecting' ? '正在读取 Pi 模型…'
        : state.models.error ?? (state.phase !== 'idle' ? 'Pi 正在忙碌，停止或等待空闲后可刷新；仍可调整下次连接的模型设置。' : '模型来源：当前 Pi 进程的可用快照。终端配置尚未被 Pi 加载时，请关闭 Pi 面板再打开，或恢复旧会话。');
    const known = new Set(this.catalog.map(modelKey));
    const missing = selected?.filter((key) => !known.has(key)).length ?? 0;
    this.summary.textContent = `${visibleModels(this.catalog, selected).length} / ${this.catalog.length} 个可用模型已选${selected === null ? ' · 默认允许全部（含以后可用的模型）' : ''}${missing ? ` · 保留 ${missing} 个暂不可用的已选项` : ''}`;
    this.renderDefault(selected);
    this.renderEffort();
    const query = this.search.value.trim();
    const key = JSON.stringify([this.catalog, selected, query]);
    if (key === this.key) return;
    this.key = key;
    const previousOpen = this.groupQuery ? this.searchGroupOpen : this.groupOpen;
    this.list.querySelectorAll<HTMLDetailsElement>('details').forEach((group) => previousOpen.set(group.dataset.provider!, group.open));
    if (query !== this.groupQuery) this.searchGroupOpen.clear();
    this.groupQuery = query;
    const open = query ? this.searchGroupOpen : this.groupOpen;
    const focused = this.root.ownerDocument.activeElement as HTMLElement | null;
    const focusedKey = focused?.dataset.model;
    const focusedProvider = focused?.tagName === 'SUMMARY' ? focused.parentElement?.dataset.provider : undefined;
    this.list.empty();
    const groups = groupModels(this.catalog, query);
    if (!groups.length) this.list.createEl('p', { text: this.catalog.length ? '没有匹配的模型。' : '暂无 Pi 模型列表。请连接 Pi 后刷新；不会使用插件自建模型目录。' });
    for (const [provider, models] of groups) {
      const group = this.list.createEl('details', { cls: 'pi-model-preference-provider' });
      group.dataset.provider = provider;
      group.open = open.get(provider) ?? true;
      const heading = group.createEl('summary', { text: provider });
      if (provider === focusedProvider) heading.focus();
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

  private renderDefault(selected: VisibleModels): void {
    const current = this.preferences.defaultModel;
    const models = visibleModels(this.catalog, selected);
    const key = JSON.stringify([models, current]);
    if (key === this.defaultKey) return;
    this.defaultKey = key;
    this.defaultSelect.empty();
    this.defaultSelect.createEl('option', { text: '自动（仅在所选范围内）', attr: { value: '' } });
    if (current && !models.some((model) => modelKey(model) === current)) {
      this.defaultSelect.createEl('option', { text: `暂不可用：${(JSON.parse(current) as string[]).join('/')}`, attr: { value: current, disabled: '' } });
    }
    for (const [provider, items] of groupModels(models)) {
      const group = this.defaultSelect.createEl('optgroup', { attr: { label: provider } });
      const seen = new Set<string>();
      const duplicates = new Set<string>();
      for (const { name } of items) {
        if (seen.has(name)) duplicates.add(name);
        seen.add(name);
      }
      for (const model of items) group.createEl('option', { text: duplicates.has(model.name) ? model.id : model.name, attr: { value: modelKey(model) } });
    }
    this.defaultSelect.value = current ?? '';
    this.defaultSelect.disabled = !models.length && !current;
  }

  private renderEffort(): void {
    const model = this.preferences.defaultModel;
    const current = this.preferences.defaultEffort;
    const levels = model ? this.chat?.modelLevels(model) ?? [] : [];
    const key = JSON.stringify([model, current, levels]);
    if (key === this.effortKey) return;
    this.effortKey = key;
    this.effortSelect.empty();
    if (!current) this.effortSelect.createEl('option', { text: '选择档位', attr: { value: '', disabled: '', hidden: '' } });
    this.clearEffort.hidden = !current;
    if (current && !levels.includes(current)) {
      this.effortSelect.createEl('option', { text: `暂未确认：${current}`, attr: { value: current, disabled: '' } });
    }
    for (const level of levels) this.effortSelect.createEl('option', { text: level, attr: { value: level } });
    this.effortSelect.value = current ?? '';
    this.effortSelect.disabled = !levels.length && !current;
    this.effortHint.textContent = !model ? '先选择一个具体的默认模型，才能指定 effort。'
      : !levels.length ? '此模型的档位尚未由 Pi 确认。请在聊天中切换到该模型，或使用它连接一次，再返回此处。'
        : '仅显示此模型支持的档位。更换默认模型会清除已选档位。';
  }

  private save(keys: VisibleModels): void { this.persist(() => this.preferences.setVisibleModels(keys)); }
  private persist(save: () => Promise<void>): void {
    const generation = ++this.saving;
    this.errors.textContent = '';
    void save().catch((error: unknown) => {
      if (generation === this.saving) this.showError(error);
    });
  }
  private showError(error: unknown): void {
    if (!this.closed) this.errors.textContent = `模型设置未能保存或刷新：${error instanceof Error ? error.message : '操作失败，请重试。'}`;
  }
}
