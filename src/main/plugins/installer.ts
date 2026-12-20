// 插件本地安装、扫描与卸载：支持本地文件夹与 .zip 压缩包（拒绝远程安装），
// 校验 manifest.json、防符号链接越界，并自动识别 GitHub Release 风格的顶层单目录压缩包。
import { app } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isValidPluginId,
  validateManifest,
  type PluginManifest,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import { extractZipArchive } from './zip-extract.js';
import { deletePluginData } from './storage.js';

export type ValidatedPluginDirResult =
  | { ok: true; errors: []; manifest: PluginManifest; entryPath: string }
  | { ok: false; errors: string[]; manifest: null };

export type ScannedPluginEntry =
  | {
      id: string;
      dir: string;
      entryPath: string;
      manifest: PluginManifest;
      invalid: false;
      errors: [];
    }
  | {
      id: string;
      dir: string;
      entryPath: null;
      manifest: null;
      invalid: true;
      errors: string[];
    };

export interface InstalledPluginInfo {
  id: string;
  dir: string;
  entryPath: string;
  manifest: PluginManifest;
}

export interface StagedZipPlugin {
  id: string;
  manifest: PluginManifest;
  candidateDir: string;
  cleanup: () => Promise<void>;
}

export function getPluginsRootDir(): string {
  return path.join(app.getPath('userData'), 'plugins');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const base = path.resolve(baseDir);
  const target = path.resolve(candidate);
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function readValidatedPluginDir(pluginDir: string): Promise<ValidatedPluginDirResult> {
  const manifestPath = path.join(pluginDir, 'manifest.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`无法读取或解析 manifest.json: ${msg}`], manifest: null };
  }

  const check = validateManifest(raw);
  if (!check.valid || !check.value) {
    return { ok: false, errors: check.errors, manifest: null };
  }

  const entryPath = path.resolve(pluginDir, check.value.entry);
  if (!isInsideDir(pluginDir, entryPath)) {
    return { ok: false, errors: ['entry 超出插件目录边界'], manifest: null };
  }

  try {
    const realRoot = await fs.realpath(pluginDir);
    const realEntry = await fs.realpath(entryPath);
    if (!isInsideDir(realRoot, realEntry)) {
      return { ok: false, errors: ['entry 符号链接指向插件目录外部'], manifest: null };
    }
    const st = await fs.stat(realEntry);
    if (!st.isFile()) {
      return { ok: false, errors: ['entry 不是有效文件'], manifest: null };
    }
    return { ok: true, errors: [], manifest: check.value, entryPath: realEntry };
  } catch {
    return {
      ok: false,
      errors: [`入口文件不存在: ${check.value.entry}`],
      manifest: null,
    };
  }
}

export async function scanInstalledPlugins(): Promise<ScannedPluginEntry[]> {
  const root = getPluginsRootDir();
  await fs.mkdir(root, { recursive: true });
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);

  const results: ScannedPluginEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(root, entry.name);
    const parsed = await readValidatedPluginDir(dir);
    if (parsed.ok) {
      results.push({
        id: parsed.manifest.id,
        dir,
        entryPath: parsed.entryPath,
        manifest: parsed.manifest,
        invalid: false,
        errors: [],
      });
    } else {
      results.push({
        id: entry.name,
        dir,
        entryPath: null,
        manifest: null,
        invalid: true,
        errors: parsed.errors,
      });
    }
  }

  results.sort((a, b) => (a.manifest?.name || a.id).localeCompare(b.manifest?.name || b.id));
  return results;
}

async function copyDirSafe(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.DS_Store') continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) continue; // 拒绝复制符号链接，防止越界读取宿主机文件
    if (entry.isDirectory()) {
      await copyDirSafe(src, dest);
    } else if (entry.isFile()) {
      await fs.copyFile(src, dest);
    }
  }
}

