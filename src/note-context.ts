import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export interface SelectedText { lines: string; text: string }
export interface NoteSelection { path: string; selections: SelectedText[] }
export interface ContextSource {
  listNotes(): string[];
  listDirectories(): string[];
  activeNote(): NoteSelection | undefined;
  /** Verify the source in both cases; a selection already has its own text. */
  readNote(path: string, kind: 'note' | 'selection'): Promise<string>;
  checkDirectory(path: string): Promise<void>;
}
export type DraftContext = { id: string; path: string } & (
  { kind: 'note' } | { kind: 'directory' } | ({ kind: 'selection' } & SelectedText)
);
export type ContextLabel = Pick<DraftContext, 'kind' | 'path'> & { lines?: string };
export type ContextSnapshot =
  | { kind: 'directory'; path: string }
  | { kind: 'note'; path: string; text: string }
  | ({ kind: 'selection'; path: string } & SelectedText);

export function contextLabel(item: ContextLabel): string {
  if (item.kind === 'directory') return `${item.path}/`;
  return item.kind === 'note' ? item.path : `${item.path} · 选区（行 ${item.lines}）`;
}

async function checkedPath(vault: string, path: string, kind: 'note' | 'directory'): Promise<string> {
  const parts = path.split('/');
  if ((kind === 'note' && !/\.md$/i.test(path)) || /[\\\0]/.test(path) || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('不是有效的 Vault 相对路径。');
  }
  const root = await realpath(vault);
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const entry = await lstat(file);
    const directory = kind === 'directory' || index < parts.length - 1;
    if (!(directory ? entry.isDirectory() : entry.isFile())) throw new Error('来源已不存在，或不是普通文件/目录路径。');
  }
  const resolved = await realpath(file);
  const rel = relative(root, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('来源不在当前 Vault。');
  return resolved;
}

export async function readVaultNote(vault: string, path: string, kind: 'note' | 'selection', editorText?: string): Promise<string> {
  const resolved = await checkedPath(vault, path, 'note');
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('笔记不是普通文件。');
    return kind === 'selection' ? '' : editorText ?? await handle.readFile('utf8');
  } finally { await handle.close(); }
}

/** Validate a reference, without recursively reading or attaching the directory's contents. */
export async function checkVaultDirectory(vault: string, path: string): Promise<void> {
  const resolved = await checkedPath(vault, path, 'directory');
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { if (!(await handle.stat()).isDirectory()) throw new Error('来源不是目录。'); }
  finally { await handle.close(); }
}
