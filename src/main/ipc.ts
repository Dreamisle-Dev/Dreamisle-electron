import { app, dialog, nativeTheme } from 'electron';
import fs from 'fs/promises';
import {
  store,
  getMusicFolders,
  getLanguage,
  getLyricsStyle,
  setLyricsStyleSetting,
  getLyricsTranslation,
  setLyricsTranslation,
  getDesktopLyricsClickThrough,
  setDesktopLyricsClickThrough,
  getDesktopLyricsLines,
  setDesktopLyricsLines,
  getThemeMode,
  setThemeMode,
  getPerformanceMode,
  setPerformanceMode,
  getVinylHole,
  setVinylHole,
  getEqualizer,
  setEqualizer,
  getTaskbarLyricsStyle,
  setTaskbarLyricsStyle,
  getTaskbarLyricsSetting,
  getMenubarLyricsSetting,
  getPlayQueue,
  setPlayQueue,
  getPluginEnabledIds,
  applyLanguage,
} from './store.js';
import {
  handleMainIpc,
  onMainIpc,
  isAllowedAudioPathSync,
  isAllowedSongIdSync,
  isSafeLocalPath,
  isWithinBaseDir,
} from './security.js';
import {
  emitLifecycleCover,
  emitLifecycleLyricLine,
  pushLocaleToPlugins,
} from './plugins/plugin-manager.js';
import {
  parseAudioFile,
  collectDiskPaths,
  readCover,
  readCoverThumbnail,
  readLyrics,
  diffPlaylistPaths,
  applySyncToPlaylist,
  hasLegacyMetadata,
  type LibrarySong,
  type SongMetaInput,
} from './music-library.js';
import {
  getMainWindow,
  toggleMiniMode,
  minimizeWindow,
  maximizeWindow,
  closeWindow,
  isFullscreen,
  setFullscreen,
  toggleFullscreen,
} from './window.js';
import { rebuildTrayMenu } from './tray.js';
import {
  updateTrayPlayback,
  updateTrayTrackCover,
  updateTrayTrackDocument,
} from './tray-menu-window.js';
import {
  setLyricsContent,
  setDesktopLyricsPlayback,
  setLyricsStyle,
  setLyricsLang,
  setLyricsClickThrough,
  setLyricsLines,
  refreshLyricsStyle,
  isLyricsWindowVisible,
  toggleDesktopLyrics,
} from '../lyrics/lyrics-window.js';
import {
  updateTaskbarLyricsDocument,
  updateTaskbarLyricsPlayback,
  updateTaskbarLyricsStyle,
  updateTaskbarLyricsTranslation,
  refreshTaskbarLyricsConfig,
  syncTaskbarLyricsCover,
  isTaskbarLyricsRunning,
  setTaskbarLyricsEnabled,
} from '../taskbar/taskbar-lyrics.js';
import {
  updateMenubarLyricsText,
  updateMenubarLyricsDocument,
  setMenubarLyricsEnabled,
} from '../menubar/menubar-lyrics.js';
import {
  emptyStats,
  recordPlay,
  pruneStats,
  type PlayStatsData,
} from '../shared/stats.js';
import { loadPlaylists, refreshPlaylistsMetadata } from './playlists.js';
import type {
  AppSettings,
  LyricWordItem,
  MusicFolderStatus,
  PlaybackState,
  PlayModeIndex,
  RawCoverResult,
} from '../shared/types.js';

interface StartupPrefetch {
  songPath: string;
  coverPromise: Promise<RawCoverResult>;
  lyricsPromise: Promise<unknown>;
}

type RaceResult<T> = { done: true; value: T } | { done: false; value: symbol };

interface SyncFolderResult {
  added: number;
  removed: number;
  playlist: LibrarySong[];
  incompleteRoots: number;
}

// 手动导入时递增，使进行中的自动同步结果作废
let syncGeneration = 0;
let syncFolderInFlight: Promise<SyncFolderResult | null> | null = null;

