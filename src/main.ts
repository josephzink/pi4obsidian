import { FileSystemAdapter, Plugin, PluginSettingTab, Setting, type App, type WorkspaceLeaf } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { join, resolve } from 'node:path';
import { ChatSession } from './chat-session';
import { ChatView, VIEW_TYPE } from './chat-view';
import { obsidianContext } from './obsidian-context';

export default class PiPlugin extends Plugin {
  piPath = '';
  private chat?: ChatSession;
  private views = new Set<ChatView>();
  private selectionTimer?: ReturnType<typeof setTimeout>;

  async onload(): Promise<void> {
    const saved: unknown = await this.loadData();
    if (saved && typeof saved === 'object' && 'piPath' in saved && typeof saved.piPath === 'string') this.piPath = saved.piPath;
    this.registerView(VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChatView(leaf, this));
    this.addRibbonIcon('message-square', 'Open Pi chat', () => { void this.openChat(); });
    this.addCommand({ id: 'open-chat', name: 'Open chat', callback: () => { void this.openChat(); } });
    this.addSettingTab(new PiSettingsTab(this.app, this));
    this.registerEditorExtension(EditorView.updateListener.of((update) => {
      if (update.view.hasFocus && (update.selectionSet || update.docChanged || update.focusChanged)) this.queueSelectionPreview();
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.queueSelectionPreview()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.queueSelectionPreview()));
    this.registerEvent(this.app.vault.on('rename', () => this.queueSelectionPreview()));
    this.registerEvent(this.app.vault.on('delete', () => this.queueSelectionPreview()));
    this.register(() => clearTimeout(this.selectionTimer));
  }

  private queueSelectionPreview(): void {
    if (!this.views.size || this.selectionTimer) return;
    // Coalesce drag-selection updates; no polling or background Vault reads.
    this.selectionTimer = setTimeout(() => {
      this.selectionTimer = undefined;
      if (this.views.size) this.chat?.refreshSelectionPreview();
    }, 80);
  }

  acquire(view: ChatView): ChatSession {
    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) throw new Error('Pi 仅支持本地文件系统上的桌面 Vault。');
    const vaultPath = this.app.vault.adapter.getBasePath();
    this.views.add(view);
    this.chat ??= new ChatSession({
      vaultPath,
      bridgePath: resolve(vaultPath, this.manifest.dir ?? join(this.app.vault.configDir, 'plugins', this.manifest.id), 'pi-bridge.mjs'),
      contextSource: obsidianContext(this.app, vaultPath),
    });
    this.queueSelectionPreview();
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

  onunload(): void { void this.chat?.close(); }

  private async openChat(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    if (!existing) await leaf.setViewState({ type: VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }
}

class PiSettingsTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: PiPlugin) { super(app, plugin); }
  display(): void {
    this.containerEl.empty();
    this.containerEl.createEl('h2', { text: 'Pi for Obsidian' });
    new Setting(this.containerEl)
      .setName('Pi executable')
      .setDesc('留空自动查找，或填写 Pi 启动程序的绝对路径。更改在下次连接时生效；安装和登录请在终端完成。')
      .addText((input) => input.setPlaceholder('~/.pi/agent/bin/pi').setValue(this.plugin.piPath).onChange(async (value) => {
        this.plugin.piPath = value;
        await this.plugin.saveData({ piPath: value });
      }));
    this.containerEl.createEl('p', { text: '本切片使用 Pi 默认权限，未提供只读或逐次确认。工具权限不是系统沙箱。当前协议验证范围：Pi 1.7.x（实测 1.7.0）。' });
  }
}
