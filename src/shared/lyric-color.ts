// 歌词自适应对比互补墨色计算（零 Electron/DOM 依赖）。
// 根据封面提取的 4 色光场与当前浅/深主题，估算歌词区实际背景明度与主色相，
// 生成克制的低饱和互补着色墨色（避免纯黑/纯白生硬感与高饱和互补色刺眼），
// 同时以 WCAG 对比度约束兜底（极端暗封面/亮封面时自动翻转极性确保清晰可读）。

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface AdaptiveLyricColors {
  primary: RgbColor;
  useLightInk: boolean;
  lyric1: string;
  lyric2: string;
  lyric3: string;
  lyric4: string;
}

const LIGHT_BASE: RgbColor = { r: 243, g: 238, b: 246 }; // tokens.css --base (light)
const DARK_BASE: RgbColor = { r: 48, g: 28, b: 52 }; // tokens.css --base (dark)
const LIGHT_VEIL: RgbColor = { r: 255, g: 255, b: 255 };
const DARK_VEIL: RgbColor = { r: 16, g: 8, b: 20 };

const BLOB_WEIGHTS = [0.42, 0.3, 0.16, 0.12] as const;

function clamp255(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function blendOver(fg: RgbColor, bg: RgbColor, alpha: number): RgbColor {
  const a = Math.min(1, Math.max(0, alpha));
  return {
    r: clamp255(fg.r * a + bg.r * (1 - a)),
    g: clamp255(fg.g * a + bg.g * (1 - a)),
    b: clamp255(fg.b * a + bg.b * (1 - a)),
  };
}

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function relativeLuminance({ r, g, b }: RgbColor): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(l1: number, l2: number): number {
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function rgbToHsl({ r, g, b }: RgbColor): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

function hslToRgb(h: number, s: number, l: number): RgbColor {
  const sat = Math.min(1, Math.max(0, s));
  const lig = Math.min(1, Math.max(0, l));
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = lig - c / 2;
  return {
    r: clamp255((r1 + m) * 255),
    g: clamp255((g1 + m) * 255),
    b: clamp255((b1 + m) * 255),
  };
}

/**
 * 压低黄绿区（72°..132°）的互补着色饱和度：
 * 紫色封面的纯 180° 互补色落在黄绿区，适度收敛饱和度可呈现温润象牙青/深苔墨而非刺眼荧光绿。
 */
function yellowGreenDampening(hueDeg: number): number {
  const dist = Math.abs(hueDeg - 102);
  if (dist >= 36) return 1;
  const t = Math.cos((dist / 36) * (Math.PI / 2));
  return 1 - 0.42 * t * t;
}

function estimateAmbientBackground(
  palette: readonly RgbColor[],
  lightTheme: boolean
): { avgLum: number; worstDarkLum: number; worstLightLum: number } {
  const base = lightTheme ? LIGHT_BASE : DARK_BASE;
  const veil = lightTheme ? LIGHT_VEIL : DARK_VEIL;
  const veilAlpha = lightTheme ? 0.14 : 0.5;
  const avgBlobCoverage = lightTheme ? 0.48 : 0.58;
  const peakBlobCoverage = lightTheme ? 0.68 : 0.78;

  let wr = 0;
  let wg = 0;
  let wb = 0;
  let wSum = 0;
  for (let i = 0; i < Math.min(palette.length, BLOB_WEIGHTS.length); i++) {
    const w = BLOB_WEIGHTS[i];
    wr += palette[i].r * w;
    wg += palette[i].g * w;
    wb += palette[i].b * w;
    wSum += w;
  }
  const avgBlob: RgbColor =
    wSum > 0 ? { r: clamp255(wr / wSum), g: clamp255(wg / wSum), b: clamp255(wb / wSum) } : base;

  const avgBg = blendOver(veil, blendOver(avgBlob, base, avgBlobCoverage), veilAlpha);
  const avgLum = relativeLuminance(avgBg);

  let worstDarkLum = avgLum;
  let worstLightLum = avgLum;
  for (let i = 0; i < Math.min(palette.length, 3); i++) {
    const peakBg = blendOver(veil, blendOver(palette[i], base, peakBlobCoverage), veilAlpha);
    const lum = relativeLuminance(peakBg);
    if (lum < worstDarkLum) worstDarkLum = lum;
    if (lum > worstLightLum) worstLightLum = lum;
  }

  return { avgLum, worstDarkLum, worstLightLum };
}

/**
 * 计算与当前封面光场和谐对比、略带互补色温平衡的四档歌词墨色。
 */
export function computeAdaptiveLyricColors(
  palette: readonly RgbColor[],
  lightTheme: boolean
): AdaptiveLyricColors {
  const { avgLum, worstDarkLum, worstLightLum } = estimateAmbientBackground(palette, lightTheme);

  // 默认遵循当前主题极性；极端深色封面（浅色模式下背景压得很暗）或极亮封面（暗色模式下背景抬得很亮）
  // 导致同极性对比不足时自动切到另一侧，保证任何封面下都清晰易读。
  const darkOnAvg = contrastRatio(0.015, avgLum);
  const lightOnAvg = contrastRatio(0.92, avgLum);
  let useLightInk = !lightTheme;
  if (lightTheme && avgLum < 0.2 && lightOnAvg > darkOnAvg * 1.35) {
    useLightInk = true;
  } else if (!lightTheme && avgLum > 0.52 && darkOnAvg > lightOnAvg * 1.35) {
    useLightInk = false;
  }

  // 主色相取榜首色斑（避免把色相相反的 c1/c2 平均成脏灰）
  const primarySwatch = palette[0] ?? (lightTheme ? LIGHT_BASE : DARK_BASE);
  const { h: domHue, s: domSat } = rgbToHsl(primarySwatch);
  const isChromatic = domSat >= 0.08;

  const compHue = (domHue + 180) % 360;
  let targetSat = 0;
  if (isChromatic) {
    const rawSat = useLightInk
      ? Math.min(0.46, 0.14 + domSat * 0.34)
      : Math.min(0.48, 0.18 + domSat * 0.32);
    targetSat = rawSat * yellowGreenDampening(compHue);
  }

  let targetLight = useLightInk ? 0.92 : 0.15;
  let ink: RgbColor = isChromatic
    ? hslToRgb(compHue, targetSat, targetLight)
    : useLightInk
      ? { r: 246, g: 246, b: 248 }
      : { r: 24, g: 24, b: 28 };

  // WCAG 对比度保障循环：同时校验均值背景（目标 >= 7.2）与最不利色斑区（目标 >= 4.8）
  const worstBgLum = useLightInk ? worstLightLum : worstDarkLum;
  for (let step = 0; step < 12; step++) {
    const inkLum = relativeLuminance(ink);
    const cAvg = contrastRatio(inkLum, avgLum);
    const cWorst = contrastRatio(inkLum, worstBgLum);
    if (cAvg >= 7.2 && cWorst >= 4.8) break;

    if (useLightInk) {
      if (targetLight >= 0.985) break;
      targetLight = Math.min(0.985, targetLight + 0.015);
    } else {
      if (targetLight <= 0.04) break;
      targetLight = Math.max(0.04, targetLight - 0.015);
    }
    targetSat *= 0.92;
    ink = isChromatic ? hslToRgb(compHue, targetSat, targetLight) : hslToRgb(0, 0, targetLight);
  }

  const { r, g, b } = ink;
  return {
    primary: ink,
    useLightInk,
    lyric1: `rgb(${r}, ${g}, ${b})`,
    lyric2: `rgba(${r}, ${g}, ${b}, ${useLightInk ? 0.72 : 0.72})`,
    lyric3: `rgba(${r}, ${g}, ${b}, ${useLightInk ? 0.62 : 0.66})`,
    lyric4: `rgba(${r}, ${g}, ${b}, ${useLightInk ? 0.56 : 0.52})`,
  };
}
