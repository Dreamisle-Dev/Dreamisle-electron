// 任务栏歌词文档：主窗口渲染进程 → 主进程 → 任务栏窗的稳定数据形状。
// 纯数据转换，无 Electron/DOM 依赖，可用 node --test 直接测试。

/**
 * Build the lyric document forwarded to the taskbar strip.
 * `isStatic` describes the whole document: the first parsed line marks
 * untimed plain-text lyrics, which have no current-line tracking.
 */
export function buildLyricDocument(song, lines) {
  const list = Array.isArray(lines) ? lines : [];
  return {
    songPath: song?.path ?? null,
    title: song?.title || '',
    artist: song?.artist || '',
    album: song?.album || null,
    duration: Number.isFinite(song?.duration) ? song.duration : null,
    isStatic: !!list[0]?.isStatic,
    lines: list.map((line) => {
      const rawTime = Number(line?.time);
      const safeTime = Number.isFinite(rawTime) ? Math.max(0, rawTime) : 0;
      return {
        time: safeTime,
        text: line?.text || '',
        translation: line?.translation || '',
        ...(Array.isArray(line?.words) && line.words.length > 0
          ? {
              words: line.words.map((w) => {
                const rawWordTime = Number(w?.time);
                const wordTime = Number.isFinite(rawWordTime) ? Math.max(0, rawWordTime) : 0;
                const rawEndTime = Number(w?.endTime);
                const wordEndTime = Number.isFinite(rawEndTime)
                  ? Math.max(wordTime, rawEndTime)
                  : wordTime;
                return {
                  time: wordTime,
                  endTime: wordEndTime,
                  text: typeof w?.text === 'string' ? w.text : '',
                };
              }),
            }
          : {}),
      };
    }),
  };
}

/**
 * Build the playback snapshot forwarded to the taskbar strip.
 * Times are integer milliseconds; `rate` defaults to normal speed so the
 * strip's local clock has a usable value even before the audio element reports.
 */
export function buildPlaybackState(song, { currentTimeSec = 0, playing = false, rate = 1 } = {}) {
  const rawSec = Number(currentTimeSec);
  const safeSec = Number.isFinite(rawSec) ? Math.max(0, rawSec) : 0;
  const rawRate = Number(rate);
  const safeRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
  return {
    songPath: song?.path ?? null,
    currentTimeMs: Math.round(safeSec * 1000),
    playing: !!playing,
    rate: safeRate,
  };
}
