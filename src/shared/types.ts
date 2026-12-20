// 全局共享类型定义（主进程 / 预加载 / 渲染进程 / 附属窗口共用）
import type {
  AudioQuality,
  ConfigFieldSchema,
  ContextMenuItem,
  DrawerSection,
  PluginAlbum,
  PluginCapability,
  PluginCommand,
  PluginDetailPanel,
  PluginEqPreset,
  PluginErrorCode,
  PluginPermissions,
  PluginPlaylist,
  PluginTrack,
} from '../../packages/dreamisle-plugin-sdk/dist/index.js';

export type Language = 'zh-CN' | 'en';
export type ThemeMode = 'system' | 'light' | 'dark';
export type PlayModeIndex = 0 | 1 | 2;
export type SortMode = 'title' | 'artist' | 'random' | 'custom' | 'album' | 'playlist-order';
export type DesktopLyricsLines = 1 | 2;
export type TaskbarFontWeight = 400 | 500 | 600 | 700;
export type PlayRecordKind = 'full' | 'loop';

export interface Song {
  name?: string;
  path: string;
  url: string;
  title: string;
  artist: string;
  album: string | null;
  duration: number | null;
  format?: string | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  lossless?: boolean;
  source?: 'local' | 'plugin';
  pluginId?: string;
  trackId?: string;
  artworkUrl?: string | null;
  qualities?: AudioQuality[];
  extra?: Record<string, unknown>;
}

export interface SongSnapshot {
  path: string;
  title: string;
  artist: string;
  album?: string | null;
  duration?: number | null;
  format?: string | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  lossless?: boolean;
  source?: 'local' | 'plugin';
  pluginId?: string;
  trackId?: string;
  artworkUrl?: string | null;
  qualities?: AudioQuality[];
  extra?: Record<string, unknown>;
  url?: string;
}

export interface Playlist {
  id: string;
  name: string;
  createdAt: number;
  songs: Song[];
}

export type ActiveQueue =
  | { type: 'library' }
  | { type: 'playlist'; id: string }
  | { type: 'custom' }
  | { type: 'folder'; path: string }
  | { type: 'album'; key: string };

export interface PlayQueueSnapshot {
  activeQueue: ActiveQueue;
  sortMode: SortMode;
  songs: Song[];
}

export interface PlaybackState {
  currentIndex: number;
  currentSongPath: string | null;
  currentTime: number;
  volume: number;
  playMode: PlayModeIndex;
  isPlaying: boolean;
}

export interface EqualizerSettings {
  enabled: boolean;
  gains: number[];
}

export interface LyricsStyle {
  bgOpacity: number;
  textOpacity: number;
  textColor: string;
  fontFamily: string;
}

export interface TaskbarLyricsStyle {
  fontFamily: string;
  fontWeight: TaskbarFontWeight;
  textColor: string;
}

export interface MusicFolderStatus {
  path: string;
  available: boolean;
}

export interface AppSettings {
  language: Language;
  lyricsStyle: LyricsStyle;
  lyricsTranslation: boolean;
  desktopLyricsClickThrough: boolean;
  desktopLyricsLines: DesktopLyricsLines;
  desktopLyricsVisible: boolean;
  taskbarLyricsEnabled: boolean;
  taskbarLyricsRunning: boolean;
  menubarLyricsEnabled: boolean;
  themeMode: ThemeMode;
  performanceMode: boolean;
  vinylHole: boolean;
  equalizer: EqualizerSettings;
  taskbarLyricsStyle: TaskbarLyricsStyle;
  musicFolders: MusicFolderStatus[];
}

export interface LyricWordItem {
  time: number;
  endTime: number;
  text: string;
}

export interface AppLyricLine {
  time: number;
  text: string;
  translation?: string;
  isStatic?: boolean;
  words?: LyricWordItem[];
}

export interface CoverBufferPayload {
  buffer: Uint8Array;
  format: string;
}

export type RawCoverResult = string | CoverBufferPayload | null;

export interface DesktopLyricsPayload {
  text?: string;
  secondText?: string;
  prevText?: string;
  translation?: string;
  nextText?: string;
  next2Text?: string;
  words?: LyricWordItem[] | null;
  songPath?: string | null;
}