function isValidStatsObject(stats: unknown): stats is PlayStatsData {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return false;
  const obj = stats as Record<string, unknown>;
  return Boolean(obj.plays && typeof obj.plays === 'object' && !Array.isArray(obj.plays));
}

function getCachedPlaylist(): LibrarySong[] {
  const cached = store.get('cachedPlaylist');
  return Array.isArray(cached) ? (cached as LibrarySong[]) : [];
}

// 启动预热句柄：在渲染进程解析 HTML/CSS/ESM 期间异步预读上次曲目的封面与歌词，
// 让 app:bootstrap 可以直接带回结果；若冷缓存耗时较长则不阻塞首屏，后续常规 IPC 无缝复用在途任务。
let startupPrefetch: StartupPrefetch | null = null;

export function startStartupPrefetch(): void {
  const rawPlaybackState = store.get('playbackState');
  const songPath =
    rawPlaybackState && typeof rawPlaybackState === 'object'
      ? (rawPlaybackState as Record<string, unknown>).currentSongPath
      : undefined;
  const folders = getMusicFolders();
  if (typeof songPath !== 'string' || !songPath || folders.length === 0) return;
  if (!isAllowedAudioPathSync(songPath, folders)) return;

  const coverPromise = readCover(songPath, folders).catch(() => null);
  const lyricsPromise = readLyrics(songPath, folders).catch(() => null);
  startupPrefetch = { songPath, coverPromise, lyricsPromise };
}

function raceWithinMs<T>(promise: Promise<T>, ms: number): Promise<RaceResult<T>> {
  const sentinel = Symbol('timeout');
  return Promise.race([
    promise.then((value): RaceResult<T> => ({ done: true, value })),
    new Promise<RaceResult<T>>((resolve) =>
      setTimeout(() => resolve({ done: false, value: sentinel }), ms)
    ),
  ]);
}

async function buildSettingsSnapshot({
  checkFolders = true,
}: { checkFolders?: boolean } = {}): Promise<AppSettings> {
  const rawFolders = getMusicFolders();
  const folders: MusicFolderStatus[] = checkFolders
    ? await Promise.all(
        rawFolders.map(async (p) => {
          let available = false;
          try {
            await fs.access(p);
            available = true;
          } catch {}
          return { path: p, available };
        })
      )
    : rawFolders.map((p) => ({ path: p, available: true }));

  return {
    language: getLanguage(),
    lyricsStyle: getLyricsStyle(),
    lyricsTranslation: getLyricsTranslation(),
    desktopLyricsClickThrough: getDesktopLyricsClickThrough(),
    desktopLyricsLines: getDesktopLyricsLines(),
    desktopLyricsVisible: isLyricsWindowVisible(),
    taskbarLyricsEnabled: getTaskbarLyricsSetting(),
    taskbarLyricsRunning: isTaskbarLyricsRunning(),
    menubarLyricsEnabled: getMenubarLyricsSetting(),
    themeMode: getThemeMode(),
    performanceMode: getPerformanceMode(),
    vinylHole: getVinylHole(),
    equalizer: getEqualizer(),
    taskbarLyricsStyle: getTaskbarLyricsStyle(),
    musicFolders: folders,
  };
}

// 扫描文件夹并解析元数据；根目录不可访问或部分子目录读取失败时，
// 保留旧缓存中属于这些根的条目，避免一次不完整扫描被后续 prune 当成“已删除”。
async function buildPlaylistFromDisk(
  folders: readonly string[],
  previousPlaylist: unknown = []
): Promise<{ playlist: LibrarySong[]; incompleteRoots: string[] }> {
  const { paths, incompleteRoots } = await collectDiskPaths(folders);
  const seen = new Set(paths.map((p) => (process.platform === 'win32' ? p.toLowerCase() : p)));
  const playlist: LibrarySong[] = [];
  for (const p of paths) playlist.push(await parseAudioFile(p));
  if (incompleteRoots.length === 0) return { playlist, incompleteRoots };

  const previous = Array.isArray(previousPlaylist) ? (previousPlaylist as LibrarySong[]) : [];
  const retained = previous.filter(
    (song) =>
      song &&
      typeof song.path === 'string' &&
      !seen.has(process.platform === 'win32' ? song.path.toLowerCase() : song.path) &&
      incompleteRoots.some((root) => isWithinBaseDir(root, song.path))
  );
  return { playlist: playlist.concat(retained), incompleteRoots };
}

