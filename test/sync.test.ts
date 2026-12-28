import fs from 'graceful-fs';
import lockfile from '../src/index';
import { toSync } from '../src/adapter';
import { getLocks } from '../src/lockfile';
import unlockAll from './util/unlockAll';
import { delay, pDefer } from './util/helpers';

const tmpDir = `${__dirname}/tmp`;

beforeAll(() => fs.mkdirSync(tmpDir, { recursive: true }));

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

afterEach(async () => {
    await unlockAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
});

describe('.lockSync()', () => {
    it('should expose a working lockSync', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        const release = lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(typeof release).toBe('function');
        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(true);

        release();

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(false);
    });

    it('uses the original receiver for inherited sync filesystem methods', () => {
        const file = `${tmpDir}/foo`;
        const lockfilePath = `${file}.lock`;
        const inherited = Object.create(fs);
        const release = lockfile.lockSync(file, { fs: inherited, lockfilePath, realpath: false });
        release();
        expect(fs.existsSync(lockfilePath)).toBe(false);
    });

    it('can unlock when a custom statSync omits identity fields available during acquisition', async () => {
        const file = `${tmpDir}/foo`;
        const lockfilePath = `${file}.lock`;
        const custom = {
            ...fs,
            statSync: (path: string) => ({ mtime: fs.statSync(path).mtime }),
        };
        const options = { fs: custom as unknown as typeof fs, realpath: false, lockfilePath };
        await lockfile.lock(file, options);
        lockfile.unlockSync(file, options);
        expect(fs.existsSync(lockfilePath)).toBe(false);
    });

    it('preserves a replacement with the same mtime on sync release', () => {
        const file = `${tmpDir}/foo`;
        const lockfilePath = `${file}.lock`;
        const release = lockfile.lockSync(file, { lockfilePath, realpath: false });
        const mtime = fs.statSync(lockfilePath).mtime;
        const { dev, ino } = fs.statSync(lockfilePath, { bigint: true });
        expect(getLocks()[file + lockfilePath].identity).toEqual({ dev, ino });

        fs.renameSync(lockfilePath, `${file}.old`);
        fs.mkdirSync(lockfilePath);
        fs.utimesSync(lockfilePath, mtime, mtime);
        expect(fs.statSync(lockfilePath).mtime.getTime()).toBe(mtime.getTime());
        expect(() => release()).toThrow(/compromised/);
        expect(fs.existsSync(lockfilePath)).toBe(true);
    });

    it('should fail if the lock is already acquired', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(true);
        expect(() => lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/already being held/);
    });

    it('should pass options correctly', () => {
        expect(() => lockfile.lockSync(`${tmpDir}/foo`, { realpath: false, lockfilePath: `${tmpDir}/foo.lock` })).not.toThrow();
    });

    it('should not allow retries to be passed', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        expect(() => lockfile.lockSync(`${tmpDir}/foo`, { retries: 10, lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/Cannot use retries/i);

        expect(() => lockfile.lockSync(`${tmpDir}/foo`, { retries: { retries: 10 }, lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/Cannot use retries/i);

        expect(() => {
            const release = lockfile.lockSync(`${tmpDir}/foo`, { retries: 0, lockfilePath: `${tmpDir}/foo.lock` });

            release();
        }).not.toThrow();

        expect(() => {
            const release = lockfile.lockSync(`${tmpDir}/foo`, { retries: { retries: 0 }, lockfilePath: `${tmpDir}/foo.lock` });

            release();
        }).not.toThrow();
    });

    it('should not retry when retries is an object without a retries count', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        // The retry module defaults to 10 retries when the object has no `retries` key
        expect(() => lockfile.lockSync(`${tmpDir}/foo`, { retries: { minTimeout: 100 }, lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/already being held/);

        lockfile.unlockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        const release = lockfile.lockSync(`${tmpDir}/foo`, { retries: { minTimeout: 100 }, lockfilePath: `${tmpDir}/foo.lock` });

        release();

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(false);
    });

    it('should fail syncronously if release throws', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        expect.assertions(1);

        const release = lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        release();

        expect(() => release()).toThrow('Lock is already released');
    });
});

describe('toSync()', () => {
    it('should throw if the callback was not called synchronously', () => {
        const method = (callback: (err: Error | null, result?: any) => void) => setTimeout(() => callback(null, 'foo'), 0);

        expect(() => toSync(method)()).toThrow(expect.objectContaining({ code: 'ESYNC' }));
    });
});

describe('.unlockSync()', () => {
    it('should expose a working unlockSync', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(true);

        lockfile.unlockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(false);
    });

    it('should not wait for an mtime update in flight of a lock acquired with the async api', async () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        const customFs: any = { ...fs };

        await lockfile.lock(`${tmpDir}/foo`, { fs: customFs, update: 1000, lockfilePath: `${tmpDir}/foo.lock` });

        // Delay the next mtime update, so that it is still in flight when the lock is released
        const utimesCalled = pDefer();

        customFs.utimes = (...args: any[]) => {
            utimesCalled.resolve();
            setTimeout(() => (fs.utimes as any)(...args), 500);
        };

        await utimesCalled.promise;

        lockfile.unlockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(fs.existsSync(`${tmpDir}/foo.lock`)).toBe(false);

        await delay(1000);
    }, 10000);

    it('should fail is lock is not acquired', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        expect(() => lockfile.unlockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/not acquired\/owned by you/);
    });

    it('should pass options correctly', () => {
        expect(() => lockfile.unlockSync(`${tmpDir}/foo`, { realpath: false, lockfilePath: `${tmpDir}/foo.lock` })).toThrow(/not acquired\/owned by you/);
    });
});

describe('.checkSync()', () => {
    it('should expose a working checkSync', () => {
        fs.writeFileSync(`${tmpDir}/foo`, '');

        expect(lockfile.checkSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` })).toBe(false);

        const release = lockfile.lockSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` });

        expect(lockfile.checkSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` })).toBe(true);

        release();

        expect(lockfile.checkSync(`${tmpDir}/foo`, { lockfilePath: `${tmpDir}/foo.lock` })).toBe(false);
    });

    it('should fail is file does not exist', () => {
        expect(() => lockfile.checkSync(`${tmpDir}/some-file-that-will-never-exist`, { lockfilePath: `${tmpDir}/some-file-that-will-never-exist.lock` })).toThrow(/ENOENT/);
    });

    it('should pass options correctly', () => {
        expect(() => lockfile.checkSync(`${tmpDir}/foo`, { realpath: false, lockfilePath: `${tmpDir}/foo.lock` })).not.toThrow();
    });
});
