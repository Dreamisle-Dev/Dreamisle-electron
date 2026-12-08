// 在线音源探索与搜索浮层（按需懒加载，仅在启用至少一个 music-source 插件后展示入口）。
import { t } from '../../shared/i18n.js';
import { state } from './state.js';
import {
  playlistDrawer,
  playlistsDrawer,
  statsOverlay,
  helpOverlayEl,
  settingsOverlay,
} from './dom.js';
import { escapeHtml, formatTime, showSyncToast } from './helpers.js';
import { appendToOnlinePlaylistQueue, playSingleTrackInQueue, setQueue } from './playlist.js';
import { playSong } from './playback.js';
import { openContextMenu } from './playlists.js';
import {
  closeAlbums,
  closeLyricStage,
  closeSettings,
  closeStats,
  toggleSettings,
} from './lazy-overlays.js';

const PLAYLIST_PAGE_SIZE = 200;

const FALLBACK_GRADIENTS = [
  'linear-gradient(145deg, #4e3b8c, #241a3e)',
  'linear-gradient(145deg, #8c3853, #3a1929)',
  'linear-gradient(145deg, #285966, #142a32)',
  'linear-gradient(145deg, #8f552b, #382214)',
  'linear-gradient(145deg, #2f5c49, #162b23)',
  'linear-gradient(145deg, #374a7a, #19223a)',
];

const ICON_NOTE = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;

let bound = false;
let activePluginId = null;
// 空搜索词：'explore' | 'myPlaylists'；有搜索词：'tracks' | 'albums' | 'playlists'
let activeTab = 'explore';
let searchQuery = '';
let searchTimer = null;
let loadSeq = 0;
let viewSeq = 0;
let detailLoadInFlight = false;

// 视图记忆：关闭浮层后保留上次浏览位置与内容，再次打开无需强制重置回首页
let hasLoadedView = false;
let loadedPluginId = null;
let savedScrollTop = 0;

// 列表与分页状态
let currentPage = 1;
let currentHasMore = false;
let currentItems = [];
// 专辑 / 歌单钻取详情态：{ kind: 'album' | 'playlist', id, title, subtitle, tracks, page, hasMore }
let detailView = null;

function getEl(id) {
  return document.getElementById(id);
}

function getEnabledSourcePlugins() {
  return (state.plugins || []).filter(
    (p) =>
      p.enabled &&
      !p.invalid &&
      p.status !== 'crashed' &&
      Array.isArray(p.manifest?.capabilities) &&
      p.manifest.capabilities.includes('music-source')
  );
}

function pickGradient(seed) {
  let hash = 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) | 0;
  return FALLBACK_GRADIENTS[Math.abs(hash) % FALLBACK_GRADIENTS.length];
}

function formatErr(err) {
  if (!err) return t('plugins.err.INTERNAL_ERROR');
  if (err.code) {
    const key = `plugins.err.${err.code}`;
    const msg = t(key);
    if (msg !== key) return msg;
  }
  return err.message || t('plugins.err.INTERNAL_ERROR');
}

export function isOnlineExploreOpen() {
  const overlay = getEl('onlineOverlay');
  return Boolean(overlay && overlay.classList.contains('open'));
}

export function closeOnlineExplore() {
  const overlay = getEl('onlineOverlay');
  if (!overlay || !overlay.classList.contains('open')) return;
  const scrollEl = document.querySelector('#onlineOverlay .online-scroll');
  if (scrollEl) savedScrollTop = scrollEl.scrollTop;
  clearTimeout(searchTimer);
  searchTimer = null;
  document.body.classList.remove('online-open');
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  window.dispatchEvent(new Event('dreamisle:online-closed'));
}

