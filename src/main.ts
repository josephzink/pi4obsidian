import { FileSystemAdapter, Plugin, PluginSettingTab, Setting, type App, type WorkspaceLeaf } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { join, resolve } from 'node:path';
import { ChatSession } from './chat-session';
import { ChatView, VIEW_TYPE } from './chat-view';
import { obsidianContext } from './obsidian-context';
import { PluginPreferences } from './plugin-preferences';
import { ModelPreferencesPanel } from './model-preferences-panel';

export default class PiPlugin extends Plugin {
  preferences = new PluginPreferences(undefined, (data) => this.saveData(data));
  get piPath(): string { return this.preferences.piPath; }
  get chatSession(): ChatSession | undefined { return this.chat; }
  private chat?: ChatSession;
  private sessionListeners = new Set<() => void>();
  private settingsTab?: PiSettingsTab;
  subscribeSession(listener: () => void): () => void { this.sessionListeners.add(listener); return () => this.sessionListeners.delete(listener); }
  private views = new Set<ChatView>();
  private selectionTimer?: ReturnType<typeof setTimeout>;

  async onload(): Promise<void> {
    this.preferences = new PluginPreferences(await this.loadData(), (data) => this.saveData(data));
    this.registerView(VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChatView(leaf, this));
    this.addRibbonIcon('message-square', 'Open Pi chat', () => { void this.openChat(); });
    this.addCommand({ id: 'open-chat', name: 'Open chat', callback: () => { void this.openChat(); } });
    this.addSettingTab(this.settingsTab = new PiSettingsTab(this.app, this));
    this.registerEditorExtension(EditorView.updateListener.of((update) => {
      if (update.view.hasFocus && (update.selectionSet || update.docChanged || update.focusChanged)) this.queueEditorSelection();
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.queueEditorSelection()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.queueEditorSelection()));
    this.registerEvent(this.app.vault.on('rename', () => this.queueEditorSelection()));
    this.registerEvent(this.app.vault.on('delete', () => this.queueEditorSelection()));
    this.register(() => clearTimeout(this.selectionTimer));
  }

  private queueEditorSelection(): void {
    if (!this.views.size || this.selectionTimer) return;
    // Coalesce drag-selection updates; no polling or background Vault reads.
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = undefined;
      if (this.views.size) this.chat?.syncEditorSelection();
    }, 80);
  }

  acquire(view: ChatView): ChatSession {
    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) throw new Error('Pi 仅支持本地文件系统上的桌面 Vault。');
    const vaultPath = this.app.vault.adapter.getBasePath();
    this.views.add(view);
    if (!this.chat) {
      this.chat = new ChatSession({
        vaultPath,
        bridgePath: resolve(vaultPath, this.manifest.dir ?? join(this.app.vault.configDir, 'plugins', this.manifest.id), 'pi-bridge.mjs'),
        contextSource: obsidianContext(this.app, vaultPath),
        modelPolicy: () => ({ visibleModels: this.preferences.visibleModels, defaultModel: this.preferences.defaultModel, defaultEffort: this.preferences.defaultEffort }),
      });
      for (const listener of this.sessionListeners) listener();
    }
    this.queueEditorSelection();
    return this.chat;
  }

  async release(view: ChatView): Promise<void> {
    this.views.delete(view);
    if (this.views.size === 0 && this.chat) {
      const closed = this.chat.close();
      this.chat.clearContexts();
      await closed;
    }
  }

  onunload(): void { this.settingsTab?.hide(); this.sessionListeners.clear(); void this.chat?.close(); }

  async openChat(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    if (!existing) await leaf.setViewState({ type: VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }
}

export class PiSettingsTab extends PluginSettingTab {
  private models?: ModelPreferencesPanel;
  constructor(app: App, private readonly plugin: PiPlugin) { super(app, plugin); }
  display(): void {
    this.models?.destroy();
    this.containerEl.empty();
    this.containerEl.classList.add('pi4obsidian-settings');
    this.containerEl.createEl('h2', { text: 'Pi for Obsidian' });
    const errors = this.containerEl.createDiv({ cls: 'pi-chat-error', attr: { role: 'alert' } });
    let pathGeneration = 0;
    new Setting(this.containerEl)
      .setName('Pi executable')
      .setDesc('留空自动查找，或填写 Pi 启动程序的绝对路径。更改在下次连接时生效；安装和登录请在终端完成。')
      .addText((input) => input.setPlaceholder('~/.pi/agent/bin/pi').setValue(this.plugin.piPath).onChange(async (value) => {
        const generation = ++pathGeneration;
        errors.textContent = '';
        try { await this.plugin.preferences.setPiPath(value); }
        catch { if (generation === pathGeneration) errors.textContent = '未能保存 Pi 路径，请检查插件设置文件后重试。'; }
      }));
    this.models = new ModelPreferencesPanel(this.containerEl, this.plugin.preferences, {
      session: () => this.plugin.chatSession,
      subscribeSession: (listener) => this.plugin.subscribeSession(listener),
      openChat: () => this.plugin.openChat(),
    });
    this.containerEl.createEl('p', { text: '聊天支持 Pi 默认、只读和逐次确认；工具策略不是系统沙箱，Vault 信任另行决定。当前协议验证范围：Pi 1.7.x（实测 1.7.0）。' });
  }
  hide(): void {
    this.models?.destroy();
    this.models = undefined;
    this.containerEl.classList.remove('pi4obsidian-settings');
    super.hide();
  }
}