export interface TaskbarLyricLine {
  time: number;
  text: string;
  translation: string;
  words?: LyricWordItem[];
}

export interface TaskbarLyricDocument {
  songPath: string | null;
  title: string;
  artist: string;
  album: string | null;
  duration: number | null;
  isStatic: boolean;
  lines: TaskbarLyricLine[];
}

export interface TaskbarLyricPlayback {
  songPath: string | null;
  currentTimeMs: number;
  playing: boolean;
  rate: number;
}

export interface TaskbarConfigPayload {
  style: TaskbarLyricsStyle;
  showTranslation: boolean;
  lang: Language;
  lightTaskbar?: boolean;
  vertical?: boolean;
  align?: 'start' | 'end';
  idleTitle?: string;
  idleSub?: string;
}

export interface SongPlayStat {
  full: number;
  loop: number;
}

export interface StatsSongMetaSnapshot {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  url?: string;
  pluginId?: string;
  trackId?: string;
  artworkUrl?: string;
  source?: 'plugin';
}

export interface PlayStats {
  plays: Record<string, SongPlayStat>;
  meta?: Record<string, StatsSongMetaSnapshot>;
  firstPlayDate: number | null;
}

export interface SerializedPluginError {
  code: PluginErrorCode | string;
  message: string;
  details?: unknown;
}

export type PluginIpcResult<T = unknown> =
  | { ok: true; data: T; canceled?: boolean }
  | { ok: true; canceled: true; data?: undefined }
  | { ok: false; error: SerializedPluginError };

export type PluginRuntimeStatus =
  | 'running'
  | 'starting'
  | 'stopped'
  | 'crashed'
  | 'invalid'
  | 'disabled';

export interface PluginLogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error' | 'debug' | string;
  message: string;
}

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string;
  dirPath: string;
  capabilities: PluginCapability[];
  permissions: PluginPermissions;
  configSchema: ConfigFieldSchema[];
  enabled: boolean;
  status: PluginRuntimeStatus;
  error: string | null;
  invalid: boolean;
  authMethods: string[];
  account: PluginAccountSummary | null;
}

export interface PluginAccountSummary {
  loggedIn: boolean;
  userId?: string;
  nickname?: string;
  avatarUrl?: string;
  vip?: boolean;
  extra?: Record<string, unknown>;
}

export interface PluginConfigFieldView extends ConfigFieldSchema {
  value?: string | number | boolean;
  hasSecret?: boolean;
}

export interface PluginConfigForUi {
  schema: ConfigFieldSchema[];
  values: Record<string, unknown>;
  secretsPresent: Record<string, boolean>;
}

export interface PluginContextMenuContribution extends ContextMenuItem {
  pluginId: string;
  pluginName: string;
}

export interface PluginDrawerSectionContribution extends DrawerSection {
  pluginId: string;
  pluginName: string;
}

export interface PluginCommandContribution extends PluginCommand {
  pluginId: string;
  pluginName: string;
}

export interface PluginEqPresetContribution extends PluginEqPreset {
  pluginId: string;
  pluginName: string;
  fullId?: string;
}

export interface AggregatedPluginContributions {
  contextMenu: PluginContextMenuContribution[];
  drawerSections: PluginDrawerSectionContribution[];
  commands: PluginCommandContribution[];
  eqPresets: PluginEqPresetContribution[];
}

export interface PluginHostExecRequest {
  reqId: string;
  pluginId: string;
  method: string;
  args: unknown[];
}

export interface PluginHostExecResponse {
  reqId: string;
  ok: boolean;
  result?: unknown;
  error?: SerializedPluginError;
}

export interface PluginUiToastEvent {
  pluginId: string;
  message: string;
  level?: 'info' | 'success' | 'warn' | 'error';
  durationMs?: number;
}

export interface PluginUiDetailEvent {
  pluginId: string;
  pluginName: string;
  panel: PluginDetailPanel;
}

export interface PluginStreamErrorEvent {
  pluginId: string;
  trackId: string;
  uri: string;
  error: SerializedPluginError;
}

