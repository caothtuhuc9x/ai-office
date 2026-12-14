import { lstat, readFile, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { writeJson } from './files.js';

export type DraftOwner = { workspace: string; episode?: string };
type DraftJournal = DraftOwner & { version: 1; base: string; target: string; stagedSha: string; phase: 'committing' | 'published' | 'restored' };
const journalPath = (transaction: string) => path.join(transaction, 'journal.json');

export async function writeDraftJournal(transaction: string, base: string, target: string, owner: DraftOwner, stagedSha: string,
  phase: DraftJournal['phase'] = 'committing'): Promise<void> {
  await writeJson(journalPath(transaction), { ...owner, version: 1, base, target, stagedSha, phase } satisfies DraftJournal);
}

async function draftDirectory(item: string): Promise<boolean> {
  const entry = await lstat(item).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry) return false;
  if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(item) !== item) {
    throw new Error('Không thể khôi phục draft vì đường dẫn đã thay đổi: ' + item);
  }
  return true;
}

export async function recoverDraftTransaction(transaction: string, base: string, target: string, owner: DraftOwner,
  draftSha: (folder: string) => Promise<string | undefined>): Promise<'ignored' | 'published' | 'restored'> {
  if (path.dirname(target) !== base || !await draftDirectory(transaction)) return 'ignored';
  const entry = await lstat(journalPath(transaction)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!entry?.isFile() || entry.isSymbolicLink()) return 'ignored';
  const journal = JSON.parse(await readFile(journalPath(transaction), 'utf8')) as DraftJournal;
  if (journal?.version !== 1 || journal.phase !== 'committing' || journal.base !== base || journal.target !== target
      || journal.workspace !== owner.workspace || journal.episode !== owner.episode || typeof journal.stagedSha !== 'string') return 'ignored';
  if (await draftDirectory(target)) {
    if (await draftSha(target) !== journal.stagedSha) return 'ignored';
    await writeDraftJournal(transaction, base, target, owner, journal.stagedSha, 'published');
    return 'published';
  }
  const backup = path.join(transaction, 'backup');
  if (!await draftDirectory(backup)) return 'ignored';
  if (!await draftSha(backup)) throw new Error('Bản sao lưu draft đã thay đổi. Kiểm tệp trong ' + backup);
  await rename(backup, target);
  await writeDraftJournal(transaction, base, target, owner, journal.stagedSha, 'restored');
  return 'restored';
}
