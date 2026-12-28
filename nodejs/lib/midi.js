'use strict';

// ---------- MIDI 解析（零依赖，标准 MIDI 文件 Format 0/1，含变速） ----------

function readVarLen(data, offset) {
  let v = 0;
  for (let i = 0; i < 4; i++) {
    const idx = offset + i;
    if (idx >= data.length) return [0, 0];
    const b = data[idx];
    v = (v << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return [v, i + 1];
  }
  return [0, 0];
}

// parseTrack 解析单个音轨，返回音符与 tempo 事件
function parseTrack(data, tpq) {
  const notes = [];
  const tempos = [];
  const open = new Map(); // pitch -> 正在响的音（同轨同音高，后者覆盖）
  let pos = 0;
  let tick = 0; // 以「tick」为单位的时间（读取 delta 后累加）
  let runningStatus = 0;

  while (pos < data.length) {
    // 读取变长 delta time
    const [delta, n] = readVarLen(data, pos);
    if (n === 0) break;
    pos += n;
    tick += delta;
    if (pos >= data.length) break;

    let status = data[pos];
    if ((status & 0x80) === 0) {
      // running status
      if (runningStatus === 0) break;
      status = runningStatus;
    } else {
      pos++;
      runningStatus = 0;
      if (status < 0xf0) runningStatus = status;
    }

    const hi = status & 0xf0;
    if (hi === 0x90) { // Note On
      if (pos + 2 > data.length) {
        pos = data.length;
        break;
      }
      const pitch = data[pos];
      const vel = data[pos + 1];
      pos += 2;
      if (vel > 0) {
        open.set(pitch, { pitch, velocity: vel, onTick: tick, offTick: 0 });
      } else if (open.has(pitch)) { // vel=0 视为 Note Off
        const rn = open.get(pitch);
        rn.offTick = tick;
        notes.push(rn);
        open.delete(pitch);
      }
    } else if (hi === 0x80) { // Note Off
      if (pos + 2 > data.length) {
        pos = data.length;
        break;
      }
      const pitch = data[pos];
      pos += 2;
      if (open.has(pitch)) {
        const rn = open.get(pitch);
        rn.offTick = tick;
        notes.push(rn);
        open.delete(pitch);
      }
    } else if (status === 0xff) { // Meta
      if (pos + 2 > data.length) {
        pos = data.length;
        break;
      }
      const metaType = data[pos];
      const [mlen, mn] = readVarLen(data, pos + 1);
      const metaStart = pos + 1 + mn;
      let metaEnd = metaStart + mlen;
      if (metaEnd > data.length) metaEnd = data.length;
      if (metaType === 0x51 && mlen === 3) { // Set Tempo
        const us = (data[metaStart] << 16) | (data[metaStart + 1] << 8) | data[metaStart + 2];
        tempos.push({ tick, usPQ: us });
      }
      pos = metaEnd;
    } else if (status === 0xf0 || status === 0xf7) { // SysEx
      const [mlen, mn] = readVarLen(data, pos);
      pos += mn + mlen;
    } else if (hi === 0xc0 || hi === 0xd0) { // 1 字节
      pos += 1;
    } else if (hi === 0xa0 || hi === 0xb0 || hi === 0xe0) { // 2 字节
      pos += 2;
    } else {
      pos += 1; // 容错
    }
  }
  // 未关闭的音强制按 1/4 音符关闭
  for (const rn of open.values()) {
    rn.offTick = rn.onTick + tpq;
    notes.push(rn);
  }
  return { notes, tempos };
}

// ticksToSeconds 按分段变速折算
function ticksToSeconds(tick, tpq, tempos) {
  if (tempos.length === 0) {
    return (tick / tpq) * (60.0 / 120.0);
  }
  const segs = [];
  const first = tempos[0];
  if (first.tick !== 0) {
    segs.push({ tick: 0, usPQ: first.usPQ });
  }
  for (const t of tempos) segs.push(t);
  let sec = 0;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.tick >= tick) break;
    let nextTick;
    if (i + 1 < segs.length) nextTick = segs[i + 1].tick;
    else nextTick = tick;
    if (nextTick > tick) nextTick = tick;
    sec += ((nextTick - seg.tick) / tpq) * (seg.usPQ / 1e6);
  }
  return sec;
}

function parseMIDI(data) {
  if (!Buffer.isBuffer(data)) data = Buffer.from(data);
  if (data.length < 14) throw new Error('文件太短');
  if (data.subarray(0, 4).toString('latin1') !== 'MThd') {
    throw new Error('不是标准 MIDI 文件（缺少 MThd 头）');
  }
  const headerLen = data.readUInt32BE(4);
  if (headerLen < 6 || 8 + headerLen > data.length) {
    throw new Error('MThd 长度异常');
  }
  const nTracks = data.readUInt16BE(10);
  let ticksPerQuarter = data.readUInt16BE(12) & 0x7fff;
  if (ticksPerQuarter === 0) ticksPerQuarter = 480;

  let pos = 8 + headerLen;
  const allNotes = [];
  const allTempos = [];

  for (let t = 0; t < nTracks && pos + 8 <= data.length; t++) {
    if (data.subarray(pos, pos + 4).toString('latin1') !== 'MTrk') {
      // 跳过未知块
      const chunkLen = data.readUInt32BE(pos + 4);
      pos += 8 + chunkLen;
      t--; // 不算这个轨道
      continue;
    }
    const trkLen = data.readUInt32BE(pos + 4);
    let end = pos + 8 + trkLen;
    if (end > data.length) end = data.length;
    const res = parseTrack(data.subarray(pos + 8, end), ticksPerQuarter);
    for (const n of res.notes) allNotes.push(n);
    for (const tmp of res.tempos) allTempos.push(tmp);
    pos = end;
  }

  if (allNotes.length === 0) {
    throw new Error('没有音符数据');
  }

  allTempos.sort((a, b) => a.tick - b.tick);
  let bpm = 120.0;
  if (allTempos.length > 0 && allTempos[0].usPQ > 0) {
    bpm = 60000000.0 / allTempos[0].usPQ;
  }
  if (bpm < 20 || bpm > 400) bpm = 120;

  // tick -> 秒（考虑中途变速）
  const notes = [];
  for (const rn of allNotes) {
    const startSec = ticksToSeconds(rn.onTick, ticksPerQuarter, allTempos);
    const offSec = ticksToSeconds(rn.offTick, ticksPerQuarter, allTempos);
    notes.push({
      start: startSec,
      duration: offSec - startSec,
      pitch: rn.pitch,
      velocity: rn.velocity,
    });
  }
  notes.sort((a, b) => a.start - b.start);

  // 全局偏移：把起始时间归零
  if (notes.length > 0) {
    const offset = notes[0].start;
    if (offset > 0.5) {
      for (const n of notes) n.start -= offset;
    }
  }

  return { notes, bpm: Math.round(bpm * 10) / 10 };
}

module.exports = { parseMIDI };
