// 渲染进程插件宿主桥接：执行主进程转发的受权播放/队列控制指令（plugins:host-exec）、
// 同步声明式 UI 扩展贡献（右键菜单/左抽屉分组/快捷命令/EQ 预设）与通用详情弹层。
import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import { audio, currentTimeEl, iconLoop, iconOne, iconShuffle, volumeHud } from './dom.js';
import { escapeHtml, formatTime, showSyncToast } from './helpers.js';
import {
  pausePlayback,
  playNext,
  playPrev,
  playSong,
  pushTaskbarPlayback,
  resetShuffle,
  resumeOrPlayCurrent,
  saveStateOnChange,
  syncAudioPrefetchQueue,
  syncShuffleCurrent,
  togglePlayPause,
} from './playback.js';
import {
  appendSongsToQueue,
  appendToOnlinePlaylistQueue,
  moveSongToNext,
  playSingleTrackInQueue,
  removeSongFromQueue,
  setQueue,
} from './playlist.js';
import { openContextMenu, renderPlaylistsList } from './playlists.js';
import { syncLyrics } from './lyrics.js';
import { updateProgressStyle } from './theme.js';

const PLAY_MODE_NAMES = ['loop', 'one', 'shuffle'];
const ALLOWED_DETAIL_BLOCK_TYPES = new Set(['text', 'kv', 'list', 'tracks']);

let initialized = false;
let activeDetailPluginId = null;

export function toLifecycleTrackInfo(song) {
  if (!song || typeof song.path !== 'string') return null;
  const isPlugin = song.source === 'plugin' || song.path.startsWith('dream-track://');
  return {
    uri: song.path,
    source: isPlugin ? 'plugin' : 'local',
    ...(isPlugin && song.pluginId ? { pluginId: song.pluginId } : {}),
    title: song.title || '',
    artist: song.artist || 'Unknown',
    album: song.album ?? null,
    duration: Number.isFinite(song.duration) ? song.duration : null,
  };
}

function toHostTrackSummary(song) {
  if (!song || typeof song.path !== 'string') return null;
  const isPlugin = song.source === 'plugin' || song.path.startsWith('dream-track://');
  return {
    uri: song.path,
    source: isPlugin ? 'plugin' : 'local',
    ...(isPlugin && song.pluginId ? { pluginId: song.pluginId } : {}),
    ...(isPlugin && song.trackId ? { trackId: song.trackId } : {}),
    title: song.title || '',
    artist: song.artist || 'Unknown',
    album: song.album ?? null,
    duration: Number.isFinite(song.duration) ? song.duration : null,
    bitrate: Number.isFinite(song.bitrate) ? song.bitrate : null,
    sampleRate: Number.isFinite(song.sampleRate) ? song.sampleRate : null,
    bitsPerSample: Number.isFinite(song.bitsPerSample) ? song.bitsPerSample : null,
    codec: song.codec || null,
    artworkUrl: song.artworkUrl || null,
  };
}

function applyPlayModeIndex(modeIndex) {
  state.playMode = modeIndex;
  if (iconLoop) iconLoop.style.display = modeIndex === 0 ? 'block' : 'none';
  if (iconOne) iconOne.style.display = modeIndex === 1 ? 'block' : 'none';
  if (iconShuffle) iconShuffle.style.display = modeIndex === 2 ? 'block' : 'none';
  resetShuffle();
  if (modeIndex === 2 && state.songs.length > 0 && state.currentIndex >= 0) {
    syncShuffleCurrent(state.currentIndex);
  }
  syncAudioPrefetchQueue();
  saveStateOnChange();
}

