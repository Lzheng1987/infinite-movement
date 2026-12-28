'use strict';

// ---------- 文本记谱 / 和弦名解析 ----------
// 单音：C4 D#4 E5:2 R（休止）  —— 空格分隔，:后为拍数（默认1拍）
// 和弦：[C4 E4 G4]:2  —— 方括号内多个音同时发声，:后为持续拍数
//       [C4m] [G7]:1  —— 方括号内也可写和弦名（根音+八度+质量），自动展开
// 音名区分度数：C D E F G A B，支持 # 升号 / b 降号，数字为八度（C4=中央C）

const noteBase = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// 和弦质量 → 相对根音的半音音程
const chordQualities = {
  '': [0, 4, 7], // 大三和弦（默认）
  maj: [0, 4, 7],
  m: [0, 3, 7], // 小三和弦
  min: [0, 3, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  7: [0, 4, 7, 10], // 属七
  maj7: [0, 4, 7, 11],
  m7: [0, 3, 7, 10],
  min7: [0, 3, 7, 10],
  dim7: [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10],
  add9: [0, 4, 7, 14],
  9: [0, 4, 7, 10, 14],
};

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function quote(s) {
  return JSON.stringify(String(s));
}

// parseChordName 把和弦名（C / Am / F#m7 / Bbmaj7 / G7 ...）展开成 MIDI 音高列表。
// 根音后可选升降号与八度数字；缺省八度用 octave；斜杠和弦 C/E 会将最低音替换为转位低音。
function parseChordName(name, octave) {
  name = String(name).trim();
  if (name === '') throw new Error('和弦名为空');
  let bassName = '';
  const slash = name.indexOf('/');
  if (slash >= 0) {
    bassName = name.slice(slash + 1).trim();
    name = name.slice(0, slash).trim();
  }
  if (name === '') throw new Error('和弦名无效');
  const letter = name[0].toUpperCase();
  if (!hasOwn(noteBase, letter)) throw new Error(`不认识的和弦根音: ${quote(name)}`);
  let rootSem = noteBase[letter];
  let i = 1;
  while (i < name.length && (name[i] === '#' || name[i] === 'b')) {
    if (name[i] === '#') rootSem++;
    else rootSem--;
    i++;
  }
  let oct = octave;
  if (i < name.length && name[i] >= '0' && name[i] <= '8') {
    const digit = name[i];
    const isQuality = hasOwn(chordQualities, digit); // 7/9 这类数字是和弦质量，不是八度
    if (i + 1 < name.length || !isQuality) {
      oct = Number(name[i]);
      i++;
    }
  }
  const quality = name.slice(i);
  if (!hasOwn(chordQualities, quality)) {
    throw new Error(`不支持的和弦类型: ${quote(quality)}（可用 maj/m/dim/aug/sus2/sus4/7/maj7/m7/dim7/m7b5/add9/9）`);
  }
  const intervals = chordQualities[quality];
  const rootPC = ((rootSem % 12) + 12) % 12;
  const base = (oct + 1) * 12 + rootPC;
  const pitches = [];
  for (const iv of intervals) {
    const p = base + iv;
    if (p >= 21 && p <= 108) pitches.push(p);
  }
  if (pitches.length === 0) throw new Error(`和弦音高超出范围: ${quote(name)}`);
  if (bassName !== '') {
    try {
      const { pitch: bp } = parseNoteToken(bassName + '3'); // 转位低音默认八度 3
      if (bp < pitches[0]) pitches[0] = bp;
    } catch (_) {
      // 低音写法无效时忽略
    }
  }
  return pitches;
}

// tokenizeNotation 按空白切分，但把 [ ... ] 包裹的和弦（含其后 :拍数 后缀）保留为一个整体 token。
function tokenizeNotation(text) {
  const tokens = [];
  let cur = '';
  let depth = 0;
  const flush = () => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = '';
    }
  };
  for (const r of String(text)) {
    if (r === '[') {
      if (depth === 0) flush();
      depth++;
      cur += r;
    } else if (r === ']') {
      if (depth > 0) depth--;
      cur += r; // 不在此处 flush，让紧随的 :拍数 并入同一 token
    } else if (r === ' ' || r === '\t' || r === '\n' || r === '\r') {
      if (depth > 0) cur += ' ';
      else flush();
    } else {
      cur += r;
    }
  }
  flush();
  return tokens;
}

// isPlainNoteToken 判断是否为纯音名（音名+升降号+纯八度数字），不含和弦质量后缀。
function isPlainNoteToken(s) {
  if (s.length < 2) return false;
  let i = 1;
  while (i < s.length && (s[i] === '#' || s[i] === 'b')) i++;
  if (i >= s.length) return false;
  for (; i < s.length; i++) {
    if (s[i] < '0' || s[i] > '9') return false;
  }
  return true;
}

