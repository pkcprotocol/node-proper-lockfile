import nodeFs, { BigIntStats } from 'node:fs';
import graceful from 'graceful-fs';
import { syncFs } from './adapter';
import type { LockFileFs, LockIdentity } from './types';

type Snapshot = LockIdentity & { mtime: Date };
type StatCallback = (err: NodeJS.ErrnoException | null, stat?: Snapshot) => void;

function snapshot({ dev, ino, mtimeNs }: BigIntStats): Snapshot {
    // Match the rounded Date of ordinary Stats. BigIntStats.mtime truncates
    // sub-ms fractions, which can lose 1 ms after a successful utimes.
    return { dev, ino, mtime: new Date(Number((mtimeNs + 500000n) / 1000000n)) };
}

export function lockStatSync(input: LockFileFs, file: string): Snapshot {
    const fs = (input as LockFileFs & { [syncFs]?: LockFileFs })[syncFs] ?? input;
    if (fs.statSync === graceful.statSync || fs.statSync === nodeFs.statSync) {
        return snapshot(fs.statSync(file, { bigint: true }));
    }

    return fs.statSync!(file);
}

export function lockStat(fs: LockFileFs, file: string, callback: StatCallback): void {
    if ((fs as any)[syncFs]) {
        let stat: Snapshot;
        try {
            stat = lockStatSync(fs, file);
        } catch (error) {
            return callback(error as NodeJS.ErrnoException);
        }
        return callback(null, stat);
    }

    if (fs.stat === graceful.stat || fs.stat === nodeFs.stat) {
        return fs.stat(file, { bigint: true }, (err, stat) => {
            if (err) return callback(err);
            callback(null, snapshot(stat));
        });
    }

    // Existing custom filesystems may only accept a two-argument stat.
    fs.stat(file, callback);
}
