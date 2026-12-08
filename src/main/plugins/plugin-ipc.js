// 插件系统主进程 IPC 注册：严格走 handleMainIpc / onMainIpc 校验主渲染进程来源。
import { dialog, shell } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { serializePluginError } from '../../../packages/dreamisle-plugin-sdk/src/index.js';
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
} from './plugin-manager.js';

async function wrapResult(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: serializePluginError(err) };
  }
}

async function confirmPluginInstallTrust(targetPath) {
  const target = path.basename(targetPath) || targetPath;
  const win = getMainWindow();
  const options = {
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

export function registerPluginIpc() {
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
    const opts = { properties: ['openDirectory'] };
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
    const opts = {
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

  handleMainIpc('plugins:setEnabled', (_e, pluginId, enabled) =>
    wrapResult(() => setPluginEnabled(pluginId, !!enabled))
  );
  handleMainIpc('plugins:restart', (_e, pluginId) => wrapResult(() => restartPlugin(pluginId)));
  handleMainIpc('plugins:uninstall', (_e, pluginId) => wrapResult(() => uninstallPlugin(pluginId)));
  handleMainIpc('plugins:getLogs', (_e, pluginId) => getPluginLogs(pluginId));

  handleMainIpc('plugins:getConfig', (_e, pluginId) => getPluginConfigForUi(pluginId));
  handleMainIpc('plugins:setConfig', (_e, pluginId, values) =>
    wrapResult(() => savePluginConfigFromUi(pluginId, values))
  );

  handleMainIpc('plugins:authGetAccount', (_e, pluginId) =>
    wrapResult(() => pluginAuthGetAccount(pluginId))
  );
  handleMainIpc('plugins:authLogout', (_e, pluginId) =>
    wrapResult(() => pluginAuthLogout(pluginId))
  );
  handleMainIpc('plugins:authQrStart', (_e, pluginId) =>
    wrapResult(() => pluginAuthQrStart(pluginId))
  );
  handleMainIpc('plugins:authQrPoll', (_e, pluginId, key) =>
    wrapResult(() => pluginAuthQrPoll(pluginId, key))
  );
  handleMainIpc('plugins:authFormSubmit', (_e, pluginId, values) =>
    wrapResult(() => pluginAuthFormSubmit(pluginId, values))
  );

  handleMainIpc('plugins:search', (_e, pluginId, opts) =>
    wrapResult(() => searchPluginSource(pluginId, opts || {}))
  );
  handleMainIpc('plugins:getHome', (_e, pluginId) => wrapResult(() => getPluginHome(pluginId)));
  handleMainIpc('plugins:getUserPlaylists', (_e, pluginId) =>
    wrapResult(() => getPluginUserPlaylists(pluginId))
  );
  handleMainIpc('plugins:getUserAlbums', (_e, pluginId) =>
    wrapResult(() => getPluginUserAlbums(pluginId))
  );
  handleMainIpc('plugins:getAlbumTracks', (_e, pluginId, albumId) =>
    wrapResult(() => getPluginAlbumTracks(pluginId, albumId))
  );
  handleMainIpc('plugins:getPlaylistTracks', (_e, pluginId, playlistId, page, pageSize) =>
    wrapResult(() => getPluginPlaylistTracks(pluginId, playlistId, page, pageSize))
  );
  handleMainIpc('plugins:getArtworkThumb', (_e, pluginId, artworkUrl, maxSize) =>
    readPluginArtworkThumbnail(pluginId, artworkUrl, maxSize)
  );

  handleMainIpc('plugins:getContributions', () => getAggregatedContributions());
  handleMainIpc('plugins:uiContextMenuAction', (_e, pluginId, actionId, track) =>
    wrapResult(() => invokePluginContextMenuAction(pluginId, actionId, track))
  );
  handleMainIpc('plugins:uiDrawerItemClick', (_e, pluginId, sectionId, itemId) =>
    wrapResult(() => invokePluginDrawerItemClick(pluginId, sectionId, itemId))
  );
  handleMainIpc('plugins:uiCommand', (_e, pluginId, commandId) =>
    wrapResult(() => invokePluginCommand(pluginId, commandId))
  );
  handleMainIpc('plugins:uiDetailAction', (_e, pluginId, actionId, payload) =>
    wrapResult(() => invokePluginDetailAction(pluginId, actionId, payload))
  );

  onMainIpc('plugins:host-exec-res', (_e, payload) => {
    resolveHostExecResponse(payload);
  });
  onMainIpc('plugins:registerTracks', (_e, songs) => {
    registerSongSnapshots(songs);
  });
  onMainIpc('plugins:setPrefetchQueue', (_e, payload) => {
    const upcoming = Array.isArray(payload?.upcomingSongs) ? payload.upcomingSongs : [];
    if (upcoming.length > 0) {
      registerSongSnapshots(upcoming);
    }
    setPluginPrefetchQueue(payload?.currentSongUri || null, upcoming);
  });
  onMainIpc('plugins:lifecycleTrackChange', (_e, track) => {
    emitLifecycleTrackChange(track);
  });
  onMainIpc('plugins:lifecyclePlaybackState', (_e, payload) => {
    emitLifecyclePlaybackState(payload);
  });
  onMainIpc('plugins:lifecycleTrackComplete', (_e, payload) => {
    emitLifecycleTrackComplete(payload);
  });
  onMainIpc('plugins:lifecycleTrackError', (_e, payload) => {
    emitLifecycleTrackError(payload);
  });
}
