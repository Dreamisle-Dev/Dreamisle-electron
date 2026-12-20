import { t } from '../../shared/i18n.js';
import { state, ITEM_HEIGHT, type RendererActiveQueue } from './state.js';
import { escapeHtml } from './helpers.js';
import {
  audio,
  playlistDrawer,
  playlistsDrawer,
  playlistEl,
  playlistCountEl,
  searchInput,
  letterIndexEl,
  btnPlaylist,
  btnSortTitle,
  btnSortArtist,
  btnSortRandom,
  lyricsScroll,
  btnLocateCurrent,
  btnClearQueue,
  sortContainer,
} from './dom.js';
import { compareByInitial, buildLetterIndex } from '../../shared/initial-letter.js';
import { folderSubtreeSongsOf } from '../../shared/folder.js';
import { albumSongsOf } from '../../shared/albums.js';
import { buildShuffledSongs } from '../../shared/shuffle.js';
import {
  playSong,
  initSongInfo,
  resetToEmptyLibrary,
  resetShuffle,
  syncShuffleCurrent,
  syncAudioPrefetchQueue,
  isShuffleNext,
  pinShuffleNext,
  syncShuffleOnReorder,
  syncShuffleOnMoveToNext,
  syncShuffleOnInsert,
  syncShuffleOnRemove,
} from './playback.js';
import { saveQueueSnapshot, type ResolvedQueueSnapshot } from './play-queue.js';
import { resetLyrics } from './lyrics.js';
import { resolveRestoredIndex } from './playback-restore.js';
import type { Playlist, PluginSummary, Song, SortMode } from '../../shared/types.js';

export interface LocateCurrentSongOptions {
  smooth?: boolean;
  flash?: boolean;
}

export interface ApplySortOptions {
  persist?: boolean;
}

export interface SetQueueOptions {
  persist?: boolean;
  syncMissingCurrent?: boolean;
  preserveOrder?: boolean;
}

export type MoveSongToNextResult = 'invalid' | 'current' | 'added' | 'alreadyNext' | 'moved';
export type AddSongToQueueResult = 'invalid' | 'added';
export type RemoveSongFromQueueResult = 'invalid' | 'notFound' | 'current' | 'removed';

type SortButtonMode = 'title' | 'artist' | 'random';
type IndexableSortField = 'title' | 'artist';

interface PluginWithManifest extends PluginSummary {
  manifest?: {
    name?: string;
    capabilities?: string[];
  };
}

export function initVirtualList(filterText = ''): void {
  const lowerFilter = filterText.toLowerCase();
  state.filteredSongs = filterText
    ? state.songs
        .map((s, i) => ({ ...s, originalIndex: i }))
        .filter(
          (s) =>
            String(s.title || '')
              .toLowerCase()
              .includes(lowerFilter) ||
            String(s.artist || '')
              .toLowerCase()
              .includes(lowerFilter)
        )
    : state.songs.map((s, i) => ({ ...s, originalIndex: i }));

  playlistCountEl.innerText = t('playlist.count', { n: state.filteredSongs.length });

  state.vsStartIndex = -1;
  updateVirtualList();
  refreshLetterIndex();
  syncQueueControls();
}

// 索引取哪一列，取决于当前排序模式；默认/随机没有可索引的顺序
const INDEX_KEY: Partial<Record<SortMode, (song: Song) => string>> = {
  title: (song) => song.title,
  artist: (song) => song.artist,
};

// 重建字母索引表与索引条 DOM。只在按歌名/歌手排序且列表非空时出现。
function refreshLetterIndex(): void {
  const keyOf = INDEX_KEY[state.sortMode];
  const visible = Boolean(keyOf) && state.filteredSongs.length > 0;

  if (!letterIndexEl) return;

  if (!visible || !keyOf) {
    state.letterIndex = [];
    letterIndexEl.hidden = true;
    letterIndexEl.innerHTML = '';
    return;
  }

  state.letterIndex = buildLetterIndex(state.filteredSongs, keyOf);
  letterIndexEl.hidden = false;
  letterIndexEl.innerHTML = '';

  const fragment = document.createDocumentFragment();
  for (const { letter } of state.letterIndex) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'letter-index-item';
    btn.dataset.letter = letter;
    btn.innerText = letter;
    fragment.appendChild(btn);
  }
  letterIndexEl.appendChild(fragment);

  updateActiveLetter();
}

// 高亮当前滚动位置所属的字母组
function updateActiveLetter(): void {
  if (!letterIndexEl || letterIndexEl.hidden || state.letterIndex.length === 0) return;

  const firstVisibleRow = Math.floor(playlistEl.scrollTop / ITEM_HEIGHT);
  let active = state.letterIndex[0].letter;
  for (const entry of state.letterIndex) {
    if (entry.index > firstVisibleRow) break;
    active = entry.letter;
  }

  for (const btn of letterIndexEl.children) {
    btn.classList.toggle('active', (btn as HTMLElement).dataset.letter === active);
  }
}