async function loadSavedMusicList(): Promise<LibrarySong[]> {
  // 优先从本地 Store 获取已缓存的列表;旧版缓存(缺音质规格字段)需重扫迁移一次
  const rawCached = store.get('cachedPlaylist');
  const cached = (Array.isArray(rawCached) ? (rawCached as LibrarySong[]) : []).filter(
    (song) => song && typeof song.path === 'string'
  );
  if (cached.length > 0 && !hasLegacyMetadata(cached)) {
    if (Array.isArray(rawCached) && cached.length !== rawCached.length) {
      store.set('cachedPlaylist', cached);
    }
    refreshPlaylistsMetadata(); // 歌单快照可能仍是旧数据(曲库已迁移),启动时尝试回填
    return cached;
  }

  const folders = getMusicFolders();
  if (folders.length === 0) return cached;
  try {
    const { playlist } = await buildPlaylistFromDisk(folders, cached);
    store.set('cachedPlaylist', playlist);
    refreshPlaylistsMetadata(); // 曲库迁移后同步回填歌单快照
    return playlist;
  } catch {
    return cached;
  }
}

// 统计中清理已不在音乐库中的歌曲记录
function pruneStatsForLibrary(validPaths: readonly string[]): void {
  const raw = store.get('stats');
  if (!isValidStatsObject(raw)) return;
  store.set('stats', pruneStats(raw, new Set(validPaths)));
}

function normalizePlaybackState(raw: unknown): PlaybackState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const currentIndex =
    typeof src.currentIndex === 'number' &&
    Number.isInteger(src.currentIndex) &&
    src.currentIndex >= -1
      ? src.currentIndex
      : -1;
  const currentSongPath =
    typeof src.currentSongPath === 'string' &&
    isAllowedSongIdSync(src.currentSongPath, getMusicFolders())
      ? src.currentSongPath
      : null;
  const currentTime =
    typeof src.currentTime === 'number' &&
    Number.isFinite(src.currentTime) &&
    src.currentTime >= 0
      ? src.currentTime
      : 0;
  const volume =
    typeof src.volume === 'number' && Number.isFinite(src.volume)
      ? Math.min(1, Math.max(0, src.volume))
      : 1;
  const playMode: PlayModeIndex = src.playMode === 1 || src.playMode === 2 ? src.playMode : 0;
  return {
    currentIndex,
    currentSongPath,
    currentTime,
    volume,
    playMode,
    isPlaying: src.isPlaying === true,
  };
}

