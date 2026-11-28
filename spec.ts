// ============================================================================
// 共通仕様 (tools/*.ts と src/main.ts の両方から読む)
// ここを変えると、トーン生成・変換・プレイヤーの全部に反映される。
// ============================================================================

/** 解析フレームレート。hop = quality サンプル、quality = rate/62.5 なので常に 62.5fps。 */
export const FPS = 62.5
/** 1ビンの幅 (Hz)。ビン n の周波数 = n * BIN_HZ。元コードの分割数・音域と同一。 */
export const BIN_HZ = 31.25
/** 1リストあたりの最大行数。 */
export const MAX_LIST_ITEMS = 20000

/** Scratch のピッチ効果: 120 = 1オクターブ (再生速度 = 2^(値/120))。 */
export const PITCH_PER_OCTAVE = 120
/** VM がピッチ効果を丸める範囲 (±3 オクターブ)。 */
export const PITCH_LIMIT = 360
/** 元コードのランダムゆらぎ係数: 75 * random(-s, s), s = log10(n+1) - log10(n) */
export const JITTER_SCALE = 75

/** トーン波形のピーク (フルスケール比)。 */
export const TONE_PEAK = 0.95

/** 音量 LUT (1バイト量子化)。q=0 は無音、q=1..255 は MMIN..MMAX の対数等間隔。 */
export const MMIN = 0.02
export const MMAX = 100
export const LEVELS = 256

export interface ToneDef {
  name: string
  /** 基準周波数。rate/hz がちょうど整数サンプルになること (ループが継ぎ目なしになる)。 */
  hz: number
  rate: number
  /** 長さ(秒)。rate*seconds が rate/hz の整数倍であること。 */
  seconds: number
}

/**
 * 音声ファイルは 2 個だけ。全ビン (31.25〜8000Hz = 8 オクターブ) を、
 * ピッチ効果 ±3 オクターブずつで覆うため最低 2 個必要。
 *  A: 220.5Hz → 31.25〜約1750Hz (サンプルが細かい低域用)
 *  B: 1050Hz  → 約1750〜8000Hz
 * 長さは「再生速度が上がるほどループが短くなる」ことを考えて決める
 * (B は最大 7.6 倍速で再生されるので 2 秒でも約 0.26 秒周期になる)。
 */
export const TONES: ToneDef[] = [
  { name: 'toneA', hz: 220.5, rate: 22050, seconds: 8 }, // 100 サンプル/周期, 441 周期
  { name: 'toneB', hz: 1050, rate: 44100, seconds: 8 }, // 42 サンプル/周期, 2100 周期
]

export const qualityFor = (rate: number) => 2 ** Math.round(Math.log2(rate / 62.5))

export function volumeLut(): number[] {
  const lut = [0]
  for (let q = 1; q < LEVELS; q++) {
    lut.push(Number((MMIN * (MMAX / MMIN) ** ((q - 1) / (LEVELS - 2))).toPrecision(5)))
  }
  return lut
}

/** 振幅 v (0..100) → 量子化値 0..255 */
export function quantize(v: number): number {
  if (v < MMIN * 0.7) return 0
  const q = 1 + Math.round(((LEVELS - 2) * Math.log(Math.min(v, MMAX) / MMIN)) / Math.log(MMAX / MMIN))
  return Math.max(1, Math.min(LEVELS - 1, q))
}

export interface BinPlan {
  bin: number
  tone: number // TONES のインデックス
  pitch: number // ピッチ効果の基準値
  jitter: number // ランダムゆらぎの振れ幅 (ピッチ効果単位)
}

/** ビン 1..quality それぞれが、どのトーンをどのピッチで鳴らすか。 */
export function planBins(quality: number): BinPlan[] {
  const out: BinPlan[] = []
  const margin = 1
  for (let bin = 1; bin <= quality; bin++) {
    const f = bin * BIN_HZ
    const fullJitter = JITTER_SCALE * Math.log10(1 + 1 / bin)
    const cands = TONES.map((t, tone) => ({
      tone,
      pitch: PITCH_PER_OCTAVE * Math.log2(f / t.hz),
    })).filter((c) => Math.abs(c.pitch) <= PITCH_LIMIT - margin)
    if (cands.length === 0) throw new Error(`bin ${bin} (${f}Hz) はどのトーンでも ±${PITCH_LIMIT} に収まらない`)
    const best = cands.find((c) => Math.abs(c.pitch) + fullJitter <= PITCH_LIMIT - margin) ?? cands[0]
    const jitter = Math.min(fullJitter, PITCH_LIMIT - margin - Math.abs(best.pitch))
    out.push({
      bin,
      tone: best.tone,
      pitch: Number(best.pitch.toFixed(4)),
      jitter: Number(Math.max(0, jitter).toFixed(4)),
    })
  }
  return out
}
