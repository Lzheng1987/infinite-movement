package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
)

// ---------- MCP 服务（Streamable HTTP，零外部依赖） ----------
// 端点: POST /mcp  (JSON-RPC 2.0)
//       GET  /mcp  (浏览器访问 → 文档 UI)
// 工具: list_scores / get_score / generate_score / import_text_score / write_chords / delete_score

const mcpProtocolVersion = "2025-03-26"

type mcpServer struct {
	store *store
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

func mcpCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id")
}

// MCP 工具定义（JSON Schema）
func (m *mcpServer) toolDefs() []map[string]any {
	return []map[string]any{
		{
			"name":        "list_scores",
			"description": "列出乐谱库中的全部乐谱（id、名称、格式、BPM、时长、音符数、播放次数）",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			"name":        "get_score",
			"description": "获取一份乐谱的完整信息，含全部音符事件（start 秒 / duration 秒 / pitch MIDI 音高 / velocity 力度）",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"id"},
				"properties": map[string]any{
					"id": map[string]any{"type": "number", "description": "乐谱 ID"},
				},
			},
		},
		{
			"name":        "generate_score",
			"description": "算法作曲生成一份新乐谱并存入乐谱库（随机漫步/音阶跑动/和弦琶音/流行旋律，可带低音声部）",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"name":    map[string]any{"type": "string", "description": "乐谱名称，留空自动命名"},
					"key":     map[string]any{"type": "string", "description": "调性：C D E F G A B（可带 #/b），默认 C"},
					"scale":   map[string]any{"type": "string", "enum": []string{"major", "minor", "pentatonic"}, "description": "音阶：大调/小调/五声音阶，默认 major"},
					"style":   map[string]any{"type": "string", "enum": []string{"random", "scale", "arp", "pop", "chord"}, "description": "风格：随机漫步/音阶跑动/和弦琶音/流行旋律/柱式和弦（chord 会生成同时发声的真正和弦），默认 random"},
					"bpm":     map[string]any{"type": "number", "description": "速度 40-220，默认 100"},
					"bars":    map[string]any{"type": "number", "description": "小节数 2-64，默认 8"},
					"density": map[string]any{"type": "number", "description": "音符密度 0.2-1.0，默认 0.6"},
					"seed":    map[string]any{"type": "number", "description": "随机种子，0 = 随机"},
					"bass":    map[string]any{"type": "boolean", "description": "是否生成低音声部，默认 true"},
				},
			},
		},
		{
			"name":        "import_text_score",
			"description": "用文本记谱导入乐谱。单音：C4 D#4 E4:2 R（空格分隔，:n 拍数，R 休止）；和弦：[C4 E4 G4]:2 或 [C4m]、[G7]:1（方括号内多音同时发声，支持和弦名）",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"text"},
				"properties": map[string]any{
					"name": map[string]any{"type": "string", "description": "乐谱名称，默认 文本乐谱"},
					"text": map[string]any{"type": "string", "description": "音符序列，如 C4 D4 E4:2 R G4；和弦用 [C4 E4 G4]:2"},
					"bpm":  map[string]any{"type": "number", "description": "速度，默认 100"},
				},
			},
		},
		{
			"name":        "write_chords",
			"description": "用和弦进行写入乐谱（真正的柱式和弦：多个音同时发声，可触发前端分身动画）。和弦名支持 C / Am / F#m7 / Bbmaj7 / G7 等，可带斜杠转位如 C/E；质量后缀：maj m dim aug sus2 sus4 7 maj7 m7 dim7 m7b5 add9 9。",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"chords"},
				"properties": map[string]any{
					"name":    map[string]any{"type": "string", "description": "乐谱名称，默认 和弦乐谱"},
					"chords":  map[string]any{"type": "array", "description": "和弦进行，如 [\"C\",\"Am\",\"F\",\"G7\"]；每项也可为对象 {\"name\":\"C\",\"beats\":4,\"octave\":4}", "items": map[string]any{"type": "string"}},
					"beats":   map[string]any{"type": "number", "description": "每个和弦持续拍数，默认 4"},
					"bpm":     map[string]any{"type": "number", "description": "速度，默认 100"},
					"octave":  map[string]any{"type": "number", "description": "和弦根音默认八度，默认 4"},
					"voicing": map[string]any{"type": "string", "enum": []string{"block", "arp", "spread"}, "description": "排列：block 柱式同时发声（默认）/ arp 琶音分解 / spread 开放排列"},
					"bass":    map[string]any{"type": "boolean", "description": "是否加低音声部，默认 true"},
				},
			},
		},
		{
			"name":        "delete_score",
			"description": "从乐谱库删除一份乐谱",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"id"},
				"properties": map[string]any{
					"id": map[string]any{"type": "number", "description": "乐谱 ID"},
				},
			},
		},
	}
}