// 跳到某字母组的第一行。
// 这里显式刷新虚拟列表与高亮，而不是等 scroll 事件：滚动事件是异步派发的，
// 而点击是同步动作；把结果押在事件上会让「点同一个字母两次」这类情况没有反应。
function jumpToLetter(letter: string): void {
  const entry = state.letterIndex.find((e) => e.letter === letter);
  if (!entry) return;

  playlistEl.scrollTop = entry.index * ITEM_HEIGHT;
  updateVirtualList();
  updateActiveLetter();
}

let renderedCurrentIndex = -1;
let virtualListDirty = false;
let pendingLocateCurrent = false;

function pluginSourceLabel(song: Song | null | undefined): string {
  if (!song || (song.source !== 'plugin' && !song.path?.startsWith('dream-track://'))) return '';
  const pluginId = song.pluginId;
  if (pluginId && Array.isArray(state.plugins)) {
    const found = (state.plugins as PluginWithManifest[]).find((p) => p.id === pluginId);
    const name = found?.manifest?.name;
    if (name) return name;
  }
  return t('online.unknownSource');
}

export function updateVirtualList(): void {
  // 右侧抽屉未展开时跳过 DOM 构建，待抽屉打开时按当前状态一次补齐，消除启动首屏无效回流
  if (playlistDrawer && !playlistDrawer.classList.contains('open')) {
    virtualListDirty = true;
    return;
  }
  virtualListDirty = false;

  const scrollTop = playlistEl.scrollTop;
  const viewportHeight = playlistEl.clientHeight || 800;

  const newStart = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - 5);
  const newEnd = Math.min(
    state.filteredSongs.length,
    Math.ceil((scrollTop + viewportHeight) / ITEM_HEIGHT) + 5
  );

  if (
    newStart === state.vsStartIndex &&
    newEnd === state.vsEndIndex &&
    renderedCurrentIndex === state.currentIndex &&
    playlistEl.children.length > 0
  )
    return;

  state.vsStartIndex = newStart;
  state.vsEndIndex = newEnd;
  renderedCurrentIndex = state.currentIndex;

  let spacer = document.getElementById('playlistSpacer');
  if (!spacer) {
    spacer = document.createElement('div');
    spacer.id = 'playlistSpacer';
  }
  spacer.style.height = `${state.filteredSongs.length * ITEM_HEIGHT}px`;
  spacer.style.width = '100%';

  playlistEl.innerHTML = '';
  playlistEl.appendChild(spacer);

  const fragment = document.createDocumentFragment();
  for (let i = state.vsStartIndex; i < state.vsEndIndex; i++) {
    const songInfo = state.filteredSongs[i];
    const li = document.createElement('li');
    li.className = `playlist-item ${songInfo.originalIndex === state.currentIndex ? 'active' : ''}`;

    li.style.top = '10px';
    li.style.transform = `translateY(${i * ITEM_HEIGHT}px)`;

    li.draggable = true;
    li.dataset.path = songInfo.path;
    // 播放队列允许同一首歌出现多次，拖拽/右键移除必须按队列下标定位
    li.dataset.index = String(songInfo.originalIndex);

    // i 是过滤后列表里的位置，直接当序号用，不需要新数据；在线曲目在歌手旁附轻量来源徽标
    const sourceBadge = pluginSourceLabel(songInfo);
    const badgeHtml = sourceBadge
      ? `<span class="item-source-badge" title="${escapeHtml(sourceBadge)}">${escapeHtml(sourceBadge)}</span>`
      : '';
    li.innerHTML =
      `<span class="item-index">${i + 1}</span>` +
      `<div class="item-meta">` +
      `<div class="item-title">${escapeHtml(songInfo.title)}</div>` +
      `<div class="item-artist">${badgeHtml}<span class="item-artist-text">${escapeHtml(songInfo.artist)}</span></div>` +
      `</div>`;
    li.onclick = (e: MouseEvent) => {
      if (e.detail === 0) return; // 拖放后合成的 click(detail 0),不是真实点击
      playSong(songInfo.originalIndex);
    };
    fragment.appendChild(li);
  }
  playlistEl.appendChild(fragment);
}

let locateFlashTimer: ReturnType<typeof setTimeout> | null = null;
let locatePendingTimer: ReturnType<typeof setTimeout> | null = null;

function flashLocatedRow(targetOriginalIndex: number): boolean {
  if (locateFlashTimer !== null) clearTimeout(locateFlashTimer);
  const row = playlistEl.querySelector<HTMLElement>(
    `.playlist-item[data-index="${targetOriginalIndex}"]`
  );
  if (!row) return false;
  row.classList.remove('locate-flash');
  void row.offsetWidth;
  row.classList.add('locate-flash');
  locateFlashTimer = setTimeout(() => {
    locateFlashTimer = null;
    row.classList.remove('locate-flash');
  }, 820);
  return true;
}