export interface PluginStreamMetaEvent {
  pluginId: string;
  trackId: string;
  uri: string;
  format?: string | null;
  bitrate?: number | null;
  sampleRate?: number | null;
  bitsPerSample?: number | null;
  lossless?: boolean;
  quality?: AudioQuality | string | null;
}

export interface PluginSearchOptions {
  keyword?: string;
  type?: 'track' | 'album' | 'playlist' | 'artist';
  page?: number;
  pageSize?: number;
}

export interface PluginSearchResult {
  tracks?: Song[];
  albums?: PluginAlbum[];
  playlists?: PluginPlaylist[];
  total?: number;
  hasMore?: boolean;
}

export interface PluginHomeResult {
  sections: Array<{
    id?: string;
    title: string;
    type?: string;
    items: Array<Record<string, unknown>>;
  }>;
}

export interface PluginTrackListResult {
  tracks: Song[];
  total?: number;
  hasMore?: boolean;
  album?: PluginAlbum | null;
  playlist?: PluginPlaylist | null;
}

export interface BootstrapPayload {
  settings: AppSettings;
  savedSongs: Song[];
  playlists: Playlist[];
  playQueue: PlayQueueSnapshot | null;
  playbackState: PlaybackState | null;
  hasEnabledPlugins: boolean;
  initialCover: { songPath: string; url: string | null } | null;
  initialLyrics: { songPath: string; value: string | null } | null;
}

export interface FolderSyncResult {
  added: number;
  removed: number;
  playlist: Song[];
  incompleteRoots?: number;
}

export interface TrayMenuMetrics {
  width: number;
  height: number;
  showSeq: number;
}

export interface TrayMenuState {
  themeMode: ThemeMode;
  lang: Language;
  showSeq: number;
  desktopLyricsEnabled: boolean;
  taskbarLyricsEnabled: boolean;
  mainWindowVisible: boolean;
  track: {
    hasTrack: boolean;
    title: string;
    artist: string;
    coverUrl: string;
    playing: boolean;
  };
  labels: {
    idleTitle?: string;
    idleSub?: string;
    play?: string;
    pause?: string;
    playPause?: string;
    prev?: string;
    next?: string;
    desktopLyrics?: string;
    taskbarLyrics?: string;
    showWindow?: string;
    hideWindow?: string;
    quitApp?: string;
    quit?: string;
  };
}

export type Unsubscribe = () => void;