func (m *mcpServer) handleDocs(w http.ResponseWriter, r *http.Request) {
	if !strings.Contains(r.Header.Get("Accept"), "text/html") {
		// 非浏览器客户端：返回端点信息 JSON
		mcpCORS(w)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"endpoint":        "/mcp",
			"protocol":        "MCP Streamable HTTP (JSON-RPC 2.0)",
			"protocolVersion": mcpProtocolVersion,
			"tools":           []string{"list_scores", "get_score", "generate_score", "import_text_score", "write_chords", "delete_score"},
		})
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprint(w, mcpDocHTML)
}

func (m *mcpServer) handleOptions(w http.ResponseWriter, r *http.Request) {
	mcpCORS(w)
	w.WriteHeader(http.StatusNoContent)
}

func (m *mcpServer) handleRPC(w http.ResponseWriter, r *http.Request) {
	mcpCORS(w)
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		http.Error(w, "读取请求失败", http.StatusBadRequest)
		return
	}
	var req rpcRequest
	if err := json.Unmarshal(body, &req); err != nil {
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "JSON 解析失败"}})
		return
	}

	// 通知（无 id）：返回 202，无响应体
	if len(req.ID) == 0 || string(req.ID) == "null" {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	switch req.Method {
	case "initialize":
		var ver string
		var init struct {
			Params struct {
				ProtocolVersion string `json:"protocolVersion"`
			} `json:"params"`
		}
		json.Unmarshal(body, &init)
		ver = init.Params.ProtocolVersion
		if ver == "" {
			ver = mcpProtocolVersion
		}
		result, _ := json.Marshal(map[string]any{
			"protocolVersion": ver,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": "scoremotion-mcp", "version": "1.0.1"},
			"instructions":    "无限乐章（可视化音符跳动系统）MCP 服务：可列出/查询/生成/导入/删除乐谱，并完整支持和弦——write_chords（和弦进行写入，柱式/琶音/开放排列）、import_text_score（方括号和弦 [C4 E4 G4]:2）、generate_score style=chord（柱式和弦）；get_score 额外返回显式 chords 分组。乐谱可在 http://localhost:" + portStr + " 页面查看 3D 分身跳动效果。",
		})
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: result})

	case "notifications/initialized", "notifications/cancelled":
		w.WriteHeader(http.StatusNoContent)

	case "ping":
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: json.RawMessage("{}")})

	case "tools/list":
		result, _ := json.Marshal(map[string]any{"tools": m.toolDefs()})
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: result})

	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		json.Unmarshal(req.Params, &p)
		text, isErr := m.callTool(p.Name, p.Arguments)
		result, _ := json.Marshal(map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
			"isError": isErr,
		})
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: result})

	default:
		m.writeRPC(w, rpcResponse{JSONRPC: "2.0", ID: req.ID,
			Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}})
	}
}

func (m *mcpServer) writeRPC(w http.ResponseWriter, resp rpcResponse) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(resp)
}

