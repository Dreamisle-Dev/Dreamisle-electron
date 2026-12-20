// 全部 DOM 元素引用集中于此，feature 模块不再各自 getElementById。
// script type=module 延迟执行，模块求值时 DOM 已就绪。
function byId<T extends Element = HTMLElement>(id: string): T {
  return document.getElementById(id) as unknown as T;
}

export const audio = byId<HTMLAudioElement>('audioPlayer');
export const playlistDrawer = byId('playlistDrawer');
export const playlistEl = byId<HTMLUListElement>('playlist');
export const playlistCountEl = byId('playlistCount');
export const searchInput = byId<HTMLInputElement>('searchInput');
export const letterIndexEl = byId('letterIndex');
// 播放队列（右侧列表头部定位/清空按钮；手动排序的队列隐藏排序栏）
export const btnLocateCurrent = byId<HTMLButtonElement>('btnLocateCurrent');
export const btnClearQueue = byId<HTMLButtonElement>('btnClearQueue');
export const sortContainer = byId('sortContainer');

export const coverContainer = byId('coverContainer');
export const coverImg = byId<HTMLImageElement>('coverImg');
export const defaultCover = byId('defaultCover');
export const lyricsContainer = byId('lyricsContainer');
export const lyricsScroll = byId('lyricsScroll');
export const btnLyricTranslation = byId<HTMLButtonElement>('btnLyricTranslation');
export const volumeHud = byId('volumeHud');

// 歌名/歌手现在在底部传输条里。playback.js 用的是这些变量名而不是元素 id，
// 所以改名只需要动这里。
export const titleEl = byId('barTitle');
export const artistEl = byId('barArtist');
export const albumEl = byId('barAlbum');
export const barThumb = byId<HTMLImageElement>('barThumb');
export const currentTimeEl = byId('currentTime');
export const totalTimeEl = byId('totalTime');
export const vizWrap = byId('vizWrap');
export const vizHoverLine = byId('vizHoverLine');
export const vizTooltip = byId('vizTooltip');
export const vizTooltipTime = byId('vizTooltipTime');
export const vizTooltipLyric = byId('vizTooltipLyric');
export const miniProgress = byId('miniProgress');
export const canvas = byId<HTMLCanvasElement>('colorCanvas');
// progressBar 已移除：进度不再是 <input type=range>，
// 改由 .viz-bars 的宽度 + .viz-head 的位置表达，驱动逻辑在 theme.js 的 updateProgressStyle。

export const btnPlay = byId<HTMLButtonElement>('btnPlay');
export const btnMode = byId<HTMLButtonElement>('btnMode');
export const btnPlaylist = byId<HTMLButtonElement>('btnPlaylist');
export const btnAlbums = byId<HTMLButtonElement>('btnAlbums');
export const btnFullscreen = byId<HTMLButtonElement>('btnFullscreen');
export const btnTitleSettings = byId<HTMLButtonElement>('btnTitleSettings');

export const iconLoop = byId<SVGSVGElement>('iconLoop');
export const iconOne = byId<SVGSVGElement>('iconOne');
export const iconShuffle = byId<SVGSVGElement>('iconShuffle');

// 排序交互节点
export const btnSortTitle = byId<HTMLButtonElement>('sortTitle');
export const btnSortArtist = byId<HTMLButtonElement>('sortArtist');
export const btnSortRandom = byId<HTMLButtonElement>('sortRandom');

// 设置浮层元素
export const settingsOverlay = byId('settingsOverlay');
export const btnSettingsClose = byId<HTMLButtonElement>('btnSettingsClose');
export const folderListEl = byId<HTMLUListElement>('folderList');
export const btnAddFolder = byId<HTMLButtonElement>('btnAddFolder');
export const btnRescanLibrary = byId<HTMLButtonElement>('btnRescanLibrary');
export const langSelectWrap = byId('langSelectWrap');
export const langSelectBtn = byId<HTMLButtonElement>('langSelectBtn');
export const langSelectValue = byId('langSelectValue');
export const langSelectList = byId<HTMLUListElement>('langSelectList');
export const bgOpacityInput = byId<HTMLInputElement>('bgOpacity');
export const textOpacityInput = byId<HTMLInputElement>('textOpacity');
export const textColorInput = byId<HTMLInputElement>('textColor');
export const bgOpacityVal = byId('bgOpacityVal');
export const textOpacityVal = byId('textOpacityVal');
export const btnResetStyle = byId<HTMLButtonElement>('btnResetStyle');
export const desktopLyricsClickThroughSwitch = byId<HTMLButtonElement>(
  'desktopLyricsClickThroughSwitch'
);
export const desktopLyricsLinesSeg = byId('desktopLyricsLinesSeg');
export const vinylHoleSwitch = byId<HTMLButtonElement>('vinylHoleSwitch');
export const performanceModeSwitch = byId<HTMLButtonElement>('performanceModeSwitch');
export const fontSelectWrap = byId('fontSelectWrap');
export const fontSelectBtn = byId<HTMLButtonElement>('fontSelectBtn');
export const fontSelectValue = byId('fontSelectValue');
export const fontSearchInput = byId<HTMLInputElement>('fontSearch');
export const fontOptions = byId<HTMLUListElement>('fontOptions');
export const taskbarFontSelectWrap = byId('taskbarFontSelectWrap');
export const taskbarFontSelectBtn = byId<HTMLButtonElement>('taskbarFontSelectBtn');
export const taskbarFontSelectValue = byId('taskbarFontSelectValue');
export const taskbarFontSearchInput = byId<HTMLInputElement>('taskbarFontSearch');
export const taskbarFontOptions = byId<HTMLUListElement>('taskbarFontOptions');
export const taskbarWeightSeg = byId('taskbarWeightSeg');
export const taskbarAutoColor = byId<HTMLInputElement>('taskbarAutoColor');
export const taskbarAutoColorSwitch = byId<HTMLButtonElement>('taskbarAutoColorSwitch');
export const taskbarTextColor = byId<HTMLInputElement>('taskbarTextColor');

