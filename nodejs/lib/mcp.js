'use strict';

const { parseTextNotation, parseChordName } = require('./notation');
const { generateScore, styleNameCN } = require('./generate');

// ---------- MCP 服务（Streamable HTTP，零外部依赖） ----------
// 端点: POST /mcp  (JSON-RPC 2.0)
//       GET  /mcp  (浏览器访问 → 文档 UI)
// 工具: list_scores / get_score / generate_score / import_text_score / write_chords / delete_score

const MCP_PROTOCOL_VERSION = '2025-03-26';

function mcpCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id');
}

function writeRPC(res, resp) {
  if (res.headersSent) return;
  const body = JSON.stringify(resp);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function rpcError(code, message) {
  return { code, message };
}

function requestOrigin(req, port) {
  const host = req.headers.host || `localhost:${port}`;
  let proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto !== 'http' && proto !== 'https') proto = 'http';
  return `${proto}://${host}`;
}

// MCP 工具定义（JSON Schema）
function toolDefs() {
  return [
    {
      name: 'list_scores',
      description: '列出乐谱库中的全部乐谱（id、名称、格式、BPM、时长、音符数、播放次数）',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_score',
      description: '获取一份乐谱的完整信息，含全部音符事件（start 秒 / duration 秒 / pitch MIDI 音高 / velocity 力度）',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'number', description: '乐谱 ID' },
        },
      },
    },
    {
      name: 'generate_score',
      description: '算法作曲生成一份新乐谱并存入乐谱库（随机漫步/音阶跑动/和弦琶音/流行旋律，可带低音声部）',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '乐谱名称，留空自动命名' },
          key: { type: 'string', description: '调性：C D E F G A B（可带 #/b），默认 C' },
          scale: { type: 'string', enum: ['major', 'minor', 'pentatonic'], description: '音阶：大调/小调/五声音阶，默认 major' },
          style: { type: 'string', enum: ['random', 'scale', 'arp', 'pop', 'chord'], description: '风格：随机漫步/音阶跑动/和弦琶音/流行旋律/柱式和弦（chord 会生成同时发声的真正和弦），默认 random' },
          bpm: { type: 'number', description: '速度 40-220，默认 100' },
          bars: { type: 'number', description: '小节数 2-64，默认 8' },
          density: { type: 'number', description: '音符密度 0.2-1.0，默认 0.6' },
          seed: { type: 'number', description: '随机种子，0 = 随机' },
          bass: { type: 'boolean', description: '是否生成低音声部，默认 true' },
        },
      },
    },
    {
      name: 'import_text_score',
      description: '用文本记谱导入乐谱。单音：C4 D#4 E4:2 R（空格分隔，:n 拍数，R 休止）；和弦：[C4 E4 G4]:2 或 [C4m]、[G7]:1（方括号内多音同时发声，支持和弦名）',
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: {
          name: { type: 'string', description: '乐谱名称，默认 文本乐谱' },
          text: { type: 'string', description: '音符序列，如 C4 D4 E4:2 R G4；和弦用 [C4 E4 G4]:2' },
          bpm: { type: 'number', description: '速度，默认 100' },
        },
      },
    },
    {
      name: 'write_chords',
      description: '用和弦进行写入乐谱（真正的柱式和弦：多个音同时发声，可触发前端分身动画）。和弦名支持 C / Am / F#m7 / Bbmaj7 / G7 等，可带斜杠转位如 C/E；质量后缀：maj m dim aug sus2 sus4 7 maj7 m7 dim7 m7b5 add9 9。',
      inputSchema: {
        type: 'object',
        required: ['chords'],
        properties: {
          name: { type: 'string', description: '乐谱名称，默认 和弦乐谱' },
          chords: { type: 'array', description: '和弦进行，如 ["C","Am","F","G7"]；每项也可为对象 {"name":"C","beats":4,"octave":4}', items: { type: 'string' } },
          beats: { type: 'number', description: '每个和弦持续拍数，默认 4' },
          bpm: { type: 'number', description: '速度，默认 100' },
          octave: { type: 'number', description: '和弦根音默认八度，默认 4' },
          voicing: { type: 'string', enum: ['block', 'arp', 'spread'], description: '排列：block 柱式同时发声（默认）/ arp 琶音分解 / spread 开放排列' },
          bass: { type: 'boolean', description: '是否加低音声部，默认 true' },
        },
      },
    },
    {
      name: 'delete_score',
      description: '从乐谱库删除一份乐谱',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'number', description: '乐谱 ID' },
        },
      },
    },
  ];
}