func (m *mcpServer) callTool(name string, args json.RawMessage) (string, bool) {
	var a map[string]any
	if len(args) > 0 {
		json.Unmarshal(args, &a)
	}
	getNum := func(k string) (float64, bool) {
		switch v := a[k].(type) {
		case float64:
			return v, true
		case string:
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				return f, true
			}
		}
		return 0, false
	}
	getStr := func(k string) string {
		if v, ok := a[k].(string); ok {
			return v
		}
		return ""
	}
	getBool := func(k string) bool {
		v, ok := a[k].(bool)
		return ok && v
	}
	getMapNum := func(m map[string]any, k string) (float64, bool) {
		switch v := m[k].(type) {
		case float64:
			return v, true
		case string:
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				return f, true
			}
		}
		return 0, false
	}

	switch name {
	case "list_scores":
		scores, err := m.store.listScores()
		if err != nil {
			return "查询失败: " + err.Error(), true
		}
		if len(scores) == 0 {
			return "乐谱库为空", false
		}
		var sb strings.Builder
		sb.WriteString(fmt.Sprintf("共 %d 份乐谱:\n", len(scores)))
		for _, sc := range scores {
			sb.WriteString(fmt.Sprintf("- #%d %s [%s] BPM %.0f · %.1fs · %d 音符 · 播放 %d 次\n",
				sc.ID, sc.Name, sc.Format, sc.BPM, sc.Duration, sc.NoteCount, sc.Plays))
		}
		return sb.String(), false

	case "get_score":
		id, ok := getNum("id")
		if !ok {
			return "缺少参数 id", true
		}
		sc, notes, err := m.store.getScore(int64(id))
		if err != nil {
			return "乐谱不存在: " + err.Error(), true
		}
		data, _ := json.Marshal(map[string]any{"score": sc, "notes": notes, "chords": groupChords(notes)})
		return string(data), false

	case "generate_score":
		p := genParams{
			Name:    getStr("name"),
			Key:     getStr("key"),
			Scale:   getStr("scale"),
			BPM:     100,
			Bars:    8,
			Style:   getStr("style"),
			Density: 0.6,
			Bass:    true,
		}
		if v, ok := getNum("bpm"); ok {
			p.BPM = v
		}
		if v, ok := getNum("bars"); ok {
			p.Bars = int(v)
		}
		if v, ok := getNum("density"); ok {
			p.Density = v
		}
		if v, ok := getNum("seed"); ok {
			p.Seed = int64(v)
		}
		if a["bass"] != nil {
			p.Bass = getBool("bass")
		}
		if p.Key == "" {
			p.Key = "C"
		}
		if p.Scale == "" {
			p.Scale = "major"
		}
		notes, p2, err := generateScore(p)
		if err != nil {
			return "生成失败: " + err.Error(), true
		}
		id, err := m.store.insertScore(p2.Name, "gen", p2.BPM, notes)
		if err != nil {
			return "保存失败: " + err.Error(), true
		}
		return fmt.Sprintf("已生成并保存乐谱 #%d「%s」：%s %s%s，BPM %.0f，%d 小节，%d 音符。可在页面乐谱库中查看 3D 跳动效果。",
			id, p2.Name, strings.ToUpper(p2.Key), p2.Scale, styleNameCN[p2.Style], p2.BPM, p2.Bars, len(notes)), false

	case "import_text_score":
		text := getStr("text")
		if text == "" {
			return "缺少参数 text", true
		}
		bpm := 100.0
		if v, ok := getNum("bpm"); ok {
			bpm = v
		}
		notes, err := parseTextNotation(text, bpm)
		if err != nil {
			return "解析失败: " + err.Error(), true
		}
		name := getStr("name")
		if name == "" {
			name = "文本乐谱"
		}
		id, err := m.store.insertScore(name, "text", bpm, notes)
		if err != nil {
			return "保存失败: " + err.Error(), true
		}
		return fmt.Sprintf("已导入乐谱 #%d「%s」（%d 音符，BPM %.0f）", id, name, len(notes), bpm), false

	case "write_chords":
		name := getStr("name")
		if name == "" {
			name = "和弦乐谱"
		}
		bpm := 100.0
		if v, ok := getNum("bpm"); ok && v > 0 {
			bpm = v
		}
		beats := 4.0
		if v, ok := getNum("beats"); ok && v > 0 {
			beats = v
		}
		octave := 4
		if v, ok := getNum("octave"); ok {
			octave = int(v)
		}
		voicing := getStr("voicing")
		if voicing == "" {
			voicing = "block"
		}
		bass := true
		if a["bass"] != nil {
			bass = getBool("bass")
		}
		arr, ok := a["chords"].([]any)
		if !ok || len(arr) == 0 {
			return "缺少参数 chords（和弦名数组，如 [\"C\",\"Am\",\"F\",\"G\"]）", true
		}
		beatSec := 60.0 / bpm
		var notes []Note
		t := 0.0
		chordCount := 0
		for _, item := range arr {
			cn := ""
			cbeats := beats
			coct := octave
			switch v := item.(type) {
			case string:
				cn = v
			case map[string]any:
				if s, ok := v["name"].(string); ok {
					cn = s
				} else if s, ok := v["chord"].(string); ok {
					cn = s
				}
				if f, ok := getMapNum(v, "beats"); ok && f > 0 {
					cbeats = f
				}
				if f, ok := getMapNum(v, "octave"); ok {
					coct = int(f)
				}
			}
			if cn == "" {
				return "chords 中存在无效项", true
			}
			pitches, err := parseChordName(cn, coct)
			if err != nil {
				return "和弦解析失败 " + cn + ": " + err.Error(), true
			}
			dur := cbeats * beatSec
			switch voicing {
			case "arp": // 琶音分解：和弦音轮流弹奏，铺满整个时值
				n := len(pitches)
				step := dur / float64(n)
				for slot := 0; slot < n*2 && float64(slot)*step < dur-1e-3; slot++ {
					notes = append(notes, Note{Start: t + float64(slot)*step, Duration: step*0.9,
						Pitch: pitches[slot%n], Velocity: 94})
				}
			case "spread": // 开放排列：和弦音 + 低八度根音
				for _, p := range pitches {
					notes = append(notes, Note{Start: t, Duration: dur * 0.95, Pitch: p, Velocity: 92})
				}
				if p := pitches[0] - 12; p >= 21 {
					notes = append(notes, Note{Start: t, Duration: dur * 0.95, Pitch: p, Velocity: 74})
				}
			default: // block 柱式：所有音同时发声 → 前端识别为和弦
				for _, p := range pitches {
					notes = append(notes, Note{Start: t, Duration: dur * 0.95, Pitch: p, Velocity: 96})
				}
			}
			if bass {
				if bp := pitches[0] - 24; bp >= 21 {
					notes = append(notes, Note{Start: t, Duration: dur * 0.95, Pitch: bp, Velocity: 68})
				}
			}
			t += dur
			chordCount++
		}
		id, err := m.store.insertScore(name, "chord", bpm, notes)
		if err != nil {
			return "保存失败: " + err.Error(), true
		}
		return fmt.Sprintf("已写入乐谱 #%d「%s」：%d 个和弦、%d 个音符，BPM %.0f，%s 排列。可在页面开启「和弦效果 → 分身聚合」查看分身动画。",
			id, name, chordCount, len(notes), bpm, voicing), false

	case "delete_score":
		id, ok := getNum("id")
		if !ok {
			return "缺少参数 id", true
		}
		if err := m.store.deleteScore(int64(id)); err != nil {
			return "删除失败: " + err.Error(), true
		}
		return fmt.Sprintf("已删除乐谱 #%d", int64(id)), false
	}
	return "未知工具: " + name, true
}

