// 低频浮层模块按需懒加载代理：避免冷启动阶段解析 albums.js / settings.js / stats.js /
// online-explore.js / lyric-stage.js 及其传递依赖；首次触发交互时动态 import 并一次性绑定事件。
//
// 防竞态设计：
// 1. 每个浮层独立维护 pendingIntent（'open' | 'close' | null），模块尚在 import 中时
//    close() / 二次 toggle() 会立即翻转或取消挂起的打开意图，模块加载完不会“诈尸弹窗”；
// 2. 所有互斥浮层共享 cancelOtherPendingOpens：加载 A 期间用户改开 B，立即作废 A 的挂起打开，
//    即使 A 比 B 先完成加载也绝不会抢占 B；
// 3. isOpen() 在挂起打开态同样返回 true，保证 Esc 等关闭路径能直接取消加载中的浮层。

interface CancelableController {
  cancelPendingOpen(): void;
}

export interface LazyOverlayConfig<TModule, TArgs extends unknown[] = []> {
  importer: () => Promise<TModule>;
  bind: (mod: TModule) => void;
  open: (mod: TModule, ...args: TArgs) => unknown;
  close: (mod: TModule) => void;
  toggle: (mod: TModule, ...args: TArgs) => unknown;
  isOpen: (mod: TModule) => boolean;
  handleKeydown?: (mod: TModule, e: KeyboardEvent) => boolean;
}

export interface LazyOverlayController<TArgs extends unknown[] = []> extends CancelableController {
  open(...args: TArgs): unknown;
  toggle(...args: TArgs): unknown;
  close(): void;
  isOpen(): boolean;
  handleKeydown(e: KeyboardEvent): boolean;
}

export interface OnlineExploreOpenOptions {
  forceReload?: boolean;
}

const exclusiveControllers: CancelableController[] = [];

// 模块仍在异步加载时按 Escape，立即取消所有挂起的打开意图，防止加载完成后“诈尸弹窗”
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    for (const ctrl of exclusiveControllers) {
      ctrl.cancelPendingOpen();
    }
  });
}

function cancelOtherPendingOpens(
  group: readonly CancelableController[],
  exceptCtrl: CancelableController
): void {
  for (const ctrl of group) {
    if (ctrl !== exceptCtrl) ctrl.cancelPendingOpen();
  }
}

export function createLazyOverlay<TModule, TArgs extends unknown[] = []>(
  { importer, bind, open, close, toggle, isOpen, handleKeydown }: LazyOverlayConfig<TModule, TArgs>,
  group: CancelableController[] = exclusiveControllers
): LazyOverlayController<TArgs> {
  let mod: TModule | null = null;
  let loadPromise: Promise<TModule> | null = null;
  let pendingIntent: 'open' | 'close' | null = null; // 'open' | 'close' | null
  let pendingArgs: TArgs | [] = [];

  function ensureLoaded(): Promise<TModule> {
    if (mod) return Promise.resolve(mod);
    if (!loadPromise) {
      loadPromise = importer()
        .then((loaded) => {
          bind(loaded);
          mod = loaded;
          return loaded;
        })
        .catch((error) => {
          loadPromise = null;
          pendingIntent = null;
          pendingArgs = [];
          throw error;
        });
    }
    return loadPromise;
  }

  function flushPendingIntent(): unknown {
    if (!mod || !pendingIntent) return undefined;
    const intent = pendingIntent;
    const args = pendingArgs;
    pendingIntent = null;
    pendingArgs = [];
    // 模块刚加载完毕时浮层尚未打开，仅在最新意图仍为 'open' 时才真正打开；
    // 若加载期间已被 close() / cancelPendingOpen() 取消则直接静默丢弃。
    if (intent === 'open') {
      return open(mod, ...(args as TArgs));
    }
    return undefined;
  }

  const ctrl: LazyOverlayController<TArgs> = {
    open(...args: TArgs) {
      cancelOtherPendingOpens(group, ctrl);
      if (mod) {
        pendingIntent = null;
        pendingArgs = [];
        return open(mod, ...args);
      }
      pendingIntent = 'open';
      pendingArgs = args;
      return ensureLoaded()
        .then(() => flushPendingIntent())
        .catch(() => {});
    },

    toggle(...args: TArgs) {
      if (mod) {
        pendingIntent = null;
        pendingArgs = [];
        const willOpen = !isOpen(mod);
        if (willOpen) cancelOtherPendingOpens(group, ctrl);
        return toggle(mod, ...args);
      }
      if (pendingIntent === 'open') {
        pendingIntent = 'close';
        pendingArgs = [];
        return Promise.resolve();
      }
      cancelOtherPendingOpens(group, ctrl);
      pendingIntent = 'open';
      pendingArgs = args;
      return ensureLoaded()
        .then(() => flushPendingIntent())
        .catch(() => {});
    },

    close() {
      pendingIntent = 'close';
      pendingArgs = [];
      if (mod) {
        pendingIntent = null;
        close(mod);
      }
    },

    cancelPendingOpen() {
      if (pendingIntent === 'open') {
        pendingIntent = 'close';
        pendingArgs = [];
      }
    },

    isOpen() {
      return mod ? Boolean(isOpen(mod)) : pendingIntent === 'open';
    },

    handleKeydown(e: KeyboardEvent) {
      return mod && handleKeydown ? Boolean(handleKeydown(mod, e)) : false;
    },
  };

  group.push(ctrl);
  return ctrl;
}

