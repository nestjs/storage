import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { link, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import {
  LocalDisk,
  StorageFileExistsError,
  StorageFileNotFoundError,
  StorageInvalidKeyError,
  StorageKeyConflictError,
} from '../lib/index.js';
import { StorageError } from '../lib/errors/storage.error.js';

// Passes through, so a test can run something between a write's ensureParent() and its rename,
// or after a delete's unlink
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link), rename: vi.fn(actual.rename), unlink: vi.fn(actual.unlink) };
});
const {
  link: realLink,
  rename: realRename,
  unlink: realUnlink,
} = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

const made: string[] = [];
const tempDir = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `nest-storage-${label}-`));
  made.push(dir);
  return dir;
};
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe('LocalDisk', () => {
  let root: string;
  let outside: string;
  let disk: LocalDisk;

  beforeEach(() => {
    root = tempDir('root');
    outside = tempDir('outside');
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    disk = new LocalDisk({ root });
  });

  it('creates the root, and fails at startup without one', () => {
    const fresh = join(tempDir('parent'), 'a', 'b');
    new LocalDisk({ root: fresh });
    expect(existsSync(fresh)).toBe(true);
    expect(() => new LocalDisk({} as never)).toThrow('LocalDisk needs a `root` directory');
  });

  it('writes plain files under the root', async () => {
    await disk.put('photos/2026/p1.jpg', 'jpeg');
    expect(readFileSync(join(root, 'photos', '2026', 'p1.jpg'), 'utf8')).toBe('jpeg');
    expect(disk.path('photos/2026/p1.jpg')).toBe(join(disk['realRoot' as never] as string, 'photos', '2026', 'p1.jpg'));
  });

  describe('confinement', () => {
    it('never resolves a key outside the root', async () => {
      for (const key of [
        '../outside/secret.txt',
        `..${'/..'.repeat(20)}/etc/passwd`,
        join(outside, 'secret.txt'),
        '..\\secret.txt',
      ]) {
        await expect(disk.getText(key)).rejects.toBeInstanceOf(StorageInvalidKeyError);
        await expect(disk.put(key, 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      }
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
    });

    it('refuses a symbolic link as the file', async () => {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
      await expect(disk.getText('link.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      await expect(disk.stat('link.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      await expect(disk.copy('link.txt', 'copy.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      await expect(disk.move('link.txt', 'moved.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);

      // Deleting it leaves the link (and its target) alone
      await disk.delete('link.txt');
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('top secret');

      // Writing replaces the link itself, not its target
      await disk.put('link.txt', 'new');
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
      expect(readFileSync(join(root, 'link.txt'), 'utf8')).toBe('new');
    });

    it('refuses a symbolic link on the way to the file', async () => {
      symlinkSync(outside, join(root, 'escape'));

      await expect(disk.getText('escape/secret.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      await expect(disk.exists('escape/secret.txt')).resolves.toBe(false);
      await expect(disk.put('escape/planted.txt', 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(disk.put('escape/deeper/planted.txt', 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(disk.copy('escape/secret.txt', 'stolen.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);

      await disk.delete('escape/secret.txt');
      expect(readdirSync(outside).sort()).toEqual(['secret.txt']);
      expect((await disk.list()).entries.map((e) => e.key)).toEqual([]);
      expect((await disk.list({ prefix: 'escape/' })).entries).toEqual([]);
    });

    it('keeps a key whose first segment starts with dots inside the root', async () => {
      // A link named like a parent directory still points outside, and stays refused
      symlinkSync(outside, join(root, '..escape'));

      await disk.put('..foo/a.txt', 'inside');

      expect(readFileSync(join(root, '..foo', 'a.txt'), 'utf8')).toBe('inside');
      expect(realpathSync(join(root, '..foo', 'a.txt'))).toBe(join(realpathSync(root), '..foo', 'a.txt'));
      await expect(disk.put('..escape/planted.txt', 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(disk.getText('..escape/secret.txt')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      expect(readdirSync(outside)).toEqual(['secret.txt']);
    });

    it('refuses a link to the parent of the root, and a link to the internal directory', async () => {
      // The root sits in a directory of its own, so a write that escapes lands there and not in the shared temp directory
      const nested = join(tempDir('parent'), 'root');
      const nestedDisk = new LocalDisk({ root: nested });
      symlinkSync(join(nested, '..'), join(nested, 'up'));
      symlinkSync(join(nested, '.nest-storage'), join(nested, 'internal'));

      await expect(nestedDisk.put('up/planted.txt', 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(nestedDisk.put('internal/tmp/planted.txt', 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      expect(existsSync(join(nested, '..', 'planted.txt'))).toBe(false);
      expect(existsSync(join(nested, '.nest-storage', 'tmp', 'planted.txt'))).toBe(false);
    });

    it('allows links that stay inside the root', async () => {
      mkdirSync(join(root, 'real'));
      symlinkSync(join(root, 'real'), join(root, 'alias'));
      await disk.put('alias/file.txt', 'inside');
      expect(await disk.getText('real/file.txt')).toBe('inside');
      expect(await disk.getText('alias/file.txt')).toBe('inside');
    });

    it('keeps its internal directory out of reach', async () => {
      await disk.put('a.txt', 'x', { metadata: { m: '1' } });

      // Whatever the case: a case-insensitive file system would reach it through `.NEST-STORAGE`
      for (const key of [
        '.nest-storage/tmp/x',
        '.nest-storage',
        '.nest-storage/meta/abc.json',
        '.NEST-STORAGE/tmp/x',
        '.Nest-Storage',
      ]) {
        await expect(disk.put(key, 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
        await expect(disk.get(key)).rejects.toBeInstanceOf(StorageInvalidKeyError);
      }

      expect((await disk.list()).entries.map((e) => e.key)).toEqual(['a.txt']);
      expect((await disk.list({ prefix: '.nest-storage/' })).entries).toEqual([]);

      // Dot files are ordinary keys
      await disk.put('.well-known/security.txt', 'x');
      expect(await disk.getText('.well-known/security.txt')).toBe('x');
    });
  });

  describe('atomic writes', () => {
    describe('short writes', () => {
      afterEach(() => vi.restoreAllMocks());

      async function limitWrites(maxBytes: number, onWrite?: (call: number) => void) {
        const probe = await open(join(tempDir('probe'), 'file'), 'wx');
        const prototype = Object.getPrototypeOf(probe) as {
          write(
            buffer: Buffer,
            offset?: number,
            length?: number,
            position?: number | null,
          ): Promise<{ bytesWritten: number; buffer: Buffer }>;
        };
        await probe.close();
        const write = prototype.write;
        let calls = 0;

        return vi.spyOn(prototype, 'write').mockImplementation(async function (
          this: typeof prototype,
          buffer,
          offset = 0,
          length = buffer.byteLength - offset,
          position = null,
        ) {
          onWrite?.(++calls);
          if (maxBytes === 0) {
            return { bytesWritten: 0, buffer };
          }
          return write.call(this, buffer, offset, Math.min(maxBytes, length), position);
        });
      }

      it('finishes sliced buffers and multiple chunks before committing', async () => {
        await disk.put('data.bin', 'original');
        await limitWrites(2);
        const result = await disk.put(
          'data.bin',
          (async function* () {
            yield Buffer.from('xxabcdefyy').subarray(2, 8);
            yield Buffer.alloc(0);
            yield Buffer.from('ghijkl');
          })(),
          { contentLength: 12 },
        );

        expect(await disk.getText('data.bin')).toBe('abcdefghijkl');
        expect(result.size).toBe(12);
        expect((await disk.stat('data.bin')).size).toBe(result.size);
        expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      });

      it('rejects zero progress without replacing the file or its metadata', async () => {
        await disk.put('data.bin', 'original', { metadata: { version: 'original' } });
        const write = await limitWrites(0);

        await expect(disk.put('data.bin', 'replacement', { metadata: { version: 'replacement' } })).rejects.toThrow(
          new StorageError('Local disk write made no progress for "data.bin"'),
        );

        expect(write).toHaveBeenCalledTimes(1);
        expect(await disk.getText('data.bin')).toBe('original');
        expect((await disk.stat('data.bin')).metadata).toEqual({ version: 'original' });
        expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      });

      it('propagates a write error after partial progress and preserves the file', async () => {
        await disk.put('data.bin', 'original', { metadata: { version: 'original' } });
        const failure = new Error('write failed');
        await limitWrites(2, (call) => {
          if (call === 2) {
            throw failure;
          }
        });

        await expect(disk.put('data.bin', 'replacement', { metadata: { version: 'replacement' } })).rejects.toBe(
          failure,
        );

        expect(await disk.getText('data.bin')).toBe('original');
        expect((await disk.stat('data.bin')).metadata).toEqual({ version: 'original' });
        expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      });

      it('checks cancellation between partial writes', async () => {
        await disk.put('data.bin', 'original');
        const controller = new AbortController();
        const reason = new Error('cancelled');
        const write = await limitWrites(2, (call) => {
          if (call === 2) {
            controller.abort(reason);
          }
        });

        await expect(disk.put('data.bin', 'replacement', { signal: controller.signal })).rejects.toBe(reason);

        expect(write).toHaveBeenCalledTimes(2);
        expect(await disk.getText('data.bin')).toBe('original');
        expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      });

      it('skips streamed empty chunks without treating them as zero progress', async () => {
        const write = await limitWrites(0);
        const result = await disk.put(
          'empty.bin',
          (async function* () {
            yield Buffer.alloc(0);
            yield Buffer.alloc(0);
          })(),
        );

        expect(result.size).toBe(0);
        expect((await disk.stat('empty.bin')).size).toBe(0);
        expect(await disk.getText('empty.bin')).toBe('');
        expect(write).not.toHaveBeenCalled();
      });

      it('rejects a persisted size mismatch before replacing the file', async () => {
        await disk.put('data.bin', 'original', { metadata: { version: 'original' } });
        await expect(
          disk.put(
            'data.bin',
            (async function* () {
              yield Buffer.from('replacement');
              // Inject truncation after the write, before the final stat and commit.
              const tmp = join(root, '.nest-storage', 'tmp');
              const [file] = readdirSync(tmp);
              truncateSync(join(tmp, file), 1);
            })(),
          ),
        ).rejects.toThrow(new StorageError('Local disk write size does not match the written body for "data.bin"'));

        expect(await disk.getText('data.bin')).toBe('original');
        expect((await disk.stat('data.bin')).metadata).toEqual({ version: 'original' });
        expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      });
    });

    it('leaves no temp files, after success or failure', async () => {
      await disk.put('ok.txt', 'x');
      await expect(
        disk.put(
          'ok.txt',
          (async function* () {
            yield Buffer.from('partial');
            throw new Error('boom');
          })(),
        ),
      ).rejects.toThrow('boom');

      expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
      expect(readFileSync(join(root, 'ok.txt'), 'utf8')).toBe('x');
    });

    it('a reader sees the old file or the new one, never a partial one', async () => {
      const before = 'A'.repeat(256 * 1024);
      const after = 'B'.repeat(512 * 1024);
      await disk.put('big.txt', before);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const writing = disk.put(
        'big.txt',
        (async function* () {
          yield Buffer.from(after.slice(0, 1000));
          await gate;
          yield Buffer.from(after.slice(1000));
        })(),
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await disk.getText('big.txt')).toBe(before);

      release();
      await writing;
      expect(await disk.getText('big.txt')).toBe(after);
    });

    it('a stream that was opened keeps reading the version it opened', async () => {
      await disk.put('v.txt', 'version-1');
      const { body } = await disk.get('v.txt');
      await disk.put('v.txt', 'version-2');

      let text = '';
      for await (const chunk of body) {
        text += chunk;
      }
      expect(text).toBe('version-1');
    });
  });

  describe('writes racing a delete that empties their directory', () => {
    it('creates the directory again and completes', async () => {
      await disk.put('avatars/a.png', 'a');
      vi.mocked(rename).mockImplementationOnce(async (from, to) => {
        await disk.delete('avatars/a.png'); // after ensureParent(): the delete prunes avatars/
        expect(existsSync(join(root, 'avatars'))).toBe(false);
        return realRename(from, to);
      });

      await disk.put('avatars/b.png', 'b');
      expect(await disk.getText('avatars/b.png')).toBe('b');
    });

    it('is a conflict when a file was put at the directory name in between', async () => {
      await disk.put('avatars/a.png', 'a');
      vi.mocked(rename).mockImplementationOnce(async (from, to) => {
        await disk.delete('avatars/a.png');
        await disk.put('avatars', 'file');
        return realRename(from, to);
      });

      await expect(disk.put('avatars/b.png', 'b')).rejects.toBeInstanceOf(StorageKeyConflictError);
      expect(await disk.getText('avatars')).toBe('file');
      expect(readdirSync(join(root, '.nest-storage', 'tmp'))).toEqual([]);
    });
  });

  describe('put with ifNotExists', () => {
    const internal = (dir: string) => readdirSync(join(root, '.nest-storage', dir));

    it('leaves no temp file or sidecar behind when the key is taken', async () => {
      await disk.put('a.txt', 'one');
      await expect(disk.put('a.txt', 'two', { ifNotExists: true, metadata: { v: '2' } })).rejects.toBeInstanceOf(
        StorageFileExistsError,
      );
      expect(internal('tmp')).toEqual([]);
      expect(internal('meta')).toEqual([]);

      await disk.put('b.txt', 'one', { ifNotExists: true });
      expect(internal('tmp')).toEqual([]);
    });

    it.each(['ENOTSUP', 'EPERM'])('fails and writes nothing where hard links fail with %s', async (code) => {
      vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error(code), { code }));

      const error = await disk.put('a.txt', 'x', { ifNotExists: true, metadata: { v: '1' } }).catch((e) => e);

      expect(error).toMatchObject({ name: 'StorageError', cause: { code } });
      expect(error.message).toContain('needs hard links');
      expect(await disk.exists('a.txt')).toBe(false);
      expect(internal('tmp')).toEqual([]);
      expect(internal('meta')).toEqual([]);
    });

    it('is a conflict when the key is a directory of other keys, but takes the place of an empty one', async () => {
      await disk.put('a/b.txt', 'x');
      await expect(disk.put('a', 'x', { ifNotExists: true })).rejects.toBeInstanceOf(StorageKeyConflictError);
      await expect(disk.put('a/b.txt/c', 'x', { ifNotExists: true })).rejects.toBeInstanceOf(StorageKeyConflictError);

      mkdirSync(join(root, 'empty'));
      await disk.put('empty', 'file', { ifNotExists: true });
      expect(await disk.getText('empty')).toBe('file');
    });

    it('creates the directory again when a concurrent delete removed it', async () => {
      await disk.put('avatars/a.png', 'a');
      vi.mocked(link).mockImplementationOnce(async (from, to) => {
        await disk.delete('avatars/a.png');
        return realLink(from, to);
      });

      await disk.put('avatars/b.png', 'b', { ifNotExists: true });
      expect(await disk.getText('avatars/b.png')).toBe('b');
    });
  });

  describe('concurrent writes to one key', () => {
    afterEach(() => {
      vi.mocked(rename).mockImplementation(realRename);
      vi.restoreAllMocks();
    });

    /** Holds the first rename of a file (not a sidecar) onto `key` until `release()`. */
    function holdFirstPlace(key: string) {
      const target = disk.path(key);
      let reached!: () => void;
      let release!: () => void;
      const atRename = new Promise<void>((resolve) => (reached = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (!held && to === target && !String(from).endsWith('.json')) {
          held = true;
          reached();
          await released;
        }
        return realRename(from, to);
      });
      return { atRename, release };
    }

    /** Writes A until its file rename, then runs `between` (all of B), then the rest of A: A's file stays. */
    async function interleave(key: string, a: Parameters<LocalDisk['put']>, between: () => Promise<unknown>) {
      const hold = holdFirstPlace(key);
      const first = disk.put(...a);
      await hold.atRename;
      await between();
      hold.release();
      await first;
    }

    it('the file that stays keeps the metadata of the put that wrote it, across instances', async () => {
      const other = new LocalDisk({ root }); // as another process on the same root would
      await interleave(
        'race.bin',
        ['race.bin', 'AA', { contentType: 'application/x-a', metadata: { writer: 'A' } }],
        () => other.put('race.bin', 'B', { contentType: 'application/x-b', metadata: { writer: 'B' } }),
      );

      expect(await disk.getText('race.bin')).toBe('AA');
      expect(await disk.stat('race.bin')).toMatchObject({ contentType: 'application/x-a', metadata: { writer: 'A' } });
    });

    it('a put without metadata that loses the race leaves the winner its metadata', async () => {
      await interleave('race.bin', ['race.bin', 'AA', { metadata: { writer: 'A' } }], () => disk.put('race.bin', 'B'));

      expect(await disk.getText('race.bin')).toBe('AA');
      expect((await disk.stat('race.bin')).metadata).toEqual({ writer: 'A' });
    });

    it('versions of the same size and modification time keep their own metadata', async () => {
      // A file system with coarse timestamps: both versions get the same mtime
      const probe = await open(join(tempDir('probe'), 'file'), 'wx');
      const prototype = Object.getPrototypeOf(probe) as { stat(options?: unknown): Promise<unknown> };
      await probe.close();
      const stat = prototype.stat;
      const spy = vi.spyOn(prototype, 'stat').mockImplementation(async function (this: FileHandle, options) {
        await this.utimes(1_700_000_000, 1_700_000_000);
        return stat.call(this, options);
      });

      await interleave('race.bin', ['race.bin', 'A', { metadata: { writer: 'A' } }], () =>
        disk.put('race.bin', 'B', { metadata: { writer: 'B' } }),
      );
      spy.mockRestore();

      expect(await disk.getText('race.bin')).toBe('A');
      expect((await disk.stat('race.bin')).metadata).toEqual({ writer: 'A' });
    });

    it('a delete in between keeps the metadata of the put that lands after it', async () => {
      await disk.put('race.bin', 'old', { metadata: { writer: 'old' } });
      await interleave('race.bin', ['race.bin', 'AA', { metadata: { writer: 'A' } }], () => disk.delete('race.bin'));

      expect(await disk.getText('race.bin')).toBe('AA');
      expect((await disk.stat('race.bin')).metadata).toEqual({ writer: 'A' });
      expect(readdirSync(join(root, '.nest-storage', 'meta'))).toHaveLength(1);
    });

    it('leaves one sidecar per key once the writes are done', async () => {
      await interleave('race.bin', ['race.bin', 'AA', { metadata: { writer: 'A' } }], () =>
        disk.put('race.bin', 'B', { metadata: { writer: 'B' } }),
      );
      const [dir] = readdirSync(join(root, '.nest-storage', 'meta'));
      expect(readdirSync(join(root, '.nest-storage', 'meta', dir))).toHaveLength(1);

      await disk.delete('race.bin');
      expect(readdirSync(join(root, '.nest-storage', 'meta'))).toEqual([]);
    });

    it('a put that fails to place its file leaves the current file its metadata', async () => {
      await disk.put('doc.bin', 'one', { metadata: { v: '1' } });
      vi.mocked(rename).mockImplementation(async (from, to) => {
        if (to === disk.path('doc.bin') && !String(from).endsWith('.json')) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return realRename(from, to);
      });

      await expect(disk.put('doc.bin', 'two', { metadata: { v: '2' } })).rejects.toThrow('EACCES');
      vi.mocked(rename).mockImplementation(realRename);

      expect(await disk.getText('doc.bin')).toBe('one');
      expect((await disk.stat('doc.bin')).metadata).toEqual({ v: '1' });
    });
  });

  describe('a delete aborted while it runs', () => {
    const reason = new Error('shutting down');
    // Aborts once the n-th file is unlinked
    const abortAfterUnlink = (n: number) => {
      const controller = new AbortController();
      let unlinked = 0;
      vi.mocked(unlink).mockImplementation(async (path) => {
        await realUnlink(path);
        if (++unlinked === n) {
          controller.abort(reason);
        }
      });
      return controller.signal;
    };
    afterEach(() => vi.mocked(unlink).mockImplementation(realUnlink));

    it('stops between keys, keeps what it deleted and prunes its folders', async () => {
      await disk.put('d/a/1.txt', '1');
      await disk.put('d/b/2.txt', '2');
      await disk.put('d/c/3.txt', '3');

      const signal = abortAfterUnlink(1);
      await expect(disk.delete(['d/a/1.txt', 'd/b/2.txt', 'd/c/3.txt'], { signal })).rejects.toBe(reason);

      expect((await disk.list({ prefix: 'd/' })).entries.map((e) => e.key)).toEqual(['d/b/2.txt', 'd/c/3.txt']);
      expect(existsSync(join(root, 'd', 'a'))).toBe(false);
    });

    it('completes when the abort comes after the last key', async () => {
      await disk.put('d/1.txt', '1');
      await disk.put('d/2.txt', '2');

      const signal = abortAfterUnlink(2);
      await expect(disk.delete(['d/1.txt', 'd/2.txt'], { signal })).resolves.toBeUndefined();

      expect(signal.aborted).toBe(true);
      expect((await disk.list({ prefix: 'd/' })).entries).toEqual([]);
    });
  });

  describe('file system limits', () => {
    it('a key and a key under it can not both exist', async () => {
      await disk.put('a', 'file');
      await expect(disk.put('a/b', 'x')).rejects.toBeInstanceOf(StorageKeyConflictError);

      await disk.put('dir/child', 'x');
      const error = await disk.put('dir', 'x').catch((e) => e);
      expect(error).toBeInstanceOf(StorageKeyConflictError);
      expect(error.status).toBe(409);
      await expect(disk.getText('dir')).rejects.toBeInstanceOf(StorageFileNotFoundError);
      expect(await disk.getText('a')).toBe('file');
    });

    it('a segment longer than the file system allows is an invalid key', async () => {
      const key = `long/${'x'.repeat(300)}`;
      await expect(disk.put(key, 'x')).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(disk.get(key)).rejects.toBeInstanceOf(StorageInvalidKeyError);
    });

    it('deleting a key with a segment longer than the file system allows is an invalid key', async () => {
      const key = 'x'.repeat(300);
      await disk.put('kept', 'x');
      await expect(disk.delete(key)).rejects.toBeInstanceOf(StorageInvalidKeyError);
      await expect(disk.delete(['kept', key])).rejects.toBeInstanceOf(StorageInvalidKeyError);
    });

    it.runIf(process.platform === 'darwin')(
      'keys that differ only in case are one file on a case-insensitive file system',
      async () => {
        await disk.put('Photo.jpg', 'upper');
        await disk.put('photo.jpg', 'lower');
        expect(await disk.getText('Photo.jpg')).toBe('lower');
      },
    );
  });

  describe('metadata sidecars', () => {
    it('keeps only what the extension does not imply', async () => {
      await disk.put('plain.pdf', 'x');
      expect(readdirSync(join(root, '.nest-storage', 'meta'))).toEqual([]);
      await disk.put('typed.bin', 'x', { contentType: 'application/x-example' });
      expect(readdirSync(join(root, '.nest-storage', 'meta'))).toHaveLength(1);
      await disk.delete('typed.bin');
      expect(readdirSync(join(root, '.nest-storage', 'meta'))).toEqual([]);
    });

    it('ignores a sidecar that describes another version of the file', async () => {
      await disk.put('doc.bin', 'one', { contentType: 'application/x-one', metadata: { v: '1' } });
      // Someone replaces the file behind the disk's back
      writeFileSync(join(root, 'doc.bin'), 'changed!');
      const file = await disk.stat('doc.bin');
      expect(file).toMatchObject({ contentType: 'application/octet-stream', metadata: {} });
    });

    it('reads the one sidecar of the same size and time after the inode number changed', async () => {
      // As where inode numbers don't survive a remount (assumed for FAT on Linux, some network mounts)
      await disk.put('doc.bin', 'one', { metadata: { v: '1' } });
      const [dir] = readdirSync(join(root, '.nest-storage', 'meta'));
      const metaDir = join(root, '.nest-storage', 'meta', dir);
      const [name] = readdirSync(metaDir);
      const sameTime = name.slice(0, name.lastIndexOf('-') + 1);
      renameSync(join(metaDir, name), join(metaDir, `${sameTime}ffff.json`));
      expect((await disk.stat('doc.bin')).metadata).toEqual({ v: '1' });

      writeFileSync(join(metaDir, `${sameTime}eeee.json`), JSON.stringify({ metadata: { v: 'other' } }));
      expect((await disk.stat('doc.bin')).metadata).toEqual({});
    });

    // TODO: remove after 0.1, with LocalDisk.readLegacySidecar()
    it('reads a sidecar that 0.0.x stored, and removes it on the next write', async () => {
      await disk.put('doc.bin', 'one');
      const { etag } = await disk.stat('doc.bin');
      const legacy = join(
        root,
        '.nest-storage',
        'meta',
        `${createHash('sha256').update('doc.bin').digest('hex')}.json`,
      );
      writeFileSync(legacy, JSON.stringify({ for: etag, contentType: 'application/x-one', metadata: { v: '1' } }));
      expect(await disk.stat('doc.bin')).toMatchObject({ contentType: 'application/x-one', metadata: { v: '1' } });

      await disk.put('doc.bin', 'two');
      expect(existsSync(legacy)).toBe(false);
      expect((await disk.stat('doc.bin')).metadata).toEqual({});
    });

    it('keys whose sidecars would collide in a mirrored tree', async () => {
      await disk.put('a', 'a', { metadata: { k: 'a' } });
      await disk.put('a.json/b', 'b', { metadata: { k: 'b' } });
      expect((await disk.stat('a')).metadata).toEqual({ k: 'a' });
      expect((await disk.stat('a.json/b')).metadata).toEqual({ k: 'b' });
    });
  });
});