// 定位并居中滚动到当前正在播放的歌曲；若被搜索关键词筛掉，自动清空搜索后定位。
export function locateCurrentSong({
  smooth = true,
  flash = true,
}: LocateCurrentSongOptions = {}): boolean {
  if (
    state.songs.length === 0 ||
    state.currentIndex < 0 ||
    state.currentIndex >= state.songs.length
  ) {
    return false;
  }

  if (playlistDrawer && !playlistDrawer.classList.contains('open')) {
    pendingLocateCurrent = true;
    return true;
  }
  pendingLocateCurrent = false;

  let filteredIdx = state.filteredSongs.findIndex((s) => s.originalIndex === state.currentIndex);
  if (filteredIdx === -1) {
    if (searchInput && searchInput.value) {
      searchInput.value = '';
      initVirtualList('');
      filteredIdx = state.filteredSongs.findIndex((s) => s.originalIndex === state.currentIndex);
    }
    if (filteredIdx === -1) return false;
  }

  const viewportHeight = playlistEl.clientHeight || 600;
  const rowCenter = filteredIdx * ITEM_HEIGHT + 10 + ITEM_HEIGHT / 2;
  const totalHeight = state.filteredSongs.length * ITEM_HEIGHT + 20;
  const maxScroll = Math.max(0, totalHeight - viewportHeight);
  const targetTop = Math.max(0, Math.min(maxScroll, Math.round(rowCenter - viewportHeight / 2)));
  const targetOriginalIndex = state.currentIndex;

  if (locatePendingTimer !== null) {
    clearTimeout(locatePendingTimer);
    locatePendingTimer = null;
  }

  const isPerf = document.body.classList.contains('performance-mode');
  const distance = Math.abs(targetTop - playlistEl.scrollTop);
  // 距离较远、性能模式或静默初始化时直接到位并同步重绘虚拟列表；近距离平滑滚动后高亮提示
  if (!smooth || isPerf || distance > viewportHeight * 2 || distance < 4) {
    playlistEl.scrollTop = targetTop;
    updateVirtualList();
    updateActiveLetter();
    if (flash) flashLocatedRow(targetOriginalIndex);
  } else {
    playlistEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    locatePendingTimer = setTimeout(() => {
      locatePendingTimer = null;
      updateVirtualList();
      updateActiveLetter();
      if (flash && state.currentIndex === targetOriginalIndex) {
        flashLocatedRow(targetOriginalIndex);
      }
    }, 260);
  }

  return true;
}

// 队列相关控件：有正在播放歌曲时显示“定位”，队列非空时显示“清空”，手动排序的队列隐藏排序栏
function syncQueueControls(): void {
  if (btnLocateCurrent) {
    btnLocateCurrent.hidden = !(
      state.songs.length > 0 &&
      state.currentIndex >= 0 &&
      state.currentIndex < state.songs.length
    );
  }
  if (btnClearQueue) btnClearQueue.hidden = state.songs.length === 0;
  if (sortContainer) sortContainer.hidden = state.activeQueue.type === 'custom';
}

/**
 * 更新排序按钮的高亮状态
 */
function updateSortButtons(activeBtn: HTMLElement | null): void {
  [btnSortTitle, btnSortArtist, btnSortRandom].forEach((btn) => {
    if (btn) btn.classList.remove('active');
  });
  if (activeBtn) activeBtn.classList.add('active');
}

function shuffleSongs(list: readonly Song[]): Song[] {
  return buildShuffledSongs(list);
}

/**
 * 执行队列重排并更新播放指针
 */
export function applySort(
  mode: SortMode,
  btnEl: HTMLElement | null,
  { persist = true }: ApplySortOptions = {}
): void {
  state.sortMode = mode;
  updateSortButtons(btnEl);

  if (state.originalSongs.length === 0) {
    state.songs = [];
    state.currentIndex = -1;
    resetShuffle();
    initVirtualList('');
    if (persist) saveQueueSnapshot(state.songs, state.activeQueue, state.sortMode);
    return;
  }

  // 记录当前播放的歌曲，以便重排后重定向指针，不干扰当前播放
  const currentPlayingSong = state.songs[state.currentIndex];

  if (mode === 'title') {
    state.songs = [...state.originalSongs].sort((a, b) => compareByInitial(a.title, b.title));
  } else if (mode === 'artist') {
    state.songs = [...state.originalSongs].sort((a, b) => compareByInitial(a.artist, b.artist));
  } else if (mode === 'random') {
    state.songs = shuffleSongs(state.originalSongs);
  }

  if (currentPlayingSong) {
    state.currentIndex = state.songs.findIndex((s) => s.path === currentPlayingSong.path);
  }
  resetShuffle();
  syncShuffleCurrent(state.currentIndex);

  // 刷新前端过滤和列表渲染，保留搜索框已有字符
  initVirtualList(searchInput.value.trim());
  if (persist) saveQueueSnapshot(state.songs, state.activeQueue, state.sortMode);
}

// 套用当前激活的排序按钮。任何「列表重新出现」的路径（启动、换队列）都必须走这里：
// 直接调 initVirtualList 是按 state.songs 的物理顺序渲染，而按钮高亮仍是「歌名」——
// 列表顺序和按钮说法对不上，字母索引也会跟着错位。
export function applyActiveSort({ persist = false }: ApplySortOptions = {}): void {
  const activeSortBtn = [btnSortTitle, btnSortArtist, btnSortRandom].find(
    (btn) => btn && btn.classList.contains('active')
  );
  const mode = activeSortBtn?.dataset.mode as SortMode | undefined;
  if (activeSortBtn && mode) applySort(mode, activeSortBtn, { persist });
  else applySort('title', btnSortTitle, { persist }); // 兜底：按钮全没高亮时按歌名排
}