export interface DreamApi {
  bootstrap(): Promise<BootstrapPayload>;
  loadSavedMusic(): Promise<Song[]>;
  savePlaybackState(state: Partial<PlaybackState>): Promise<boolean>;
  loadPlaybackState(): Promise<PlaybackState | null>;
  getPlayQueue(): Promise<PlayQueueSnapshot | null>;
  savePlayQueue(queue: PlayQueueSnapshot): void;
  syncFolder(): Promise<FolderSyncResult | null>;
  getCover(path: string, songMeta?: SongSnapshot | null): Promise<string | null>;
  getCoverThumb(
    path: string,
    maxSize?: number,
    songMeta?: SongSnapshot | null
  ): Promise<string | null>;
  getLyrics(path: string, songMeta?: SongSnapshot | null): Promise<string | null>;
  updateDesktopLyrics(payload: string | DesktopLyricsPayload): Promise<boolean>;
  setTaskbarLyricsDocument(doc: TaskbarLyricDocument): void;
  updateTaskbarLyricsPlayback(playback: TaskbarLyricPlayback): void;
  getSettings(): Promise<AppSettings>;
  setLanguage(lang: Language): Promise<boolean>;
  setLyricsStyle(style: Partial<LyricsStyle>): Promise<LyricsStyle>;
  setDesktopLyricsClickThrough(enabled: boolean): Promise<boolean>;
  setDesktopLyricsLines(lines: DesktopLyricsLines): Promise<DesktopLyricsLines>;
  setDesktopLyricsEnabled(enabled: boolean): Promise<boolean>;
  setTaskbarLyricsEnabled(enabled: boolean): Promise<{ enabled: boolean; running: boolean }>;
  setMenubarLyricsEnabled(enabled: boolean): Promise<boolean>;
  setTaskbarLyricsStyle(style: Partial<TaskbarLyricsStyle>): Promise<TaskbarLyricsStyle>;
  setEqualizer(eq: EqualizerSettings): Promise<EqualizerSettings>;
  setLyricsTranslation(visible: boolean): Promise<boolean>;
  setThemeMode(mode: ThemeMode): Promise<ThemeMode>;
  setPerformanceMode(enabled: boolean): Promise<boolean>;
  setVinylHole(enabled: boolean): Promise<boolean>;
  addFolder(): Promise<{ playlist: Song[]; duplicate: boolean }>;
  removeFolder(folderPath: string): Promise<{ playlist: Song[]; incompleteRoots?: number }>;
  onWindowVisibilityChanged(callback: (visible: boolean) => void): Unsubscribe;
  onTrayPlayPause(callback: () => void): Unsubscribe;
  onTrayNext(callback: () => void): Unsubscribe;
  onTrayPrev(callback: () => void): Unsubscribe;
  onTaskbarLyricsChanged(callback: (enabled: boolean) => void): Unsubscribe;
  onDesktopLyricsChanged(callback: (enabled: boolean) => void): Unsubscribe;
  onMenubarLyricsChanged(callback: (enabled: boolean) => void): Unsubscribe;
  toggleMiniMode(): Promise<boolean>;
  onWindowModeChanged(callback: (mode: 'mini' | 'normal') => void): Unsubscribe;
  toggleFullscreen(): Promise<boolean>;
  setFullscreen(enabled: boolean): Promise<boolean>;
  isFullscreen(): Promise<boolean>;
  onFullscreenChanged(callback: (isFs: boolean) => void): Unsubscribe;
  minimizeWindow(): Promise<void>;
  maximizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  playlists: {
    list(): Promise<Playlist[]>;
    create(name: string): Promise<Playlist | null>;
    rename(id: string, name: string): Promise<boolean>;
    delete(id: string): Promise<boolean>;
    addSong(id: string, song: Song): Promise<boolean>;
    removeSong(id: string, path: string): Promise<boolean>;
    reorder(id: string, from: number, to: number): Promise<boolean>;
    prune(validPaths: string[]): Promise<Playlist[]>;
    onChanged(callback: (playlists: Playlist[]) => void): Unsubscribe;
  };
  getPlatform(): 'win32' | 'darwin' | 'linux' | (string & {});
  getVersion(): Promise<string>;
  getStats(): Promise<PlayStats>;
  recordPlay(
    path: string,
    kind: PlayRecordKind,
    songMeta?: SongSnapshot | null
  ): Promise<SongPlayStat | null>;
  plugins: {
    list(): Promise<PluginSummary[]>;
    refresh(): Promise<PluginSummary[]>;
    openDir(): Promise<string>;
    installFolder(): Promise<PluginIpcResult<PluginSummary>>;
    installZip(): Promise<PluginIpcResult<PluginSummary>>;
    setEnabled(pluginId: string, enabled: boolean): Promise<PluginIpcResult<PluginSummary>>;
    restart(pluginId: string): Promise<PluginIpcResult<PluginSummary>>;
    uninstall(pluginId: string): Promise<PluginIpcResult<boolean>>;
    getLogs(pluginId: string): Promise<PluginLogEntry[]>;
    getConfig(pluginId: string): Promise<PluginConfigForUi | null>;
    setConfig(
      pluginId: string,
      values: Record<string, unknown>
    ): Promise<PluginIpcResult<PluginConfigForUi>>;
    authGetAccount(pluginId: string): Promise<PluginIpcResult<PluginAccountSummary | null>>;
    authLogout(pluginId: string): Promise<PluginIpcResult<boolean>>;
    authQrStart(pluginId: string): Promise<PluginIpcResult<Record<string, unknown>>>;
    authQrPoll(pluginId: string, key: string): Promise<PluginIpcResult<Record<string, unknown>>>;
    authFormSubmit(
      pluginId: string,
      values: Record<string, unknown>
    ): Promise<PluginIpcResult<Record<string, unknown>>>;
    search(pluginId: string, opts?: PluginSearchOptions): Promise<PluginIpcResult<PluginSearchResult>>;
    getHome(pluginId: string): Promise<PluginIpcResult<PluginHomeResult>>;
    getUserPlaylists(pluginId: string): Promise<PluginIpcResult<PluginPlaylist[]>>;
    getUserAlbums(pluginId: string): Promise<PluginIpcResult<PluginAlbum[]>>;
    getAlbumTracks(pluginId: string, albumId: string): Promise<PluginIpcResult<PluginTrackListResult>>;
    getPlaylistTracks(
      pluginId: string,
      playlistId: string,
      page?: number,
      pageSize?: number
    ): Promise<PluginIpcResult<PluginTrackListResult>>;
    getArtworkThumb(pluginId: string, artworkUrl: string, maxSize?: number): Promise<string | null>;
    registerTracks(songs: Song[]): void;
    setPrefetchQueue(currentSongUri: string | null, upcomingSongs: Song[]): void;
    emitTrackChange(track: Song | PluginTrack | null): void;
    emitPlaybackState(payload: {
      playing: boolean;
      currentTime?: number;
      duration?: number | null;
      volume?: number;
      playMode?: string;
    }): void;
    emitTrackComplete(payload: { track: Song | PluginTrack | null; kind?: PlayRecordKind }): void;
    emitTrackError(payload: { track: Song | PluginTrack | null; message: string }): void;
    getContributions(): Promise<AggregatedPluginContributions>;
    invokeContextMenuAction(
      pluginId: string,
      actionId: string,
      track: Song | null
    ): Promise<PluginIpcResult<unknown>>;
    invokeDrawerItemClick(
      pluginId: string,
      sectionId: string,
      itemId: string
    ): Promise<PluginIpcResult<unknown>>;
    invokeCommand(pluginId: string, commandId: string): Promise<PluginIpcResult<unknown>>;
    invokeDetailAction(
      pluginId: string,
      actionId: string,
      payload?: unknown
    ): Promise<PluginIpcResult<unknown>>;
    onHostExec(callback: (req: PluginHostExecRequest) => void): Unsubscribe;
    replyHostExec(payload: PluginHostExecResponse): void;
    onContributionsChanged(callback: (contribs: AggregatedPluginContributions) => void): Unsubscribe;
    onUiToast(callback: (event: PluginUiToastEvent) => void): Unsubscribe;
    onUiDetail(callback: (event: PluginUiDetailEvent) => void): Unsubscribe;
    onChanged(callback: (plugins: PluginSummary[]) => void): Unsubscribe;
    onStreamError(callback: (event: PluginStreamErrorEvent) => void): Unsubscribe;
    onStreamMeta(callback: (event: PluginStreamMetaEvent) => void): Unsubscribe;
  };
}