async function executeHostAction(pluginId, method, params = {}) {
  switch (method) {
    case 'player.getState': {
      const current = state.songs[state.currentIndex] || null;
      const effectiveDuration =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : Number.isFinite(current?.duration) && current.duration > 0
            ? current.duration
            : 0;
      return {
        playing: !audio.paused,
        currentTimeSec: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
        durationSec: effectiveDuration,
        volume: audio.volume,
        playMode: PLAY_MODE_NAMES[state.playMode] || 'loop',
        currentIndex: state.currentIndex,
        queueLength: state.songs.length,
        track: toHostTrackSummary(current),
      };
    }
    case 'player.play': {
      if (state.songs.length > 0) {
        resumeOrPlayCurrent();
        saveStateOnChange();
      }
      return true;
    }
    case 'player.pause': {
      if (!audio.paused) {
        pausePlayback();
        saveStateOnChange();
      }
      return true;
    }
    case 'player.toggle': {
      if (state.songs.length > 0) {
        togglePlayPause();
        saveStateOnChange();
      }
      return true;
    }
    case 'player.next': {
      playNext(false);
      return true;
    }
    case 'player.prev': {
      playPrev();
      return true;
    }
    case 'player.seek': {
      const target = Number(params.seconds);
      const current = state.songs[state.currentIndex] || null;
      const effectiveDuration =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : Number.isFinite(current?.duration) && current.duration > 0
            ? current.duration
            : 0;
      if (Number.isFinite(target) && target >= 0 && effectiveDuration > 0) {
        const clamped = Math.min(effectiveDuration, Math.max(0, target));
        if (!audio.src || audio.readyState === 0) {
          resumeOrPlayCurrent({ seekToSec: clamped });
        } else {
          audio.currentTime = clamped;
        }
        updateProgressStyle((clamped / effectiveDuration) * 100);
        if (currentTimeEl) currentTimeEl.innerText = formatTime(clamped);
        syncLyrics(clamped);
        pushTaskbarPlayback(true);
        saveStateOnChange();
      }
      return true;
    }
    case 'player.setVolume': {
      const vol = Math.min(1, Math.max(0, Number(params.volume)));
      if (Number.isFinite(vol)) {
        audio.volume = vol;
        if (volumeHud) volumeHud.innerText = t('hud.volume', { n: Math.round(vol * 100) });
        saveStateOnChange();
      }
      return true;
    }
    case 'player.setPlayMode': {
      const idx = PLAY_MODE_NAMES.indexOf(params.mode);
      if (idx >= 0) applyPlayModeIndex(idx);
      return true;
    }
    case 'queue.get': {
      return {
        activeQueue: { ...(state.activeQueue || { type: 'library' }) },
        sortMode: state.sortMode,
        currentIndex: state.currentIndex,
        tracks: state.songs.map(toHostTrackSummary).filter(Boolean),
      };
    }
    case 'queue.playTracks': {
      const tracks = Array.isArray(params.tracks) ? params.tracks : [];
      if (tracks.length === 0) return false;
      const pluginTracks = tracks.filter((s) => s?.path?.startsWith('dream-track://'));
      if (pluginTracks.length > 0) window.dreamApi.plugins?.registerTracks(pluginTracks);
      const activeQueue = params.queueId
        ? {
            type: 'online-playlist',
            pluginId,
            id: params.queueId,
            ...(params.queueTitle ? { title: params.queueTitle } : {}),
          }
        : { type: 'custom' };
      setQueue(tracks, activeQueue);
      const startIndex = Number.isInteger(params.startIndex)
        ? Math.max(0, Math.min(tracks.length - 1, params.startIndex))
        : 0;
      playSong(startIndex);
      return true;
    }
    case 'queue.playTrack': {
      if (!params.track) return false;
      playSingleTrackInQueue(params.track);
      return true;
    }
    case 'queue.insertNext': {
      if (!params.track) return 'invalid';
      if (params.track.path?.startsWith('dream-track://')) {
        window.dreamApi.plugins?.registerTracks([params.track]);
      }
      return moveSongToNext(params.track);
    }
    case 'queue.append': {
      const tracks = Array.isArray(params.tracks) ? params.tracks : [];
      const pluginTracks = tracks.filter((s) => s?.path?.startsWith('dream-track://'));
      if (pluginTracks.length > 0) window.dreamApi.plugins?.registerTracks(pluginTracks);
      if (
        state.activeQueue?.type === 'online-playlist' &&
        state.activeQueue.pluginId === pluginId &&
        state.activeQueue.id
      ) {
        return appendToOnlinePlaylistQueue(pluginId, state.activeQueue.id, tracks);
      }
      return appendSongsToQueue(tracks);
    }
    case 'queue.remove': {
      const target = params.target;
      if (typeof target === 'number' && Number.isInteger(target)) {
        const song = state.songs[target];
        if (!song) return false;
        return removeSongFromQueue(song, target) === 'removed';
      }
      if (typeof target === 'string' && target) {
        const idx = state.songs.findIndex((s) => s.path === target);
        if (idx < 0) return false;
        return removeSongFromQueue(state.songs[idx], idx) === 'removed';
      }
      return false;
    }
    case 'queue.clear': {
      setQueue([], { type: 'custom' });
      return true;
    }
    default:
      throw Object.assign(new Error(`Unsupported host action: ${method}`), { code: 'UNSUPPORTED' });
  }
}