export function openOnlineExplore({ forceReload = false } = {}) {
  const overlay = getEl('onlineOverlay');
  if (!overlay || state.isMiniMode) return;
  if (playlistDrawer) playlistDrawer.classList.remove('open');
  if (playlistsDrawer) playlistsDrawer.classList.remove('open');
  if (helpOverlayEl) helpOverlayEl.classList.remove('open');
  closeStats();
  closeSettings();
  closeAlbums();
  closeLyricStage();
  window.dispatchEvent(new Event('dreamisle:online-opened'));

  document.body.classList.add('online-open');
  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');

  const sources = ensureActivePlugin();
  const contentEl = getEl('onlineContent');
  const canReuseView =
    !forceReload &&
    hasLoadedView &&
    loadedPluginId === activePluginId &&
    sources.length > 0 &&
    Boolean(contentEl && contentEl.childElementCount > 0);

  if (canReuseView) {
    renderSourcePills(sources);
    renderModeTabs();
    syncPlayingRowHighlight();
    const scrollEl = document.querySelector('#onlineOverlay .online-scroll');
    if (scrollEl) scrollEl.scrollTop = savedScrollTop;
    pumpCoverJobs();
    return;
  }

  syncSourcesAndLoad();
}

export function toggleOnlineExplore() {
  if (isOnlineExploreOpen()) closeOnlineExplore();
  else openOnlineExplore();
}

function ensureActivePlugin() {
  const sources = getEnabledSourcePlugins();
  if (sources.length === 0) {
    activePluginId = null;
    return sources;
  }
  if (!sources.some((p) => p.id === activePluginId)) {
    activePluginId = sources[0].id;
    detailView = null;
  }
  return sources;
}

function renderSourcePills(sources) {
  const tabsEl = getEl('onlineSourceTabs');
  if (!tabsEl) return;
  const frag = document.createDocumentFragment();
  for (const src of sources) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `online-source-pill${src.id === activePluginId ? ' active' : ''}`;
    btn.dataset.pluginId = src.id;
    btn.textContent = src.manifest?.name || src.id;
    frag.appendChild(btn);
  }
  tabsEl.replaceChildren(frag);
}

function renderModeTabs() {
  const modeBar = getEl('onlineModeTabs');
  const detailBar = getEl('onlineDetailBar');
  if (!modeBar || !detailBar) return;

  if (detailView) {
    modeBar.hidden = true;
    detailBar.hidden = false;
    const titleEl = getEl('onlineDetailTitle');
    const subEl = getEl('onlineDetailSub');
    if (titleEl) titleEl.textContent = detailView.title || '';
    if (subEl) subEl.textContent = detailView.subtitle || '';
    return;
  }

  detailBar.hidden = true;
  modeBar.hidden = false;

  const hasQuery = searchQuery.trim().length > 0;
  const tabs = hasQuery
    ? [
        { id: 'tracks', label: t('online.tabTracks') },
        { id: 'albums', label: t('online.tabAlbums') },
        { id: 'playlists', label: t('online.tabPlaylists') },
      ]
    : [
        { id: 'explore', label: t('online.tabExplore') },
        { id: 'myPlaylists', label: t('online.tabMyPlaylists') },
      ];

  if (!tabs.some((tab) => tab.id === activeTab)) {
    activeTab = tabs[0].id;
  }

  const frag = document.createDocumentFragment();
  for (const tab of tabs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `online-mode-tab${tab.id === activeTab ? ' active' : ''}`;
    btn.dataset.tab = tab.id;
    btn.textContent = tab.label;
    frag.appendChild(btn);
  }
  modeBar.replaceChildren(frag);
}

function renderStatusBox(message, { showSettingsBtn = false } = {}) {
  hasLoadedView = false;
  const contentEl = getEl('onlineContent');
  const loadMoreBtn = getEl('btnOnlineLoadMore');
  if (loadMoreBtn) loadMoreBtn.hidden = true;
  if (!contentEl) return;

  const box = document.createElement('div');
  box.className = 'online-empty';
  box.innerHTML = `<p>${escapeHtml(message)}</p>`;
  if (showSettingsBtn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'albums-action-btn';
    btn.textContent = t('online.openSettings');
    btn.onclick = () => {
      closeOnlineExplore();
      toggleSettings();
    };
    box.appendChild(btn);
  }
  contentEl.replaceChildren(box);
}

