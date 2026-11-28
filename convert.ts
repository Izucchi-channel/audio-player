// 音声ファイル → フレームごとのスペクトル(16進テキスト) への変換。
//   npx tsx convert.ts input.mp3 [--rate 16000] [--gain 1] [--align center|start] [--lines 20000] [--out generated]
// 出力:
//   generated/frames_000.txt ...  1行=1フレーム(62.5fps)。1ファイル最大 --lines 行 (既定 20000)
//   generated/meta.json           プレイヤーが読むメタ情報
// frames_*.txt は Scratch のリスト右クリック「インポート」にもそのまま使える。
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FPS, MAX_LIST_ITEMS, TONE_PEAK, qualityFor, quantize } from '../src/spec.ts'

// ---- 引数 ----------------------------------------------------------------
const args = process.argv.slice(2)
const opt = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : def
}
const input = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')))
if (!input) {
  console.error('使い方: tsx convert.ts <音声ファイル> [--rate 16000|8000] [--gain 1] [--align center|start] [--lines 20000]')
  process.exit(1)
}
const rate = Number(opt('rate', '16000'))
const gain = Number(opt('gain', '1'))
const align = opt('align', 'center')
const linesPerList = Math.min(Number(opt('lines', String(MAX_LIST_ITEMS))), MAX_LIST_ITEMS)
const outDir = join(process.cwd(), opt('out', 'generated'))

const quality = qualityFor(rate)
if (quality + 0 > 299) throw new Error('quality が大きすぎる (クローン上限 300)。--rate 16000 以下にしてください')
const N = quality * 4 // FFT 長 (元コードと同じ quality*4)
const hop = quality // 元コードの s - s % quality と同じ → 常に 62.5fps

// ---- デコード (ffmpeg) ------------------------------------------------------
const ff = spawnSync(
  'ffmpeg',
  ['-v', 'error', '-i', input, '-vn', '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-'],
  { maxBuffer: 2 ** 31 },
)
if (ff.error || ff.status !== 0) {
  console.error('ffmpeg でのデコードに失敗しました。ffmpeg をインストールして PATH に通してください。')
  console.error(ff.error?.message ?? ff.stderr?.toString())
  process.exit(1)
}
const raw = ff.stdout
const pcm = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength - (raw.byteLength % 4)))

// ---- FFT (radix-2, in place) -----------------------------------------------
const rev = new Uint32Array(N)
for (let i = 0, bits = Math.log2(N); i < N; i++) {
  let r = 0
  for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
  rev[i] = r
}
const cosT = new Float64Array(N / 2)
const sinT = new Float64Array(N / 2)
for (let i = 0; i < N / 2; i++) {
  cosT[i] = Math.cos((2 * Math.PI * i) / N)
  sinT[i] = -Math.sin((2 * Math.PI * i) / N)
}
function fft(re: Float64Array, im: Float64Array) {
  for (let i = 0; i < N; i++) {
    const j = rev[i]
    if (j > i) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1
    const step = N / size
    for (let start = 0; start < N; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cosT[k * step]
        const wi = sinT[k * step]
        const a = start + k
        const b = a + half
        const tr = re[b] * wr - im[b] * wi
        const ti = re[b] * wi + im[b] * wr
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] += tr
        im[a] += ti
      }
    }
  }
}

// ---- STFT → 量子化 ---------------------------------------------------------
const win = new Float64Array(N)
let winSum = 0
for (let i = 0; i < N; i++) {
  win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N) // Hann
  winSum += win[i]
}
const frames = Math.ceil(pcm.length / hop)
const re = new Float64Array(N)
const im = new Float64Array(N)
const lines: string[] = []
let clipped = 0
const hex = (n: number) => n.toString(16).padStart(2, '0')

for (let k = 0; k < frames; k++) {
  const start = align === 'start' ? k * hop : k * hop - N / 2
  for (let i = 0; i < N; i++) {
    const p = start + i
    re[i] = p >= 0 && p < pcm.length ? pcm[p] * win[i] : 0
    im[i] = 0
  }
  fft(re, im)
  let s = ''
  for (let c = 1; c <= quality; c++) {
    const mag = Math.hypot(re[2 * c], im[2 * c])
    // 振幅(フルスケール=1)。最後のビン(ナイキスト)だけ鏡像が無いので 2 倍しない
    const amp = (c === quality ? mag : 2 * mag) / winSum
    const v = (100 * gain * amp) / TONE_PEAK
    if (v > 100) clipped++
    s += hex(quantize(v))
  }
  // 末尾の無音(00)は省略。プレイヤー側は範囲外の letter を "" として 0 扱いにする
  let end = s.length
  while (end > 2 && s.startsWith('00', end - 2)) end -= 2
  lines.push(s.slice(0, end))
}

// ---- 書き出し ---------------------------------------------------------------
mkdirSync(outDir, { recursive: true })
for (const f of readdirSync(outDir)) if (/^frames_\d+\.txt$/.test(f)) rmSync(join(outDir, f))
const lists = Math.max(1, Math.ceil(lines.length / linesPerList))
let bytes = 0
for (let l = 0; l < lists; l++) {
  const text = lines.slice(l * linesPerList, (l + 1) * linesPerList).join('\n')
  bytes += text.length
  writeFileSync(join(outDir, `frames_${String(l).padStart(3, '0')}.txt`), text)
}
const meta = { rate, quality, fps: FPS, frames: lines.length, linesPerList, lists, gain, align, source: input }
writeFileSync(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))

console.log(`入力      : ${input}`)
console.log(`長さ      : ${(pcm.length / rate).toFixed(2)} 秒 (${rate}Hz に変換)`)
console.log(`分割      : ${quality} ビン × ${BIN_HZ_TEXT()} (FFT ${N}, hop ${hop}, ${FPS}fps, ${align})`)
console.log(`フレーム  : ${lines.length}  → リスト ${lists} 個 (各 ${linesPerList} 行以内)`)
console.log(`テキスト  : ${(bytes / 1024 / 1024).toFixed(2)} MB`)
if (clipped) console.log(`注意      : ${clipped} 値が 100 を超えて飽和 (--gain を下げると歪みが減ります)`)

function BIN_HZ_TEXT() {
  return '31.25Hz'
}
