import { modelKey, validText, type ChatModel } from './model-settings';

/** null follows all Pi models; [] is an intentional empty shortcut list. */
export type VisibleModels = string[] | null;
export class PluginPreferences {
  private data: Record<string, unknown>;
  private listeners = new Set<() => void>();
  private writes = Promise.resolve();

  constructor(saved: unknown, private readonly persist: (data: Record<string, unknown>) => Promise<void>) {
    const data = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
    this.data = { ...data, piPath: typeof data.piPath === 'string' ? data.piPath : '', visibleModels: readSelection(data.visibleModels) };
  }
  get piPath(): string { return this.data.piPath as string; }
  get visibleModels(): VisibleModels { return this.data.visibleModels === null ? null : [...this.data.visibleModels as string[]]; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  setPiPath(path: string): Promise<void> { this.data.piPath = path; return this.save(); }
  setVisibleModels(keys: VisibleModels): Promise<void> { this.data.visibleModels = readSelection(keys); return this.save(); }

  private save(): Promise<void> {
    const snapshot = structuredClone(this.data);
    // Rapid checkbox/path edits must not let an older save overwrite a newer one.
    const write = this.writes = this.writes.catch(() => {}).then(() => this.persist(snapshot));
    for (const listener of this.listeners) listener();
    return write;
  }
}

function readSelection(value: unknown): VisibleModels {
  if (!Array.isArray(value)) return null;
  const keys = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    try {
      const pair: unknown = JSON.parse(item);
      if (Array.isArray(pair) && pair.length === 2 && validText(pair[0]) && validText(pair[1])) keys.add(modelKey({ provider: pair[0], id: pair[1] }));
    } catch { /* Ignore malformed preference entries, never interpret them as Pi config. */ }
  }
  return [...keys];
}

export function visibleModels(models: ChatModel[], selected: VisibleModels): ChatModel[] {
  return selected === null ? models : models.filter((model) => selected.includes(modelKey(model)));
}
export function groupModels(models: ChatModel[], query = ''): [string, ChatModel[]][] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const groups = new Map<string, ChatModel[]>();
  for (const model of models) {
    const haystack = `${model.name} ${model.id} ${model.provider}`.toLocaleLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    const group = groups.get(model.provider) ?? [];
    group.push(model);
    groups.set(model.provider, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}
