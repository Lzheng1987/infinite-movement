package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
)

type Handlers struct {
	Store *store
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (h *Handlers) listScores(w http.ResponseWriter, r *http.Request) {
	list, err := h.Store.listScores()
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		list = []Score{}
	}
	writeJSON(w, 200, list)
}

// uploadMIDI 上传 .mid 文件，服务端解析为音符事件
func (h *Handlers) uploadMIDI(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 20<<20) // 20MB
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeErr(w, 400, "文件过大或表单格式错误")
		return
	}
	file, hdr, err := r.FormFile("file")
	if err != nil {
		writeErr(w, 400, "缺少 file 字段")
		return
	}
	defer file.Close()

	name := sanitizeName(hdr.Filename)
	if name == "" {
		name = "未命名乐谱"
	}
	data, err := io.ReadAll(file)
	if err != nil {
		writeErr(w, 400, "读取文件失败")
		return
	}

	res, err := parseMIDI(data)
	if err != nil {
		writeErr(w, 400, "MIDI 解析失败: "+err.Error())
		return
	}
	if len(res.Notes) == 0 {
		writeErr(w, 400, "MIDI 中没有找到音符")
		return
	}

	id, err := h.Store.insertScore(name, "midi", res.BPM, res.Notes)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	log.Printf("导入 MIDI: %s (%d 音符, %.0f BPM)", name, len(res.Notes), res.BPM)
	writeJSON(w, 200, map[string]any{"id": id, "name": name, "bpm": res.BPM, "noteCount": len(res.Notes)})
}

// generate 算法作曲生成乐谱
func (h *Handlers) generate(w http.ResponseWriter, r *http.Request) {
	var p genParams
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		writeErr(w, 400, "请求体不是合法 JSON")
		return
	}
	if p.Key == "" {
		p.Key = "C"
	}
	if p.Scale == "" {
		p.Scale = "major"
	}
	notes, p, err := generateScore(p)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(notes) == 0 {
		writeErr(w, 400, "生成结果为空")
		return
	}
	id, err := h.Store.insertScore(p.Name, "gen", p.BPM, notes)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	log.Printf("生成乐谱: %s (%d 音符, %.0f BPM, 种子 %d)", p.Name, len(notes), p.BPM, p.Seed)
	writeJSON(w, 200, map[string]any{"id": id, "name": p.Name, "bpm": p.BPM, "noteCount": len(notes)})
}

// importText 导入文本记谱
func (h *Handlers) importText(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string  `json:"name"`
		Text string  `json:"text"`
		BPM  float64 `json:"bpm"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "请求体不是合法 JSON")
		return
	}
	if req.BPM <= 0 {
		req.BPM = 100
	}
	if req.Name == "" {
		req.Name = "文本乐谱"
	}
	notes, err := parseTextNotation(req.Text, req.BPM)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(notes) == 0 {
		writeErr(w, 400, "没有解析到任何音符")
		return
	}
	id, err := h.Store.insertScore(req.Name, "text", req.BPM, notes)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"id": id, "name": req.Name, "bpm": req.BPM, "noteCount": len(notes)})
}

// importDemo 内置示例乐谱
func (h *Handlers) importDemo(w http.ResponseWriter, r *http.Request) {
	notes, bpm := demoScore()
	id, err := h.Store.insertScore("示例 · 欢乐颂", "demo", bpm, notes)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"id": id, "noteCount": len(notes)})
}

func (h *Handlers) getScore(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, 400, "无效 id")
		return
	}
	sc, notes, err := h.Store.getScore(id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, 404, "乐谱不存在")
		} else {
			writeErr(w, 500, err.Error())
		}
		return
	}
	writeJSON(w, 200, map[string]any{"score": sc, "notes": notes})
}

func (h *Handlers) deleteScore(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, 400, "无效 id")
		return
	}
	if err := h.Store.deleteScore(id); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]string{"ok": "1"})
}

func (h *Handlers) addPlay(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeErr(w, 400, "无效 id")
		return
	}
	_ = h.Store.addPlay(id)
	writeJSON(w, 200, map[string]string{"ok": "1"})
}

func sanitizeName(name string) string {
	name = strings.ReplaceAll(name, "\\", "/")
	if idx := strings.LastIndex(name, "/"); idx >= 0 {
		name = name[idx+1:]
	}
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		switch r {
		case '\r', '\n', '\t', 0:
			return -1
		}
		return r
	}, name))
	if name == "" || name == "." || name == ".." {
		return "未命名乐谱"
	}
	return name
}
