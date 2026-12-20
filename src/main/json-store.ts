// 轻量原子 JSON 配置存储：替代重依赖的 electron-store（省掉 ajv/conf 等冷导入耗时），
// 保持与原 userData/config.json 100% 兼容的文件格式与损坏恢复语义。
//
// 读操作直接命中内存对象（零重复 readFileSync / JSON.parse）；
// 写操作合并同帧/连续改动并异步原子落盘（临时文件 + rename），退出前由 flushSync 同步兜底。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface JsonStoreOptions {
  configPath: string;
  clearInvalidConfig?: boolean;
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const FLUSH_DEBOUNCE_MS = 32;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getErrorName(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    return typeof name === 'string' ? name : undefined;
  }
  return undefined;
}

function splitKey(key: unknown): string[] | null {
  if (typeof key !== 'string' || key.length === 0) return null;
  const parts = key.split('.');
  for (const seg of parts) {
    if (!seg || FORBIDDEN_SEGMENTS.has(seg)) return null;
  }
  return parts;
}

function getByPath(root: Record<string, unknown>, parts: string[]): unknown {
  let cur: unknown = root;
  for (let i = 0; i < parts.length; i++) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, parts[i])) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function setByPath(root: Record<string, unknown>, parts: string[], value: unknown): boolean {
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!isPlainObject(cur[seg])) cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1];
  const prev = cur[last];
  if (
    prev === value &&
    (value === null || (typeof value !== 'object' && typeof prev !== 'object'))
  ) {
    return false;
  }
  cur[last] = value;
  return true;
}

