import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export interface SelectedText { lines: string; text: string }
export interface SelectionPreview { path: string; selections: SelectedText[] }
export interface ContextSource {
  listNotes(): string[];
  activeNote(includeSelections: boolean): { path: string; selections: SelectedText[] } | undefined;
  /** Verify the source in both cases; a selection already has its own text. */
  readNote(path: string, kind: 'note' | 'selection'): Promise<string>;
}
export type DraftContext = { id: string; path: string } & (
  { kind: 'note' } | ({ kind: 'selection' } & SelectedText)
);
export type ContextLabel = Pick<DraftContext, 'kind' | 'path'> & { lines?: string };

export function contextLabel(item: ContextLabel): string {
  return item.kind === 'note' ? item.path : `${item.path} · 选区（行 ${item.lines}）`;
}

export async function readVaultNote(vault: string, path: string, kind: DraftContext['kind'], editorText?: string): Promise<string> {
  const parts = path.split('/');
  if (!/\.md$/i.test(path) || /[\\\0]/.test(path) || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('不是 Vault 相对笔记路径。');
  }
  const root = await realpath(vault);
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const entry = await lstat(file);
    if (!(index === parts.length - 1 ? entry.isFile() : entry.isDirectory())) throw new Error('笔记或目录不存在，或不是普通文件路径。');
  }
  const resolved = await realpath(file);
  const rel = relative(root, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('笔记不在当前 Vault。');
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('笔记不是普通文件。');
    return kind === 'selection' ? '' : editorText ?? await handle.readFile('utf8');
  } finally { await handle.close(); }
}
