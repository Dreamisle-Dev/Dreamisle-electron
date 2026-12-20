import type { DreamApi, LyricsApi, TaskbarApi, TrayMenuApi } from '../shared/types.js';

interface FontData {
  family: string;
  fullName: string;
  postscriptName: string;
  style: string;
}

declare global {
  interface Window {
    dreamApi: DreamApi;
    lyricsApi: LyricsApi;
    taskbarApi: TaskbarApi;
    trayMenuApi: TrayMenuApi;
    queryLocalFonts?: () => Promise<FontData[]>;
  }
}
