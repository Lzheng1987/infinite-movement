'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../lib/store');
const {
  parseChordName,
  parseTextNotation,
  demoScore,
  parseNoteToken,
} = require('../lib/notation');
const { parseMIDI } = require('../lib/midi');
const { generateScore, scalePitch, keyRoot } = require('../lib/generate');
const { createMcpServer } = require('../lib/mcp');

function buildSimpleMIDI() {
  const track = Buffer.from([
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // tempo 500000us = 120 BPM
    0x00, 0x90, 0x3c, 0x64, // delta 0: Note On C4
    0x83, 0x60, 0x80, 0x3c, 0x40, // delta 480: Note Off C4
    0x00, 0x90, 0x40, 0x64, // delta 0: Note On E4
    0x83, 0x60, 0x80, 0x40, 0x40, // delta 480: Note Off E4
    0x00, 0xff, 0x2f, 0x00, // End of Track
  ]);
  const header = Buffer.alloc(14);
  header.write('MThd', 0, 'latin1');
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(0, 8); // format 0
  header.writeUInt16BE(1, 10); // 1 track
  header.writeUInt16BE(480, 12); // 480 ticks per quarter
  const chunk = Buffer.alloc(8);
  chunk.write('MTrk', 0, 'latin1');
  chunk.writeUInt32BE(track.length, 4);
  return Buffer.concat([header, chunk, track]);
}

test('和弦名解析与转位', () => {
  assert.deepEqual(parseChordName('C', 4), [60, 64, 67]);
  assert.deepEqual(parseChordName('Am', 4), [69, 72, 76]);
  assert.deepEqual(parseChordName('G7', 4), [67, 71, 74, 77]);
  assert.deepEqual(parseChordName('C/E', 4), [52, 64, 67]);
  assert.deepEqual(parseChordName('F#m7', 4), [66, 69, 73, 76]);
  assert.throws(() => parseChordName('Hmaj9', 4), /不支持的和弦类型|不认识的和弦根音/);
  assert.deepEqual(parseNoteToken('C4'), { pitch: 60, beats: 1 });
  assert.deepEqual(parseNoteToken('D#4:2'), { pitch: 63, beats: 2 });
});

test('文本记谱：单音、休止与方括号和弦', () => {
  const notes = parseTextNotation('C4 D#4 E4:2 R [C4 E4 G4]:2', 120);
  assert.equal(notes.length, 6);
  assert.equal(notes[0].start, 0);
  assert.equal(notes[0].duration, 0.5);
  assert.equal(notes[1].pitch, 63);
  assert.equal(notes[2].start, 1);
  assert.equal(notes[2].duration, 1);
  assert.equal(notes[3].start, 2.5);
  assert.equal(notes[3].pitch, 60);
  assert.equal(notes[4].pitch, 64);
  assert.equal(notes[5].pitch, 67);
  assert.equal(notes[5].duration, 1);
  // 和弦名形式：单 token 为纯音名+八度数字时按单音处理（与 Go 版保持一致）
  const chordNotes = parseTextNotation('[C4m] [Fmaj7]:1', 120);
  assert.equal(chordNotes.length, 7);
  const plain = parseTextNotation('[C4m] [G7]:1', 120);
  assert.equal(plain.length, 4);
  assert.equal(plain[3].pitch, 103);
});

test('内置示例乐谱', () => {
  const { notes, bpm } = demoScore();
  assert.equal(bpm, 120);
  assert.equal(notes.length, 30);
  for (let i = 1; i < notes.length; i++) {
    assert.ok(notes[i].start >= notes[i - 1].start);
  }
});