export async function installPluginFromFolder(sourceDir: string): Promise<InstalledPluginInfo> {
  const parsed = await readValidatedPluginDir(sourceDir);
  if (!parsed.ok) {
    throw new Error(parsed.errors.join('；'));
  }

  const pluginId = parsed.manifest.id;
  const root = getPluginsRootDir();
  await fs.mkdir(root, { recursive: true });

  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const realSource = await fs.realpath(sourceDir).catch(() => path.resolve(sourceDir));
  const finalDir = path.join(realRoot, pluginId);
  const nonce = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(realRoot, `.staging-${pluginId}-${nonce}`);
  const backupDir = path.join(realRoot, `.backup-${pluginId}-${nonce}`);

  // 防止源目录是目标目录/插件根目录的祖先，导致 copyDirSafe 无限递归复制自身
  if (
    realSource === realRoot ||
    realSource === stagingDir ||
    isInsideDir(realSource, realRoot) ||
    isInsideDir(realSource, stagingDir)
  ) {
    throw new Error('源文件夹不能包含插件安装目录');
  }

  let movedToBackup = false;
  try {
    await copyDirSafe(realSource, stagingDir);
    const verifiedStaging = await readValidatedPluginDir(stagingDir);
    if (!verifiedStaging.ok) {
      throw new Error(verifiedStaging.errors.join('；'));
    }
    if (await pathExists(finalDir)) {
      await fs.rename(finalDir, backupDir);
      movedToBackup = true;
    }
    await fs.rename(stagingDir, finalDir);
  } catch (err) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (movedToBackup) {
      await fs.rm(finalDir, { recursive: true, force: true }).catch(() => {});
      await fs.rename(backupDir, finalDir).catch(() => {});
    }
    throw err;
  }

  if (movedToBackup) {
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }

  const verified = await readValidatedPluginDir(finalDir);
  if (!verified.ok) {
    throw new Error(verified.errors.join('；'));
  }

  return {
    id: verified.manifest.id,
    dir: finalDir,
    entryPath: verified.entryPath,
    manifest: verified.manifest,
  };
}

export async function stagePluginFromZip(zipFilePath: string): Promise<StagedZipPlugin> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dreamisle-plugin-zip-'));
  const cleanup = async (): Promise<void> => {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await extractZipArchive(zipFilePath, tempRoot);

    // 兼容两种常见压缩结构：根目录直接有 manifest.json，或仅包裹了一层子目录
    let candidateDir = tempRoot;
    if (!(await pathExists(path.join(tempRoot, 'manifest.json')))) {
      const entries = (await fs.readdir(tempRoot, { withFileTypes: true })).filter(
        (e) => !e.name.startsWith('.') && e.name !== '__MACOSX'
      );
      if (entries.length === 1 && entries[0].isDirectory()) {
        candidateDir = path.join(tempRoot, entries[0].name);
      }
    }

    const parsed = await readValidatedPluginDir(candidateDir);
    if (!parsed.ok) {
      throw new Error(parsed.errors.join('；'));
    }

    return {
      id: parsed.manifest.id,
      manifest: parsed.manifest,
      candidateDir,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function installPluginFromZip(zipFilePath: string): Promise<InstalledPluginInfo> {
  const staged = await stagePluginFromZip(zipFilePath);
  try {
    return await installPluginFromFolder(staged.candidateDir);
  } finally {
    await staged.cleanup();
  }
}

export async function uninstallPluginFiles(
  pluginId: string,
  { clearData = true, actualDir = null }: { clearData?: boolean; actualDir?: string | null } = {}
): Promise<void> {
  const root = getPluginsRootDir();
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const dirsToRemove = new Set<string>();

  if (typeof actualDir === 'string' && actualDir.trim()) {
    const resolvedActual = path.resolve(actualDir);
    const realActual = await fs.realpath(resolvedActual).catch(() => resolvedActual);
    if (isInsideDir(realRoot, realActual) && path.dirname(realActual) === realRoot) {
      dirsToRemove.add(realActual);
    }
  }

  if (isValidPluginId(pluginId)) {
    const canonicalDir = path.join(realRoot, pluginId);
    if (isInsideDir(realRoot, canonicalDir)) {
      dirsToRemove.add(canonicalDir);
    }
    // 兼容用户手动解压到非 pluginId 命名目录的场景
    if (dirsToRemove.size === 1 && !(await pathExists(canonicalDir))) {
      const entries = await fs.readdir(realRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dir = path.join(realRoot, entry.name);
        const parsed = await readValidatedPluginDir(dir);
        if (parsed.ok && parsed.manifest.id === pluginId) {
          dirsToRemove.add(dir);
        }
      }
    }
  }

  for (const dir of dirsToRemove) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  if (clearData && isValidPluginId(pluginId)) {
    await deletePluginData(pluginId);
  }
}
