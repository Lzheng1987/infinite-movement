'use strict';

const { noteBase } = require('./notation');

// ---------- 乐谱生成器：算法作曲 ----------
// genParams:
// { name, key, scale, bpm, bars, style, density, seed, bass }

const scaleIntervals = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  pentatonic: [0, 2, 4, 7, 9],
};

const scaleNameCN = {
  major: '自然大调',
  minor: '自然小调',
  pentatonic: '五声音阶',
};

const styleNameCN = {
  random: '随机漫步',
  scale: '音阶跑动',
  arp: '和弦琶音',
  pop: '流行旋律',
  chord: '柱式和弦',
};

// 大调常用和声进行 I V vi IV（以半音为根音偏移）
const majorProg = [[0, 4, 7], [7, 11, 14], [9, 12, 16], [5, 9, 12]];

// 小调进行 i VI III VII
const minorProg = [[0, 3, 7], [8, 12, 15], [3, 7, 10], [10, 14, 17]];

function keyRoot(key) {
  if (!key || key.length < 1) throw new Error('调性无效');
  const letter = key[0].toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(noteBase, letter)) {
    throw new Error(`不认识的调性: ${JSON.stringify(key)}`);
  }
  let sem = noteBase[letter];
  for (const c of key.slice(1)) {
    if (c === '#') sem++;
    else if (c === 'b') sem--;
    else throw new Error(`调性无效: ${JSON.stringify(key)}`);
  }
  return ((sem % 12) + 12) % 12;
}

// scalePitch 取音阶第 idx 度（支持正负越过八度），基准八度 octave。
// JS 的 % 对负数返回负余数，必须先把 deg 归一化到 [0,n)，否则会取到 undefined
function scalePitch(root, intervals, idx, octave) {
  const n = intervals.length;
  let oct = Math.trunc(idx / n);
  let deg = idx % n;
  if (deg < 0) {
    deg += n;
    oct--;
  }
  return (octave + 1) * 12 + root + intervals[deg] + 12 * oct;
}

// 可复现的 32 位伪随机数发生器（mulberry32）
function makeRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    float64: next,
    intn: (n) => Math.floor(next() * n),
  };
}