// 可见区封面懒加载 + 有界并发池（避免大歌单瞬间并发 50+ 封面拉取触发上游限流或超时）
const MAX_ONLINE_COVER_CONCURRENCY = 6;
let activeCoverJobs = 0;
const pendingCoverJobs = [];
const observedCoverMeta = new WeakMap();
let coverObserver = null;

function resetCoverLoader() {
  pendingCoverJobs.length = 0;
  if (coverObserver) {
    coverObserver.disconnect();
    coverObserver = null;
  }
}

function pumpCoverJobs() {
  if (!isOnlineExploreOpen()) return;
  while (activeCoverJobs < MAX_ONLINE_COVER_CONCURRENCY && pendingCoverJobs.length > 0) {
    const job = pendingCoverJobs.shift();
    if (!job || job.seq !== viewSeq || !job.imgEl.isConnected) continue;
    activeCoverJobs++;
    Promise.resolve()
      .then(job.run)
      .then((url) => {
        if (job.seq !== viewSeq || !url || !job.imgEl.isConnected) return;
        job.imgEl.src = url;
        job.imgEl.classList.add('loaded');
      })
      .catch(() => {})
      .finally(() => {
        activeCoverJobs--;
        pumpCoverJobs();
      });
  }
}

function ensureCoverObserver() {
  if (coverObserver) return coverObserver;
  const scrollRoot = document.querySelector('#onlineOverlay .online-scroll');
  coverObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const imgEl = entry.target;
        coverObserver.unobserve(imgEl);
        const job = observedCoverMeta.get(imgEl);
        if (!job || job.seq !== viewSeq) continue;
        observedCoverMeta.delete(imgEl);
        pendingCoverJobs.push(job);
      }
      pumpCoverJobs();
    },
    { root: scrollRoot || null, rootMargin: '220px 0px' }
  );
  return coverObserver;
}

function scheduleCoverHydration(imgEl, seq, run) {
  if (!imgEl) return;
  const job = { imgEl, seq, run };
  observedCoverMeta.set(imgEl, job);
  ensureCoverObserver().observe(imgEl);
}

function hydrateTrackCover(imgEl, songPath, seq) {
  if (!imgEl || !songPath) return;
  scheduleCoverHydration(imgEl, seq, () => window.dreamApi.getCoverThumb(songPath, 160));
}

function hydrateArtworkCover(imgEl, pluginId, artworkUrl, seq) {
  if (!imgEl || !pluginId || !artworkUrl || !window.dreamApi.plugins?.getArtworkThumb) return;
  scheduleCoverHydration(imgEl, seq, () =>
    window.dreamApi.plugins.getArtworkThumb(pluginId, artworkUrl, 320)
  );
}

function playOnlineSelection(tracks, clickedSong, { mode = 'single', queueMeta = null } = {}) {
  if (!clickedSong) return;

  if (mode === 'single') {
    // 搜索单曲点击：插播到当前队列并立即播放，不冲毁正在听的歌单/专辑队列
    playSingleTrackInQueue(clickedSong);
    closeOnlineExplore();
    return;
  }

  if (!Array.isArray(tracks) || tracks.length === 0) return;
  window.dreamApi.plugins?.registerTracks(tracks);

  if (mode === 'album' && queueMeta?.key) {
    // 在线专辑使用与 3D 专辑墙一致的 plugin:<id>:album:<albumId> 队列标识，两侧状态完全同步
    setQueue(tracks, { type: 'album', key: queueMeta.key });
  } else {
    setQueue(tracks, {
      type: 'online-playlist',
      pluginId: queueMeta?.pluginId || activePluginId || '',
      id: queueMeta?.id || 'online',
      title: queueMeta?.title || '',
    });
  }

  const targetIdx = state.songs.findIndex((s) => s.path === clickedSong.path);
  playSong(targetIdx >= 0 ? targetIdx : 0);
  closeOnlineExplore();
}

