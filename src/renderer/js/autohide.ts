import { state } from './state.js';

// 传输栏自动隐藏。触发区高度必须**大于等于条高**（130）：取小值会把条从光标底下
// 抽走（鼠标停在条的上半部分时会判定为「不在底部」）。150 = 条高 130 + 20px 提前量。
const TRIGGER = 150;
const DELAY = 1200;

let hideTimer: ReturnType<typeof setTimeout> | null = null;
let isHidden = false;
// 最后一次 mousemove 时"光标是否压在条上"。点按钮时光标常常是不动的，
// 单靠 mousemove 判断会在点完之后把条从光标底下收走，所以缓存下来给别处用。
let lastEngaged = true;

// 浮层打开时不能收：设置/帮助/插件详情依赖底栏或盖住整屏，
// 关掉浮层那一刻若条已收起会露出空底。专辑墙、在线音源与统计页共享主舞台且需要自动隐藏播放条，不在此列。
function overlayOpen(): boolean {
  return !!document.querySelector('.help-overlay.open');
}

export function showBar(): void {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  if (!isHidden) return;
  isHidden = false;
  document.body.classList.remove('bar-hidden');
}

function scheduleHide(): void {
  // 小窗里条就是全部内容，收起来等于没界面 —— 所以永远不收；
  // 拖动进度条预览期间即使光标往上偏离底栏区域，也不能把传输条抽走。
  if (state.isMiniMode || state.isDragging) return;
  if (hideTimer !== null || isHidden) return;
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (state.isMiniMode || state.isDragging) return;
    isHidden = true;
    document.body.classList.add('bar-hidden');
  }, DELAY);
}

// 光标是否在「该露出来」的位置：底部触发区，或者压在条 / 翻译按钮 / 歌词模式切换胶囊上
function isEngaged(e: MouseEvent): boolean {
  if (e.clientY >= window.innerHeight - TRIGGER) return true;
  const t = e.target as Element | null;
  return !!(
    t &&
    typeof t.closest === 'function' &&
    t.closest('.player-bar, .lyric-translation-toggle, .ls-mode-switch')
  );
}

function reevaluate(): void {
  if (overlayOpen() || lastEngaged || state.isDragging) showBar();
  else scheduleHide();
}

// 小窗模式下强制显示（进小窗那一刻条可能正收着）
export function setAutoHideEnabled(enabled: boolean): void {
  if (!enabled) showBar();
}

export function initAutoHide(): void {
  window.addEventListener('mousemove', (e: MouseEvent) => {
    // 小窗模式不启用：那里面条就是全部内容，收起来等于没界面
    if (state.isMiniMode) return;
    lastEngaged = isEngaged(e);
    reevaluate();
  });

  // 光标移出窗口后 mousemove 不再触发，重置 lastEngaged 并排一次收回，
  // 否则从底部以外的地方离开窗口或随后关闭浮层时，条会误判为光标仍在条上而一直挂着。
  document.addEventListener('mouseleave', () => {
    lastEngaged = false;
    if (state.isMiniMode || overlayOpen()) return;
    scheduleHide();
  });

  // 拖动进度条松手后立刻重判一次（拖动期间禁止隐藏，松手时若光标已离开底部需恢复自动隐藏）
  window.addEventListener('pointerup', () => {
    if (state.isMiniMode) return;
    reevaluate();
  });

  // 监听浮层与抽屉的 .open 类变化：快捷键（Ctrl+, / H / Esc 等）开关浮层不会触发 click，
  // 通过 MutationObserver 保证传输条显隐立即同步。
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      if (state.isMiniMode) return;
      reevaluate();
    });
    const observed = document.querySelectorAll(
      '.help-overlay, .stats-overlay, .playlist-drawer, .playlists-drawer'
    );
    observed.forEach((el) => {
      observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    });
  }

  // 浮层关闭 / 点了别处之后，按最后已知的光标位置重判一次，
  // 不然会停在「浮层期间强制显示」的状态不动。
  document.addEventListener('click', () => {
    if (overlayOpen()) return;
    reevaluate();
  });
}