function getDetailElements() {
  return {
    overlay: document.getElementById('pluginDetailOverlay'),
    title: document.getElementById('pluginDetailTitle'),
    subtitle: document.getElementById('pluginDetailSubtitle'),
    source: document.getElementById('pluginDetailSource'),
    body: document.getElementById('pluginDetailBody'),
    actions: document.getElementById('pluginDetailActions'),
    btnClose: document.getElementById('btnPluginDetailClose'),
  };
}

export function isPluginDetailOpen() {
  const { overlay } = getDetailElements();
  return Boolean(overlay && overlay.classList.contains('open'));
}

export function closePluginDetail() {
  const { overlay } = getDetailElements();
  if (!overlay) return;
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  activeDetailPluginId = null;
}

function formatPluginErrorText(err) {
  if (!err) return t('plugins.err.INTERNAL_ERROR');
  if (err.code) {
    const key = `plugins.err.${err.code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return err.message || String(err);
}

export function openPluginDetail({ pluginId, pluginName, panel }) {
  const { overlay, title, subtitle, source, body, actions } = getDetailElements();
  if (!overlay || !body || !panel) return;

  activeDetailPluginId = pluginId;
  if (title) title.textContent = panel.title || '';
  if (subtitle) {
    subtitle.textContent = panel.subtitle || '';
    subtitle.hidden = !panel.subtitle;
  }
  if (source) {
    source.textContent = pluginName || pluginId || '';
    source.hidden = !(pluginName || pluginId);
  }

  const frag = document.createDocumentFragment();
  for (const block of panel.blocks || []) {
    if (!block || !ALLOWED_DETAIL_BLOCK_TYPES.has(block.type)) continue;
    const sec = document.createElement('section');
    sec.className = `plugin-detail-block is-${block.type}`;

    if (block.heading) {
      const h = document.createElement('h3');
      h.className = 'plugin-detail-heading';
      h.textContent = block.heading;
      sec.appendChild(h);
    }

    if (block.type === 'text') {
      const p = document.createElement('p');
      p.className = 'plugin-detail-text';
      p.textContent = block.text;
      sec.appendChild(p);
    } else if (block.type === 'kv') {
      const grid = document.createElement('div');
      grid.className = 'plugin-detail-kv';
      for (const item of block.items || []) {
        const cell = document.createElement('div');
        cell.className = 'plugin-detail-kv-item';
        cell.innerHTML = `<span class="plugin-detail-kv-k">${escapeHtml(item.key)}</span><span class="plugin-detail-kv-v">${escapeHtml(item.value)}</span>`;
        grid.appendChild(cell);
      }
      sec.appendChild(grid);
    } else if (block.type === 'list') {
      const ul = document.createElement('ul');
      ul.className = 'plugin-detail-list';
      for (const item of block.items || []) {
        const li = document.createElement('li');
        li.className = `plugin-detail-list-item${item.actionId ? ' is-clickable' : ''}`;
        const head = document.createElement('div');
        head.className = 'plugin-detail-list-head';
        const titleEl = document.createElement('span');
        titleEl.className = 'plugin-detail-list-title';
        titleEl.textContent = item.title;
        head.appendChild(titleEl);
        if (item.meta) {
          const metaEl = document.createElement('span');
          metaEl.className = 'plugin-detail-list-meta';
          metaEl.textContent = item.meta;
          head.appendChild(metaEl);
        }
        li.appendChild(head);
        if (item.subtitle) {
          const subEl = document.createElement('div');
          subEl.className = 'plugin-detail-list-sub';
          subEl.textContent = item.subtitle;
          li.appendChild(subEl);
        }
        if (item.body) {
          const bodyEl = document.createElement('p');
          bodyEl.className = 'plugin-detail-list-body';
          bodyEl.textContent = item.body;
          li.appendChild(bodyEl);
        }
        if (item.actionId) {
          let pending = false;
          li.onclick = async () => {
            if (pending) return;
            pending = true;
            li.classList.add('is-busy');
            try {
              const res = await window.dreamApi.plugins.invokeDetailAction(
                pluginId,
                item.actionId,
                item.actionPayload
              );
              if (res && !res.ok) {
                showSyncToast(t('plugins.actionFailed', { msg: formatPluginErrorText(res.error) }));
              }
            } catch (err) {
              showSyncToast(t('plugins.actionFailed', { msg: formatPluginErrorText(err) }));
            } finally {
              pending = false;
              li.classList.remove('is-busy');
            }
          };
        }
        ul.appendChild(li);
      }
      sec.appendChild(ul);
    } else if (block.type === 'tracks') {
      const ul = document.createElement('ul');
      ul.className = 'plugin-detail-tracks';
      (block.tracks || []).forEach((song, idx) => {
        const li = document.createElement('li');
        li.className = 'plugin-detail-track';
        li.innerHTML = `
          <span class="plugin-detail-track-idx">${idx + 1}</span>
          <div class="plugin-detail-track-meta">
            <div class="plugin-detail-track-title">${escapeHtml(song.title || '')}</div>
            <div class="plugin-detail-track-sub">${escapeHtml(song.artist || '')}${song.album ? ` · ${escapeHtml(song.album)}` : ''}</div>
          </div>`;
        li.onclick = (e) => {
          if (e.detail === 0) return;
          playSingleTrackInQueue(song);
        };
        li.oncontextmenu = (e) => {
          e.preventDefault();
          if (song?.path?.startsWith('dream-track://')) {
            window.dreamApi.plugins?.registerTracks([song]);
          }
          openContextMenu(e.clientX, e.clientY, song, -1);
        };
        ul.appendChild(li);
      });
      sec.appendChild(ul);
    }

    frag.appendChild(sec);
  }
  body.replaceChildren(frag);

  if (actions) {
    const actFrag = document.createDocumentFragment();
    const list = Array.isArray(panel.actions) ? panel.actions : [];
    for (const act of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `plugin-detail-action-btn${act.primary ? ' primary' : ''}`;
      btn.textContent = act.label;
      btn.onclick = async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const res = await window.dreamApi.plugins.invokeDetailAction(pluginId, act.id);
          if (res && !res.ok) {
            showSyncToast(t('plugins.actionFailed', { msg: formatPluginErrorText(res.error) }));
          }
        } catch (err) {
          showSyncToast(t('plugins.actionFailed', { msg: formatPluginErrorText(err) }));
        } finally {
          btn.disabled = false;
        }
      };
      actFrag.appendChild(btn);
    }
    actions.replaceChildren(actFrag);
    actions.hidden = list.length === 0;
  }

  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
}

function applyContributions(next) {
  const data = next && typeof next === 'object' ? next : {};
  state.pluginContributions = {
    contextMenu: Array.isArray(data.contextMenu) ? data.contextMenu : [],
    drawerSections: Array.isArray(data.drawerSections) ? data.drawerSections : [],
    commands: Array.isArray(data.commands) ? data.commands : [],
    eqPresets: Array.isArray(data.eqPresets) ? data.eqPresets : [],
  };
  window.dispatchEvent(new CustomEvent('dreamisle:plugin-contributions-changed'));
}

export function initPluginBridge() {
  if (initialized) return;
  initialized = true;

  const { overlay, btnClose } = getDetailElements();
  if (btnClose) btnClose.addEventListener('click', closePluginDetail);
  if (overlay) {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closePluginDetail();
    });
  }

  window.dreamApi.playlists?.onChanged((list) => {
    if (Array.isArray(list)) {
      state.playlists = list;
      renderPlaylistsList();
    }
  });

  if (!window.dreamApi.plugins) return;

  window.dreamApi.plugins.onHostExec(async ({ reqId, pluginId, method, params }) => {
    try {
      const result = await executeHostAction(pluginId, method, params);
      window.dreamApi.plugins.replyHostExec({ reqId, ok: true, result });
    } catch (err) {
      window.dreamApi.plugins.replyHostExec({
        reqId,
        ok: false,
        error: { code: err?.code || 'INTERNAL_ERROR', message: err?.message || String(err) },
      });
    }
  });

  const closeDetailIfPluginStopped = () => {
    if (!activeDetailPluginId) return;
    const stillRunning = (state.plugins || []).some(
      (p) => p.id === activeDetailPluginId && p.enabled && p.status === 'running'
    );
    if (!stillRunning) closePluginDetail();
  };

  window.dreamApi.plugins.onContributionsChanged((data) => {
    applyContributions(data);
    closeDetailIfPluginStopped();
  });

  window.addEventListener('dreamisle:plugins-changed', closeDetailIfPluginStopped);

  window.dreamApi.plugins.onUiToast((payload) => {
    if (payload?.message) showSyncToast(payload.message);
  });

  window.dreamApi.plugins.onUiDetail((payload) => {
    if (payload?.panel) openPluginDetail(payload);
  });

  // 启动后非阻塞拉取当前聚合扩展贡献（零插件时为空对象）
  window.dreamApi.plugins
    .getContributions()
    .then(applyContributions)
    .catch(() => {});
}
