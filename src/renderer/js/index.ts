import { t, setLang, applyLang } from '../../shared/i18n.js';
import type { AppSettings, BootstrapPayload, PlayModeIndex } from '../../shared/types.js';
import { state } from './state.js';
import {
  audio,
  artistEl,
  currentTimeEl,
  volumeHud,
  playlistDrawer,
  playlistsDrawer,
  searchInput,
  helpOverlayEl,
  btnHelpClose,
  helpVersionEl,
  iconLoop,
  iconOne,
  iconShuffle,
  btnPlay,
  btnMode,
  btnAlbums,
  btnFullscreen,
  btnTitleSettings,
  contextMenu,
} from './dom.js';
import { formatTime } from './helpers.js';
import {
  applyActiveSort,
  applyPlaylistFromMain,
  bindPlaylistEvents,
  locateCurrentSong,
  restoreSavedQueue,
  togglePlaylistDrawer,
} from './playlist.js';
import {
  togglePlaylistsDrawer,
  bindPlaylistsEvents,
  closeContextMenu,
  prunePlaylistsFromLibrary,
  renderPlaylistsList,
} from './playlists.js';
import {
  playSong,
  initSongInfo,
  updatePlayButton,
  playNext,
  playPrev,
  togglePlayPause,
  saveStateOnChange,
  bindPlaybackEvents,
} from './playback.js';
import { bindLyricsEvents, setLyricsTranslationVisible } from './lyrics.js';
import {
  toggleSettings,
  closeSettings,
  isSettingsOpen,
  toggleStats,
  closeStats,
  isStatsOpen,
  toggleAlbums,
  closeAlbums,
  isAlbumsOpen,
  handleAlbumsKeydown,
  closeOnlineExplore,
  isOnlineExploreOpen,
  toggleLyricStage,
  closeLyricStage,
  isLyricStageOpen,
  handleLyricStageKeydown,
} from './lazy-overlays.js';
import { initMouseFollow, updateProgressStyle, applyThemeMode } from './theme.js';
import { applyPerformanceMode } from './performance.js';
import { initAutoHide, setAutoHideEnabled } from './autohide.js';
import { initVisualizer, relayoutVisualizer } from './visualizer.js';
import { initEqualizer, bindEqEvents } from './equalizer.js';
import { closePluginDetail, initPluginBridge, isPluginDetailOpen } from './plugin-bridge.js';
import { syncLibrary } from './library-sync.js';
import { resolveRestoredIndex } from './playback-restore.js';
import { resolveQueueSnapshot } from './play-queue.js';

function openHelp(): void {
  if (!helpOverlayEl) return;
  helpOverlayEl.classList.add('open');
  // 版本号仅首次打开时请求一次
  if (helpVersionEl && !helpVersionEl.textContent) {
    window.dreamApi
      .getVersion()
      .then((v) => {
        if (helpVersionEl) helpVersionEl.textContent = `v${v}`;
      })
      .catch(() => {});
  }
}

function closeHelp(): void {
  if (!helpOverlayEl) return;
  helpOverlayEl.classList.remove('open');
}

function toggleHelp(): void {
  if (!helpOverlayEl) return;
  if (helpOverlayEl.classList.contains('open')) closeHelp();
  else openHelp();
}

// 托盘与主进程推送的播放控制
function setupIpcListeners(): void {
  window.dreamApi.onTrayPlayPause(() => {
    togglePlayPause();
    saveStateOnChange();
  });
  window.dreamApi.onTrayNext(() => playNext(false));
  window.dreamApi.onTrayPrev(() => playPrev());
  window.dreamApi.plugins?.onChanged((list) => {
    state.plugins = Array.isArray(list) ? list : [];
    window.dispatchEvent(new CustomEvent('dreamisle:plugins-changed'));
  });
}

