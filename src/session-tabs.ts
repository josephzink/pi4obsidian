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
  failedRestoreFile?: string;
  readonly history?: { file: string; title?: string };
}

export function needsCloseConfirmation(state: ChatState): boolean {
  return !['idle', 'disconnected', 'error'].includes(state.phase);
}

export function historyRetryFile(tab: SessionTab | undefined, state = tab?.session.state): string | undefined {
  if (state?.phase === 'error' && tab?.history?.file === state.sessionFile) return state.sessionFile;
  return tab?.failedRestoreFile;
}

export function tabTitle(tab: SessionTab): string {
  const state = tab.session.state;
  const first = state.entries.find((entry) => entry.role === 'user');
  const file = tab.restoringFile ?? tab.failedRestoreFile ?? state.sessionFile;
  const savedTitle = tab.history?.file === file ? tab.history?.title : undefined;
  return state.sessions.find((item) => item.file === state.sessionFile)?.title ?? savedTitle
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
  private restoring = new Map<string, Promise<void>>();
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
      if (!tab.closing && !tab.restoringFile && !tab.failedRestoreFile && tab.session.state.phase === 'disconnected') {
        void tab.session.connect(this.executable()).catch(() => {});
      }
    }
  }

  create(start = true): SessionTab {
    const tab = this.add();
    if (start) void tab.session.connect(this.executable()).catch(() => {});
    return tab;
  }

  private add(restoringFile?: string, historyTitle?: string): SessionTab {
    if (this.disposed || this.suspended) throw new Error('Pi 面板正在关闭，请稍后重新打开。');
    this.initialized = true;
    const history = restoringFile ? { file: restoringFile, title: historyTitle } : undefined;
    const tab: SessionTab = { id: randomUUID(), session: this.createSession(), draft: '', draftVersion: 0, closing: false, restoringFile, history };
    this.items.push(tab);
    this.selected = tab.id;
    this.subscriptions.set(tab.id, tab.session.subscribe(() => this.emit()));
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
    if (!confirmed && (tab.restoringFile || needsCloseConfirmation(tab.session.state))) return false;
    tab.closing = true;
    const closed = Promise.resolve().then(() => this.removeAfterClose(tab));
    this.closing.set(id, closed);
    this.emit();
    await closed;
    return true;
  }

  private async removeAfterClose(tab: SessionTab): Promise<void> {
    try {
      await tab.session.close();
      await this.restoring.get(tab.id);
    } finally {
      const index = this.items.indexOf(tab);
      this.subscriptions.get(tab.id)?.();
      this.subscriptions.delete(tab.id);
      this.items = this.items.filter((item) => item !== tab);
      this.closing.delete(tab.id);
      if (this.selected === tab.id) {
        const neighbor = this.items.slice(index).find((item) => !item.closing)
          ?? this.items.slice(0, index).reverse().find((item) => !item.closing);
        this.selected = neighbor?.id;
      }
      this.emit();
    }
  }

  historyOwner(file: string): SessionTab | undefined {
    return this.items.find((tab) => tab.restoringFile === file || tab.session.ownedSessionFile === file);
  }

  /** Reserve the listed path before even publishing the tab or starting Pi. */
  restore(file: string, { retryId, title }: { retryId?: string; title?: string } = {}): SessionTab {
    if (this.disposed || this.suspended) throw new Error('Pi 面板正在关闭，请稍后重新打开。');
    const owner = this.historyOwner(file);
    if (owner) { this.select(owner.id); return owner; }
    const retry = retryId ? this.get(retryId) : undefined;
    const tab = retry && !retry.closing && historyRetryFile(retry) === file ? retry : this.add(file, title);
    if (retry === tab) tab.failedRestoreFile = file;
    tab.restoringFile = file;
    tab.error = undefined;
    const pending = Promise.resolve().then(async () => {
      if (!tab.closing && !this.disposed && !this.suspended) await this.restoreInto(tab, file);
    }).finally(() => {
      // ChatSession rejects only after a failed launch has stopped its child.
      tab.restoringFile = undefined;
      this.restoring.delete(tab.id);
      this.emit();
    });
    this.restoring.set(tab.id, pending);
    this.select(tab.id);
    this.emit();
    return tab;
  }

  private async restoreInto(tab: SessionTab, file: string): Promise<void> {
    try {
      await tab.session.restoreSession(file, this.executable());
      tab.failedRestoreFile = undefined;
    } catch (error) {
      if (!tab.closing && !this.disposed && !this.suspended) {
        tab.failedRestoreFile = file;
        tab.error = error instanceof Error ? error.message : '恢复会话失败。';
      }
    }
  }

  /** Closing the host pane still stops all connections, without retrying errors. */
  suspend(): Promise<void> {
    if (this.disposed) return this.shutdown ?? Promise.resolve();
    return this.suspended ??= Promise.resolve().then(() => Promise.all(this.items.map(async (tab) => {
      const restoring = this.restoring.get(tab.id);
      const phase = tab.session.state.phase;
      if (restoring || !['error', 'disconnected'].includes(phase)) await tab.session.close();
      else if (phase === 'error') await tab.session.drainFailedConnection();
      await restoring;
      tab.draft = ''; tab.draftVersion++; tab.error = undefined;
      tab.session.clearContexts();
    }))).then(() => {}).finally(() => { this.suspended = undefined; });
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.disposed = true;
    this.emit();
    this.shutdown = Promise.all(this.items.map(async (tab) => {
      await tab.session.close();
      await this.restoring.get(tab.id);
    })).then(() => {
      for (const unsubscribe of this.subscriptions.values()) unsubscribe();
      this.subscriptions.clear(); this.listeners.clear();
    });
    return this.shutdown;
  }

  private emit(): void { for (const listener of this.listeners) listener(); }
}