export function openPlaylistDrawer(): void {
  playlistDrawer.classList.add('open');
  playlistsDrawer.classList.remove('open'); // 互斥：打开右侧关左侧
  if (pendingLocateCurrent) {
    pendingLocateCurrent = false;
    locateCurrentSong({ smooth: false, flash: false });
  } else if (virtualListDirty) {
    updateVirtualList();
    updateActiveLetter();
  }
}

export function togglePlaylistDrawer(): void {
  if (playlistDrawer.classList.contains('open')) {
    playlistDrawer.classList.remove('open');
  } else {
    openPlaylistDrawer();
  }
}

// 应用一套新队列:重定位当前歌曲、套用激活排序、刷新列表(空队列复位)
function applyQueueSongs(
  songs: readonly Song[],
  { persist = true, syncMissingCurrent = false, preserveOrder = false }: SetQueueOptions = {}
): void {
  const playingPath = state.songs[state.currentIndex] ? state.songs[state.currentIndex].path : null;
  const wasPlaying = !audio.paused;

  state.originalSongs = [...songs];
  state.songs = [...state.originalSongs];
  const resolvedIdx = resolveRestoredIndex(state.songs, {
    currentSongPath: playingPath,
    currentIndex: -1,
  });
  const lostCurrent = Boolean(playingPath) && resolvedIdx === -1;
  // 若原曲目不在新队列中，排序前暂保持 -1，避免 applyActiveSort 误锚定到排序前的第 0 首
  state.currentIndex = resolvedIdx;

  // 空队列(如切到空歌单)：停止播放并复位界面状态
  if (state.songs.length === 0) {
    resetToEmptyLibrary();
    resetLyrics();
    if (lyricsScroll) {
      lyricsScroll.innerHTML = `<p class="lyric-line placeholder">${escapeHtml(t('lyrics.noLyrics'))}</p>`;
    }
    // 空队列时 applyActiveSort 会提前 return，必须显式刷新虚拟列表，清掉残留行
    initVirtualList(searchInput.value.trim());
  }

  if (state.activeQueue.type === 'custom') {
    // 手动排序的队列不套用歌名/歌手/随机排序
    state.sortMode = 'custom';
    if (state.currentIndex === -1 && state.songs.length > 0) state.currentIndex = 0;
    resetShuffle();
    syncShuffleCurrent(state.currentIndex);
    initVirtualList(searchInput.value.trim());
  } else if (
    preserveOrder ||
    state.activeQueue.type === 'album' ||
    state.activeQueue.type === 'online-playlist'
  ) {
    // 专辑、在线歌单或手动重排的歌单保留原曲序，同时保留排序栏，允许用户随时按歌名/歌手/随机重排
    state.sortMode = state.activeQueue.type === 'album' ? 'album' : 'playlist-order';
    updateSortButtons(null);
    if (state.currentIndex === -1 && state.songs.length > 0) state.currentIndex = 0;
    resetShuffle();
    syncShuffleCurrent(state.currentIndex);
    initVirtualList(searchInput.value.trim());
  } else {
    applyActiveSort({ persist: false });
    if (state.currentIndex === -1 && state.songs.length > 0) {
      state.currentIndex = 0;
      syncShuffleCurrent(state.currentIndex);
      state.vsStartIndex = -1;
      updateVirtualList();
    }
  }
  syncQueueControls();
  if (persist) saveQueueSnapshot(state.songs, state.activeQueue, state.sortMode); // 队列切换后同步重启恢复用的快照
  window.dispatchEvent(new Event('dreamisle:queue-changed'));

  // 曲库同步/移除文件夹/清理歌单导致当前播放歌曲消失时，同步切换音频与界面，防止音画/统计错位
  if (syncMissingCurrent && lostCurrent && state.songs.length > 0) {
    if (wasPlaying) playSong(0);
    else initSongInfo(0);
  }
}

const SORT_BUTTONS: Record<SortButtonMode, HTMLButtonElement | null> = {
  title: btnSortTitle,
  artist: btnSortArtist,
  random: btnSortRandom,
};

function isSortButtonMode(mode: SortMode): mode is SortButtonMode {
  return mode === 'title' || mode === 'artist' || mode === 'random';
}

function hasSameSongPaths(savedSongs: readonly Song[], baseSongs: readonly Song[]): boolean {
  if (savedSongs.length !== baseSongs.length || savedSongs.length === 0) return false;
  const baseSet = new Set<string>();
  for (const s of baseSongs) baseSet.add(s.path);
  if (baseSet.size !== baseSongs.length) return false;
  const seen = new Set<string>();
  for (const s of savedSongs) {
    if (!baseSet.has(s.path) || seen.has(s.path)) return false;
    seen.add(s.path);
  }
  return true;
}

function isAlreadySortedBy(songs: readonly Song[], field: IndexableSortField): boolean {
  for (let i = 1; i < songs.length; i++) {
    if (compareByInitial(songs[i - 1][field], songs[i][field]) > 0) return false;
  }
  return true;
}