const settingsOverlayCtrl = createLazyOverlay({
  importer: () => import('./settings.js'),
  bind: (m) => m.bindSettingsEvents(),
  open: (m) => m.openSettings(),
  close: (m) => m.closeSettings(),
  toggle: (m) => m.toggleSettings(),
  isOpen: (m) => m.isSettingsOpen(),
});

export function openSettings(): unknown {
  return settingsOverlayCtrl.open();
}

export function toggleSettings(): unknown {
  return settingsOverlayCtrl.toggle();
}

export function closeSettings(): void {
  settingsOverlayCtrl.close();
}

export function isSettingsOpen(): boolean {
  return settingsOverlayCtrl.isOpen();
}

const albumsOverlayCtrl = createLazyOverlay({
  importer: () => import('./albums.js'),
  bind: (m) => m.bindAlbumsEvents(),
  open: (m) => m.openAlbums(),
  close: (m) => m.closeAlbums(),
  toggle: (m) => m.toggleAlbums(),
  isOpen: (m) => m.isAlbumsOpen(),
  handleKeydown: (m, e) => m.handleAlbumsKeydown(e),
});

export function openAlbums(): unknown {
  return albumsOverlayCtrl.open();
}

export function toggleAlbums(): unknown {
  return albumsOverlayCtrl.toggle();
}

export function closeAlbums(): void {
  albumsOverlayCtrl.close();
}

export function isAlbumsOpen(): boolean {
  return albumsOverlayCtrl.isOpen();
}

export function handleAlbumsKeydown(e: KeyboardEvent): boolean {
  return albumsOverlayCtrl.handleKeydown(e);
}

const statsOverlayCtrl = createLazyOverlay({
  importer: () => import('./stats.js'),
  bind: (m) => m.bindStatsEvents(),
  open: (m) => m.openStats(),
  close: (m) => m.closeStats(),
  toggle: (m) => m.toggleStats(),
  isOpen: (m) => m.isStatsOpen(),
});

export function toggleStats(): unknown {
  return statsOverlayCtrl.toggle();
}

export function closeStats(): void {
  statsOverlayCtrl.close();
}

export function isStatsOpen(): boolean {
  return statsOverlayCtrl.isOpen();
}

const onlineOverlayCtrl = createLazyOverlay<
  typeof import('./online-explore.js'),
  [opts?: OnlineExploreOpenOptions]
>({
  importer: () => import('./online-explore.js'),
  bind: (m) => m.bindOnlineExploreEvents(),
  open: (m, opts) => m.openOnlineExplore(opts),
  close: (m) => m.closeOnlineExplore(),
  toggle: (m) => m.toggleOnlineExplore(),
  isOpen: (m) => m.isOnlineExploreOpen(),
});

export function openOnlineExplore(opts?: OnlineExploreOpenOptions): unknown {
  return onlineOverlayCtrl.open(opts);
}

export function toggleOnlineExplore(): unknown {
  return onlineOverlayCtrl.toggle();
}

export function closeOnlineExplore(): void {
  onlineOverlayCtrl.close();
}

export function isOnlineExploreOpen(): boolean {
  return onlineOverlayCtrl.isOpen();
}

const lyricStageCtrl = createLazyOverlay({
  importer: () => import('./lyric-stage.js'),
  bind: (m) => m.bindLyricStageEvents(),
  open: (m) => m.openLyricStage(),
  close: (m) => m.closeLyricStage(),
  toggle: (m) => m.toggleLyricStage(),
  isOpen: (m) => m.isLyricStageOpen(),
  handleKeydown: (m, e) => m.handleLyricStageKeydown(e),
});

export function openLyricStage(): unknown {
  return lyricStageCtrl.open();
}

export function toggleLyricStage(): unknown {
  return lyricStageCtrl.toggle();
}

export function closeLyricStage(): void {
  lyricStageCtrl.close();
}

export function isLyricStageOpen(): boolean {
  return lyricStageCtrl.isOpen();
}

export function handleLyricStageKeydown(e: KeyboardEvent): boolean {
  return lyricStageCtrl.handleKeydown(e);
}