// 新设置页：控制中心 / 预览舞台 / 歌词开关 / 导航徽标
export const settingsScroll = byId('settingsScroll');
export const settingsStage = byId('settingsStage');
export const settingsStageTabs = byId('settingsStageTabs');
export const settingsLibraryBadge = byId('settingsLibraryBadge');
export const desktopLyricsEnabledSwitch = byId<HTMLButtonElement>('desktopLyricsEnabledSwitch');
export const taskbarLyricsEnabledSwitch = byId<HTMLButtonElement>('taskbarLyricsEnabledSwitch');
export const menubarLyricsEnabledSwitch = byId<HTMLButtonElement>('menubarLyricsEnabledSwitch');
export const taskbarLyricsStatus = byId('taskbarLyricsStatus');
export const folderSummaryEl = byId('folderSummary');
export const desktopLyricsPreview = byId('desktopLyricsPreview');
export const desktopLyricsCapsule = byId('desktopLyricsCapsule');
export const desktopPreviewLine = byId('desktopPreviewLine');
export const desktopPreviewNext = byId('desktopPreviewNext');
export const desktopPreviewCover = byId<HTMLImageElement>('desktopPreviewCover');
export const desktopPreviewStatus = byId('desktopPreviewStatus');
export const desktopCapHint = byId('desktopCapHint');
export const lyricColorDots = byId('lyricColorDots');
export const taskbarPreviewBar = byId('taskbarPreviewBar');
export const taskbarLyricsPreview = byId('taskbarLyricsPreview');
export const taskbarPreviewLine = byId('taskbarPreviewLine');
export const taskbarPreviewNext = byId('taskbarPreviewNext');
export const taskbarPreviewCover = byId<HTMLImageElement>('taskbarPreviewCover');
export const taskbarPreviewTime = byId('taskbarPreviewTime');
export const btnTaskbarPreviewTone = byId<HTMLButtonElement>('btnTaskbarPreviewTone');
export const menubarPreviewLine = byId('menubarPreviewLine');

// 均衡器面板元素（推子与预设胶囊由 equalizer.js 动态生成）
export const eqEnableSwitch = byId<HTMLButtonElement>('eqEnable');
export const eqPresetsEl = byId('eqPresets');
export const eqFadersEl = byId('eqFaders');
export const eqStatusEl = byId('eqStatus');
export const eqPreampEl = byId('eqPreamp');
export const eqResetBtn = byId<HTMLButtonElement>('eqReset');
export const eqCurveSvg = byId<SVGSVGElement>('eqCurveSvg');
export const eqStageSvg = byId<SVGSVGElement>('eqStageSvg');
export const eqStageNodes = byId<SVGGElement>('eqStageNodes');
export const eqStagePreset = byId('eqStagePreset');
export const eqStagePreamp = byId('eqStagePreamp');

// 小窗单行歌词元素
// 小窗四行歌词，按显示顺序：上一句 / 当前句 / 下一句 / 再下一句。
// 当前句固定占第 2 行（见 lyrics.js 的 MINI_NOW_SLOT 与 CSS 的 .mini-lyric.now）。
export const miniLyricsBoxEl = byId('miniLyricsBox'); // 四行的容器，做整体淡入淡出
export const miniLyricPrevEl = byId('miniLyricPrev');
export const miniLyricNowEl = byId('miniLyricNow');
export const miniLyricNextEl = byId('miniLyricNext');
export const miniLyricNext2El = byId('miniLyricNext2');

// 帮助浮层元素
export const helpOverlayEl = byId('helpOverlay');
export const btnHelpClose = byId<HTMLButtonElement>('btnHelpClose');
export const helpVersionEl = byId('helpVersion');

// 同步提示 toast
export const syncToastEl = byId('syncToast');