function restoreTypedQueue(
  baseSongs: readonly Song[],
  activeQueue: RendererActiveQueue,
  savedSongs: Song[],
  mode: SortMode
): void {
  state.activeQueue = activeQueue;
  if (mode === 'random') {
    const byPath = new Map(baseSongs.map((s) => [s.path, s]));
    const seen = new Set<string>();
    const preserved: Song[] = [];
    for (const s of savedSongs) {
      if (!s || seen.has(s.path)) continue;
      const match = byPath.get(s.path);
      if (!match) continue;
      seen.add(s.path);
      preserved.push(match);
    }
    // 补齐快照上限之外或新入库的曲目，防止歌曲被静默丢弃
    for (const s of baseSongs) {
      if (!s || seen.has(s.path)) continue;
      seen.add(s.path);
      preserved.push(s);
    }
    state.originalSongs = [...baseSongs];
    state.songs = preserved.length > 0 ? preserved : [...baseSongs];
    state.currentIndex = state.songs.length > 0 ? 0 : -1;
    state.sortMode = 'random';
    updateSortButtons(btnSortRandom);
    resetShuffle();
    syncShuffleCurrent(state.currentIndex);
    initVirtualList(searchInput.value.trim());
    syncQueueControls();
    window.dispatchEvent(new Event('dreamisle:queue-changed'));
    return;
  }
  const nextMode: SortButtonMode = isSortButtonMode(mode) ? mode : 'title';
  state.sortMode = nextMode;
  updateSortButtons(SORT_BUTTONS[nextMode]);

  // 启动恢复快速路径：快照与目标集合完全一致且已按目标字段排好序时，
  // 直接复用顺序，跳过 O(N log N) 全量重排和冗余的 config.json 写盘。
  if (
    (nextMode === 'title' || nextMode === 'artist') &&
    hasSameSongPaths(savedSongs, baseSongs) &&
    isAlreadySortedBy(savedSongs, nextMode)
  ) {
    state.originalSongs = [...baseSongs];
    state.songs = savedSongs;
    state.currentIndex = state.songs.length > 0 ? 0 : -1;
    resetShuffle();
    syncShuffleCurrent(state.currentIndex);
    initVirtualList(searchInput.value.trim());
    syncQueueControls();
    window.dispatchEvent(new Event('dreamisle:queue-changed'));
    return;
  }

  applyQueueSongs(baseSongs, { persist: false });
}

// 启动恢复播放队列与排序状态：保留歌名/歌手排序与 A-Z# 索引，仅在用户主动编排队列时恢复为 custom
export function restoreSavedQueue({ songs, activeQueue, sortMode }: ResolvedQueueSnapshot): void {
  const mode: SortMode = sortMode || 'title';

  if (activeQueue && activeQueue.type === 'library') {
    restoreTypedQueue(state.librarySongs, { type: 'library' }, songs, mode);
    return;
  }

  if (activeQueue && activeQueue.type === 'folder') {
    const folderSongs = folderSubtreeSongsOf(state.librarySongs, activeQueue.path);
    if (folderSongs.length > 0) {
      restoreTypedQueue(folderSongs, { type: 'folder', path: activeQueue.path }, songs, mode);
      return;
    }
  }

  if (activeQueue && activeQueue.type === 'playlist') {
    const pl = state.playlists.find((p) => p.id === activeQueue.id);
    if (pl && Array.isArray(pl.songs) && pl.songs.length > 0) {
      if (mode === 'playlist-order') {
        setQueue(
          pl.songs,
          { type: 'playlist', id: pl.id },
          { persist: false, preserveOrder: true }
        );
      } else {
        restoreTypedQueue(pl.songs, { type: 'playlist', id: pl.id }, songs, mode);
      }
      return;
    }
  }

  if (activeQueue && activeQueue.type === 'album') {
    const isPluginAlbum =
      typeof activeQueue.key === 'string' && activeQueue.key.startsWith('plugin:');
    const albumSongs = isPluginAlbum ? songs : albumSongsOf(state.librarySongs, activeQueue.key);
    if (albumSongs.length > 0) {
      if (mode === 'album') {
        setQueue(albumSongs, { type: 'album', key: activeQueue.key }, { persist: false });
      } else {
        restoreTypedQueue(albumSongs, { type: 'album', key: activeQueue.key }, songs, mode);
      }
      return;
    }
  }

  if (activeQueue && activeQueue.type === 'online-playlist') {
    if (songs.length > 0) {
      if (mode === 'playlist-order') {
        setQueue(songs, activeQueue, { persist: false });
      } else {
        restoreTypedQueue(songs, activeQueue, songs, mode);
      }
      return;
    }
  }

  if (activeQueue && activeQueue.type === 'custom') {
    setQueue(songs, { type: 'custom' }, { persist: false });
    return;
  }

  restoreTypedQueue(state.librarySongs, { type: 'library' }, songs, mode);
}

// 切换播放队列:曲库、歌单或自定义队列
export function setQueue(
  songs: readonly Song[],
  activeQueue: RendererActiveQueue,
  { persist = true, syncMissingCurrent = false, preserveOrder = false }: SetQueueOptions = {}
): void {
  state.activeQueue = activeQueue;
  applyQueueSongs(songs, { persist, syncMissingCurrent, preserveOrder });
}

