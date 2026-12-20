// 均衡器的纯逻辑：频段拓扑、现代通透预设曲线、存储校验与基于真实级联频响的自动前级。
// 不碰 DOM、不碰 Web Audio —— 音频图在 renderer/js/audio-graph.js。
import type { EqualizerSettings } from './types.js';

export type EqFilterType = 'lowshelf' | 'peaking' | 'highshelf';

export interface EqBandSpec {
  readonly freq: number;
  readonly type: EqFilterType;
  readonly filterFreq: number;
  readonly Q: number;
}

export interface EqPreset {
  readonly id: string;
  readonly gains: readonly number[];
}

// ISO 标准十段（1 倍频程显示刻度）
export const EQ_BANDS: readonly number[] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_GAIN_LIMIT = 12; // dB
export const EQ_GAIN_STEP = 0.5; // dB
export const EQ_BAND_Q = 1.41; // ISO 1 倍频程标准图形均衡 Q 值（√2），相邻频段平滑衔接不断层

// 每段滤波器声学拓扑：
// - 31 Hz 采用 lowshelf (48 Hz, Butterworth Q=0.707)：极低频下潜扎实饱满；
// - 62 Hz – 8 kHz 采用 peaking (Q=1.41)：标准 1 倍频程带宽，推拉单段即可明显感知；
// - 16 kHz 采用 highshelf (10 kHz, Q=0.707)：常规耳机与音箱都能清晰感知的空气感与泛音亮度。
export const EQ_BAND_SPECS: readonly EqBandSpec[] = [
  { freq: 31, type: 'lowshelf', filterFreq: 48, Q: 0.707 },
  { freq: 62, type: 'peaking', filterFreq: 62, Q: EQ_BAND_Q },
  { freq: 125, type: 'peaking', filterFreq: 125, Q: EQ_BAND_Q },
  { freq: 250, type: 'peaking', filterFreq: 250, Q: EQ_BAND_Q },
  { freq: 500, type: 'peaking', filterFreq: 500, Q: EQ_BAND_Q },
  { freq: 1000, type: 'peaking', filterFreq: 1000, Q: EQ_BAND_Q },
  { freq: 2000, type: 'peaking', filterFreq: 2000, Q: EQ_BAND_Q },
  { freq: 4000, type: 'peaking', filterFreq: 4000, Q: EQ_BAND_Q },
  { freq: 8000, type: 'peaking', filterFreq: 8000, Q: EQ_BAND_Q },
  { freq: 16000, type: 'highshelf', filterFreq: 10000, Q: 0.707 },
];

export const FLAT_GAINS: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

// 综合 Poweramp / 发烧社区经典十段调音曲线整理的 12 套高辨识度预设（31Hz → 16kHz，单位 dB）：
// 每套风格拉开明确的频谱重心（清澈 / 均衡 / 人声 / 流行 / ACG 女毒 / 摇滚 / 原声 / 古典 / 电子 / 低音 / 爵士 / 深夜），
// 配合响度平衡前级与末端透明软限幅，切换即闻其别且不削顶。
export const EQ_PRESETS: readonly EqPreset[] = [
  { id: 'clear', gains: [-2, -1.5, -1.5, -3.5, -2.5, 0, 2.5, 4, 5, 6] },
  { id: 'hifi', gains: [2.5, 2, 0.5, -1, -1, 0, 1, 2, 2.5, 3] },
  { id: 'vocal', gains: [-3.5, -2.5, -1.5, 0, 3, 5, 4.5, 2.5, 0, -1] },
  { id: 'pop', gains: [1.5, 3, 2, 0, -1, 1.5, 3, 2.5, 1.5, 1] },
  { id: 'acg', gains: [-2, -1, 0, -1.5, 0, 2, 4.5, 4, 4.5, 5.5] },
  { id: 'rock', gains: [4.5, 5, 2, -1.5, -3, -0.5, 2, 4, 5.5, 4] },
  { id: 'acoustic', gains: [-1.5, 1, 3, 2, -1, 1, 2.5, 3.5, 2.5, 1.5] },
  { id: 'classical', gains: [2, 1.5, 0.5, 0, -0.5, -1, -1, 1.5, 3.5, 5] },
  { id: 'electronic', gains: [6.5, 6, 2.5, -2, -3.5, -1.5, 1, 3, 5, 6] },
  { id: 'bass', gains: [7.5, 7, 4.5, 1.5, -1.5, -2, -1.5, -1, 0, -0.5] },
  { id: 'jazz', gains: [2, 3.5, 3, 1.5, -1, 0, 1.5, 0.5, 2.5, 3] },
  { id: 'night', gains: [4.5, 3.5, 2, 0.5, -0.5, -1.5, -3, -4.5, -5, -4.5] },
];

export const DEFAULT_EQ: EqualizerSettings = { enabled: false, gains: [...FLAT_GAINS] };