// 自定义歌单抽屉元素
export const playlistsDrawer = byId('playlistsDrawer');
export const playlistsListView = byId('playlistsListView');
export const playlistsDetailView = byId('playlistsDetailView');
export const playlistsListEl = byId<HTMLUListElement>('playlistsList');
export const playlistsCountEl = byId('playlistsCount');
export const btnNewPlaylist = byId<HTMLButtonElement>('btnNewPlaylist');
export const playlistsDetailMeta = byId('playlistsDetailMeta');
export const playlistsDetailName = byId('playlistsDetailName');
export const playlistsDetailCount = byId('playlistsDetailCount');
export const playlistsRenameInput = byId<HTMLInputElement>('playlistsRenameInput');
export const btnPlaylistsBack = byId<HTMLButtonElement>('btnPlaylistsBack');
export const btnLocatePlaylistCurrent = byId<HTMLButtonElement>('btnLocatePlaylistCurrent');
export const btnRenamePlaylist = byId<HTMLButtonElement>('btnRenamePlaylist');
export const btnDeletePlaylist = byId<HTMLButtonElement>('btnDeletePlaylist');
export const playlistsSongListEl = byId<HTMLUListElement>('playlistsSongList');

// 歌曲右键菜单元素
export const contextMenu = byId('contextMenu');
export const ctxPlayNext = byId<HTMLButtonElement>('ctxPlayNext');
export const ctxRemoveFromQueue = byId<HTMLButtonElement>('ctxRemoveFromQueue');
export const ctxAddToQueue = byId<HTMLButtonElement>('ctxAddToQueue');
export const ctxAddToPlaylist = byId<HTMLButtonElement>('ctxAddToPlaylist');
export const ctxPlaylistOptions = byId<HTMLUListElement>('ctxPlaylistOptions');

// 外观 · 主题选择
export const themeSeg = byId('themeSeg');

// 播放统计浮层元素
export const statsOverlay = byId('statsOverlay');
export const btnStatsClose = byId<HTMLButtonElement>('btnStatsClose');
export const statsVinyl = byId('statsVinyl');
export const statsVinylCover = byId<HTMLImageElement>('statsVinylCover');
export const statsVinylFallback = byId<SVGSVGElement>('statsVinylFallback');
export const statsSongTitle = byId('statsSongTitle');
export const statsSongArtist = byId('statsSongArtist');
export const statsTier = byId('statsTier');
export const statsAlbum = byId('statsAlbum');
export const statsBitrate = byId('statsBitrate');
export const statsSampleRate = byId('statsSampleRate');
export const statsBits = byId('statsBits');
export const statsFullPlays = byId('statsFullPlays');
export const statsLoopPlays = byId('statsLoopPlays');
export const statsTotalPlays = byId('statsTotalPlays');
export const statsRankedCount = byId('statsRankedCount');
export const statsDailyAvg = byId('statsDailyAvg');
export const statsChartList = byId<HTMLOListElement>('statsChartList');
export const statsEmptyEl = byId('statsEmpty');

// 专辑 Cover Flow 浮层元素
export const albumsOverlay = byId('albumsOverlay');
export const albumsCountEl = byId('albumsCount');
export const albumsSourceTabs = byId('albumsSourceTabs');
export const albumsCounterEl = byId('albumsCounter');
export const albumsSearchInput = byId<HTMLInputElement>('albumsSearchInput');
export const btnAlbumsSearchClear = byId<HTMLButtonElement>('btnAlbumsSearchClear');
export const btnAlbumsClose = byId<HTMLButtonElement>('btnAlbumsClose');
export const albumsStageWrap = byId('albumsStageWrap');
export const albumsViewport = byId('albumsViewport');
export const albumsTrack = byId('albumsTrack');
export const albumsEmptyEl = byId('albumsEmpty');
export const albumsEmptyTextEl = byId('albumsEmptyText');
export const albumsDock = byId('albumsDock');
export const albumsMetaEl = byId('albumsMeta');
export const albumsTitleEl = byId('albumsTitle');
export const albumsPlayingBadgeEl = byId('albumsPlayingBadge');
export const albumsSubEl = byId('albumsSub');
export const btnAlbumPlay = byId<HTMLButtonElement>('btnAlbumPlay');
export const iconAlbumPlay = byId<SVGSVGElement>('iconAlbumPlay');
export const iconAlbumPause = byId<SVGSVGElement>('iconAlbumPause');
export const btnAlbumPlayLabel = byId('btnAlbumPlayLabel');
export const btnAlbumFlip = byId<HTMLButtonElement>('btnAlbumFlip');
export const btnAlbumFlipLabel = byId('btnAlbumFlipLabel');
export const albumsScrubberRow = byId('albumsScrubberRow');
export const albumsScrubber = byId<HTMLInputElement>('albumsScrubber');
export const btnAlbumPrev = byId<HTMLButtonElement>('btnAlbumPrev');
export const btnAlbumNext = byId<HTMLButtonElement>('btnAlbumNext');