export interface LyricsApi {
  onText(
    callback: (payload: {
      text: string;
      secondText: string;
      words: LyricWordItem[] | null;
      songPath: string | null;
    }) => void
  ): Unsubscribe;
  onStyle(
    callback: (payload: LyricsStyle & { performanceMode?: boolean; lines?: DesktopLyricsLines }) => void
  ): Unsubscribe;
  onLang(callback: (lang: Language) => void): Unsubscribe;
  onPlayback(callback: (playback: TaskbarLyricPlayback) => void): Unsubscribe;
}

export interface TaskbarApi {
  onConfig(callback: (config: TaskbarConfigPayload) => void): Unsubscribe;
  onDocument(callback: (doc: TaskbarLyricDocument | null) => void): Unsubscribe;
  onPlayback(callback: (playback: TaskbarLyricPlayback) => void): Unsubscribe;
  onCover(callback: (cover: { songPath: string | null; url: string | null }) => void): Unsubscribe;
  reportWidth(px: number): void;
  ready(): void;
}

export interface TrayMenuApi {
  onState(callback: (state: TrayMenuState) => void): Unsubscribe;
  onShown(callback: (seq: number) => void): Unsubscribe;
  ready(metrics: TrayMenuMetrics): void;
  action(name: string): void;
  close(): void;
}
