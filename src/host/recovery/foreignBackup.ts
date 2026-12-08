import path from 'node:path';
import { isExpectedFsError } from '../expectedFsError.js';
import { UpgradeTransactionPathError } from '../nodeUpgradeTransactionFiles.js';
import { canonicalPath } from '../pathIdentity.js';
import { hash, isBackup, isClaim, isJournal, RecoveryError, type Owner, type RecoveryTarget } from './model.js';
import { validateRemovalInventory } from './removal.js';
import type { Storage } from './storage.js';

function identity(value: string): [string, 'npm' | 'pnpm', string, string, string] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch (cause) { if (cause instanceof SyntaxError) return undefined; throw cause; }
  if (!Array.isArray(parsed) || parsed.length !== 5 || parsed[0] !== 'target' ||
      (parsed[1] !== 'npm' && parsed[1] !== 'pnpm') ||
      !parsed.every(part => typeof part === 'string' && !part.includes('\0')) || JSON.stringify(parsed) !== value) return undefined;
  const [, manager, root, lockfile, importer] = parsed as [string, 'npm' | 'pnpm', string, string, string];
  // These are syntax checks only. Never resolve or probe the recorded root.
  if (!path.isAbsolute(root) || path.normalize(root) !== root ||
      !path.isAbsolute(lockfile) || path.normalize(lockfile) !== lockfile || path.dirname(lockfile) !== root ||
      !(manager === 'npm' ? ['package-lock.json', 'npm-shrinkwrap.json'] : ['pnpm-lock.yaml']).includes(path.basename(lockfile)) ||
      (importer !== '.' && (path.isAbsolute(importer) || importer.includes('\\') || importer.split('/').some(part => part === '' || part === '.' || part === '..')))) return undefined;
  return ['target', manager, root, lockfile, importer];
}

/** A read-only classification, never authority to open dependency paths or recover files. */
export async function isForeignBackup(storage: Storage, owner: Owner, target: RecoveryTarget = storage.target, raw?: unknown): Promise<boolean> {
  const recorded = identity(owner.targetIdentity);
  const local = identity(target.identity);
  // A case-only mismatch may name this same folder. Keep strict refusal
  // without probing the recorded spelling, even on case-sensitive volumes.
  if (recorded === undefined || local === undefined || recorded[2].toLowerCase() === local[2].toLowerCase() ||
      local[2] !== await canonicalPath(target.root) || recorded[1] !== local[1] || recorded[4] !== local[4] ||
      path.basename(recorded[3]) !== path.basename(local[3])) return false;
  try {
    raw ??= await storage.json('journal.json');
    if (!isJournal(raw) || raw.transactionId !== owner.transactionId || raw.ownerToken !== owner.ownerToken) return false;
    const allowed = new Set([path.posix.join(recorded[4], 'package.json'), path.basename(recorded[3])]);
    const paths = new Set<string>();
    const ids = new Set<string>();
    for (const file of raw.files) {
      if (!allowed.has(file.backup.path) || paths.has(file.backup.path) || ids.has(file.backup.id) ||
          file.backup.transactionId !== owner.transactionId || file.backup.ownerToken !== owner.ownerToken) return false;
      paths.add(file.backup.path); ids.add(file.backup.id);
    }
    // Only fixed metadata filenames and checked IDs are read, inside this copy.
    // Do not create a file adapter or use file.backup.path for filesystem I/O.
    await validateRemovalInventory(storage, raw);
    const hasClaim = await storage.exists('claim.json');
    const claim = await storage.json('claim.json');
    if (hasClaim ? !isClaim(claim) || claim.token !== raw.claimToken : raw.claimToken !== null) return false;
    for (const file of raw.files) {
      const backup = await storage.json(`backups/${file.backup.id}.json`);
      if (!isBackup(backup) || JSON.stringify(backup) !== JSON.stringify(file.backup) ||
          file.backup.existed && hash(await storage.read(`backups/${file.backup.id}.bin`)) !== file.backup.sha256) return false;
    }
  } catch (cause) {
    if (cause instanceof RecoveryError || cause instanceof UpgradeTransactionPathError || isExpectedFsError(cause, 'read')) return false;
    throw cause;
  }
  return true;
}