test('MIDI 解析：Format 0 单轨含变速', () => {
  const res = parseMIDI(buildSimpleMIDI());
  assert.equal(res.bpm, 120);
  assert.equal(res.notes.length, 2);
  assert.equal(res.notes[0].pitch, 60);
  assert.equal(res.notes[0].start, 0);
  assert.equal(res.notes[0].duration, 0.5);
  assert.equal(res.notes[1].pitch, 64);
  assert.equal(res.notes[1].start, 0.5);
  assert.throws(() => parseMIDI(Buffer.from('not a midi file at all')), /不是标准 MIDI 文件|文件太短/);
});

test('算法作曲：种子可复现、各风格均可生成', () => {
  assert.equal(keyRoot('C'), 0);
  assert.equal(keyRoot('F#'), 6);
  assert.equal(keyRoot('Bb'), 10);
  assert.equal(scalePitch(0, [0, 2, 4, 5, 7, 9, 11], -1, 4), 59); // 负度数不越界
  assert.equal(scalePitch(0, [0, 2, 4], -1, 4), 52);
  for (const style of ['random', 'scale', 'arp', 'pop', 'chord']) {
    const a = generateScore({ key: 'C', scale: 'major', bpm: 100, bars: 4, style, density: 0.6, seed: 42, bass: true });
    const b = generateScore({ key: 'C', scale: 'major', bpm: 100, bars: 4, style, density: 0.6, seed: 42, bass: true });
    assert.ok(a.notes.length > 0, style);
    assert.deepEqual(a.notes, b.notes, style);
  }
  assert.throws(() => generateScore({ key: 'H', scale: 'major', bpm: 100, bars: 2, style: 'random', seed: 1 }), /不认识的调性/);
  assert.throws(() => generateScore({ key: 'C', scale: 'blues', bpm: 100, bars: 2, style: 'random', seed: 1 }), /不支持的音阶类型/);
});

test('乐谱库：增删查、播放计数、排序', () => {
  const store = new Store(null);
  const id = store.insertScore('测试', 'text', 100, [
    { start: 1, duration: 0.5, pitch: 62, velocity: 90 },
    { start: 0, duration: 0.5, pitch: 60, velocity: 100 },
  ]);
  assert.equal(id, 1);
  const list = store.listScores();
  assert.equal(list.length, 1);
  assert.equal(list[0].noteCount, 2);
  assert.equal(list[0].duration, 1.5);
  store.addPlay(id);
  assert.equal(store.listScores()[0].plays, 1);
  const got = store.getScore(id);
  assert.equal(got.score.id, id);
  assert.equal(got.notes[0].pitch, 60); // 按 start 排序
  assert.equal(store.getScore(999), null);
  store.deleteScore(id);
  assert.equal(store.listScores().length, 0);
});

test('MCP 工具：write_chords / generate_score / list_scores', () => {
  const store = new Store(null);
  const mcp = createMcpServer(store, { port: 10030 });
  const [text, isErr] = mcp.callTool('write_chords', { chords: ['C', 'Am'], beats: 2, bpm: 120, voicing: 'block' });
  assert.equal(isErr, false);
  assert.match(text, /2 个和弦/);
  const [json, err2] = mcp.callTool('get_score', { id: 1 });
  assert.equal(err2, false);
  const data = JSON.parse(json);
  assert.equal(data.notes.length, 8);
  assert.equal(data.chords.length, 2);
  assert.deepEqual(data.chords[0].name, 'C');
  assert.deepEqual(data.chords[1].name, 'Am');
  const [gen, err3] = mcp.callTool('generate_score', { style: 'arp', key: 'C', bars: 2, seed: 7 });
  assert.equal(err3, false);
  assert.match(gen, /已生成并保存乐谱 #2/);
  const [list, err4] = mcp.callTool('list_scores', {});
  assert.equal(err4, false);
  assert.match(list, /共 2 份乐谱/);
  const [bad, err5] = mcp.callTool('write_chords', { chords: ['Hmaj9'] });
  assert.equal(err5, true);
  assert.match(bad, /和弦解析失败/);
  const [missing] = mcp.callTool('get_score', { id: 999 });
  assert.match(missing, /乐谱不存在/);
});
