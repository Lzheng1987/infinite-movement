'use strict';

const { parseMIDI } = require('./midi');
const { parseTextNotation, demoScore } = require('./notation');
const { generateScore } = require('./generate');

const MAX_UPLOAD_BYTES = 20 << 20; // 20MB
const MAX_JSON_BYTES = 4 << 20; // 4MB

function writeJSON(res, status, value) {
  if (res.headersSent) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function writeErr(res, status, msg) {
  writeJSON(res, status, { error: msg });
}

// 读取请求体，超过 limit 抛出 code=TOO_LARGE
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        finish(Object.assign(new Error('body too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks)));
    req.on('error', (err) => finish(err));
    req.on('aborted', () => finish(new Error('request aborted')));
  });
}

// 读取并解析 JSON 对象；失败返回 null（空体/null 视为空对象，与 Go 解码 struct 行为一致）
async function readJSONObject(req, res) {
  let buf;
  try {
    buf = await readBody(req, MAX_JSON_BYTES);
  } catch (_) {
    writeErr(res, 400, '请求体不是合法 JSON');
    return null;
  }
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    writeErr(res, 400, '请求体不是合法 JSON');
    return null;
  }
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    writeErr(res, 400, '请求体不是合法 JSON');
    return null;
  }
  return value;
}

function sanitizeName(name) {
  name = String(name || '').replace(/\\/g, '/');
  const idx = name.lastIndexOf('/');
  if (idx >= 0) name = name.slice(idx + 1);
  name = name.replace(/[\r\n\t\0]/g, '').trim();
  if (name === '' || name === '.' || name === '..') return '未命名乐谱';
  return name;
}