function appendTrackRows(
  list,
  tracks,
  coverSeq,
  {
    startIndex = 0,
    mode = 'single',
    queueMeta = null,
    getAllTracks = null,
    getQueueOpts = null,
  } = {}
) {
  const currentPlayingPath = state.songs[state.currentIndex]?.path || null;
  const frag = document.createDocumentFragment();

  tracks.forEach((song, offset) => {
    const idx = startIndex + offset;
    const li = document.createElement('li');
    li.className = `online-track-row${currentPlayingPath === song.path ? ' active' : ''}`;
    li.dataset.trackIndex = String(idx);
    li.dataset.path = song.path;
    li.draggable = true;
    const dur =
      Number.isFinite(song.duration) && song.duration > 0 ? formatTime(song.duration) : '';

    li.innerHTML = `
      <span class="online-track-num">${idx + 1}</span>
      <span class="online-track-thumb" style="background: ${pickGradient(song.path)}">
        <img alt="" loading="lazy" />
      </span>
      <div class="online-track-main">
        <div class="online-track-title">${escapeHtml(song.title)}</div>
        <div class="online-track-sub">${escapeHtml(song.artist)}${
          song.album ? ` · ${escapeHtml(song.album)}` : ''
        }</div>
      </div>
      <span class="online-track-dur">${escapeHtml(dur)}</span>
    `;

    hydrateTrackCover(li.querySelector('img'), song.path, coverSeq);

    li.addEventListener('dragstart', (e) => {
      window.dreamApi.plugins?.registerTracks([song]);
      state.dragSong = song;
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', song.path);
    });
    li.addEventListener('dragend', () => {
      if (state.dragSong === song) state.dragSong = null;
    });

    li.addEventListener('click', (e) => {
      if (e.detail === 0) return;
      const resolvedTracks = typeof getAllTracks === 'function' ? getAllTracks() : tracks;
      const resolvedOpts =
        typeof getQueueOpts === 'function' ? getQueueOpts() : { mode, queueMeta };
      playOnlineSelection(resolvedTracks, song, resolvedOpts);
    });

    li.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      window.dreamApi.plugins?.registerTracks([song]);
      openContextMenu(e.clientX, e.clientY, song, -1);
    });

    frag.appendChild(li);
  });

  list.appendChild(frag);
}

function createTrackListEl(tracks, coverSeq, opts = {}) {
  const list = document.createElement('ul');
  list.className = 'online-track-list';
  appendTrackRows(list, tracks, coverSeq, opts);
  return list;
}