function findSortedInsertIndex(songs: readonly Song[], song: Song, field: IndexableSortField): number {
  let lo = 0;
  let hi = songs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareByInitial(songs[mid][field], song[field]) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 向当前正在播放的歌单队列追加新歌：保持洗牌历史、原曲序或排序，不中断播放
export function appendSongToActivePlaylistQueue(
  playlist: Playlist | null | undefined,
  addedSong: Song | null | undefined
): void {
  if (!playlist || !addedSong || typeof addedSong.path !== 'string') return;
  if (state.activeQueue.type !== 'playlist' || state.activeQueue.id !== playlist.id) return;

  if (state.songs.length === 0) {
    setQueue(playlist.songs, state.activeQueue, {
      preserveOrder: state.sortMode === 'playlist-order',
    });
    return;
  }

  if (state.originalSongs.some((s) => s && s.path === addedSong.path)) return;
  state.originalSongs.push(addedSong);

  let insertAt: number;
  if (state.sortMode === 'title' || state.sortMode === 'artist') {
    insertAt = findSortedInsertIndex(state.songs, addedSong, state.sortMode);
    state.songs.splice(insertAt, 0, addedSong);
    if (state.currentIndex >= insertAt) state.currentIndex += 1;
  } else {
    insertAt = state.songs.length;
    state.songs.push(addedSong);
  }

  syncShuffleOnInsert(insertAt, { playNext: false });
  initVirtualList(searchInput.value.trim());
  saveQueueSnapshot(state.songs, state.activeQueue, state.sortMode);
  window.dispatchEvent(new Event('dreamisle:queue-changed'));
}

// 在线歌单分页补齐：仅当当前队列仍是该在线歌单时无缝追加剩余曲目，不中断当前播放
export function appendToOnlinePlaylistQueue(
  pluginId: string,
  playlistId: string,
  extraSongs: readonly Song[]
): number {
  if (!Array.isArray(extraSongs) || extraSongs.length === 0) return 0;
  if (
    state.activeQueue.type !== 'online-playlist' ||
    state.activeQueue.pluginId !== pluginId ||
    state.activeQueue.id !== playlistId
  ) {
    return 0;
  }

  const seen = new Set(state.originalSongs.map((s) => s.path));
  const fresh = extraSongs.filter((s) => s && typeof s.path === 'string' && !seen.has(s.path));
  if (fresh.length === 0) return 0;

  window.dreamApi.plugins?.registerTracks(fresh);
  state.originalSongs.push(...fresh);

  const sortField: IndexableSortField | null =
    state.sortMode === 'title' || state.sortMode === 'artist' ? state.sortMode : null;
  for (const song of fresh) {
    let insertAt: number;
    if (sortField) {
      insertAt = findSortedInsertIndex(state.songs, song, sortField);
      state.songs.splice(insertAt, 0, song);
      if (state.currentIndex >= insertAt) state.currentIndex += 1;
    } else {
      insertAt = state.songs.length;
      state.songs.push(song);
    }
    syncShuffleOnInsert(insertAt, { playNext: false, deferPrefetch: true });
  }
  syncAudioPrefetchQueue();

  initVirtualList(searchInput.value.trim());
  saveQueueSnapshot(state.songs, state.activeQueue, state.sortMode);
  window.dispatchEvent(new Event('dreamisle:queue-changed'));
  return fresh.length;
}

// 单曲即时插播（用于在线搜索单曲与统计历史回播）：
// 若已在当前队列则直接跳转播放；否则插入到当前歌曲之后并立即播放，不冲毁现有队列。
export function playSingleTrackInQueue(song: Song | null | undefined): void {
  if (!song || typeof song.path !== 'string') return;
  if (song.source === 'plugin' || song.path.startsWith('dream-track://')) {
    window.dreamApi.plugins?.registerTracks([song]);
  }

  const existingIdx = state.songs.findIndex((s) => s.path === song.path);
  if (existingIdx >= 0) {
    playSong(existingIdx);
    return;
  }

  if (state.songs.length === 0) {
    setQueue([{ ...song }], { type: 'custom' });
    playSong(0);
    return;
  }

  const insertAt = Math.max(0, state.currentIndex + 1);
  state.songs.splice(insertAt, 0, { ...song });
  syncShuffleOnInsert(insertAt, { playNext: true });
  beginQueueEdit();
  renderQueueAfterEdit();
  playSong(insertAt);
}

// 用主进程返回的新播放列表替换本地列表:曲库上下文,同时更新曲库缓存
export function applyPlaylistFromMain(playlist: readonly Song[]): void {
  state.librarySongs = [...playlist];
  window.dispatchEvent(new Event('dreamisle:library-changed'));
  // 正在播在线歌单或插件专辑时，本地文件夹增删不打断在线播放队列
  if (state.activeQueue.type === 'online-playlist') return;
  if (
    state.activeQueue.type === 'album' &&
    typeof state.activeQueue.key === 'string' &&
    state.activeQueue.key.startsWith('plugin:')
  ) {
    return;
  }
  // 用户歌单队列不因本地文件夹增删而重建；歌单内容由 playlists 模块和 prune 维护
  if (state.activeQueue.type === 'playlist') return;
  // 手动排序队列：只剔除已从曲库消失的本地歌曲，保留在线插件曲目与用户顺序
  if (state.activeQueue.type === 'custom') {
    const valid = new Set(playlist.map((s) => s.path));
    setQueue(
      state.songs.filter((song) => song.path.startsWith('dream-track://') || valid.has(song.path)),
      state.activeQueue,
      { syncMissingCurrent: true }
    );
    return;
  }
  // 文件夹视图中增删文件夹/重新扫描后，继续停留在这个文件夹（含子文件夹）
  if (state.activeQueue.type === 'folder') {
    setQueue(folderSubtreeSongsOf(playlist, state.activeQueue.path), state.activeQueue, {
      syncMissingCurrent: true,
    });
    return;
  }
  if (state.activeQueue.type === 'album') {
    const albumSongs = albumSongsOf(playlist, state.activeQueue.key);
    if (albumSongs.length > 0) {
      setQueue(albumSongs, state.activeQueue, { syncMissingCurrent: true });
      return;
    }
  }
  setQueue(playlist, { type: 'library' }, { syncMissingCurrent: true });
}

// 手动拖拽调整播放队列顺序：拖拽后队列进入手动顺序模式并保存。
// 队列允许重复歌曲，所以按下标而不是 path 重排。
let queueDragFromIndex: number | null = null;

function reorderQueue(from: number, to: number): void {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return;
  if (from < 0 || to < 0 || from >= state.songs.length || to >= state.songs.length) return;

  const [moved] = state.songs.splice(from, 1);
  state.songs.splice(to, 0, moved);

  // 重复歌曲按 path 重定位会落到第一份；这里按下标变化修正播放指针
  if (state.currentIndex >= 0) {
    if (state.currentIndex === from) {
      state.currentIndex = to;
    } else {
      let next = state.currentIndex;
      if (from < next) next -= 1;
      if (to <= next) next += 1;
      state.currentIndex = next;
    }
  }

  state.activeQueue = { type: 'custom' };
  state.sortMode = 'custom';
  state.originalSongs = [...state.songs];
  syncShuffleOnReorder(from, to);
  saveQueueSnapshot(state.songs);

  initVirtualList(searchInput.value.trim());
  window.dispatchEvent(new Event('dreamisle:queue-changed'));
}

// ── 编辑当前播放队列（QQ 音乐式：下一首播放 / 添加到队列 / 从队列移除）──
// 任何编辑都会让队列进入手动顺序模式，并保存为重启恢复的快照。
function beginQueueEdit(): void {
  state.activeQueue = { type: 'custom' };
  state.sortMode = 'custom';
  state.originalSongs = [...state.songs];
  syncQueueControls();
}

function renderQueueAfterEdit(): void {
  initVirtualList(searchInput.value.trim());
  saveQueueSnapshot(state.songs);
  window.dispatchEvent(new Event('dreamisle:queue-changed'));
}

// 队列允许重复歌曲：右键来源是队列行时按下标定位，否则按 path 找第一份
function resolveQueueIndex(song: Song, queueIndex: number): number {
  if (
    Number.isInteger(queueIndex) &&
    queueIndex >= 0 &&
    queueIndex < state.songs.length &&
    state.songs[queueIndex].path === song.path
  )
    return queueIndex;
  return state.songs.findIndex((s) => s.path === song.path);
}

// 「下一首播放」：已在队列里的移到当前歌曲之后，不在队列里的插入一份副本
export function moveSongToNext(
  song: Song | null | undefined,
  queueIndex = -1
): MoveSongToNextResult {
  if (!song || typeof song.path !== 'string') return 'invalid';

  const existing = resolveQueueIndex(song, queueIndex);
  if (existing !== -1 && existing === state.currentIndex) return 'current';

  if (state.songs.length === 0) {
    state.songs.push({ ...song });
    resetShuffle();
    beginQueueEdit();
    renderQueueAfterEdit();
    return 'added';
  }

  const insertAt = Math.max(0, state.currentIndex + 1);
  if (existing === insertAt) {
    // 随机模式下，队列物理位置已在下一行并不代表随机下一首也是它：需钉到洗牌袋下一首
    if (state.playMode === 2 && !isShuffleNext(existing)) {
      pinShuffleNext(existing);
      return 'moved';
    }
    return 'alreadyNext';
  }

  if (existing !== -1) {
    const [moved] = state.songs.splice(existing, 1);
    const insert = existing < insertAt ? insertAt - 1 : insertAt;
    state.songs.splice(insert, 0, moved);

    // 重复歌曲按 path 重定位会落到第一份；按下标变化修正播放指针
    if (state.currentIndex >= 0) {
      let next = state.currentIndex;
      if (existing < next) next -= 1;
      if (insert <= next) next += 1;
      state.currentIndex = next;
    }
    syncShuffleOnMoveToNext(existing, insert);
  } else {
    state.songs.splice(insertAt, 0, { ...song });
    syncShuffleOnInsert(insertAt, { playNext: true });
  }

  beginQueueEdit();
  renderQueueAfterEdit();
  return 'moved';
}

// 「添加到播放队列」：追加到末尾（允许同一首歌重复加入）
export function addSongToQueueEnd(song: Song | null | undefined): AddSongToQueueResult {
  if (!song || typeof song.path !== 'string') return 'invalid';

  state.songs.push({ ...song });
  syncShuffleOnInsert(state.songs.length - 1, { playNext: false });
  beginQueueEdit();
  renderQueueAfterEdit();
  return 'added';
}

// 批量追加曲目到队列末尾（供插件 queue.append 使用，仅触发一次重绘与落盘）
export function appendSongsToQueue(songs: readonly Song[]): number {
  if (!Array.isArray(songs) || songs.length === 0) return 0;
  let added = 0;
  for (const song of songs) {
    if (!song || typeof song.path !== 'string') continue;
    state.songs.push({ ...song });
    syncShuffleOnInsert(state.songs.length - 1, { playNext: false });
    added++;
  }
  if (added > 0) {
    beginQueueEdit();
    renderQueueAfterEdit();
  }
  return added;
}

// 「从播放队列移除」：正在播放的歌曲不允许移除
export function removeSongFromQueue(
  song: Song | null | undefined,
  queueIndex = -1
): RemoveSongFromQueueResult {
  if (!song || typeof song.path !== 'string') return 'invalid';

  const index = resolveQueueIndex(song, queueIndex);
  if (index === -1) return 'notFound';
  if (index === state.currentIndex) return 'current';

  state.songs.splice(index, 1);
  if (state.currentIndex >= 0 && index < state.currentIndex) state.currentIndex -= 1;
  syncShuffleOnRemove(index);

  beginQueueEdit();
  renderQueueAfterEdit();
  return 'removed';
}

let playlistEventsBound = false;

export function bindPlaylistEvents(): void {
  if (playlistEventsBound) return;
  playlistEventsBound = true;

  playlistEl.addEventListener('scroll', updateVirtualList);
  // 滚动时同步高亮当前字母组
  playlistEl.addEventListener('scroll', updateActiveLetter);

  if (letterIndexEl) {
    letterIndexEl.addEventListener('click', (e: MouseEvent) => {
      const btn = (e.target as Element | null)?.closest<HTMLElement>('.letter-index-item');
      if (btn?.dataset.letter) jumpToLetter(btn.dataset.letter);
    });
  }

  searchInput.addEventListener('input', (e: Event) => {
    initVirtualList((e.target as HTMLInputElement).value.trim());
  });

  btnPlaylist.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    togglePlaylistDrawer();
  });
  document.querySelector('.app-container')?.addEventListener('click', () => {
    playlistDrawer.classList.remove('open');
    playlistsDrawer.classList.remove('open');
  });
  playlistDrawer.addEventListener('click', (e: MouseEvent) => e.stopPropagation());

  if (btnSortTitle) btnSortTitle.onclick = () => applySort('title', btnSortTitle);
  if (btnSortArtist) btnSortArtist.onclick = () => applySort('artist', btnSortArtist);
  if (btnSortRandom) btnSortRandom.onclick = () => applySort('random', btnSortRandom);

  // 拖拽到歌单的起点记录
  playlistEl.addEventListener('dragstart', (e: DragEvent) => {
    const item = (e.target as Element | null)?.closest<HTMLElement>('.playlist-item');
    if (!item) return;
    const index = Number(item.dataset.index);
    const song = state.songs[index];
    if (!song) return;
    state.dragSong = song;
    queueDragFromIndex = index;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', song.path);
    }
  });
  // 拖拽结束(含取消)或任意位置松手时清理起点记录，挂到 window 防止虚拟列表重绘卸载源节点导致 dragend 丢失
  const clearQueueDragState = (): void => {
    state.dragSong = null;
    queueDragFromIndex = null;
  };
  window.addEventListener('dragend', clearQueueDragState);
  window.addEventListener('drop', clearQueueDragState);

  // 拖拽调整"正在播放"队列顺序:拖到目标行松手按 path 重排
  playlistEl.addEventListener('dragover', (e: DragEvent) => {
    const item = (e.target as Element | null)?.closest<HTMLElement>('.playlist-item');
    if (!item || !state.dragSong) return;
    e.preventDefault();
  });
  playlistEl.addEventListener('drop', (e: DragEvent) => {
    const item = (e.target as Element | null)?.closest<HTMLElement>('.playlist-item');
    if (!item || queueDragFromIndex === null) return;
    e.preventDefault();
    reorderQueue(queueDragFromIndex, Number(item.dataset.index));
    queueDragFromIndex = null;
    state.dragSong = null;
  });

  // 定位当前播放歌曲
  if (btnLocateCurrent) btnLocateCurrent.onclick = () => locateCurrentSong();

  // 切歌/空库复位时同步定位按钮显隐；插件列表就绪或切语言后刷新队列计数与来源徽标
  window.addEventListener('dreamisle:song-changed', syncQueueControls);
  window.addEventListener('dreamisle:plugins-changed', () => {
    state.vsStartIndex = -1;
    updateVirtualList();
  });
  window.addEventListener('dreamisle:language-changed', () => {
    if (playlistCountEl) {
      playlistCountEl.innerText = t('playlist.count', { n: state.filteredSongs.length });
    }
    state.vsStartIndex = -1;
    updateVirtualList();
  });

  // 清空播放队列：停止播放并复位；空队列快照会写入配置
  btnClearQueue.onclick = () => setQueue([], { type: 'custom' });
}