// chordGroup 显式和弦分组，供 MCP 客户端读取
// groupChords 按起始时间把 ≥2 个音符聚合为和弦分组（notes 已有序）。
function groupChords(notes) {
  const out = [];
  let i = 0;
  while (i < notes.length) {
    let j = i + 1;
    while (j < notes.length && Math.abs(notes[j].start - notes[i].start) < 1e-3) j++;
    if (j - i >= 2) {
      const ps = [];
      for (const n of notes.slice(i, j)) ps.push(n.pitch);
      ps.sort((a, b) => a - b);
      out.push({
        start: notes[i].start,
        duration: notes[i].duration,
        pitches: ps,
        name: chordNameFromPitches(ps),
      });
    }
    i = j;
  }
  return out;
}

// chordNameFromPitches 尽力反推可读和弦名（如 Cmaj7 / F#m），失败时退回根音名。
function chordNameFromPitches(ps) {
  if (ps.length === 0) return '';
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const root = ((ps[0] % 12) + 12) % 12;
  const set = new Set(ps.map((p) => (((p - ps[0]) % 12) + 12) % 12));
  const qualities = [
    { name: 'maj7', ivs: [0, 4, 7, 11] },
    { name: 'm7', ivs: [0, 3, 7, 10] },
    { name: '7', ivs: [0, 4, 7, 10] },
    { name: '', ivs: [0, 4, 7] },
    { name: 'm', ivs: [0, 3, 7] },
    { name: 'dim', ivs: [0, 3, 6] },
    { name: 'aug', ivs: [0, 4, 8] },
    { name: 'sus2', ivs: [0, 2, 7] },
    { name: 'sus4', ivs: [0, 5, 7] },
  ];
  for (const q of qualities) {
    if (q.ivs.length !== set.size) continue;
    let ok = true;
    for (const iv of q.ivs) {
      if (!set.has(iv)) {
        ok = false;
        break;
      }
    }
    if (ok) return names[root] + q.name;
  }
  return names[root];
}

// 把 tools/call 的 arguments 规范化为普通对象
function normArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return {};
}

function numOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const f = Number(v);
    if (Number.isFinite(f)) return f;
  }
  return NaN;
}

