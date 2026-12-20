// 插件系统主进程 IPC 注册：严格走 handleMainIpc / onMainIpc 校验主渲染进程来源。
import { dialog, shell, type MessageBoxOptions, type OpenDialogOptions } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  serializePluginError,
  type LifecycleTrackInfo,
  type SerializedPluginError,
} from '../../../packages/dreamisle-plugin-sdk/dist/index.js';
import { t } from '../../shared/i18n.js';
import { handleMainIpc, onMainIpc } from '../security.js';
import { getMainWindow } from '../window.js';
import { readPluginArtworkThumbnail } from '../music-library.js';
import { getPluginsRootDir } from './installer.js';
import { setPluginPrefetchQueue } from './media-proxy.js';
import {
  emitLifecyclePlaybackState,
  emitLifecycleTrackChange,
  emitLifecycleTrackComplete,
  emitLifecycleTrackError,
  getAggregatedContributions,
  getPluginAlbumTracks,
  getPluginConfigForUi,
  getPluginHome,
  getPluginLogs,
  getPluginPlaylistTracks,
  getPluginUserAlbums,
  getPluginUserPlaylists,
  installPluginFolder,
  installPluginZip,
  invokePluginCommand,
  invokePluginContextMenuAction,
  invokePluginDetailAction,
  invokePluginDrawerItemClick,
  listPluginSummariesAsync,
  pluginAuthFormSubmit,
  pluginAuthGetAccount,
  pluginAuthLogout,
  pluginAuthQrPoll,
  pluginAuthQrStart,
  refreshInstalledPlugins,
  registerSongSnapshots,
  resolveHostExecResponse,
  restartPlugin,
  savePluginConfigFromUi,
  searchPluginSource,
  setPluginEnabled,
  uninstallPlugin,
  type HostExecResponsePayload,
  type LifecyclePlaybackStatePayload,
  type LifecycleTrackErrorPayload,
  type PluginSourceSearchOptions,
} from './plugin-manager.js';

type WrappedResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: SerializedPluginError };

async function wrapResult<T>(fn: () => Promise<T> | T): Promise<WrappedResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: serializePluginError(err) };
  }
}