// parseChordToken 解析 [C4 E4 G4]:2 / [C4m] / [G7]:1 形式的和弦 token，返回音高列表与拍数。
function parseChordToken(tok) {
  let beats = 1.0;
  const end = tok.indexOf(']');
  if (end < 0) throw new Error(`和弦缺少右括号 ]: ${quote(tok)}`);
  const inner = tok.slice(1, end).trim();
  const rest = tok.slice(end + 1).trim();
  if (rest.startsWith(':')) {
    try {
      beats = parseBeat(rest.slice(1));
    } catch (_) {
      throw new Error(`和弦节拍无效: ${quote(tok)}`);
    }
  } else if (rest !== '') {
    throw new Error(`和弦格式无效: ${quote(tok)}`);
  }
  if (inner === '') throw new Error(`空和弦: ${quote(tok)}`);
  const fields = inner.split(/\s+/).filter((f) => f !== '');
  if (fields.length === 1) {
    // 单个 token：纯音名（含八度数字）按单音处理；带质量字母（F4m / G7 等）按和弦名展开
    if (isPlainNoteToken(fields[0])) {
      const { pitch } = parseNoteToken(fields[0]);
      return { pitches: [pitch], beats };
    }
    return { pitches: parseChordName(fields[0], 4), beats };
  }
  const pitches = [];
  for (const f of fields) {
    let parsed;
    try {
      parsed = parseNoteToken(f);
    } catch (err) {
      throw new Error(`和弦音无效 ${quote(f)}: ${err.message}`);
    }
    pitches.push(parsed.pitch);
  }
  return { pitches, beats };
}

function parseNoteToken(tok) {
  let beats = 1.0;
  let base = tok;
  const idx = tok.indexOf(':');
  if (idx >= 0) {
    base = tok.slice(0, idx);
    try {
      beats = parseBeat(tok.slice(idx + 1));
    } catch (_) {
      throw new Error(`节拍无效: ${quote(tok)}`);
    }
  }
  if (base.length < 2) throw new Error(`音符无效: ${quote(tok)}`);
  const letter = base[0].toUpperCase();
  if (!hasOwn(noteBase, letter)) throw new Error(`不认识的音名: ${quote(tok)}`);
  const semitone = noteBase[letter];
  let rest = base.slice(1);
  let accidental = 0;
  while (rest.length > 0 && (rest[0] === '#' || rest[0] === 'b')) {
    if (rest[0] === '#') accidental++;
    else accidental--;
    rest = rest.slice(1);
  }
  let octave;
  try {
    octave = parseOctave(rest);
  } catch (_) {
    throw new Error(`八度无效: ${quote(tok)}`);
  }
  // MIDI: C4 = 60
  const pitch = (octave + 1) * 12 + semitone + accidental;
  if (pitch < 21 || pitch > 108) throw new Error(`音高超出范围: ${quote(tok)}`);
  return { pitch, beats };
}

function parseBeat(s) {
  const v = Number.parseFloat(String(s).trim());
  if (!Number.isFinite(v)) throw new Error('节拍解析失败');
  if (v <= 0 || v > 16) throw new Error('节拍超出范围');
  return v;
}

function parseOctave(s) {
  const v = Number.parseInt(String(s).trim(), 10);
  if (!Number.isFinite(v)) throw new Error('八度解析失败');
  if (v < 0 || v > 8) throw new Error('八度超出范围');
  return v;
}

function parseTextNotation(text, bpm) {
  const beatSec = 60.0 / bpm;
  const notes = [];
  let t = 0.0;
  for (const f of tokenizeNotation(text)) {
    if (f === '|') continue;
    if (f.toUpperCase() === 'R' || f.toUpperCase() === 'REST') {
      t += beatSec;
      continue;
    }
    if (f.startsWith('[')) {
      const { pitches, beats } = parseChordToken(f);
      const dur = beats * beatSec;
      if (dur > 0.04) {
        for (const p of pitches) {
          notes.push({ start: t, duration: dur, pitch: p, velocity: 100 });
        }
      }
      t += dur;
      continue;
    }
    const { pitch, beats } = parseNoteToken(f);
    const dur = beats * beatSec;
    if (dur > 0.04) {
      notes.push({ start: t, duration: dur, pitch, velocity: 100 });
    }
    t += dur;
  }
  return notes;
}

// ---------- 内置示例：欢乐颂片段 ----------

function demoScore() {
  const bpm = 120.0;
  // 3 3 4 5 | 5 4 3 2 | 1 1 2 3 | 3. 2 2-
  const seq = [
    ['E4', 1], ['E4', 1], ['F4', 1], ['G4', 1],
    ['G4', 1], ['F4', 1], ['E4', 1], ['D4', 1],
    ['C4', 1], ['C4', 1], ['D4', 1], ['E4', 1],
    ['E4', 1.5], ['D4', 0.5], ['D4', 2],
    ['E4', 1], ['E4', 1], ['F4', 1], ['G4', 1],
    ['G4', 1], ['F4', 1], ['E4', 1], ['D4', 1],
    ['C4', 1], ['C4', 1], ['D4', 1], ['E4', 1],
    ['D4', 1.5], ['C4', 0.5], ['C4', 2],
  ];
  let text = '';
  for (const [tok, beats] of seq) {
    text += beats === 1 ? `${tok} ` : `${tok}:${beats} `;
  }
  return { notes: parseTextNotation(text, bpm), bpm };
}

module.exports = {
  noteBase,
  chordQualities,
  parseChordName,
  tokenizeNotation,
  isPlainNoteToken,
  parseChordToken,
  parseNoteToken,
  parseBeat,
  parseOctave,
  parseTextNotation,
  demoScore,
};