// 注册全部渲染进程 ↔ 主进程 IPC 通道；频道名与 preload API 一一对应
export function registerIpcHandlers(): void {
  handleMainIpc('folders:add', async () => {
    const win = getMainWindow();
    const { canceled, filePaths } =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (canceled || !filePaths?.[0]) {
      return { playlist: getCachedPlaylist(), duplicate: false };
    }

    const folderPath = filePaths[0];
    if (!isSafeLocalPath(folderPath)) {
      return { playlist: getCachedPlaylist(), duplicate: false };
    }
    const folders = getMusicFolders();
    const isDuplicate =
      process.platform === 'win32'
        ? folders.some((p) => p.toLowerCase() === folderPath.toLowerCase())
        : folders.includes(folderPath);
    if (isDuplicate) {
      return { playlist: getCachedPlaylist(), duplicate: true };
    }

    const gen = ++syncGeneration; // 作废进行中的自动同步与过期扫描
    const previous = store.get('cachedPlaylist');
    const next = [...folders, folderPath];
    store.set('musicFolders', next);
    const { playlist } = await buildPlaylistFromDisk(next, previous);
    if (gen !== syncGeneration) {
      return { playlist: getCachedPlaylist(), duplicate: false };
    }
    store.set('cachedPlaylist', playlist);
    return { playlist, duplicate: false };
  });

  handleMainIpc('folders:remove', async (_event, folderPath: unknown) => {
    if (typeof folderPath !== 'string') return { playlist: getCachedPlaylist() };
    const gen = ++syncGeneration;
    const previous = store.get('cachedPlaylist');
    const next =
      process.platform === 'win32'
        ? getMusicFolders().filter((p) => p.toLowerCase() !== folderPath.toLowerCase())
        : getMusicFolders().filter((p) => p !== folderPath);
    store.set('musicFolders', next);
    // 剩余根目录暂时不可访问时，buildPlaylistFromDisk 会保留旧缓存中属于这些根的条目，
    // 避免删除文件夹的同步顺带把这块曲库的统计清空；等根目录恢复后的下一次完整扫描再决定增删。
    const { playlist, incompleteRoots } = await buildPlaylistFromDisk(next, previous);
    if (gen !== syncGeneration) {
      return { playlist: getCachedPlaylist() };
    }
    store.set('cachedPlaylist', playlist);
    pruneStatsForLibrary(playlist.map((s) => s.path));
    return { playlist, incompleteRoots: incompleteRoots.length };
  });

  // 启动一次性聚合拉取：把原先渲染进程 5 轮串行 IPC（settings/music/playlists/queue/playbackState）
  // 合并成单次往返，并跳过非首屏所需的文件夹 fs.access 探测；同时顺带返回已预热好的封面与歌词。
  handleMainIpc('app:bootstrap', async () => {
    const [settings, savedSongs] = await Promise.all([
      buildSettingsSnapshot({ checkFolders: false }),
      loadSavedMusicList(),
    ]);
    const playlists = loadPlaylists();
    const playQueue = getPlayQueue();
    const playbackState = normalizePlaybackState(store.get('playbackState'));

    let initialCover: { songPath: string; value: RawCoverResult } | null = null;
    let initialLyrics: { songPath: string; value: unknown } | null = null;
    const hasEnabledPlugins = getPluginEnabledIds().length > 0;
    const prefetch = startupPrefetch;
    if (prefetch && playbackState?.currentSongPath === prefetch.songPath) {
      const [coverRes, lyricsRes] = await Promise.all([
        raceWithinMs(prefetch.coverPromise, 20),
        raceWithinMs(prefetch.lyricsPromise, 20),
      ]);
      // 有已启用插件时，主进程启动预热早于 initPlugins()，此时拿到的 null 不能当作“确认无封面/无歌词”缓存，
      // 否则插件就绪前渲染进程会跳过在线封面/歌词兜底。仅下发非空命中值。
      if (coverRes.done && (!hasEnabledPlugins || coverRes.value)) {
        initialCover = { songPath: prefetch.songPath, value: coverRes.value };
        if (typeof coverRes.value === 'string' && coverRes.value.length > 0) {
          updateTrayTrackCover(prefetch.songPath, coverRes.value);
        }
      }
      if (lyricsRes.done) {
        if (!hasEnabledPlugins || lyricsRes.value) {
          initialLyrics = { songPath: prefetch.songPath, value: lyricsRes.value };
        }
        // 启动预热已结束，释放一次性句柄
        startupPrefetch = null;
      }
    } else {
      startupPrefetch = null;
    }

    return {
      settings,
      savedSongs,
      playlists,
      playQueue,
      playbackState,
      hasEnabledPlugins,
      initialCover,
      initialLyrics,
    };
  });

  handleMainIpc('app:loadSavedMusic', async () => {
    return loadSavedMusicList();
  });

  handleMainIpc('app:syncFolder', async () => {
    if (syncFolderInFlight) return syncFolderInFlight;
    const run = (async (): Promise<SyncFolderResult | null> => {
      const gen = syncGeneration;
      const folders = getMusicFolders();
      if (folders.length === 0) return null;

      const { paths: diskPaths, incompleteRoots } = await collectDiskPaths(folders);
      const uniquePaths = [...new Set(diskPaths)];

      const rawCached = store.get('cachedPlaylist');
      const cached = (Array.isArray(rawCached) ? (rawCached as LibrarySong[]) : []).filter(
        (song) => song && typeof song.path === 'string'
      );
      const diff = diffPlaylistPaths(
        cached.map((s) => s.path),
        uniquePaths
      );
      const added = diff.added;
      // 根目录不可访问或扫描中部分子目录读取失败时，不能把该根下的缓存条目当成“已删除”：
      // 外接盘未挂载/网络盘断开只应跳过本次同步，否则会连带清空统计与歌单。
      const removed = diff.removed.filter(
        (songPath) => !incompleteRoots.some((root) => isWithinBaseDir(root, songPath))
      );
      if (added.length === 0 && removed.length === 0)
        return { added: 0, removed: 0, playlist: cached, incompleteRoots: incompleteRoots.length };
      if (gen !== syncGeneration) return null; // 扫描期间用户修改了文件夹列表

      const newEntries: LibrarySong[] = [];
      for (const p of added) newEntries.push(await parseAudioFile(p));
      if (gen !== syncGeneration) return null;

      const playlist = applySyncToPlaylist(cached, newEntries, removed);
      store.set('cachedPlaylist', playlist);
      if (removed.length > 0) pruneStatsForLibrary(playlist.map((s) => s.path));
      return {
        added: added.length,
        removed: removed.length,
        playlist,
        incompleteRoots: incompleteRoots.length,
      };
    })().finally(() => {
      if (syncFolderInFlight === run) syncFolderInFlight = null;
    });
    syncFolderInFlight = run;
    return run;
  });

  handleMainIpc('app:getCover', async (_event, filePath: unknown, songMeta: unknown) => {
    const meta: SongMetaInput | null =
      songMeta && typeof songMeta === 'object' ? (songMeta as SongMetaInput) : null;
    const cover = await readCover(filePath, getMusicFolders(), meta);
    const songPath = typeof filePath === 'string' ? filePath : null;
    if (typeof cover === 'string' && cover.length > 0) {
      syncTaskbarLyricsCover(songPath, cover);
      updateTrayTrackCover(songPath, cover);
      emitLifecycleCover(songPath, cover);
    } else if (cover && typeof cover === 'object' && cover.buffer) {
      emitLifecycleCover(songPath, cover);
    }
    return cover;
  });

  handleMainIpc(
    'app:getCoverThumb',
    async (_event, filePath: unknown, maxSize: unknown, songMeta: unknown) => {
      const meta: SongMetaInput | null =
        songMeta && typeof songMeta === 'object' ? (songMeta as SongMetaInput) : null;
      return readCoverThumbnail(filePath, getMusicFolders(), maxSize, meta);
    }
  );

  handleMainIpc('app:savePlaybackState', async (_event, state: unknown) => {
    const normalized = normalizePlaybackState(state);
    if (!normalized) return false;
    store.set('playbackState', normalized);
    return true;
  });

  handleMainIpc('app:loadPlaybackState', async () => {
    return normalizePlaybackState(store.get('playbackState'));
  });

  // 播放队列快照：渲染进程整体推送当前队列，主进程只做校验与落盘
  handleMainIpc('queue:get', () => getPlayQueue());
  onMainIpc('queue:set', (_event, queue: unknown) => {
    setPlayQueue(queue);
  });

  handleMainIpc('app:getLyrics', async (_event, audioPath: unknown, songMeta: unknown = null) => {
    if (startupPrefetch) {
      if (startupPrefetch.songPath === audioPath) {
        const pending = startupPrefetch.lyricsPromise;
        startupPrefetch = null;
        const prefetched = await pending;
        if (prefetched || !(songMeta && getPluginEnabledIds().length > 0)) {
          return prefetched;
        }
      } else {
        startupPrefetch = null;
      }
    }
    let meta: SongMetaInput | null =
      songMeta && typeof songMeta === 'object' ? (songMeta as SongMetaInput) : null;
    if (!meta && typeof audioPath === 'string') {
      const cached = store.get('cachedPlaylist');
      if (Array.isArray(cached)) {
        const found = (cached as LibrarySong[]).find((s) => s && s.path === audioPath);
        meta = found ? (found as unknown as SongMetaInput) : null;
      }
    }
    return readLyrics(audioPath, getMusicFolders(), meta);
  });

  handleMainIpc('settings:get', async () => {
    return buildSettingsSnapshot({ checkFolders: true });
  });

  handleMainIpc('settings:setTaskbarLyricsStyle', (_event, style: unknown) => {
    const next = setTaskbarLyricsStyle(style);
    updateTaskbarLyricsStyle();
    return next;
  });

  handleMainIpc('settings:setDesktopLyricsClickThrough', (_event, enabled: unknown) => {
    const next = setDesktopLyricsClickThrough(!!enabled);
    setLyricsClickThrough(next);
    return next;
  });

  // 桌面歌词单/双行（双行 = 当前行 + 下一行）
  handleMainIpc('settings:setDesktopLyricsLines', (_event, lines: unknown) => {
    const next = setDesktopLyricsLines(lines === 2 ? 2 : 1);
    setLyricsLines(next);
    return next;
  });

  // 桌面歌词是运行态，不落盘：设置页开关直接开/关当前悬浮窗
  handleMainIpc('settings:setDesktopLyricsEnabled', (_event, enabled: unknown) => {
    if (!!enabled !== isLyricsWindowVisible()) toggleDesktopLyrics();
    rebuildTrayMenu();
    return isLyricsWindowVisible();
  });

  // 任务栏歌词是持久化偏好；启动失败不改写偏好，界面通过 running 区分
  handleMainIpc('settings:setTaskbarLyricsEnabled', (_event, enabled: unknown) => {
    if (process.platform !== 'win32') return { enabled: false, running: false };
    setTaskbarLyricsEnabled(!!enabled);
    rebuildTrayMenu();
    return {
      enabled: getTaskbarLyricsSetting(),
      running: isTaskbarLyricsRunning(),
    };
  });

  // macOS 菜单栏歌词：设置页开关与托盘/快捷键共用同一份偏好
  handleMainIpc('settings:setMenubarLyricsEnabled', (_event, enabled: unknown) => {
    if (process.platform !== 'darwin') return false;
    const next = setMenubarLyricsEnabled(!!enabled);
    rebuildTrayMenu();
    return next;
  });

  handleMainIpc('settings:setEqualizer', (_event, eq: unknown) => setEqualizer(eq));

  // 主题模式同时下发给 Chromium：themeSource 一变，渲染进程里的
  // prefers-color-scheme 就跟着变，light-dark() 与噪点透明度的媒体查询才会对。
  handleMainIpc('settings:setThemeMode', (_event, mode: unknown) => {
    const next = setThemeMode(mode);
    nativeTheme.themeSource = next;
    rebuildTrayMenu();
    return next;
  });

  // 性能模式：主窗口由渲染进程自己切 body 类；桌面歌词是独立渲染进程，
  // 这里主动重发一次样式，让它同步关掉胶囊的毛玻璃。
  handleMainIpc('settings:setPerformanceMode', (_event, enabled: unknown) => {
    const next = setPerformanceMode(enabled);
    refreshLyricsStyle();
    return next;
  });

  handleMainIpc('settings:setVinylHole', (_event, enabled: unknown) => {
    return setVinylHole(enabled);
  });

  handleMainIpc('settings:setLanguage', (_event, lang: unknown) => {
    if (lang !== 'zh-CN' && lang !== 'en') return false;
    applyLanguage(lang);
    rebuildTrayMenu();
    setLyricsLang(lang);
    refreshTaskbarLyricsConfig();
    pushLocaleToPlugins(lang);
    return true;
  });

  handleMainIpc('settings:setLyricsTranslation', (_event, visible: unknown) => {
    setLyricsTranslation(visible);
    updateTaskbarLyricsTranslation(!!visible);
    return true;
  });

  handleMainIpc('settings:setLyricsStyle', (_event, style: unknown) => {
    const next = setLyricsStyleSetting(style);
    setLyricsStyle(next);
    return next;
  });

  handleMainIpc('app:updateDesktopLyrics', (_event, payload: unknown) => {
    const obj =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const text =
      typeof payload === 'string' ? payload : typeof obj?.text === 'string' ? obj.text : '';
    const secondText =
      typeof payload === 'string'
        ? ''
        : typeof obj?.secondText === 'string'
          ? obj.secondText
          : '';
    const prevText =
      typeof payload === 'string' ? '' : typeof obj?.prevText === 'string' ? obj.prevText : '';
    const translation =
      typeof payload === 'string'
        ? ''
        : typeof obj?.translation === 'string'
          ? obj.translation
          : '';
    const nextText =
      typeof payload === 'string' ? '' : typeof obj?.nextText === 'string' ? obj.nextText : '';
    const next2Text =
      typeof payload === 'string' ? '' : typeof obj?.next2Text === 'string' ? obj.next2Text : '';
    const words: LyricWordItem[] | null =
      typeof payload === 'string'
        ? null
        : Array.isArray(obj?.words)
          ? (obj.words as LyricWordItem[])
          : null;
    const songPath =
      typeof payload === 'string'
        ? null
        : typeof obj?.songPath === 'string'
          ? obj.songPath
          : null;
    setLyricsContent(text, secondText, words, songPath);
    // 菜单栏歌词复用桌面歌词的当前行文本，两者永远保持一致
    updateMenubarLyricsText(text);
    emitLifecycleLyricLine({
      text,
      secondText,
      prevText,
      translation,
      nextText,
      next2Text,
      words,
      songPath,
    });
    return true;
  });

  // 任务栏歌词：主窗口渲染进程只推数据，主进程原样转发给任务栏窗。
  // 用 send/on 而不是 invoke：timeupdate 4Hz 的频率不值得为每次推送建 Promise。
  onMainIpc('app:setTaskbarLyricsDocument', (_event, doc: unknown) => {
    updateTaskbarLyricsDocument(doc);
    // 同一份文档也用于菜单栏与 Windows 托盘浮层的曲目信息展示
    updateMenubarLyricsDocument(doc);
    updateTrayTrackDocument(doc);
  });

  onMainIpc('app:updateTaskbarLyricsPlayback', (_event, playback: unknown) => {
    updateTaskbarLyricsPlayback(playback);
    setDesktopLyricsPlayback(playback);
    updateTrayPlayback(playback);
  });

  // 处理小窗模式切换
  handleMainIpc('app:toggleMiniMode', () => {
    return toggleMiniMode();
  });

  // 窗口控制 IPC
  handleMainIpc('window:minimize', () => {
    minimizeWindow();
  });
  handleMainIpc('window:maximize', () => {
    maximizeWindow();
  });
  handleMainIpc('window:toggleFullscreen', () => {
    return toggleFullscreen();
  });
  handleMainIpc('window:setFullscreen', (_event, enabled: unknown) => {
    return setFullscreen(enabled);
  });
  handleMainIpc('window:isFullscreen', () => {
    return isFullscreen();
  });
  handleMainIpc('window:close', () => {
    closeWindow();
  });

  // 获取应用版本号
  handleMainIpc('app:getVersion', () => app.getVersion());

  handleMainIpc('stats:get', () => {
    const stats = store.get('stats');
    return isValidStatsObject(stats) ? stats : emptyStats();
  });

  handleMainIpc(
    'stats:recordPlay',
    (_event, songPath: unknown, kind: unknown, songMeta: unknown = null) => {
      if (
        typeof songPath !== 'string' ||
        (kind !== 'full' && kind !== 'loop') ||
        !isAllowedSongIdSync(songPath, getMusicFolders())
      ) {
        return null;
      }
      const raw = store.get('stats');
      const next = recordPlay(
        isValidStatsObject(raw) ? raw : emptyStats(),
        songPath,
        kind,
        Date.now(),
        songMeta
      );
      store.set('stats', next);
      return Object.hasOwn(next.plays, songPath) ? next.plays[songPath] : null;
    }
  );
}