function deleteByPath(root: Record<string, unknown>, parts: string[]): boolean {
  let cur: unknown = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) return false;
    cur = cur[seg];
  }
  const last = parts[parts.length - 1];
  if (!isPlainObject(cur) || !Object.hasOwn(cur, last)) return false;
  delete cur[last];
  return true;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class JsonStore {
  path: string;
  _dir: string;
  _data: Record<string, unknown>;
  _dirty: boolean;
  _persisted: boolean;
  _writeGen: number;
  _flushTimer: ReturnType<typeof setTimeout> | null;
  _writing: Promise<void> | null;
  _seq: number;

  constructor({ configPath, clearInvalidConfig = false }: JsonStoreOptions) {
    this.path = configPath;
    this._dir = path.dirname(configPath);
    this._data = {};
    this._dirty = false;
    this._persisted = true;
    this._writeGen = 0;
    this._flushTimer = null;
    this._writing = null;
    this._seq = 0;

    fs.mkdirSync(this._dir, { recursive: true });
    this._loadSync(clearInvalidConfig);
  }

  _loadSync(clearInvalidConfig: boolean): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.path, 'utf8');
    } catch (error: unknown) {
      if (getErrorCode(error) === 'ENOENT') {
        this._data = {};
        return;
      }
      throw error;
    }

    if (raw.charCodeAt(0) === 0xfeff) {
      raw = raw.slice(1);
    }

    if (raw.trim() === '') {
      if (clearInvalidConfig) {
        this._data = {};
        this._dirty = true;
        this._persisted = false;
        return;
      }
      throw new SyntaxError('Unexpected end of JSON input');
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        throw new SyntaxError('Config root must be a JSON object');
      }
      this._data = parsed;
    } catch (error: unknown) {
      if (clearInvalidConfig && getErrorName(error) === 'SyntaxError') {
        this._data = {};
        this._dirty = true;
        this._persisted = false;
        return;
      }
      throw error;
    }
  }

  get(key: string): unknown;
  get<T>(key: string, defaultValue: T): T;
  get(key: string, defaultValue: unknown = undefined): unknown {
    const parts = splitKey(key);
    if (!parts) return defaultValue;
    const value = getByPath(this._data, parts);
    return value === undefined ? defaultValue : value;
  }

  has(key: string): boolean {
    const parts = splitKey(key);
    if (!parts) return false;
    return getByPath(this._data, parts) !== undefined;
  }

  set(keyOrObject: string | Record<string, unknown>, value?: unknown): void {
    let changed = false;
    if (isPlainObject(keyOrObject)) {
      for (const [k, v] of Object.entries(keyOrObject)) {
        const parts = splitKey(k);
        if (!parts) continue;
        if (v === undefined) {
          if (deleteByPath(this._data, parts)) changed = true;
        } else if (setByPath(this._data, parts, v)) {
          changed = true;
        }
      }
    } else {
      const parts = splitKey(keyOrObject);
      if (!parts) return;
      if (value === undefined) {
        changed = deleteByPath(this._data, parts);
      } else {
        changed = setByPath(this._data, parts, value);
      }
    }
    if (changed) this._scheduleFlush();
  }

  delete(key: string): void {
    const parts = splitKey(key);
    if (!parts) return;
    if (deleteByPath(this._data, parts)) {
      this._scheduleFlush();
    }
  }

  _scheduleFlush(): void {
    this._dirty = true;
    this._persisted = false;
    this._writeGen++;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._flushAsync();
    }, FLUSH_DEBOUNCE_MS);
  }

  _serialize(): string {
    return JSON.stringify(this._data, null, '\t');
  }

  _flushAsync(): void {
    if (!this._dirty) return;
    if (this._writing) return;

    this._writing = (async () => {
      while (this._dirty) {
        const gen = this._writeGen;
        this._dirty = false;
        const tmpPath = `${this.path}.tmp-${process.pid}-${++this._seq}`;
        let payload: string | null = null;
        try {
          payload = this._serialize();
          await fsp.mkdir(this._dir, { recursive: true });
          await fsp.writeFile(tmpPath, payload, 'utf8');
          // 写盘期间若有更新的同步/异步改动，放弃过期临时文件避免旧数据覆盖新数据
          if (gen !== this._writeGen) {
            await fsp.unlink(tmpPath).catch(() => {});
            continue;
          }
          let stale = false;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await fsp.rename(tmpPath, this.path);
              break;
            } catch (err: unknown) {
              const code = getErrorCode(err);
              if (attempt < 2 && code && RENAME_RETRY_CODES.has(code)) {
                await sleepMs(20 * (attempt + 1));
                if (gen !== this._writeGen) {
                  stale = true;
                  await fsp.unlink(tmpPath).catch(() => {});
                  break;
                }
                continue;
              }
              throw err;
            }
          }
          if (stale) continue;
          if (gen === this._writeGen && !this._dirty) {
            this._persisted = true;
          }
        } catch (error: unknown) {
          await fsp.unlink(tmpPath).catch(() => {});
          if (gen !== this._writeGen) continue;
          if (typeof payload !== 'string') {
            console.warn('[Dreamisle] failed to serialize config.json', error);
            continue;
          }
          // Windows 杀软短锁导致 rename 失败时退回直接写盘，避免丢配置
          try {
            await fsp.writeFile(this.path, payload, 'utf8');
            if (gen === this._writeGen && !this._dirty) {
              this._persisted = true;
            }
          } catch (fallbackErr: unknown) {
            console.warn('[Dreamisle] failed to persist config.json', fallbackErr || error);
          }
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        this._writing = null;
        if (this._dirty && !this._flushTimer) {
          this._scheduleFlush();
        }
      });
  }

  flushSync(): void {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this._dirty && this._persisted) return;
    this._dirty = false;
    this._writeGen++;
    const tmpPath = `${this.path}.tmp-${process.pid}-${++this._seq}`;
    try {
      const payload = this._serialize();
      fs.mkdirSync(this._dir, { recursive: true });
      fs.writeFileSync(tmpPath, payload, 'utf8');
      try {
        fs.renameSync(tmpPath, this.path);
      } catch {
        fs.writeFileSync(this.path, payload, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
      this._persisted = true;
    } catch (error: unknown) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      console.warn('[Dreamisle] failed to flush config.json synchronously', error);
    }
  }
}