async function confirmPluginInstallTrust(targetPath: string): Promise<boolean> {
  const target = path.basename(targetPath) || targetPath;
  const win = getMainWindow();
  const options: MessageBoxOptions = {
    type: 'warning',
    title: t('plugins.trustInstallTitle'),
    message: t('plugins.trustInstallMsg', { target }),
    detail: t('plugins.trustInstallDetail'),
    buttons: [t('plugins.trustInstallConfirm'), t('plugins.authCancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } =
    win && !win.isDestroyed()
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
  return response === 0;
}

export function registerPluginIpc(): void {
  handleMainIpc('plugins:list', () => listPluginSummariesAsync());
  handleMainIpc('plugins:refresh', () => refreshInstalledPlugins({ startEnabled: true }));

  handleMainIpc('plugins:openDir', async () => {
    const dir = getPluginsRootDir();
    await fs.mkdir(dir, { recursive: true });
    await shell.openPath(dir);
    return dir;
  });

  handleMainIpc('plugins:installFolder', async () => {
    const win = getMainWindow();
    const opts: OpenDialogOptions = { properties: ['openDirectory'] };
    const { canceled, filePaths } =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    if (canceled || !filePaths?.[0]) return { ok: true, canceled: true };
    if (!(await confirmPluginInstallTrust(filePaths[0]))) return { ok: true, canceled: true };
    return wrapResult(() => installPluginFolder(filePaths[0]));
  });

  handleMainIpc('plugins:installZip', async () => {
    const win = getMainWindow();
    const opts: OpenDialogOptions = {
      properties: ['openFile'],
      filters: [{ name: 'Dreamisle Plugin Archive', extensions: ['zip', 'dplugin'] }],
    };
    const { canceled, filePaths } =
      win && !win.isDestroyed()
        ? await dialog.showOpenDialog(win, opts)
        : await dialog.showOpenDialog(opts);
    if (canceled || !filePaths?.[0]) return { ok: true, canceled: true };
    if (!(await confirmPluginInstallTrust(filePaths[0]))) return { ok: true, canceled: true };
    return wrapResult(() => installPluginZip(filePaths[0]));
  });

  handleMainIpc('plugins:setEnabled', (_e, pluginId: string, enabled: unknown) =>
    wrapResult(() => setPluginEnabled(pluginId, !!enabled))
  );
  handleMainIpc('plugins:restart', (_e, pluginId: string) =>
    wrapResult(() => restartPlugin(pluginId))
  );
  handleMainIpc('plugins:uninstall', (_e, pluginId: string) =>
    wrapResult(() => uninstallPlugin(pluginId))
  );
  handleMainIpc('plugins:getLogs', (_e, pluginId: string) => getPluginLogs(pluginId));

  handleMainIpc('plugins:getConfig', (_e, pluginId: string) => getPluginConfigForUi(pluginId));
  handleMainIpc('plugins:setConfig', (_e, pluginId: string, values: unknown) =>
    wrapResult(() => savePluginConfigFromUi(pluginId, values))
  );

  handleMainIpc('plugins:authGetAccount', (_e, pluginId: string) =>
    wrapResult(() => pluginAuthGetAccount(pluginId))
  );
  handleMainIpc('plugins:authLogout', (_e, pluginId: string) =>
    wrapResult(() => pluginAuthLogout(pluginId))
  );
  handleMainIpc('plugins:authQrStart', (_e, pluginId: string) =>
    wrapResult(() => pluginAuthQrStart(pluginId))
  );
  handleMainIpc('plugins:authQrPoll', (_e, pluginId: string, key: string) =>
    wrapResult(() => pluginAuthQrPoll(pluginId, key))
  );
  handleMainIpc('plugins:authFormSubmit', (_e, pluginId: string, values: Record<string, unknown>) =>
    wrapResult(() => pluginAuthFormSubmit(pluginId, values))
  );

  handleMainIpc('plugins:search', (_e, pluginId: string, opts?: PluginSourceSearchOptions) =>
    wrapResult(() => searchPluginSource(pluginId, opts || {}))
  );
  handleMainIpc('plugins:getHome', (_e, pluginId: string) =>
    wrapResult(() => getPluginHome(pluginId))
  );
  handleMainIpc('plugins:getUserPlaylists', (_e, pluginId: string) =>
    wrapResult(() => getPluginUserPlaylists(pluginId))
  );
  handleMainIpc('plugins:getUserAlbums', (_e, pluginId: string) =>
    wrapResult(() => getPluginUserAlbums(pluginId))
  );
  handleMainIpc('plugins:getAlbumTracks', (_e, pluginId: string, albumId: string) =>
    wrapResult(() => getPluginAlbumTracks(pluginId, albumId))
  );
  handleMainIpc(
    'plugins:getPlaylistTracks',
    (_e, pluginId: string, playlistId: string, page?: number, pageSize?: number) =>
      wrapResult(() => getPluginPlaylistTracks(pluginId, playlistId, page, pageSize))
  );
  handleMainIpc(
    'plugins:getArtworkThumb',
    (_e, pluginId: unknown, artworkUrl: unknown, maxSize?: unknown) =>
      readPluginArtworkThumbnail(pluginId, artworkUrl, maxSize)
  );

  handleMainIpc('plugins:getContributions', () => getAggregatedContributions());
  handleMainIpc(
    'plugins:uiContextMenuAction',
    (_e, pluginId: string, actionId: string, track: unknown) =>
      wrapResult(() => invokePluginContextMenuAction(pluginId, actionId, track))
  );
  handleMainIpc(
    'plugins:uiDrawerItemClick',
    (_e, pluginId: string, sectionId: string, itemId: string) =>
      wrapResult(() => invokePluginDrawerItemClick(pluginId, sectionId, itemId))
  );
  handleMainIpc('plugins:uiCommand', (_e, pluginId: string, commandId: string) =>
    wrapResult(() => invokePluginCommand(pluginId, commandId))
  );
  handleMainIpc(
    'plugins:uiDetailAction',
    (_e, pluginId: string, actionId: string, payload?: unknown) =>
      wrapResult(() => invokePluginDetailAction(pluginId, actionId, payload))
  );

  onMainIpc('plugins:host-exec-res', (_e, payload: HostExecResponsePayload | null | undefined) => {
    resolveHostExecResponse(payload);
  });
  onMainIpc('plugins:registerTracks', (_e, songs: unknown) => {
    registerSongSnapshots(songs);
  });
  onMainIpc(
    'plugins:setPrefetchQueue',
    (
      _e,
      payload?: {
        currentSongUri?: string | null;
        upcomingSongs?: Array<string | { path?: string; uri?: string }>;
      } | null
    ) => {
      const upcoming = Array.isArray(payload?.upcomingSongs) ? payload.upcomingSongs : [];
      if (upcoming.length > 0) {
        registerSongSnapshots(upcoming);
      }
      setPluginPrefetchQueue(payload?.currentSongUri || null, upcoming);
    }
  );
  onMainIpc(
    'plugins:lifecycleTrackChange',
    (_e, track: LifecycleTrackInfo | null | undefined) => {
      emitLifecycleTrackChange(track);
    }
  );
  onMainIpc(
    'plugins:lifecyclePlaybackState',
    (_e, payload: LifecyclePlaybackStatePayload | null | undefined) => {
      emitLifecyclePlaybackState(payload);
    }
  );
  onMainIpc('plugins:lifecycleTrackComplete', (_e, payload: Record<string, unknown>) => {
    emitLifecycleTrackComplete(payload);
  });
  onMainIpc(
    'plugins:lifecycleTrackError',
    (_e, payload: string | LifecycleTrackErrorPayload | null | undefined) => {
      emitLifecycleTrackError(payload);
    }
  );
}