function createMcpServer(store, options) {
  const port = options && options.port ? options.port : 10030;
  const mcp = { port };

  function callTool(name, args) {
    const a = normArgs(args);
    const getNum = (k) => {
      const f = numOf(a[k]);
      return Number.isFinite(f) ? f : undefined;
    };
    const getStr = (k) => (typeof a[k] === 'string' ? a[k] : '');
    const getBool = (k) => a[k] === true;
    const getMapNum = (m, k) => {
      const f = numOf(m[k]);
      return Number.isFinite(f) ? f : undefined;
    };

    switch (name) {
      case 'list_scores': {
        let scores;
        try {
          scores = store.listScores();
        } catch (err) {
          return ['查询失败: ' + err.message, true];
        }
        if (scores.length === 0) return ['乐谱库为空', false];
        let sb = `共 ${scores.length} 份乐谱:\n`;
        for (const sc of scores) {
          sb += `- #${sc.id} ${sc.name} [${sc.format}] BPM ${sc.bpm.toFixed(0)} · ${sc.duration.toFixed(1)}s · ${sc.noteCount} 音符 · 播放 ${sc.plays} 次\n`;
        }
        return [sb, false];
      }

      case 'get_score': {
        const id = getNum('id');
        if (id === undefined) return ['缺少参数 id', true];
        const found = store.getScore(Math.trunc(id));
        if (!found) return ['乐谱不存在: record not found', true];
        return [JSON.stringify({ score: found.score, notes: found.notes, chords: groupChords(found.notes) }), false];
      }

      case 'generate_score': {
        const p = {
          name: getStr('name'),
          key: getStr('key'),
          scale: getStr('scale'),
          bpm: 100,
          bars: 8,
          style: getStr('style'),
          density: 0.6,
          seed: 0,
          bass: true,
        };
        let v;
        if ((v = getNum('bpm')) !== undefined) p.bpm = v;
        if ((v = getNum('bars')) !== undefined) p.bars = Math.trunc(v);
        if ((v = getNum('density')) !== undefined) p.density = v;
        if ((v = getNum('seed')) !== undefined) p.seed = Math.trunc(v);
        if (a.bass !== undefined && a.bass !== null) p.bass = getBool('bass');
        if (p.key === '') p.key = 'C';
        if (p.scale === '') p.scale = 'major';
        let result;
        try {
          result = generateScore(p);
        } catch (err) {
          return ['生成失败: ' + err.message, true];
        }
        const p2 = result.params;
        let id;
        try {
          id = store.insertScore(p2.name, 'gen', p2.bpm, result.notes);
        } catch (err) {
          return ['保存失败: ' + err.message, true];
        }
        return [`已生成并保存乐谱 #${id}「${p2.name}」：${p2.key.toUpperCase()} ${p2.scale}${styleNameCN[p2.style]}，BPM ${p2.bpm.toFixed(0)}，${p2.bars} 小节，${result.notes.length} 音符。可在页面乐谱库中查看 3D 跳动效果。`, false];
      }

      case 'import_text_score': {
        const text = getStr('text');
        if (text === '') return ['缺少参数 text', true];
        let bpm = 100.0;
        const v = getNum('bpm');
        if (v !== undefined && v > 0) bpm = v;
        let notes;
        try {
          notes = parseTextNotation(text, bpm);
        } catch (err) {
          return ['解析失败: ' + err.message, true];
        }
        let name = getStr('name');
        if (name === '') name = '文本乐谱';
        let id;
        try {
          id = store.insertScore(name, 'text', bpm, notes);
        } catch (err) {
          return ['保存失败: ' + err.message, true];
        }
        return [`已导入乐谱 #${id}「${name}」（${notes.length} 音符，BPM ${bpm.toFixed(0)}）`, false];
      }

      case 'write_chords': {
        let name = getStr('name');
        if (name === '') name = '和弦乐谱';
        let bpm = 100.0;
        let v = getNum('bpm');
        if (v !== undefined && v > 0) bpm = v;
        let beats = 4.0;
        v = getNum('beats');
        if (v !== undefined && v > 0) beats = v;
        let octave = 4;
        v = getNum('octave');
        if (v !== undefined) octave = Math.trunc(v);
        let voicing = getStr('voicing');
        if (voicing === '') voicing = 'block';
        let bass = true;
        if (a.bass !== undefined && a.bass !== null) bass = getBool('bass');
        const arr = a.chords;
        if (!Array.isArray(arr) || arr.length === 0) {
          return ['缺少参数 chords（和弦名数组，如 ["C","Am","F","G"]）', true];
        }
        const beatSec = 60.0 / bpm;
        const notes = [];
        let t = 0.0;
        let chordCount = 0;
        for (const item of arr) {
          let cn = '';
          let cbeats = beats;
          let coct = octave;
          if (typeof item === 'string') {
            cn = item;
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            if (typeof item.name === 'string') cn = item.name;
            else if (typeof item.chord === 'string') cn = item.chord;
            let f = getMapNum(item, 'beats');
            if (f !== undefined && f > 0) cbeats = f;
            f = getMapNum(item, 'octave');
            if (f !== undefined) coct = Math.trunc(f);
          }
          if (cn === '') return ['chords 中存在无效项', true];
          let pitches;
          try {
            pitches = parseChordName(cn, coct);
          } catch (err) {
            return ['和弦解析失败 ' + cn + ': ' + err.message, true];
          }
          const dur = cbeats * beatSec;
          if (voicing === 'arp') { // 琶音分解：和弦音轮流弹奏，铺满整个时值
            const n = pitches.length;
            const step = dur / n;
            for (let slot = 0; slot < n * 2 && slot * step < dur - 1e-3; slot++) {
              notes.push({ start: t + slot * step, duration: step * 0.9, pitch: pitches[slot % n], velocity: 94 });
            }
          } else if (voicing === 'spread') { // 开放排列：和弦音 + 低八度根音
            for (const p of pitches) {
              notes.push({ start: t, duration: dur * 0.95, pitch: p, velocity: 92 });
            }
            const low = pitches[0] - 12;
            if (low >= 21) notes.push({ start: t, duration: dur * 0.95, pitch: low, velocity: 74 });
          } else { // block 柱式：所有音同时发声 → 前端识别为和弦
            for (const p of pitches) {
              notes.push({ start: t, duration: dur * 0.95, pitch: p, velocity: 96 });
            }
          }
          if (bass) {
            const bp = pitches[0] - 24;
            if (bp >= 21) notes.push({ start: t, duration: dur * 0.95, pitch: bp, velocity: 68 });
          }
          t += dur;
          chordCount++;
        }
        let id;
        try {
          id = store.insertScore(name, 'chord', bpm, notes);
        } catch (err) {
          return ['保存失败: ' + err.message, true];
        }
        return [`已写入乐谱 #${id}「${name}」：${chordCount} 个和弦、${notes.length} 个音符，BPM ${bpm.toFixed(0)}，${voicing} 排列。可在页面开启「和弦效果 → 分身聚合」查看分身动画。`, false];
      }

      case 'delete_score': {
        const id = getNum('id');
        if (id === undefined) return ['缺少参数 id', true];
        try {
          store.deleteScore(Math.trunc(id));
        } catch (err) {
          return ['删除失败: ' + err.message, true];
        }
        return [`已删除乐谱 #${Math.trunc(id)}`, false];
      }
    }
    return ['未知工具: ' + (name || ''), true];
  }

  mcp.callTool = callTool;

  mcp.handleDocs = async (req, res) => {
    if (!String(req.headers.accept || '').includes('text/html')) {
      // 非浏览器客户端：返回端点信息 JSON
      mcpCORS(res);
      const body = JSON.stringify({
        endpoint: '/mcp',
        protocol: 'MCP Streamable HTTP (JSON-RPC 2.0)',
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools: ['list_scores', 'get_score', 'generate_score', 'import_text_score', 'write_chords', 'delete_score'],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    const origin = requestOrigin(req, port);
    const html = mcpDocHTML.split('http://localhost:10030').join(origin);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
  };

  mcp.handleOptions = async (req, res) => {
    mcpCORS(res);
    res.writeHead(204);
    res.end();
  };

  mcp.handleRPC = async (req, res) => {
    mcpCORS(res);
    const chunks = [];
    let total = 0;
    const limit = 4 << 20;
    let aborted = false;
    await new Promise((resolve) => {
      req.on('data', (c) => {
        if (total >= limit) return;
        const remain = limit - total;
        chunks.push(c.length > remain ? c.subarray(0, remain) : c);
        total += c.length;
      });
      req.on('end', resolve);
      req.on('error', () => { aborted = true; resolve(); });
    });
    if (aborted) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('读取请求失败');
      return;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    let parsed;
    try {
      parsed = JSON.parse(body);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    } catch (_) {
      writeRPC(res, { jsonrpc: '2.0', error: rpcError(-32700, 'JSON 解析失败') });
      return;
    }
    const reqId = parsed.id;
    const method = typeof parsed.method === 'string' ? parsed.method : '';

    // 通知（无 id）：返回 204，无响应体
    if (reqId === undefined || reqId === null) {
      res.writeHead(204);
      res.end();
      return;
    }

    switch (method) {
      case 'initialize': {
        const params = parsed.params && typeof parsed.params === 'object' ? parsed.params : {};
        let ver = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        if (ver === '') ver = MCP_PROTOCOL_VERSION;
        const origin = requestOrigin(req, port);
        writeRPC(res, {
          jsonrpc: '2.0',
          id: reqId,
          result: {
            protocolVersion: ver,
            capabilities: { tools: {} },
            serverInfo: { name: 'scoremotion-mcp', version: '1.0.1' },
            instructions: '无限乐章（可视化音符跳动系统）MCP 服务：可列出/查询/生成/导入/删除乐谱，并完整支持和弦——write_chords（和弦进行写入，柱式/琶音/开放排列）、import_text_score（方括号和弦 [C4 E4 G4]:2）、generate_score style=chord（柱式和弦）；get_score 额外返回显式 chords 分组。乐谱可在 ' + origin + ' 页面查看 3D 分身跳动效果。',
          },
        });
        break;
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        res.writeHead(204);
        res.end();
        break;

      case 'ping':
        writeRPC(res, { jsonrpc: '2.0', id: reqId, result: {} });
        break;

      case 'tools/list':
        writeRPC(res, { jsonrpc: '2.0', id: reqId, result: { tools: toolDefs() } });
        break;

      case 'tools/call': {
        const params = parsed.params && typeof parsed.params === 'object' ? parsed.params : {};
        const pname = typeof params.name === 'string' ? params.name : '';
        const [text, isErr] = callTool(pname, params.arguments);
        writeRPC(res, {
          jsonrpc: '2.0',
          id: reqId,
          result: { content: [{ type: 'text', text }], isError: isErr },
        });
        break;
      }

      default:
        writeRPC(res, { jsonrpc: '2.0', id: reqId, error: rpcError(-32601, '未知方法: ' + method) });
        break;
    }
  };

  return mcp;
}

// ---------- MCP 文档 UI ----------

const mcpDocHTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>无限乐章 · MCP 服务</title>
<link rel="icon" type="image/svg+xml" href="/assets/icon.svg">
<style>
  body { font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #f4f5f7; color: #1a1c22; margin: 0; padding: 32px 16px; }
  .wrap { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 26px; margin: 0 0 4px; }
  .sub { color: #5a6072; margin-bottom: 28px; }
  .card { background: #fff; border-radius: 14px; padding: 22px 26px; margin-bottom: 18px;
          box-shadow: 0 1px 4px rgba(20,22,26,.08); }
  h2 { font-size: 17px; margin: 0 0 12px; }
  code, pre { font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
  pre { background: #171a21; color: #d7e2ff; border-radius: 10px; padding: 14px 16px;
        overflow-x: auto; line-height: 1.55; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e8eaee; vertical-align: top; }
  th { color: #5a6072; font-weight: 600; }
  td code { background: #eef1f6; border-radius: 5px; padding: 2px 6px; }
  .badge { display: inline-block; background: #2f6bff; color: #fff; border-radius: 6px;
           padding: 2px 8px; font-size: 12px; margin-left: 8px; vertical-align: middle; }
  a { color: #2f6bff; text-decoration: none; }
</style>
</head>
<body>
<div class="wrap">
  <h1><img src="/assets/icon.svg" alt="" width="28" height="28" style="vertical-align:-5px;margin-right:6px;border-radius:7px">无限乐章 · MCP 服务 <span class="badge">Streamable HTTP</span></h1>
  <div class="sub">可视化音符跳动系统的 AI 工具接口 · JSON-RPC 2.0 · 零外部依赖，随主程序启动（Node.js 版）</div>

  <div class="card">
    <h2>端点</h2>
    <pre>POST http://localhost:10030/mcp        ← MCP JSON-RPC 端点
GET  http://localhost:10030/mcp        ← 本文档页</pre>
  </div>

  <div class="card">
    <h2>工具列表</h2>
    <table>
      <tr><th>工具</th><th>说明</th><th>关键参数</th></tr>
      <tr><td><code>list_scores</code></td><td>列出乐谱库全部乐谱</td><td>—</td></tr>
      <tr><td><code>get_score</code></td><td>获取乐谱完整信息与音符事件</td><td><code>id</code></td></tr>
      <tr><td><code>generate_score</code></td><td>算法作曲生成新乐谱（随机漫步 / 音阶跑动 / 和弦琶音 / 流行旋律 / <b>柱式和弦</b>，可带低音声部）</td><td><code>name key scale style bpm bars density seed bass</code></td></tr>
      <tr><td><code>import_text_score</code></td><td>文本记谱导入，支持单音与 <b>方括号和弦</b></td><td><code>name text bpm</code></td></tr>
      <tr><td><code>write_chords</code></td><td><b>和弦进行写入</b>：C / Am / F#m7 / G7 等，柱式 / 琶音 / 开放排列</td><td><code>name chords beats bpm octave voicing bass</code></td></tr>
      <tr><td><code>delete_score</code></td><td>删除乐谱</td><td><code>id</code></td></tr>
    </table>
  </div>

  <div class="card">
    <h2>和弦写法 <span class="badge">新增</span></h2>
    <pre>[C4 E4 G4]:2   ← 方括号内音同时发声，持续 2 拍
[C4m] [G7]:1   ← 方括号内和弦名（根音+八度+质量）
write_chords: {"chords":["C","Am","F","G7"],"voicing":"block","beats":4}
generate_score: {"style":"chord"}  ← 柱式和弦进行</pre>
    <p style="font-size:13px;color:#5a6072;margin:8px 0 0">和弦质量：maj m dim aug sus2 sus4 7 maj7 m7 dim7 m7b5 add9 9；斜杠转位如 C/E。MCP 的 <code>get_score</code> 会额外返回 <code>chords</code> 分组（start / duration / pitches / name）。</p>
  </div>

  <div class="card">
    <h2>客户端配置（MCP 通用）</h2>
    <pre>{
  "mcpServers": {
    "scoremotion": {
      "url": "http://localhost:10030/mcp"
    }
  }
}</pre>
    <p style="font-size:13px;color:#5a6072;margin:8px 0 0">任何支持 Streamable HTTP 传输的 MCP 客户端均可按上述配置接入，将 <code>mcpServers</code> 条目合并到客户端配置文件中即可；服务地址随实际部署的端口调整。</p>
  </div>

  <div class="card">
    <h2>快速自测</h2>
    <pre>curl -s http://localhost:10030/mcp -H "Content-Type: application/json" -d '{
  "jsonrpc":"2.0","id":1,"method":"tools/call",
  "params":{"name":"generate_score","arguments":{"style":"pop","key":"C","bars":8}}
}'</pre>
  </div>

  <div class="card">
    <h2>打开可视化界面</h2>
    <p style="margin:0"><a href="/">→ 无限乐章 · 3D 空间乐谱</a>（MCP 生成的乐谱会实时出现在乐谱库中）</p>
  </div>
</div>
</body>
</html>`;

module.exports = { createMcpServer, groupChords, chordNameFromPitches, toolDefs, MCP_PROTOCOL_VERSION };
