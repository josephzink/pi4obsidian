import { randomUUID } from 'node:crypto';
import { ChatSession, type ChatState } from './chat-session';

export interface SessionTab {
  readonly id: string;
  readonly session: ChatSession;
  draft: string;
  draftVersion: number;
  error?: string;
  closing: boolean;
  restoringFile?: string;
}

export function needsCloseConfirmation(state: ChatState): boolean {
  return !['idle', 'disconnected', 'error'].includes(state.phase);
}

export function tabTitle(tab: SessionTab): string {
  const state = tab.session.state;
  const first = state.entries.find((entry) => entry.role === 'user');
  return state.sessions.find((item) => item.file === state.sessionFile)?.title
    ?? (first && first.role !== 'tool' ? first.text.replace(/\s+/gu, ' ').slice(0, 48) : '新会话');
}

/** In-memory panel lifetime only. Each tab owns a distinct Pi connection. */
export class SessionTabs {
  private items: SessionTab[] = [];
  private selected?: string;
  private initialized = false;
  private listeners = new Set<() => void>();
  private subscriptions = new Map<string, () => void>();
  private closing = new Map<string, Promise<void>>();
  private suspended?: Promise<void>;
  private shutdown?: Promise<void>;
  disposed = false;

  constructor(private readonly createSession: () => ChatSession, private readonly executable: () => string | undefined) {}
  get tabs(): readonly SessionTab[] { return this.items; }
  get active(): SessionTab | undefined { return this.items.find((tab) => tab.id === this.selected); }
  get(id: string): SessionTab | undefined { return this.items.find((tab) => tab.id === id); }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener); listener();
    return () => this.listeners.delete(listener);
  }

  initialize(start: boolean): void {
    if (this.disposed || this.suspended) return;
    if (!this.initialized) { this.initialized = true; this.create(false); }
    if (start) for (const tab of this.items) {
      if (!tab.closing && tab.session.state.phase === 'disconnected') void tab.session.connect(this.executable()).catch(() => {});
    }
  }

  create(start = true): SessionTab {
    if (this.disposed || this.suspended) throw new Error('Pi 面板正在关闭，请稍后重新打开。');
    this.initialized = true;
    const tab: SessionTab = { id: randomUUID(), session: this.createSession(), draft: '', draftVersion: 0, closing: false };
    this.items.push(tab);
    this.selected = tab.id;
    this.subscriptions.set(tab.id, tab.session.subscribe(() => this.emit()));
    this.emit();
    if (start) void tab.session.connect(this.executable()).catch(() => {});
    return tab;
  }

  select(id: string): void {
    if (this.disposed || !this.get(id) || this.selected === id) return;
    this.selected = id; this.emit();
  }

  setDraft(id: string, value: string): number | undefined {
    const tab = this.get(id);
    if (!tab || this.disposed) return;
    tab.draft = value;
    tab.draftVersion++;
    this.emit();
    return tab.draftVersion;
  }

  setError(id: string, error?: string): void {
    const tab = this.get(id);
    if (!tab || this.disposed) return;
    tab.error = error; this.emit();
  }

  /** Check again on confirmation; cancelled/late confirmations never close another tab. */
  async close(id: string, confirmed = false): Promise<boolean> {
    const tab = this.get(id);
    if (!tab || this.disposed) return true;
    const pending = this.closing.get(id);
    if (pending) { await pending; return true; }
    if (!confirmed && needsCloseConfirmation(tab.session.state)) return false;
    tab.closing = true;
    const closed = Promise.resolve().then(() => this.removeAfterClose(tab));
    this.closing.set(id, closed);
    this.emit();
    await closed;
    return true;
  }

  private async removeAfterClose(tab: SessionTab): Promise<void> {
    try { await tab.session.close(); }
    finally {
      const index = this.items.indexOf(tab);
      this.subscriptions.get(tab.id)?.();
      this.subscriptions.delete(tab.id);
      this.items = this.items.filter((item) => item !== tab);
      this.closing.delete(tab.id);
      if (this.selected === tab.id) this.selected = this.items[Math.min(index, this.items.length - 1)]?.id;
      this.emit();
    }
  }

  /** Interim #10 history behavior: replace only an idle current tab, never a second writer.
   * #11 will open/focus an independent history tab instead.
   */
  async restore(id: string, file: string): Promise<void> {
    const tab = this.get(id);
    if (!tab || tab.closing || this.disposed || this.suspended) throw new Error('会话标签已关闭。');
    if (this.items.some((item) => item !== tab && (item.restoringFile === file || item.session.state.sessionFile === file))) {
      throw new Error('此历史已在另一个标签打开或恢复中，请切换到该标签。');
    }
    if (tab.session.state.sessionFile === file && !['disconnected', 'error'].includes(tab.session.state.phase)) return;
    if (tab.restoringFile) throw new Error('正在恢复会话，请稍后重试。');
    tab.restoringFile = file;
    try { await tab.session.restoreSession(file, this.executable()); }
    finally { tab.restoringFile = undefined; this.emit(); }
  }

  /** Closing the host pane still stops all connections, without retrying errors. */
  suspend(): Promise<void> {
    if (this.disposed) return this.shutdown ?? Promise.resolve();
    return this.suspended ??= Promise.all(this.items.map(async (tab) => {
      if (!['error', 'disconnected'].includes(tab.session.state.phase)) await tab.session.close();
      tab.draft = ''; tab.draftVersion++; tab.error = undefined;
      tab.session.clearContexts();
    })).then(() => {}).finally(() => { this.suspended = undefined; });
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.disposed = true;
    this.emit();
    this.shutdown = Promise.all(this.items.map((tab) => tab.session.close())).then(() => {
      for (const unsubscribe of this.subscriptions.values()) unsubscribe();
      this.subscriptions.clear(); this.listeners.clear();
    });
    return this.shutdown;
  }

  private emit(): void { for (const listener of this.listeners) listener(); }
}