// chordGroup 显式和弦分组，供 MCP 客户端读取
type chordGroup struct {
	Start    float64 `json:"start"`
	Duration float64 `json:"duration"`
	Pitches  []int   `json:"pitches"`
	Name     string  `json:"name,omitempty"`
}

// groupChords 按起始时间把 ≥2 个音符聚合为和弦分组（notes 已有序）。
func groupChords(notes []Note) []chordGroup {
	var out []chordGroup
	for i := 0; i < len(notes); {
		j := i + 1
		for j < len(notes) && math.Abs(notes[j].Start-notes[i].Start) < 1e-3 {
			j++
		}
		if j-i >= 2 {
			ps := make([]int, 0, j-i)
			for _, n := range notes[i:j] {
				ps = append(ps, n.Pitch)
			}
			sort.Ints(ps)
			out = append(out, chordGroup{Start: notes[i].Start, Duration: notes[i].Duration,
				Pitches: ps, Name: chordNameFromPitches(ps)})
		}
		i = j
	}
	return out
}

// chordNameFromPitches 尽力反推可读和弦名（如 Cmaj7 / F#m），失败时退回根音名。
func chordNameFromPitches(ps []int) string {
	if len(ps) == 0 {
		return ""
	}
	names := [...]string{"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"}
	root := ((ps[0] % 12) + 12) % 12
	set := make(map[int]bool, len(ps))
	for _, p := range ps {
		set[((p-ps[0])%12+12)%12] = true
	}
	qualities := []struct {
		name string
		ivs  []int
	}{
		{"maj7", []int{0, 4, 7, 11}}, {"m7", []int{0, 3, 7, 10}}, {"7", []int{0, 4, 7, 10}},
		{"", []int{0, 4, 7}},  {"m", []int{0, 3, 7}}, {"dim", []int{0, 3, 6}}, {"aug", []int{0, 4, 8}},
		{"sus2", []int{0, 2, 7}}, {"sus4", []int{0, 5, 7}},
	}
	for _, q := range qualities {
		if len(q.ivs) != len(set) {
			continue
		}
		ok := true
		for _, iv := range q.ivs {
			if !set[iv] {
				ok = false
				break
			}
		}
		if ok {
			return names[root] + q.name
		}
	}
	return names[root]
}

// ---------- MCP 文档 UI ----------

var portStr = "10030"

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
  <div class="sub">可视化音符跳动系统的 AI 工具接口 · JSON-RPC 2.0 · 零外部依赖，随主程序启动</div>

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
</html>`
