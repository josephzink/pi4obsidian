import { MarkdownView, TFolder, type App } from 'obsidian';
import { checkVaultDirectory, readVaultNote, type ContextSource } from './note-context';

export function obsidianContext(app: App, vaultPath: string): ContextSource {
  const { workspace, vault } = app;
  const currentView = () => workspace.getActiveViewOfType(MarkdownView) ?? workspace.getMostRecentLeaf()?.view;
  return {
    listNotes: () => vault.getMarkdownFiles().map((note) => note.path),
    listDirectories: () => vault.getAllLoadedFiles().filter((entry): entry is TFolder => entry instanceof TFolder && !entry.isRoot()).map((folder) => folder.path),
    checkDirectory: (path) => {
      if (!(vault.getAbstractFileByPath(path) instanceof TFolder)) return Promise.reject(new Error('目录已不存在。'));
      return checkVaultDirectory(vaultPath, path);
    },
    activeNote: () => {
      const view = currentView();
      if (!(view instanceof MarkdownView) || !view.file) return undefined;
      const selections = view.getMode() !== 'source' ? [] : view.editor.listSelections().flatMap(({ anchor, head }) => {
        const forwards = anchor.line < head.line || (anchor.line === head.line && anchor.ch <= head.ch);
        const [from, to] = forwards ? [anchor, head] : [head, anchor];
        const first = from.line + 1;
        const last = to.line > from.line && to.ch === 0 ? to.line : to.line + 1;
        const text = view.editor.getRange(from, to);
        return text ? [{ lines: first === last ? String(first) : `${first}–${last}`, text }] : [];
      });
      return { path: view.file.path, selections };
    },
    readNote: (path, kind) => {
      const note = vault.getFileByPath(path);
      if (!note) throw new Error('笔记已不存在。');
      const isEditorForNote = (view: unknown): view is MarkdownView =>
        view instanceof MarkdownView && view.file === note && view.getMode() === 'source';
      const current = currentView();
      const editor = kind !== 'note' ? undefined : isEditorForNote(current) ? current
        : workspace.getLeavesOfType('markdown').map(({ view }) => view).find(isEditorForNote);
      return readVaultNote(vaultPath, path, kind, editor?.editor.getValue());
    },
  };
}