function parseMultipart(buf, boundary) {
  const parts = [];
  const delim = Buffer.from('--' + boundary);
  let start = buf.indexOf(delim);
  if (start < 0) return parts;
  while (start >= 0) {
    start += delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // 结束边界 --
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    else if (buf[start] === 0x0a) start += 1;
    const next = buf.indexOf(delim, start);
    if (next < 0) break;
    let partEnd = next;
    if (buf[partEnd - 2] === 0x0d && buf[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (buf[partEnd - 1] === 0x0a) partEnd -= 1;
    const part = buf.subarray(start, partEnd);
    const sep = part.indexOf('\r\n\r\n');
    if (sep >= 0) {
      const headerText = part.subarray(0, sep).toString('utf8');
      const body = part.subarray(sep + 4);
      const headers = {};
      for (const line of headerText.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      parts.push({ headers, body });
    }
    start = next;
  }
  return parts;
}

function dispositionFilename(disposition) {
  if (!disposition) return '';
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (star) {
    let v = star[1].trim().replace(/^"|"$/g, '');
    try {
      return decodeURIComponent(v);
    } catch (_) {
      return v;
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(disposition) || /filename\s*=\s*([^;\s]+)/i.exec(disposition);
  return plain ? plain[1] : '';
}

function parseID(raw) {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) return null;
  return id;
}

function toNum(v, fallback) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function toStr(v, fallback) {
  return typeof v === 'string' ? v : fallback;
}

function createHandlers(store) {
  return {
    async listScores(req, res) {
      writeJSON(res, 200, store.listScores());
    },

    // uploadMIDI 上传 .mid 文件，服务端解析为音符事件
    async uploadMIDI(req, res) {
      let buf;
      try {
        buf = await readBody(req, MAX_UPLOAD_BYTES);
      } catch (_) {
        writeErr(res, 400, '文件过大或表单格式错误');
        return;
      }
      const ctype = String(req.headers['content-type'] || '');
      const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype);
      if (!/^multipart\/form-data/i.test(ctype) || !bm) {
        writeErr(res, 400, '缺少 file 字段');
        return;
      }
      const boundary = (bm[1] || bm[2] || '').trim();
      const parts = parseMultipart(buf, boundary);
      const filePart = parts.find((p) => {
        const cd = p.headers['content-disposition'] || '';
        return /(?:^|;)\s*name="?file"?/i.test(cd);
      });
      if (!filePart) {
        writeErr(res, 400, '缺少 file 字段');
        return;
      }
      const filename = dispositionFilename(filePart.headers['content-disposition'] || '');
      let name = sanitizeName(filename);
      if (name === '') name = '未命名乐谱';

      let parsed;
      try {
        parsed = parseMIDI(filePart.body);
      } catch (err) {
        writeErr(res, 400, 'MIDI 解析失败: ' + err.message);
        return;
      }
      if (parsed.notes.length === 0) {
        writeErr(res, 400, 'MIDI 中没有找到音符');
        return;
      }
      let id;
      try {
        id = store.insertScore(name, 'midi', parsed.bpm, parsed.notes);
      } catch (err) {
        writeErr(res, 500, err.message);
        return;
      }
      console.log(`导入 MIDI: ${name} (${parsed.notes.length} 音符, ${parsed.bpm.toFixed(0)} BPM)`);
      writeJSON(res, 200, { id, name, bpm: parsed.bpm, noteCount: parsed.notes.length });
    },

    // generate 算法作曲生成乐谱
    async generate(req, res) {
      const body = await readJSONObject(req, res);
      if (body === null) return;
      const p = {
        name: toStr(body.name, ''),
        key: toStr(body.key, ''),
        scale: toStr(body.scale, ''),
        bpm: toNum(body.bpm, 0),
        bars: Math.trunc(toNum(body.bars, 0)),
        style: toStr(body.style, ''),
        density: toNum(body.density, 0),
        seed: Math.trunc(toNum(body.seed, 0)),
        bass: body.bass === true,
      };
      if (p.key === '') p.key = 'C';
      if (p.scale === '') p.scale = 'major';
      let result;
      try {
        result = generateScore(p);
      } catch (err) {
        writeErr(res, 400, err.message);
        return;
      }
      const notes = result.notes;
      const p2 = result.params;
      if (notes.length === 0) {
        writeErr(res, 400, '生成结果为空');
        return;
      }
      let id;
      try {
        id = store.insertScore(p2.name, 'gen', p2.bpm, notes);
      } catch (err) {
        writeErr(res, 500, err.message);
        return;
      }
      console.log(`生成乐谱: ${p2.name} (${notes.length} 音符, ${p2.bpm.toFixed(0)} BPM, 种子 ${p2.seed})`);
      writeJSON(res, 200, { id, name: p2.name, bpm: p2.bpm, noteCount: notes.length });
    },

    // importText 导入文本记谱
    async importText(req, res) {
      const body = await readJSONObject(req, res);
      if (body === null) return;
      let name = toStr(body.name, '');
      let text = toStr(body.text, '');
      let bpm = toNum(body.bpm, 0);
      if (!(bpm > 0)) bpm = 100;
      if (name === '') name = '文本乐谱';
      let notes;
      try {
        notes = parseTextNotation(text, bpm);
      } catch (err) {
        writeErr(res, 400, err.message);
        return;
      }
      if (notes.length === 0) {
        writeErr(res, 400, '没有解析到任何音符');
        return;
      }
      let id;
      try {
        id = store.insertScore(name, 'text', bpm, notes);
      } catch (err) {
        writeErr(res, 500, err.message);
        return;
      }
      writeJSON(res, 200, { id, name, bpm, noteCount: notes.length });
    },

    // importDemo 内置示例乐谱
    async importDemo(req, res) {
      const { notes, bpm } = demoScore();
      let id;
      try {
        id = store.insertScore('示例 · 欢乐颂', 'demo', bpm, notes);
      } catch (err) {
        writeErr(res, 500, err.message);
        return;
      }
      writeJSON(res, 200, { id, noteCount: notes.length });
    },

    async getScore(req, res, idRaw) {
      const id = parseID(idRaw);
      if (id === null) {
        writeErr(res, 400, '无效 id');
        return;
      }
      const found = store.getScore(id);
      if (!found) {
        writeErr(res, 404, '乐谱不存在');
        return;
      }
      writeJSON(res, 200, { score: found.score, notes: found.notes });
    },

    async deleteScore(req, res, idRaw) {
      const id = parseID(idRaw);
      if (id === null) {
        writeErr(res, 400, '无效 id');
        return;
      }
      try {
        store.deleteScore(id);
      } catch (err) {
        writeErr(res, 500, err.message);
        return;
      }
      writeJSON(res, 200, { ok: '1' });
    },

    async addPlay(req, res, idRaw) {
      const id = parseID(idRaw);
      if (id === null) {
        writeErr(res, 400, '无效 id');
        return;
      }
      store.addPlay(id);
      writeJSON(res, 200, { ok: '1' });
    },
  };
}

module.exports = { createHandlers, writeJSON, writeErr, readBody, sanitizeName };