function appendMediaCards(grid, kind, items, pluginId, coverSeq) {
  const frag = document.createDocumentFragment();
  for (const item of items) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'online-media-card';
    const subParts = [];
    if (kind === 'albums' && item.artist) subParts.push(item.artist);
    if (kind === 'playlists' && item.creator) subParts.push(item.creator);
    if (Number.isInteger(item.trackCount) && item.trackCount > 0) {
      subParts.push(t('online.trackCount', { n: item.trackCount }));
    }

    card.innerHTML = `
      <span class="online-media-cover" style="background: ${pickGradient(item.id)}">
        <span class="online-media-fallback">${ICON_NOTE}</span>
        <img alt="" loading="lazy" />
      </span>
      <span class="online-media-title">${escapeHtml(item.title)}</span>
      <span class="online-media-sub">${escapeHtml(subParts.join(' · '))}</span>
    `;

    if (item.artworkUrl) {
      hydrateArtworkCover(card.querySelector('img'), pluginId, item.artworkUrl, coverSeq);
    }

    card.addEventListener('click', () => {
      openMediaDetail(kind === 'albums' ? 'album' : 'playlist', item);
    });

    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

function createMediaCardGridEl(kind, items, pluginId, coverSeq) {
  const grid = document.createElement('div');
  grid.className = 'online-card-grid';
  appendMediaCards(grid, kind, items, pluginId, coverSeq);
  return grid;
}

function syncPlayingRowHighlight() {
  const contentEl = getEl('onlineContent');
  if (!contentEl) return;
  const currentPath = state.songs[state.currentIndex]?.path || null;
  const rows = contentEl.querySelectorAll('.online-track-row');
  if (rows.length === 0) return;

  rows.forEach((row) => {
    row.classList.toggle('active', Boolean(currentPath && row.dataset.path === currentPath));
  });
}

function detailQueueOpts() {
  if (!detailView) return { mode: 'single', queueMeta: null };
  if (detailView.kind === 'album') {
    return {
      mode: 'album',
      queueMeta: { key: `plugin:${activePluginId}:album:${detailView.id}` },
    };
  }
  return {
    mode: 'playlist',
    queueMeta: {
      pluginId: activePluginId,
      id: detailView.id,
      title: detailView.title,
      page: detailView.page,
      hasMore: detailView.hasMore,
    },
  };
}

async function openMediaDetail(kind, item) {
  const pluginId = activePluginId;
  if (!pluginId || !item?.id) return;
  const seq = ++loadSeq;
  const coverSeq = ++viewSeq;
  resetCoverLoader();
  const targetDetail = {
    kind,
    id: item.id,
    title: item.title || '',
    subtitle: kind === 'album' ? item.artist || '' : item.creator || '',
    tracks: [],
    page: 1,
    hasMore: false,
  };
  detailView = targetDetail;
  detailLoadInFlight = true;
  renderModeTabs();
  renderStatusBox(t('online.loading'));

  let res = null;
  try {
    res =
      kind === 'album'
        ? await window.dreamApi.plugins.getAlbumTracks(pluginId, item.id)
        : await window.dreamApi.plugins.getPlaylistTracks(pluginId, item.id, 1, PLAYLIST_PAGE_SIZE);
  } catch (err) {
    res = { ok: false, error: { message: err?.message || String(err) } };
  } finally {
    if (seq === loadSeq) detailLoadInFlight = false;
  }

  if (seq !== loadSeq || detailView !== targetDetail) return;
  if (!res?.ok) {
    renderStatusBox(formatErr(res?.error));
    return;
  }

  if (kind === 'album') {
    detailView.tracks = res.data?.tracks || [];
    detailView.hasMore = false;
  } else {
    detailView.tracks = res.data?.tracks?.items || [];
    detailView.hasMore = res.data?.tracks?.hasMore === true;
  }

  const contentEl = getEl('onlineContent');
  const loadMoreBtn = getEl('btnOnlineLoadMore');
  if (!contentEl) return;

  if (detailView.tracks.length === 0) {
    renderStatusBox(t('online.noResults'));
    return;
  }

  contentEl.replaceChildren(
    createTrackListEl(detailView.tracks, coverSeq, {
      getAllTracks: () =>
        detailView === targetDetail ? targetDetail.tracks : detailView?.tracks || [],
      getQueueOpts: detailQueueOpts,
    })
  );
  hasLoadedView = true;
  loadedPluginId = pluginId;
  savedScrollTop = 0;
  const scrollEl = document.querySelector('#onlineOverlay .online-scroll');
  if (scrollEl) scrollEl.scrollTop = 0;
  if (loadMoreBtn) loadMoreBtn.hidden = !detailView.hasMore;
}

async function loadActiveView({ append = false } = {}) {
  const sources = ensureActivePlugin();
  renderSourcePills(sources);
  renderModeTabs();

  if (sources.length === 0 || !activePluginId) {
    renderStatusBox(t('online.noSources'), { showSettingsBtn: true });
    return;
  }

  const seq = ++loadSeq;
  const coverSeq = append ? viewSeq : ++viewSeq;
  if (!append) resetCoverLoader();
  const contentEl = getEl('onlineContent');
  const loadMoreBtn = getEl('btnOnlineLoadMore');
  if (!contentEl) return;

  if (!append) {
    currentPage = 1;
    currentHasMore = false;
    currentItems = [];
    renderStatusBox(t('online.loading'));
  } else if (loadMoreBtn) {
    loadMoreBtn.disabled = true;
  }

  const query = searchQuery.trim();
  const pluginId = activePluginId;

  try {
    if (!query && activeTab === 'explore') {
      const res = await window.dreamApi.plugins.getHome(pluginId);
      if (seq !== loadSeq) return;
      if (!res?.ok) {
        renderStatusBox(formatErr(res?.error));
        return;
      }
      const sections = res.data || [];
      if (sections.length === 0) {
        renderStatusBox(t('online.emptyExplore'));
        return;
      }
      const frag = document.createDocumentFragment();
      for (const sec of sections) {
        if (!sec?.items?.length) continue;
        const secWrap = document.createElement('section');
        secWrap.className = 'online-section';
        const heading = document.createElement('h3');
        heading.className = 'online-section-title';
        heading.textContent = sec.title;
        secWrap.appendChild(heading);

        if (sec.kind === 'tracks') {
          secWrap.appendChild(
            createTrackListEl(sec.items, coverSeq, {
              mode: 'playlist',
              queueMeta: {
                pluginId,
                id: `section:${sec.id || sec.title}`,
                title: sec.title || '',
                hasMore: false,
              },
            })
          );
        } else {
          secWrap.appendChild(createMediaCardGridEl(sec.kind, sec.items, pluginId, coverSeq));
        }
        frag.appendChild(secWrap);
      }
      if (frag.childElementCount === 0) {
        renderStatusBox(t('online.emptyExplore'));
        return;
      }
      contentEl.replaceChildren(frag);
      hasLoadedView = true;
      loadedPluginId = pluginId;
      if (loadMoreBtn) loadMoreBtn.hidden = true;
      return;
    }

    if (!query && activeTab === 'myPlaylists') {
      const res = await window.dreamApi.plugins.getUserPlaylists(pluginId);
      if (seq !== loadSeq) return;
      if (!res?.ok) {
        renderStatusBox(formatErr(res?.error), {
          showSettingsBtn: res?.error?.code === 'AUTH_REQUIRED',
        });
        return;
      }
      const playlists = res.data || [];
      if (playlists.length === 0) {
        renderStatusBox(t('online.emptyUserPlaylists'), { showSettingsBtn: true });
        return;
      }
      contentEl.replaceChildren(createMediaCardGridEl('playlists', playlists, pluginId, coverSeq));
      hasLoadedView = true;
      loadedPluginId = pluginId;
      if (loadMoreBtn) loadMoreBtn.hidden = true;
      return;
    }

    // 搜索视图：单曲 / 专辑 / 歌单
    const nextPage = append ? currentPage + 1 : 1;
    const type = activeTab === 'albums' || activeTab === 'playlists' ? activeTab : 'tracks';
    const res = await window.dreamApi.plugins.search(pluginId, {
      type,
      query,
      page: nextPage,
      pageSize: 30,
    });
    if (seq !== loadSeq) return;
    if (!res?.ok) {
      if (append) {
        showSyncToast(formatErr(res?.error));
      } else {
        renderStatusBox(formatErr(res?.error));
      }
      return;
    }

    const pageItems = res.data?.items || [];
    const prevCount = currentItems.length;
    currentPage = nextPage;
    currentHasMore = res.data?.hasMore === true;
    currentItems = append ? [...currentItems, ...pageItems] : pageItems;

    if (currentItems.length === 0) {
      renderStatusBox(t('online.noResults'));
      return;
    }

    if (append) {
      if (type === 'tracks') {
        const existingList = contentEl.querySelector('.online-track-list');
        if (existingList) {
          appendTrackRows(existingList, pageItems, coverSeq, {
            startIndex: prevCount,
            mode: 'single',
          });
        } else {
          contentEl.replaceChildren(createTrackListEl(currentItems, coverSeq, { mode: 'single' }));
        }
      } else {
        const existingGrid = contentEl.querySelector('.online-card-grid');
        if (existingGrid) {
          appendMediaCards(existingGrid, type, pageItems, pluginId, coverSeq);
        } else {
          contentEl.replaceChildren(createMediaCardGridEl(type, currentItems, pluginId, coverSeq));
        }
      }
    } else if (type === 'tracks') {
      contentEl.replaceChildren(createTrackListEl(currentItems, coverSeq, { mode: 'single' }));
    } else {
      contentEl.replaceChildren(createMediaCardGridEl(type, currentItems, pluginId, coverSeq));
    }
    hasLoadedView = true;
    loadedPluginId = pluginId;

    if (loadMoreBtn) {
      loadMoreBtn.hidden = !currentHasMore;
      loadMoreBtn.disabled = false;
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    if (append) {
      showSyncToast(formatErr(err));
    } else {
      renderStatusBox(formatErr(err));
    }
  } finally {
    if (seq === loadSeq && loadMoreBtn) loadMoreBtn.disabled = false;
  }
}

async function loadMoreDetailPlaylist() {
  const targetDetail = detailView;
  const pluginId = activePluginId;
  if (!targetDetail || targetDetail.kind !== 'playlist' || !targetDetail.hasMore || !pluginId)
    return;
  const seq = ++loadSeq;
  const coverSeq = viewSeq;
  const loadMoreBtn = getEl('btnOnlineLoadMore');
  if (loadMoreBtn) loadMoreBtn.disabled = true;

  try {
    const nextPage = targetDetail.page + 1;
    const res = await window.dreamApi.plugins.getPlaylistTracks(
      pluginId,
      targetDetail.id,
      nextPage,
      PLAYLIST_PAGE_SIZE
    );
    if (seq !== loadSeq || detailView !== targetDetail) return;
    if (!res?.ok) {
      showSyncToast(formatErr(res?.error));
      return;
    }

    const added = res.data?.tracks?.items || [];
    const prevCount = targetDetail.tracks.length;
    targetDetail.page = nextPage;
    targetDetail.tracks = [...targetDetail.tracks, ...added];
    targetDetail.hasMore = res.data?.tracks?.hasMore === true;
    // 若该在线歌单正在播放，同步把新加载的一页追加进播放队列
    appendToOnlinePlaylistQueue(pluginId, targetDetail.id, added);

    const contentEl = getEl('onlineContent');
    if (contentEl) {
      const existingList = contentEl.querySelector('.online-track-list');
      if (existingList) {
        appendTrackRows(existingList, added, coverSeq, {
          startIndex: prevCount,
          getAllTracks: () =>
            detailView === targetDetail ? targetDetail.tracks : detailView?.tracks || [],
          getQueueOpts: detailQueueOpts,
        });
      } else {
        contentEl.replaceChildren(
          createTrackListEl(targetDetail.tracks, coverSeq, {
            getAllTracks: () =>
              detailView === targetDetail ? targetDetail.tracks : detailView?.tracks || [],
            getQueueOpts: detailQueueOpts,
          })
        );
      }
    }
    if (loadMoreBtn) loadMoreBtn.hidden = !targetDetail.hasMore;
  } catch (err) {
    if (seq !== loadSeq || detailView !== targetDetail) return;
    showSyncToast(formatErr(err));
  } finally {
    if (seq === loadSeq && loadMoreBtn) loadMoreBtn.disabled = false;
  }
}

function syncSourcesAndLoad() {
  detailView = null;
  loadActiveView({ append: false });
}

export function bindOnlineExploreEvents() {
  if (bound) return;
  bound = true;

  const btnClose = getEl('btnOnlineClose');
  if (btnClose) btnClose.addEventListener('click', closeOnlineExplore);

  const btnRefresh = getEl('btnOnlineRefresh');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => {
      if (detailView) {
        openMediaDetail(detailView.kind, {
          id: detailView.id,
          title: detailView.title,
          artist: detailView.subtitle,
          creator: detailView.subtitle,
        });
      } else {
        loadActiveView({ append: false });
      }
    });
  }

  const sourceTabs = getEl('onlineSourceTabs');
  if (sourceTabs) {
    sourceTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.online-source-pill');
      if (!btn || !btn.dataset.pluginId) return;
      if (btn.dataset.pluginId === activePluginId && !detailView) return;
      activePluginId = btn.dataset.pluginId;
      detailView = null;
      loadActiveView({ append: false });
    });
  }

  const modeTabs = getEl('onlineModeTabs');
  if (modeTabs) {
    modeTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('.online-mode-tab');
      if (!btn || !btn.dataset.tab || btn.dataset.tab === activeTab) return;
      activeTab = btn.dataset.tab;
      loadActiveView({ append: false });
    });
  }

  const searchInput = getEl('onlineSearchInput');
  const clearBtn = getEl('btnOnlineSearchClear');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      if (clearBtn) clearBtn.hidden = searchQuery.length === 0;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        detailView = null;
        activeTab = searchQuery.trim() ? 'tracks' : 'explore';
        loadActiveView({ append: false });
      }, 260);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(searchTimer);
        detailView = null;
        activeTab = searchQuery.trim() ? 'tracks' : 'explore';
        loadActiveView({ append: false });
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      searchQuery = '';
      clearBtn.hidden = true;
      detailView = null;
      activeTab = 'explore';
      loadActiveView({ append: false });
      if (searchInput) searchInput.focus();
    });
  }

  const btnBack = getEl('btnOnlineDetailBack');
  if (btnBack) {
    btnBack.addEventListener('click', () => {
      detailView = null;
      loadActiveView({ append: false });
    });
  }

  const btnPlayAll = getEl('btnOnlinePlayAll');
  if (btnPlayAll) {
    btnPlayAll.addEventListener('click', () => {
      if (!detailView?.tracks?.length) return;
      playOnlineSelection(detailView.tracks, detailView.tracks[0], detailQueueOpts());
    });
  }

  const loadMoreBtn = getEl('btnOnlineLoadMore');
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => {
      if (detailView) loadMoreDetailPlaylist();
      else loadActiveView({ append: true });
    });
  }

  window.addEventListener('dreamisle:albums-opened', closeOnlineExplore);
  window.addEventListener('dreamisle:song-changed', () => {
    if (isOnlineExploreOpen()) syncPlayingRowHighlight();
  });
  window.addEventListener('dreamisle:plugins-changed', () => {
    const sources = getEnabledSourcePlugins();
    if (sources.length === 0) {
      hasLoadedView = false;
      loadedPluginId = null;
      if (isOnlineExploreOpen()) closeOnlineExplore();
      return;
    }
    if (!sources.some((s) => s.id === activePluginId)) {
      hasLoadedView = false;
      loadedPluginId = null;
      if (isOnlineExploreOpen()) syncSourcesAndLoad();
    } else if (isOnlineExploreOpen()) {
      renderSourcePills(sources);
      // 若打开浮层时插件还在启动中导致首次加载失败，待其切到 running 后自动补拉；
      // 正在浏览或加载专辑/歌单详情时切勿用主页视图覆盖详情页。
      const curPlugin = sources.find((s) => s.id === activePluginId);
      if (!detailView && !detailLoadInFlight && !hasLoadedView && curPlugin?.status === 'running') {
        loadActiveView({ append: false });
      }
    }
  });
  window.addEventListener('dreamisle:plugin-data-changed', (e) => {
    const changedId = e?.detail?.pluginId;
    if (!changedId || changedId === loadedPluginId || changedId === activePluginId) {
      hasLoadedView = false;
      loadedPluginId = null;
      if (isOnlineExploreOpen() && (!changedId || changedId === activePluginId)) {
        if (detailView) {
          openMediaDetail(detailView.kind, {
            id: detailView.id,
            title: detailView.title,
            artist: detailView.subtitle,
            creator: detailView.subtitle,
          });
        } else {
          loadActiveView({ append: false });
        }
      }
    }
  });
  window.addEventListener('dreamisle:language-changed', () => {
    if (isOnlineExploreOpen()) {
      renderModeTabs();
    }
  });
}
