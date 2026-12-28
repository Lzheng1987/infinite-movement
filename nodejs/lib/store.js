'use strict';

const fs = require('node:fs');
const path = require('node:path');

// sortNotes 按起始时间稳定排序（前端二分查找与音频调度都依赖有序数组）
function sortNotes(notes) {
  notes.sort((a, b) => a.start - b.start);
}

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function toPublicScore(rec) {
  return {
    id: rec.id,
    name: rec.name,
    format: rec.format,
    bpm: rec.bpm,
    duration: rec.duration,
    noteCount: rec.noteCount,
    plays: rec.plays,
    createdAt: rec.createdAt,
  };
}

/**
 * 乐谱库存储：零依赖实现。
 * - 传入文件路径时持久化为 JSON 文件（原子写入）；
 * - dataFile 为 null 时仅驻留内存（云端无持久磁盘环境使用）。
 */
class Store {
  constructor(dataFile) {
    this.file = dataFile ? path.resolve(dataFile) : null;
    this.nextId = 1;
    this.scores = new Map(); // id -> { id, name, format, bpm, duration, noteCount, plays, createdAt, notes }
    this.load();
  }

  load() {
    if (!this.file) return;
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return;
    }
    try {
      const data = JSON.parse(raw);
      const list = Array.isArray(data.scores) ? data.scores : [];
      let maxId = 0;
      for (const rec of list) {
        if (!rec || !Number.isInteger(rec.id) || !Array.isArray(rec.notes)) continue;
        this.scores.set(rec.id, rec);
        if (rec.id > maxId) maxId = rec.id;
      }
      this.nextId = Math.max(Number.isInteger(data.nextId) ? data.nextId : 1, maxId + 1);
    } catch (_) {
      // 损坏的数据文件不阻塞启动：备份后以空库启动
      try {
        fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
      } catch (_) {
        // 忽略备份失败
      }
      this.scores.clear();
      this.nextId = 1;
    }
  }

  persist() {
    if (!this.file) return;
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({
      nextId: this.nextId,
      scores: Array.from(this.scores.values()),
    });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.file);
  }

  insertScore(name, format, bpm, notes) {
    const list = notes.map((n) => ({
      start: n.start,
      duration: n.duration,
      pitch: n.pitch,
      velocity: n.velocity,
    }));
    let dur = 0;
    for (const n of list) {
      const end = n.start + n.duration;
      if (end > dur) dur = end;
    }
    sortNotes(list);
    const id = this.nextId++;
    const rec = {
      id,
      name,
      format,
      bpm,
      duration: dur,
      noteCount: list.length,
      plays: 0,
      createdAt: nowStr(),
      notes: list,
    };
    this.scores.set(id, rec);
    try {
      this.persist();
    } catch (err) {
      this.scores.delete(id);
      this.nextId--;
      throw err;
    }
    return id;
  }

  listScores() {
    return Array.from(this.scores.values())
      .sort((a, b) => b.id - a.id)
      .map(toPublicScore);
  }

  getScore(id) {
    const rec = this.scores.get(id);
    if (!rec) return null;
    const notes = rec.notes.map((n) => ({ ...n }));
    sortNotes(notes); // 兼容旧数据：低音声部可能排在旋律之后
    return { score: toPublicScore(rec), notes };
  }

  deleteScore(id) {
    if (!this.scores.has(id)) return;
    const old = this.scores.get(id);
    this.scores.delete(id);
    try {
      this.persist();
    } catch (err) {
      this.scores.set(id, old);
      throw err;
    }
  }

  addPlay(id) {
    const rec = this.scores.get(id);
    if (!rec) return;
    rec.plays += 1;
    try {
      this.persist();
    } catch (_) {
      // 播放次数写入失败不影响主流程
    }
  }
}

module.exports = { Store, sortNotes };
