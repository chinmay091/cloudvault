import { fork } from 'child_process';
import path from 'path';
import { readObject } from '../lib/storage.js';
import type { Extracted } from './extract.js';

/**
 * Extracts metadata and text from stored files.
 *
 * Parsing happens in a separate process with a memory and time limit, and without access to
 * credentials, so a hostile or broken file cannot take the worker down. Files are handled
 * one at a time to keep memory use low.
 */

const MB = 1024 * 1024;
const MEMORY_LIMIT_MB = 192;
const TIMEOUT_MS = 30_000;

// How much of each type is read. Images only need their header, plain text only what is indexed.
const READ_LIMITS: Record<string, { bytes: number; partial?: boolean }> = {
  'application/pdf': { bytes: 20 * MB },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { bytes: 10 * MB },
  'text/csv': { bytes: 20 * MB },
  'text/plain': { bytes: MB, partial: true },
  'application/json': { bytes: MB, partial: true },
  'image/jpeg': { bytes: MB, partial: true },
  'image/png': { bytes: MB, partial: true },
  'image/gif': { bytes: MB, partial: true },
  'image/webp': { bytes: MB, partial: true },
};

const failed = (error: string): Extracted => ({ metadata: { error }, text: '' });

/** Parse a file in a separate process. Never rejects: problems are reported in the metadata. */
export function extractInChild(data: Uint8Array, mimeType: string, timeoutMs = TIMEOUT_MS): Promise<Extracted> {
  // Tests and `npm run dev` run the TypeScript sources through tsx
  const extension = path.extname(__filename);

  return new Promise((resolve) => {
    const child = fork(path.join(__dirname, `child${extension}`), {
      execArgv: [`--max-old-space-size=${MEMORY_LIMIT_MB}`, ...(extension === '.ts' ? ['--import', 'tsx'] : [])],
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => {
      resolve(failed('timeout'));
      child.kill('SIGKILL');
    }, timeoutMs);

    child.once('message', (result) => resolve(result as Extracted));
    // After a message these do nothing, because the promise is already resolved
    child.once('error', () => resolve(failed('unreadable')));
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(failed('unreadable'));
    });
    child.send({ data, mimeType }, () => {});
  });
}

let previous: Promise<unknown> = Promise.resolve();

/** Rejects only when the file cannot be read from storage, so the job is retried */
export function extractFile(file: { bucket: string; key: string; size: bigint; mimeType: string }): Promise<Extracted> {
  const limit = READ_LIMITS[file.mimeType];
  if (!limit) return Promise.resolve(failed('unsupported'));
  if (!limit.partial && file.size > limit.bytes) return Promise.resolve(failed('too_large'));

  const result = previous.then(async () =>
    extractInChild(await readObject(file.bucket, file.key, limit.bytes), file.mimeType)
  );
  previous = result.catch(() => {});
  return result;
}
