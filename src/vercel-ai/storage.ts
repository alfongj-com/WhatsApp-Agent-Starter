import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const dataDirectory = resolve(process.env.APP_DATA_DIR ?? '.data');

export function validateStorageKey() {
  const key = process.env.APP_STORAGE_KEY;
  if (!key || !/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error('Set APP_STORAGE_KEY to a 64-character hex string before running setup or polling.');
  }
  return Buffer.from(key, 'hex');
}

export async function lockWorker() {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(dataDirectory, 'worker.lock.db'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode !== 5) throw error;
  }
}

export async function readData<T>(name: string): Promise<T | undefined> {
  try {
    const stored = await readFile(join(dataDirectory, name));
    const decipher = createDecipheriv('aes-256-gcm', validateStorageKey(), stored.subarray(0, 12));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(stored.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]).toString()) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function writeData(name: string, value: unknown) {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const destination = join(dataDirectory, name);
  const temporary = destination + '.' + randomUUID();
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', validateStorageKey(), nonce);
    cipher.setAAD(Buffer.from(name));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    await writeFile(temporary, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), { mode: 0o600, flag: 'wx' });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