// 单段增益：非有限数按 0（损坏项归零，不牵连其余段），夹到 ±12 并按 0.5 dB 步进规整
function sanitizeGain(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const clamped = Math.min(EQ_GAIN_LIMIT, Math.max(-EQ_GAIN_LIMIT, value));
  const stepped = Math.round(clamped / EQ_GAIN_STEP) * EQ_GAIN_STEP;
  return stepped === 0 ? 0 : stepped; // 顺手消掉 -0
}

// 存储里的数据可能被手改坏：整条形状不对就回落平直，单段坏只坏那一段
export function normalizeEq(raw: unknown): EqualizerSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, gains: [...FLAT_GAINS] };
  }
  const source = raw as { enabled?: unknown; gains?: unknown };
  const gains =
    Array.isArray(source.gains) && source.gains.length === EQ_BANDS.length
      ? source.gains.map(sanitizeGain)
      : [...FLAT_GAINS];
  return { enabled: source.enabled === true, gains };
}

// 按 Web Audio API (Audio EQ Cookbook) 双二阶传递函数计算单段在频率 f 的幅频响应（dB）
function singleBiquadMagDb(
  spec: EqBandSpec,
  gainDb: number,
  f: number,
  sampleRate = 48000
): number {
  if (!gainDb) return 0;
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * spec.filterFreq) / sampleRate;
  const cosw0 = Math.cos(w0);
  const sinw0 = Math.sin(w0);
  let b0: number;
  let b1: number;
  let b2: number;
  let a0: number;
  let a1: number;
  let a2: number;

  if (spec.type === 'peaking') {
    const alpha = sinw0 / (2 * spec.Q);
    b0 = 1 + alpha * A;
    b1 = -2 * cosw0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosw0;
    a2 = 1 - alpha / A;
  } else if (spec.type === 'lowshelf') {
    const alpha = (sinw0 / 2) * Math.SQRT2;
    const sq = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosw0 + sq);
    b1 = 2 * A * (A - 1 - (A + 1) * cosw0);
    b2 = A * (A + 1 - (A - 1) * cosw0 - sq);
    a0 = A + 1 + (A - 1) * cosw0 + sq;
    a1 = -2 * (A - 1 + (A + 1) * cosw0);
    a2 = A + 1 + (A - 1) * cosw0 - sq;
  } else {
    const alpha = (sinw0 / 2) * Math.SQRT2;
    const sq = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosw0 + sq);
    b1 = -2 * A * (A - 1 + (A + 1) * cosw0);
    b2 = A * (A + 1 + (A - 1) * cosw0 - sq);
    a0 = A + 1 - (A - 1) * cosw0 + sq;
    a1 = 2 * (A - 1 - (A + 1) * cosw0);
    a2 = A + 1 - (A - 1) * cosw0 - sq;
  }

  const w = (2 * Math.PI * f) / sampleRate;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const nr = b0 + b1 * cos1 + b2 * cos2;
  const ni = -(b1 * sin1 + b2 * sin2);
  const dr = a0 + a1 * cos1 + a2 * cos2;
  const di = -(a1 * sin1 + a2 * sin2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

export function evaluateEqResponseDb(
  gains: readonly number[],
  f: number,
  sampleRate = 48000
): number {
  let total = 0;
  for (let i = 0; i < EQ_BAND_SPECS.length; i++) {
    total += singleBiquadMagDb(EQ_BAND_SPECS[i], gains[i] || 0, f, sampleRate);
  }
  return total;
}

const PREAMP_PROBE_FREQS = [
  28, 42, 62, 90, 125, 180, 250, 360, 500, 720, 1000, 1450, 2000, 2900, 4000, 5800, 8000, 11500,
  16000,
];

// 自动前级：做适度响度补偿（约 45% 峰值余量）而不是 100% 极端压低全曲响度；
// 这样切预设时整体响度与平直档保持接近、被提升的频段真正“浮出来”，
// 瞬态极端峰值再由 audio-graph.js 末端的透明软限幅器兜底防削顶。
export function computePreampDb(gains: readonly number[] | null | undefined): number {
  if (!Array.isArray(gains) || gains.every((g) => !g || g <= 0)) return 0;

  let effectivePeak = 0;
  for (const f of PREAMP_PROBE_FREQS) {
    let mag = evaluateEqResponseDb(gains, f);
    if (f >= 10000) mag -= 1.5;
    if (mag > effectivePeak) effectivePeak = mag;
  }

  if (effectivePeak <= 0.5) return 0;
  const compensated = effectivePeak * 0.45;
  const rounded = Math.round(compensated / EQ_GAIN_STEP) * EQ_GAIN_STEP;
  return -Math.min(EQ_GAIN_LIMIT, rounded);
}

// 曲线 → 预设 id。全平直返回 'flat'（它不是预设按钮，是「没调过」的状态），
// 都对不上就是用户手拖出来的 'custom'。
export function matchPresetId(gains: readonly number[]): string {
  if (gains.every((g) => g === 0)) return 'flat';
  const match = EQ_PRESETS.find((preset) => preset.gains.every((g, i) => g === gains[i]));
  return match ? match.id : 'custom';
}