window.addEventListener('DOMContentLoaded', async () => {
  // 尽早发起单次聚合启动 IPC，与下方同步 DOM 事件绑定并行重叠，消除 5 轮串行等待
  const bootstrapPromise = window.dreamApi.bootstrap();

  // 阻止向窗口拖放外部文件/链接时触发页面导航（导航后 preload 仍会挂载）
  document.addEventListener('dragover', (e: DragEvent) => e.preventDefault());
  document.addEventListener('drop', (e: DragEvent) => e.preventDefault());

  // 注册核心 feature 模块的事件绑定（settings / albums / stats 改为首次打开时按需加载绑定）
  bindPlaybackEvents();
  bindLyricsEvents();
  bindPlaylistEvents();
  bindPlaylistsEvents();
  bindEqEvents();
  initPluginBridge();

  if (btnAlbums) {
    btnAlbums.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      toggleAlbums();
    });
  }

  const syncFullscreenUi = (): void => {
    const isFs = state.isFullscreen;
    document.body.classList.toggle('is-fullscreen', isFs);
    const label = t(isFs ? 'titlebar.exitFullscreen' : 'titlebar.fullscreen');
    if (btnFullscreen) {
      btnFullscreen.title = label;
      btnFullscreen.setAttribute('aria-pressed', String(isFs));
    }
  };

  const handleFullscreenToggle = (e?: Event): void => {
    if (e) e.stopPropagation();
    window.dreamApi.toggleFullscreen();
  };
  if (btnFullscreen) btnFullscreen.addEventListener('click', handleFullscreenToggle);
  if (btnTitleSettings) {
    btnTitleSettings.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      toggleSettings();
    });
  }
  window.addEventListener('dreamisle:language-changed', syncFullscreenUi);

  initMouseFollow();
  initAutoHide();

  // 检测当前系统并添加类标识
  const platform = window.dreamApi.getPlatform();
  document.body.classList.add(`platform-${platform}`);

  // 帮助里的修饰键按平台显示：macOS 用 ⌘ / ⌥，Windows 保持 Ctrl / Alt。
  if (platform === 'darwin') {
    const settingsKey = document.querySelector('#helpSettingsKeys kbd');
    if (settingsKey) settingsKey.textContent = '⌘';
    const fsKeys = document.getElementById('helpFullscreenKeys');
    if (fsKeys) fsKeys.innerHTML = '<kbd>⌃</kbd><kbd>⌘</kbd><kbd>F</kbd>';
    for (const selector of ['#helpDesktopLyricsKeys kbd', '#settingsDesktopLyricsKeys kbd']) {
      const lyricsKeys = document.querySelectorAll(selector);
      if (lyricsKeys[0]) lyricsKeys[0].textContent = '⌘';
      if (lyricsKeys[1]) lyricsKeys[1].textContent = '⌥';
    }

    // 长按触发的修饰键：Windows 的 Alt/Ctrl/Shift 在 macOS 上分别是 ⌥/⌃/⇧
    const macKeys: ReadonlyArray<readonly [string, string]> = [
      ['#helpPlaylistKeys kbd', '⌥'],
      ['#helpPlaylistsKeys kbd', '⌃'],
      ['#helpStatsKeys kbd', '⇧'],
    ];
    for (const [selector, symbol] of macKeys) {
      const key = document.querySelector(selector);
      if (key) key.textContent = symbol;
    }
  }

  // 绑定自绘标题栏按钮点击事件
  const btnMin = document.getElementById('btnMin');
  const btnMax = document.getElementById('btnMax');
  const btnClose = document.getElementById('btnClose');

  if (btnMin) btnMin.onclick = () => window.dreamApi.minimizeWindow();
  if (btnMax) btnMax.onclick = () => window.dreamApi.maximizeWindow();
  if (btnClose) btnClose.onclick = () => window.dreamApi.closeWindow();

  // 绑定帮助浮层关闭交互
  if (btnHelpClose) btnHelpClose.onclick = closeHelp;
  if (helpOverlayEl) {
    helpOverlayEl.addEventListener('click', (e: MouseEvent) => {
      if (e.target === helpOverlayEl) closeHelp(); // 点击卡片外部遮罩关闭
    });
  }

  // 绑定键盘快捷键
  let altTimer: ReturnType<typeof setTimeout> | null = null;
  let ctrlTimer: ReturnType<typeof setTimeout> | null = null;
  let shiftTimer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    // 长按 Alt 计时期间按下任何其他键 → 取消计时(防 Alt 组合键误触发)
    if (e.code !== 'AltLeft' && altTimer !== null) {
      clearTimeout(altTimer);
      altTimer = null;
    }
    // 长按 Ctrl 计时期间按下任何其他键 → 取消计时(防 Ctrl+, / Ctrl+Alt+L 误触发)
    if (e.code !== 'ControlLeft' && ctrlTimer !== null) {
      clearTimeout(ctrlTimer);
      ctrlTimer = null;
    }
    // 长按 Shift 计时期间按下任何其他键 → 取消计时
    if (e.code !== 'ShiftLeft' && shiftTimer !== null) {
      clearTimeout(shiftTimer);
      shiftTimer = null;
    }

    const activeEl = document.activeElement;
    const isInputActive =
      (activeEl instanceof HTMLInputElement && activeEl.type !== 'range') ||
      (activeEl !== null && activeEl.tagName === 'TEXTAREA');

    // F5：独立于输入框外，任何时候均允许切换窗口模式
    if (e.key === 'F5') {
      e.preventDefault();
      window.dreamApi.toggleMiniMode();
      return;
    }

    // F6：独立于输入框外，切换沉浸式动效歌词
    if (e.key === 'F6') {
      e.preventDefault();
      if (!e.repeat && !state.isMiniMode) toggleLyricStage();
      return;
    }

    // F11（及 macOS 的 Ctrl+Cmd+F）：独立于输入框外，切换应用全屏
    if (e.key === 'F11' || (platform === 'darwin' && e.ctrlKey && e.metaKey && e.code === 'KeyF')) {
      e.preventDefault();
      if (!e.repeat) window.dreamApi.toggleFullscreen();
      return;
    }

    // Cmd+, / Ctrl+,：打开/关闭设置（无论焦点位置）
    if ((platform === 'darwin' ? e.metaKey : e.ctrlKey) && e.code === 'Comma') {
      e.preventDefault();
      toggleSettings();
      return;
    }

    // Esc：先关右键菜单，再关设置浮层，再关帮助浮层，最后关抽屉
    if (e.code === 'Escape') {
      if (contextMenu.classList.contains('open')) {
        e.preventDefault();
        closeContextMenu();
      } else if (isPluginDetailOpen()) {
        e.preventDefault();
        closePluginDetail();
      } else if (isSettingsOpen()) {
        e.preventDefault();
        closeSettings();
      } else if (helpOverlayEl?.classList.contains('open')) {
        e.preventDefault();
        closeHelp();
      } else if (isStatsOpen()) {
        e.preventDefault();
        closeStats();
      } else if (
        playlistDrawer.classList.contains('open') ||
        playlistsDrawer.classList.contains('open')
      ) {
        e.preventDefault();
        playlistDrawer.classList.remove('open');
        playlistsDrawer.classList.remove('open');
      } else if (isAlbumsOpen()) {
        e.preventDefault();
        closeAlbums();
      } else if (isOnlineExploreOpen()) {
        e.preventDefault();
        closeOnlineExplore();
      } else if (isLyricStageOpen()) {
        e.preventDefault();
        closeLyricStage();
      } else if (state.isFullscreen) {
        e.preventDefault();
        window.dreamApi.setFullscreen(false);
      }
      return;
    }

    // 焦点位于搜索框或输入框时，屏蔽以下快捷键
    if (isInputActive) return;

    // 专辑墙打开时，方向键与 Enter 优先交由 Cover Flow 浏览与翻面
    if (handleAlbumsKeydown(e)) return;

    // F6 歌词舞台打开时，Tab / 1-2 切换云阶与时钟、T 切换翻译、上下键跳句
    if (handleLyricStageKeydown(e)) return;

    const noModifier = !e.ctrlKey && !e.metaKey && !e.altKey;

    // Space：播放/暂停
    if (noModifier && e.code === 'Space') {
      e.preventDefault();
      btnPlay.click();
    }

    // Q：上一首
    if (noModifier && e.code === 'KeyQ') {
      e.preventDefault();
      document.getElementById('btnPrev')?.click();
    }

    // E：下一首
    if (noModifier && e.code === 'KeyE') {
      e.preventDefault();
      document.getElementById('btnNext')?.click();
    }

    // R：切换播放模式
    if (noModifier && e.code === 'KeyR') {
      e.preventDefault();
      btnMode.click();
    }

    // A：打开/关闭专辑 Cover Flow 浮层
    if (noModifier && e.code === 'KeyA') {
      e.preventDefault();
      toggleAlbums();
    }

    // H：打开/关闭帮助浮层
    if (noModifier && e.code === 'KeyH') {
      e.preventDefault();
      toggleHelp();
    }

    // LeftALT：长按 0.5s 呼出/折叠播放列表
    if (e.code === 'AltLeft') {
      e.preventDefault();
      if (e.repeat) return; // 屏蔽自动重复

      altTimer = setTimeout(() => {
        togglePlaylistDrawer();
        closeStats(); // 互斥：打开抽屉关统计与动效歌词浮层
        closeLyricStage();
        altTimer = null;
      }, 500);
    }

    // LeftCtrl：长按 0.5s 呼出/折叠歌单抽屉
    if (e.code === 'ControlLeft') {
      e.preventDefault();
      if (e.repeat) return; // 屏蔽自动重复

      ctrlTimer = setTimeout(() => {
        togglePlaylistsDrawer();
        closeStats(); // 互斥：打开抽屉关统计与动效歌词浮层
        closeLyricStage();
        ctrlTimer = null;
      }, 500);
    }

    // LeftShift：长按 0.5s 呼出/折叠播放统计
    if (e.code === 'ShiftLeft') {
      e.preventDefault();
      if (e.repeat) return; // 屏蔽自动重复

      shiftTimer = setTimeout(() => {
        toggleStats();
        shiftTimer = null;
      }, 500);
    }
  });

  window.addEventListener('keyup', (e: KeyboardEvent) => {
    if (e.code === 'AltLeft') {
      e.preventDefault();
      if (altTimer !== null) {
        clearTimeout(altTimer);
        altTimer = null;
      }
    }
    if (e.code === 'ControlLeft') {
      e.preventDefault();
      if (ctrlTimer !== null) {
        clearTimeout(ctrlTimer);
        ctrlTimer = null;
      }
    }
    if (e.code === 'ShiftLeft') {
      e.preventDefault();
      if (shiftTimer !== null) {
        clearTimeout(shiftTimer);
        shiftTimer = null;
      }
    }
  });

  // 窗口失焦时收不到 keyup：取消进行中的长按计时，防止抽屉意外弹出
  window.addEventListener('blur', () => {
    if (altTimer !== null) {
      clearTimeout(altTimer);
      altTimer = null;
    }
    if (ctrlTimer !== null) {
      clearTimeout(ctrlTimer);
      ctrlTimer = null;
    }
    if (shiftTimer !== null) {
      clearTimeout(shiftTimer);
      shiftTimer = null;
    }
  });

  // 监听窗口模式更改通知
  window.dreamApi.onWindowModeChanged((mode) => {
    if (mode === 'mini') {
      state.isMiniMode = true;
      closeAlbums();
      closeOnlineExplore();
      closeLyricStage();
      closeSettings();
      closeStats();
      document.body.classList.add('mini-mode');
    } else {
      state.isMiniMode = false;
      document.body.classList.remove('mini-mode');
    }
    // 进小窗时条可能正收着，强制露出来；出小窗恢复自动隐藏
    setAutoHideEnabled(!state.isMiniMode);
    // 进度可视化在两种模式下结构不同（主区频谱 / 小窗细线），重新套一次
    updateProgressStyle(audio.duration ? (audio.currentTime / audio.duration) * 100 : 0);
    // 波形条按像素定位，而 .viz-wrap 在小窗里是 display:none。
    // 类切换本身不触发 window resize，所以这里必须显式重排一次，
    // 否则切回来时条会停在按小窗宽度算出的位置上（整排缩在开头）。
    relayoutVisualizer();
  });

  // 监听主进程全屏状态变更（按钮、F11、macOS 原生绿灯或菜单触发均统一收敛于此）
  window.dreamApi.onFullscreenChanged((isFs) => {
    state.isFullscreen = Boolean(isFs);
    syncFullscreenUi();
    requestAnimationFrame(() => {
      relayoutVisualizer();
    });
  });

  // 初始对齐全屏状态（防止极端情况下初始即处于全屏）
  window.dreamApi
    .isFullscreen()
    .then((isFs) => {
      state.isFullscreen = Boolean(isFs);
      syncFullscreenUi();
    })
    .catch(() => {});

  setupIpcListeners();

  let bootstrap: Partial<BootstrapPayload> = {};
  try {
    bootstrap = (await bootstrapPromise) || {};
  } catch {
    bootstrap = {};
  }
  const settings: Partial<AppSettings> = bootstrap.settings || {};

  // 文件夹树按设置的曲库根目录组织
  state.musicFolders = (settings.musicFolders || []).map((folder) => folder.path);
  applyThemeMode(settings.themeMode || 'system');
  // 性能模式尽早挂上：body 类在 initVisualizer 之前就位，首次播放不会先跑几帧频谱
  applyPerformanceMode(settings.performanceMode === true);
  document.body.classList.toggle('hide-vinyl-hole', settings.vinylHole === false);
  setLang(settings.language);
  applyLang();
  // barArtist 由播放状态驱动，不能再挂 data-i18n；空库文案在这里补
  if (state.currentIndex === -1) artistEl.innerText = t('app.waitingForMusic');

  // 无论上次歌曲是否仍存在，均先还原音量与播放模式，避免删歌后音量被重置为 100%
  const savedState = bootstrap.playbackState || null;
  if (savedState && typeof savedState === 'object') {
    const savedMode = savedState.playMode;
    state.playMode =
      Number.isInteger(savedMode) && savedMode >= 0 && savedMode <= 2
        ? (savedMode as PlayModeIndex)
        : 0;
    // 0 是有效的静音值，不能用 || 回退到默认音量
    audio.volume = Number.isFinite(savedState.volume)
      ? Math.min(1, Math.max(0, savedState.volume))
      : 1;
    if (iconLoop) iconLoop.style.display = state.playMode === 0 ? 'block' : 'none';
    if (iconOne) iconOne.style.display = state.playMode === 1 ? 'block' : 'none';
    if (iconShuffle) iconShuffle.style.display = state.playMode === 2 ? 'block' : 'none';
  }
  volumeHud.innerText = t('hud.volume', { n: Math.round(audio.volume * 100) });
  setLyricsTranslationVisible(settings.lyricsTranslation !== false);

  // 均衡器：若配置里是开启状态，这里就把 Web Audio 图建起来 —— 必须早于
  // 下面恢复播放的那次 audio.play()，避免播放中途接管输出链路产生爆音。
  initEqualizer(settings.equalizer);

  // 实时频谱：与上方均衡器共用 audio-graph.js 的同一条 Web Audio 链路
  initVisualizer(audio, document.getElementById('vizBars'));

  const savedSongs = Array.isArray(bootstrap.savedSongs) ? bootstrap.savedSongs : [];
  state.playlists = Array.isArray(bootstrap.playlists) ? bootstrap.playlists : [];
  state.librarySongs = [...savedSongs]; // 曲库缓存
  const restoredQueueSnapshot = resolveQueueSnapshot(bootstrap.playQueue);

  let hasRestoredProgress = false;
  let initialCoverUsed = false;

  if (savedSongs.length > 0 || restoredQueueSnapshot.songs.length > 0) {
    searchInput.value = '';

    // 还原上次所在的队列类型（全库/文件夹/歌单/自定义队列，支持包含在线插件曲目）及排序/字母索引
    if (restoredQueueSnapshot.songs.length > 0) {
      restoreSavedQueue(restoredQueueSnapshot);
    } else {
      state.originalSongs = [...savedSongs]; // 备份原始数据
      state.songs = [...savedSongs];
      // 必须走排序入口而不是 initVirtualList：后者按物理扫描顺序渲染，
      // 会和「歌名」按钮的高亮对不上，字母索引也会从错误的字母开始
      applyActiveSort({ persist: true });
    }

    const restoredIndex = resolveRestoredIndex(state.songs, savedState);
    if (
      Number.isInteger(restoredIndex) &&
      restoredIndex >= 0 &&
      restoredIndex < state.songs.length
    ) {
      state.currentIndex = restoredIndex;

      const targetSong = state.songs[state.currentIndex];
      const initialCover = bootstrap.initialCover;
      const coverMatched = Boolean(initialCover && initialCover.songPath === targetSong.path);
      const preloadedCoverUrl = coverMatched && initialCover ? initialCover.url : undefined;
      if (coverMatched) initialCoverUsed = true;
      const preloadedLyrics =
        bootstrap.initialLyrics && bootstrap.initialLyrics.songPath === targetSong.path
          ? bootstrap.initialLyrics.value
          : undefined;

      initSongInfo(state.currentIndex, { preloadedCoverUrl, preloadedLyrics });
      // 标记首次打开播放队列抽屉时自动定位到该曲，抽屉未展开前不触发布局计算
      locateCurrentSong({ smooth: false, flash: false });

      if (savedState && Number.isFinite(savedState.currentTime) && savedState.currentTime > 0) {
        hasRestoredProgress = true;
        audio.currentTime = savedState.currentTime;
        if (currentTimeEl) currentTimeEl.innerText = formatTime(savedState.currentTime);
        const duration =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : typeof targetSong.duration === 'number' &&
                Number.isFinite(targetSong.duration) &&
                targetSong.duration > 0
              ? targetSong.duration
              : 0;
        if (duration > 0) {
          updateProgressStyle(
            Math.min(100, Math.max(0, (savedState.currentTime / duration) * 100))
          );
        }
      }
      if (savedState?.isPlaying) {
        updatePlayButton(true);
        audio.play().catch(() => updatePlayButton(false));
      }
    } else if (state.songs.length > 0) {
      initSongInfo(0);
    }
  } else {
    // 首次启动（未配置任何音乐文件夹且未启用任何在线插件）：弹一次添加文件夹对话框
    if (
      (!settings.musicFolders || settings.musicFolders.length === 0) &&
      !bootstrap.hasEnabledPlugins
    ) {
      try {
        const res = await window.dreamApi.addFolder();
        if (res && res.playlist && res.playlist.length > 0) {
          applyPlaylistFromMain(res.playlist);
          renderPlaylistsList(); // 曲库变了，歌单抽屉的数量要跟着走
          playSong(0);
        }
      } catch {
        // ignore addFolder failure
      }
    }
  }

  if (
    !initialCoverUsed &&
    typeof bootstrap.initialCover?.url === 'string' &&
    bootstrap.initialCover.url.startsWith('blob:')
  ) {
    URL.revokeObjectURL(bootstrap.initialCover.url);
  }

  if (!hasRestoredProgress) {
    updateProgressStyle(0);
  }

  // 非阻塞同步已安装插件快照（不阻塞冷启动首屏渲染）
  window.dreamApi.plugins
    ?.list()
    .then((list) => {
      if (Array.isArray(list)) {
        state.plugins = list;
        window.dispatchEvent(new CustomEvent('dreamisle:plugins-changed'));
      }
    })
    .catch(() => {});

  // 延迟 1.5s 再做磁盘目录增量同步，避免刚开屏时递归扫目录与封面解码、音频缓冲、任务栏歌词抢占磁盘 I/O
  setTimeout(() => {
    syncLibrary()
      .then(() => prunePlaylistsFromLibrary())
      .catch(() => {});
  }, 1500);
});
