/** Account-group metadata is local; reads never create state or repair corrupt files. */
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { lock } from 'proper-lockfile';
import { TripoError } from '../../studio/contracts/errors.ts';

export class GroupState<T> {
  readonly directory: string;
  readonly file: string;
  private parse: (value: unknown) => T;
  constructor(dataDir: string, kind: 'asset-groups' | 'task-groups', parse: (value: unknown) => T) {
    this.directory = path.join(dataDir, kind);
    this.file = path.join(this.directory, 'state.json');
    this.parse = parse;
  }

  async read(): Promise<T> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.parse({ version: 1, accounts: {} });
      throw error;
    }
    try {
      return this.parse(JSON.parse(raw));
    } catch {
      throw new TripoError('LOCAL_STATE_INVALID', 'Group metadata is invalid; preserve it before repair.');
    }
  }

  async update<R>(guard: () => void, update: (state: T) => { state: T; result: R }): Promise<R> {
    guard();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let release: () => Promise<void>;
    try {
      // Lock the stable directory: the state file may be absent or atomically replaced.
      release = await lock(this.directory, {
        retries: { retries: 20, minTimeout: 20, maxTimeout: 250 },
        stale: 120000,
      });
    } catch {
      throw new TripoError('LOCAL_STATE_BUSY', 'Another process is updating groups; retry this operation.');
    }
    const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const current = await this.read();
      guard();
      const next = update(current);
      const serialized = JSON.stringify(this.parse(next.state), null, 2) + '\n';
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(serialized);
        await file.sync();
      } finally {
        await file.close();
      }
      guard();
      await rename(temporary, this.file);
      guard();
      return next.result;
    } finally {
      try {
        await rm(temporary, { force: true });
      } finally {
        await release();
      }
    }
  }
}

export function groupAccountGuard(reader: { accountRef(): string }, account: string): () => void {
  return () => {
    if (reader.accountRef() !== account)
      throw new TripoError('ACCOUNT_MISMATCH', 'Restore the original account before accessing its groups.');
  };
}