function generateScore(input) {
  const p = { ...input };
  if (!(p.bpm > 0)) p.bpm = 100;
  if (p.bpm > 220) p.bpm = 220;
  if (!(p.bars > 0)) p.bars = 8;
  p.bars = Math.trunc(p.bars);
  if (p.bars <= 0) p.bars = 8;
  if (p.bars > 64) p.bars = 64;
  if (!(p.density > 0)) p.density = 0.6;
  keyRoot(p.key);
  if (!Object.prototype.hasOwnProperty.call(scaleIntervals, p.scale)) {
    throw new Error(`不支持的音阶类型: ${JSON.stringify(p.scale)}`);
  }
  if (!Object.prototype.hasOwnProperty.call(styleNameCN, p.style)) {
    p.style = 'random';
  }
  if (!p.seed) {
    p.seed = (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) % 100000;
    if (p.seed === 0) p.seed = 1;
  }
  const rng = makeRng(p.seed);

  const root = keyRoot(p.key);
  const melodyOct = 4;
  const prog = p.scale === 'minor' ? minorProg : majorProg;

  const beatSec = 60.0 / p.bpm;
  const notes = [];

  const emit = (pitch, start, dur, vel) => {
    notes.push({ start, duration: dur, pitch, velocity: vel });
  };

  // 旋律节奏型（拍数序列）
  const rhythmPool = [
    [1, 1, 1, 1],
    [0.5, 0.5, 1, 1, 1],
    [1, 0.5, 0.5, 1, 0.5, 0.5],
    [0.5, 0.5, 0.5, 0.5, 1, 1],
    [1.5, 0.5, 1, 1],
    [0.5, 0.5, 1.5, 0.5, 1],
  ];

  let curIdx = 0; // 音阶度数游标

  for (let bar = 0; bar < p.bars; bar++) {
    const barStart = bar * 4 * beatSec;
    const chord = prog[bar % prog.length];

    switch (p.style) {
      case 'scale': { // 音阶跑动：上/下行八分音符
        const dir = bar % 2 === 1 ? -1 : 1;
        const base = (bar * 2) % 7;
        for (let i = 0; i < 8; i++) {
          const idx = base + dir * i;
          const t = barStart + i * 0.5 * beatSec;
          emit(scalePitch(root, scaleIntervals[p.scale], idx, melodyOct), t, 0.5 * beatSec * 0.92, 92);
        }
        break;
      }
      case 'arp': { // 琶音分解：1-5-3-5-8-5-3-5 八分音符
        const pattern = [0, 2, 1, 2, 3, 2, 1, 2]; // 和弦音索引
        for (let i = 0; i < pattern.length; i++) {
          const ci = pattern[i];
          const semi = chord[ci % chord.length] + 12 * Math.floor(ci / chord.length);
          const pitch = (melodyOct + 1) * 12 + root + semi;
          const t = barStart + i * 0.5 * beatSec;
          emit(pitch, t, 0.5 * beatSec * 0.92, 90);
        }
        break;
      }
      case 'chord': { // 柱式和弦：每小节两个和弦块，整块同时发声 → 前端识别为和弦并分身跳跃
        for (let block = 0; block < 2; block++) {
          const ch = prog[(bar + block) % prog.length];
          const dur = 2 * beatSec * 0.94;
          for (const semi of ch) {
            emit((melodyOct + 1) * 12 + root + semi, barStart + block * 2 * beatSec, dur, 92);
          }
        }
        break;
      }
      case 'pop': { // 流行旋律：强拍和弦音 + 弱拍经过音
        const strong = [0, 1, 2]; // 和弦音轮换
        let pos = 0;
        let si = 0;
        while (pos < 4.0) {
          let beats;
          let pitch;
          if (si % 2 === 0) { // 强拍落在和弦音
            const semi = chord[strong[si % strong.length] % chord.length];
            pitch = (melodyOct + 1) * 12 + root + semi;
            beats = 1;
            if (rng.float64() < 0.3) beats = 1.5;
          } else { // 弱拍音阶经过音
            const step = rng.intn(3) - 1; // -1,0,1
            curIdx += step;
            if (curIdx < 0) curIdx = 0;
            if (curIdx > 13) curIdx = 13;
            pitch = scalePitch(root, scaleIntervals[p.scale], curIdx, melodyOct);
            beats = 0.5;
          }
          emit(pitch, barStart + pos * beatSec, beats * beatSec * 0.92, 96);
          pos += beats;
          si++;
        }
        break;
      }
      default: { // random 随机漫步
        let rhythm = rhythmPool[rng.intn(rhythmPool.length)];
        if (rng.float64() < p.density * 0.4) {
          rhythm = rhythmPool[rng.intn(rhythmPool.length)];
        }
        let pos = 0;
        for (const beats of rhythm) {
          if (pos >= 4.0) break;
          // 步进：倾向小步，偶发跳进
          let step = 0;
          const r = rng.float64();
          if (r < 0.3) step = 1;
          else if (r < 0.55) step = -1;
          else if (r < 0.7) step = 2;
          else if (r < 0.8) step = -2;
          else if (r < 0.85) step = 4;
          curIdx += step;
          if (curIdx < -3) curIdx = -3;
          if (curIdx > 13) curIdx = 13;
          emit(scalePitch(root, scaleIntervals[p.scale], curIdx, melodyOct),
            barStart + pos * beatSec, beats * beatSec * 0.92, 88 + rng.intn(20));
          pos += beats;
        }
        break;
      }
    }

    // 低音声部：每小节根音（换和弦时低八度长音）
    if (p.bass) {
      const bassPitch = 3 * 12 + root + chord[0]; // 八度3根音
      emit(bassPitch, barStart, 2 * beatSec * 0.95, 70);
      emit(bassPitch + 7, barStart + 2 * beatSec, 2 * beatSec * 0.95, 62);
    }
  }

  if (!p.name) {
    const scaleCn = { major: '大调', minor: '小调', pentatonic: '五声' }[p.scale];
    p.name = `生成 · ${p.key.toUpperCase()}${scaleCn}${styleNameCN[p.style]} ·#${p.seed % 10000}`;
  }
  return { notes, params: p };
}

module.exports = {
  scaleIntervals,
  scaleNameCN,
  styleNameCN,
  keyRoot,
  scalePitch,
  generateScore,
};
