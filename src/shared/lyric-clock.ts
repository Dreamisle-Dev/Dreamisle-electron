// 逐字歌词平滑时钟工具（零 Electron/DOM 依赖，供主窗口、F6 舞台、桌面歌词、任务栏歌词共用）。
// - AudioSmoothClock：在 Chromium 音频回调间隙用 performance.now() 做单调插值，消除高刷屏阶梯感；
// - RemotePlaybackClock：在独立窗口接收 IPC 进度快照时平滑纠偏，消除 200ms 同步引起的回跳抖动。

export interface AudioClockSource {
  currentTime: number;
  paused: boolean;
  playbackRate?: number;
}

export interface RemotePlaybackSnapshot {
  currentTimeMs?: number;
  playing?: boolean;
  rate?: number;
  songPath?: string | null;
}

const AUDIO_HARD_SNAP_MS = 90;
const AUDIO_DRIFT_BLEND = 0.35;
const AUDIO_MAX_EXTRAPOLATE_MS = 85;

const REMOTE_HARD_SNAP_MS = 130;
const REMOTE_DRIFT_BLEND = 0.35;

function safeRateOf(rawRate: number | undefined): number {
  const rate = Number(rawRate);
  return Number.isFinite(rate) && rate > 0 ? rate : 1;
}

/**
 * 主渲染进程内基于 <audio> 的平滑播放时钟。
 * 在两次 audio.currentTime 更新之间按 playbackRate 连续推进，避免 60/120Hz 屏幕上出现逐帧阶梯跳变。
 */
export class AudioSmoothClock {
  private anchorTimeMs = 0;
  private anchorPerf = 0;
  private lastRawMs = 0;
  private lastReturnedMs = 0;
  private lastRate = 1;
  private wasPlaying = false;

  reset(timeMs?: number, nowPerf = performance.now()): void {
    const safeMs =
      typeof timeMs === 'number' && Number.isFinite(timeMs) && timeMs >= 0 ? timeMs : 0;
    this.anchorTimeMs = safeMs;
    this.anchorPerf = nowPerf;
    this.lastRawMs = safeMs;
    this.lastReturnedMs = safeMs;
    this.wasPlaying = false;
  }

  getTimeMs(audio: AudioClockSource | null | undefined, nowPerf = performance.now()): number {
    if (!audio) return 0;

    const rawSec = Number(audio.currentTime);
    const rawMs = Number.isFinite(rawSec) && rawSec >= 0 ? rawSec * 1000 : 0;
    const rate = safeRateOf(audio.playbackRate);

    if (audio.paused) {
      this.anchorTimeMs = rawMs;
      this.anchorPerf = nowPerf;
      this.lastRawMs = rawMs;
      this.lastReturnedMs = rawMs;
      this.lastRate = rate;
      this.wasPlaying = false;
      return rawMs;
    }

    if (!this.wasPlaying || rate !== this.lastRate) {
      this.anchorTimeMs = rawMs;
      this.anchorPerf = nowPerf;
      this.lastRawMs = rawMs;
      this.lastReturnedMs = rawMs;
      this.lastRate = rate;
      this.wasPlaying = true;
      return rawMs;
    }

    const elapsed = Math.max(0, nowPerf - this.anchorPerf);
    const rawEst = this.anchorTimeMs + elapsed * rate;
    const cappedEst = Math.max(
      this.lastReturnedMs,
      Math.min(rawEst, this.lastRawMs + AUDIO_MAX_EXTRAPOLATE_MS * rate)
    );

    if (rawMs !== this.lastRawMs) {
      const drift = rawMs - cappedEst;
      if (Math.abs(drift) > AUDIO_HARD_SNAP_MS) {
        this.anchorTimeMs = rawMs;
        this.anchorPerf = nowPerf;
        this.lastRawMs = rawMs;
        this.lastReturnedMs = rawMs;
        return rawMs;
      }

      const blended = Math.max(this.lastReturnedMs, cappedEst + drift * AUDIO_DRIFT_BLEND);
      this.anchorTimeMs = blended;
      this.anchorPerf = nowPerf;
      this.lastRawMs = rawMs;
      this.lastReturnedMs = blended;
      return blended;
    }

    this.lastReturnedMs = cappedEst;
    return cappedEst;
  }
}

/**
 * 独立渲染进程（桌面歌词 / 任务栏歌词）基于 IPC 播放快照的防回跳平滑时钟。
 * 连续播放时对小幅 IPC 抖动做平滑收束而非硬覆盖，避免扫字边缘每 200ms 轻微回弹。
 */
export class RemotePlaybackClock {
  private baseTimeMs = 0;
  private basePerf = 0;
  private lastReturnedMs = 0;
  private _playing = false;
  private _rate = 1;
  private _songPath: string | null = null;

  get playing(): boolean {
    return this._playing;
  }

  get rate(): number {
    return this._rate;
  }

  get songPath(): string | null {
    return this._songPath;
  }

  reset(nowPerf = performance.now()): void {
    this.baseTimeMs = 0;
    this.basePerf = nowPerf;
    this.lastReturnedMs = 0;
    this._playing = false;
    this._rate = 1;
    this._songPath = null;
  }

  update(snapshot: RemotePlaybackSnapshot | null | undefined, nowPerf = performance.now()): void {
    if (!snapshot || typeof snapshot !== 'object') {
      this.reset(nowPerf);
      return;
    }

    const rawMs = Number(snapshot.currentTimeMs);
    const incomingMs = Number.isFinite(rawMs) && rawMs >= 0 ? rawMs : 0;
    const nextPlaying = Boolean(snapshot.playing);
    const nextRate = safeRateOf(snapshot.rate);
    const nextSongPath = typeof snapshot.songPath === 'string' ? snapshot.songPath : null;

    const sameStream =
      this._playing && nextPlaying && this._songPath === nextSongPath && this._rate === nextRate;

    if (sameStream) {
      const est = this.baseTimeMs + Math.max(0, nowPerf - this.basePerf) * this._rate;
      const drift = incomingMs - est;
      if (Math.abs(drift) <= REMOTE_HARD_SNAP_MS) {
        const blended = Math.max(this.lastReturnedMs, est + drift * REMOTE_DRIFT_BLEND);
        this.baseTimeMs = blended;
        this.basePerf = nowPerf;
        this.lastReturnedMs = blended;
        return;
      }
    }

    this.baseTimeMs = incomingMs;
    this.basePerf = nowPerf;
    this.lastReturnedMs = incomingMs;
    this._playing = nextPlaying;
    this._rate = nextRate;
    this._songPath = nextSongPath;
  }

  getTimeMs(nowPerf = performance.now()): number {
    if (!this._playing) return this.baseTimeMs;
    const est = this.baseTimeMs + Math.max(0, nowPerf - this.basePerf) * this._rate;
    const next = Math.max(this.lastReturnedMs, est);
    this.lastReturnedMs = next;
    return next;
  }
}
