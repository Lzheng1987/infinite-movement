package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"sort"
	"strings"
)

// midiResult MIDI 解析结果
type midiResult struct {
	Notes []Note
	BPM   float64
}

// ---------- MIDI 解析（纯 Go，标准 MIDI 文件 Format 0/1） ----------

type rawNote struct {
	pitch    int
	velocity int
	onTick   int64
	offTick  int64
}

type tempoEvent struct {
	tick int64
	usPQ int64 // 每四分音符微秒数
}

func parseMIDI(data []byte) (*midiResult, error) {
	if len(data) < 14 {
		return nil, fmt.Errorf("文件太短")
	}
	if string(data[0:4]) != "MThd" {
		return nil, fmt.Errorf("不是标准 MIDI 文件（缺少 MThd 头）")
	}
	headerLen := int(binary.BigEndian.Uint32(data[4:8]))
	if headerLen < 6 || 8+headerLen > len(data) {
		return nil, fmt.Errorf("MThd 长度异常")
	}
	format := binary.BigEndian.Uint16(data[8:10])
	nTracks := int(binary.BigEndian.Uint16(data[10:12]))
	ticksPerQuarter := int(binary.BigEndian.Uint16(data[12:14]) & 0x7FFF)
	if ticksPerQuarter == 0 {
		ticksPerQuarter = 480
	}
	if format == 1 && nTracks > 1 {
		// OK, 常规多轨
	}
	_ = format

	pos := 8 + headerLen
	var allNotes []rawNote
	var allTempos []tempoEvent

	for t := 0; t < nTracks && pos+8 <= len(data); t++ {
		if string(data[pos:pos+4]) != "MTrk" {
			// 跳过未知块
			chunkLen := int(binary.BigEndian.Uint32(data[pos+4 : pos+8]))
			pos += 8 + chunkLen
			t-- // 不算这个轨道
			continue
		}
		trkLen := int(binary.BigEndian.Uint32(data[pos+4 : pos+8]))
		end := pos + 8 + trkLen
		if end > len(data) {
			end = len(data)
		}
		notes, tempos := parseTrack(data[pos+8:end], ticksPerQuarter)
		allNotes = append(allNotes, notes...)
		allTempos = append(allTempos, tempos...)
		pos = end
	}

	if len(allNotes) == 0 {
		return nil, fmt.Errorf("没有音符数据")
	}

	sort.Slice(allTempos, func(i, j int) bool { return allTempos[i].tick < allTempos[j].tick })
	bpm := 120.0
	if len(allTempos) > 0 && allTempos[0].usPQ > 0 {
		bpm = 60000000.0 / float64(allTempos[0].usPQ)
	}
	if bpm < 20 || bpm > 400 {
		bpm = 120
	}

	// tick -> 秒（考虑中途变速）
	notes := make([]Note, 0, len(allNotes))
	for _, rn := range allNotes {
		dur := rn.offTick - rn.onTick
		if dur <= 0 {
			dur = int64(ticksPerQuarter / 8) // 最短 1/32 音符
		}
		notes = append(notes, Note{
			Start:    ticksToSeconds(rn.onTick, ticksPerQuarter, allTempos),
			Duration: ticksToSeconds(rn.offTick, ticksPerQuarter, allTempos) - ticksToSeconds(rn.onTick, ticksPerQuarter, allTempos),
			Pitch:    rn.pitch,
			Velocity: rn.velocity,
		})
	}
	if notes[0].Duration < 0.05 {
		// 兜底
	}
	sort.Slice(notes, func(i, j int) bool { return notes[i].Start < notes[j].Start })

	// 全局偏移：把起始时间归零
	if len(notes) > 0 {
		offset := notes[0].Start
		if offset > 0.5 {
			for i := range notes {
				notes[i].Start -= offset
			}
		}
	}

	return &midiResult{Notes: notes, BPM: math.Round(bpm*10) / 10}, nil
}

// parseTrack 解析单个音轨，返回音符与 tempo 事件
func parseTrack(data []byte, tpq int) ([]rawNote, []tempoEvent) {
	var notes []rawNote
	var tempos []tempoEvent
	open := map[int]rawNote{} // pitch -> 正在响的音（同轨同音高，后者覆盖）
	pos := 0
	var tick int64
	runningStatus := byte(0)

	for pos < len(data) {
		// 读取变长 delta time
		delta, n := readVarLen(data[pos:])
		if n == 0 {
			break
		}
		pos += n
		tick += int64(delta)
		if pos >= len(data) {
			break
		}

		status := data[pos]
		if status&0x80 == 0 {
			// running status
			if runningStatus == 0 {
				break
			}
			status = runningStatus
		} else {
			pos++
			runningStatus = 0
			if status < 0xF0 {
				runningStatus = status
			}
		}

		switch {
		case status&0xF0 == 0x90: // Note On
			if pos+2 > len(data) {
				pos = len(data)
				break
			}
			pitch, vel := int(data[pos]), int(data[pos+1])
			pos += 2
			if vel > 0 {
				open[pitch] = rawNote{pitch: pitch, velocity: vel, onTick: tick}
			} else { // vel=0 视为 Note Off
				if rn, ok := open[pitch]; ok {
					rn.offTick = tick
					notes = append(notes, rn)
					delete(open, pitch)
				}
			}
		case status&0xF0 == 0x80: // Note Off
			if pos+2 > len(data) {
				pos = len(data)
				break
			}
			pitch := int(data[pos])
			pos += 2
			if rn, ok := open[pitch]; ok {
				rn.offTick = tick
				notes = append(notes, rn)
				delete(open, pitch)
			}
		case status == 0xFF: // Meta
			if pos+2 > len(data) {
				pos = len(data)
				break
			}
			metaType := data[pos]
			mlen, n := readVarLen(data[pos+1:])
			metaStart := pos + 1 + n
			metaEnd := metaStart + mlen
			if metaEnd > len(data) {
				metaEnd = len(data)
			}
			if metaType == 0x51 && mlen == 3 { // Set Tempo
				us := int64(data[metaStart])<<16 | int64(data[metaStart+1])<<8 | int64(data[metaStart+2])
				tempos = append(tempos, tempoEvent{tick: tick, usPQ: us})
			}
			pos = metaEnd
		case status == 0xF0 || status == 0xF7: // SysEx
			mlen, n := readVarLen(data[pos:])
			pos += n + mlen
		case status&0xF0 == 0xC0 || status&0xF0 == 0xD0: // 1 字节
			pos++
		case status&0xF0 == 0xA0 || status&0xF0 == 0xB0 || status&0xF0 == 0xE0: // 2 字节
			pos += 2
		default:
			pos++ // 容错
		}
	}
	// 未关闭的音强制按 1/4 音符关闭
	for _, rn := range open {
		rn.offTick = rn.onTick + int64(tpq)
		notes = append(notes, rn)
	}
	return notes, tempos
}

func readVarLen(data []byte) (int, int) {
	v := 0
	i := 0
	for ; i < len(data) && i < 4; i++ {
		b := data[i]
		v = v<<7 | int(b&0x7F)
		if b&0x80 == 0 {
			return v, i + 1
		}
	}
	return 0, 0
}

// ticksToSeconds 按分段变速折算
func ticksToSeconds(tick int64, tpq int, tempos []tempoEvent) float64 {
	if len(tempos) == 0 {
		return float64(tick) / float64(tpq) * (60.0 / 120.0)
	}
	// 构造默认初始 tempo（若无 tick=0 的 tempo，用第一个）
	segs := make([]tempoEvent, 0, len(tempos)+1)
	first := tempos[0]
	if first.tick != 0 {
		segs = append(segs, tempoEvent{tick: 0, usPQ: first.usPQ})
	}
	segs = append(segs, tempos...)
	sec := 0.0
	for i, seg := range segs {
		if seg.tick >= tick {
			break
		}
		var nextTick int64
		if i+1 < len(segs) {
			nextTick = segs[i+1].tick
		} else {
			nextTick = tick
		}
		if nextTick > tick {
			nextTick = tick
		}
		sec += float64(nextTick-seg.tick) / float64(tpq) * (float64(seg.usPQ) / 1e6)
	}
	return sec
}

// ---------- 文本记谱解析 ----------
// 单音：C4 D#4 E5:2 R（休止）  —— 空格分隔，:后为拍数（默认1拍）
// 和弦：[C4 E4 G4]:2  —— 方括号内多个音同时发声，:后为持续拍数
//       [C4m] [G7]:1  —— 方括号内也可写和弦名（根音+八度+质量），自动展开
// 音名区分度数：C D E F G A B，支持 # 升号 / b 降号，数字为八度（C4=中央C）

var noteBase = map[string]int{"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

// 和弦质量 → 相对根音的半音音程。匹配时先原样、再忽略大小写，兼容 M/maj、m/min 等写法。
var chordQualities = map[string][]int{
	"":     {0, 4, 7},           // 大三和弦（默认）
	"maj":  {0, 4, 7},
	"m":    {0, 3, 7},           // 小三和弦
	"min":  {0, 3, 7},
	"dim":  {0, 3, 6},
	"aug":  {0, 4, 8},
	"sus2": {0, 2, 7},
	"sus4": {0, 5, 7},
	"7":    {0, 4, 7, 10},       // 属七
	"maj7": {0, 4, 7, 11},
	"m7":   {0, 3, 7, 10},
	"min7": {0, 3, 7, 10},
	"dim7": {0, 3, 6, 9},
	"m7b5": {0, 3, 6, 10},
	"add9": {0, 4, 7, 14},
	"9":    {0, 4, 7, 10, 14},
}

// parseChordName 把和弦名（C / Am / F#m7 / Bbmaj7 / G7 ...）展开成 MIDI 音高列表。
// 根音后可选升降号与八度数字；缺省八度用 octave；斜杠和弦 C/E 会将最低音替换为转位低音。
func parseChordName(name string, octave int) ([]int, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, fmt.Errorf("和弦名为空")
	}
	bassName := ""
	if i := strings.IndexByte(name, '/'); i >= 0 {
		bassName = strings.TrimSpace(name[i+1:])
		name = strings.TrimSpace(name[:i])
	}
	if name == "" {
		return nil, fmt.Errorf("和弦名无效")
	}
	letter := strings.ToUpper(string(name[0]))
	rootSem, ok := noteBase[letter]
	if !ok {
		return nil, fmt.Errorf("不认识的和弦根音: %q", name)
	}
	i := 1
	for i < len(name) && (name[i] == '#' || name[i] == 'b') {
		if name[i] == '#' {
			rootSem++
		} else {
			rootSem--
		}
		i++
	}
	oct := octave
	if i < len(name) && name[i] >= '0' && name[i] <= '8' {
		digit := string(name[i])
		_, isQuality := chordQualities[digit] // 7/9 这类数字是和弦质量，不是八度
		if i+1 < len(name) || !isQuality {
			oct = int(name[i] - '0')
			i++
		}
	}
	quality := name[i:]
	intervals, ok := chordQualities[quality]
	if !ok {
		return nil, fmt.Errorf("不支持的和弦类型: %q（可用 maj/m/dim/aug/sus2/sus4/7/maj7/m7/dim7/m7b5/add9/9）", quality)
	}
	rootPC := ((rootSem % 12) + 12) % 12
	base := (oct+1)*12 + rootPC
	pitches := make([]int, 0, len(intervals))
	for _, iv := range intervals {
		if p := base + iv; p >= 21 && p <= 108 {
			pitches = append(pitches, p)
		}
	}
	if len(pitches) == 0 {
		return nil, fmt.Errorf("和弦音高超出范围: %q", name)
	}
	if bassName != "" {
		bp, _, err := parseNoteToken(bassName + "3") // 转位低音默认八度 3
		if err == nil && bp < pitches[0] {
			pitches[0] = bp
		}
	}
	return pitches, nil
}

// tokenizeNotation 按空白切分，但把 [ ... ] 包裹的和弦（含其后 :拍数 后缀）保留为一个整体 token。
func tokenizeNotation(text string) []string {
	var tokens []string
	var cur strings.Builder
	depth := 0
	flush := func() {
		if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	for _, r := range text {
		switch {
		case r == '[':
			if depth == 0 {
				flush()
			}
			depth++
			cur.WriteRune(r)
		case r == ']':
			if depth > 0 {
				depth--
			}
			cur.WriteRune(r) // 不在此处 flush，让紧随的 :拍数 并入同一 token
		case r == ' ' || r == '\t' || r == '\n' || r == '\r':
			if depth > 0 {
				cur.WriteRune(' ')
			} else {
				flush()
			}
		default:
			cur.WriteRune(r)
		}
	}
	flush()
	return tokens
}

func parseTextNotation(text string, bpm float64) ([]Note, error) {
	beatSec := 60.0 / bpm
	var notes []Note
	t := 0.0
	for _, f := range tokenizeNotation(text) {
		if f == "|" {
			continue
		}
		if strings.EqualFold(f, "R") || strings.EqualFold(f, "REST") {
			t += beatSec
			continue
		}
		if strings.HasPrefix(f, "[") {
			pitches, beats, err := parseChordToken(f)
			if err != nil {
				return nil, err
			}
			dur := beats * beatSec
			if dur > 0.04 {
				for _, p := range pitches {
					notes = append(notes, Note{Start: t, Duration: dur, Pitch: p, Velocity: 100})
				}
			}
			t += dur
			continue
		}
		pitch, beats, err := parseNoteToken(f)
		if err != nil {
			return nil, err
		}
		dur := beats * beatSec
		if dur > 0.04 {
			notes = append(notes, Note{Start: t, Duration: dur, Pitch: pitch, Velocity: 100})
		}
		t += dur
	}
	return notes, nil
}

// isPlainNoteToken 判断是否为纯音名（音名+升降号+纯八度数字），不含和弦质量后缀。
func isPlainNoteToken(s string) bool {
	if len(s) < 2 {
		return false
	}
	i := 1
	for i < len(s) && (s[i] == '#' || s[i] == 'b') {
		i++
	}
	if i >= len(s) {
		return false
	}
	for ; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// parseChordToken 解析 [C4 E4 G4]:2 / [C4m] / [G7]:1 形式的和弦 token，返回音高列表与拍数。
func parseChordToken(tok string) ([]int, float64, error) {
	beats := 1.0
	end := strings.IndexByte(tok, ']')
	if end < 0 {
		return nil, 0, fmt.Errorf("和弦缺少右括号 ]: %q", tok)
	}
	inner := strings.TrimSpace(tok[1:end])
	rest := strings.TrimSpace(tok[end+1:])
	if strings.HasPrefix(rest, ":") {
		var err error
		beats, err = parseBeat(rest[1:])
		if err != nil {
			return nil, 0, fmt.Errorf("和弦节拍无效: %q", tok)
		}
	} else if rest != "" {
		return nil, 0, fmt.Errorf("和弦格式无效: %q", tok)
	}
	if inner == "" {
		return nil, 0, fmt.Errorf("空和弦: %q", tok)
	}
	fields := strings.Fields(inner)
	if len(fields) == 1 {
		// 单个 token：纯音名（含八度数字）按单音处理；带质量字母（F4m / G7 等）按和弦名展开
		if isPlainNoteToken(fields[0]) {
			p, _, err := parseNoteToken(fields[0])
			if err != nil {
				return nil, 0, err
			}
			return []int{p}, beats, nil
		}
		ps, err := parseChordName(fields[0], 4)
		if err != nil {
			return nil, 0, err
		}
		return ps, beats, nil
	}
	var pitches []int
	for _, f := range fields {
		p, _, err := parseNoteToken(f)
		if err != nil {
			return nil, 0, fmt.Errorf("和弦音无效 %q: %v", f, err)
		}
		pitches = append(pitches, p)
	}
	return pitches, beats, nil
}

func parseNoteToken(tok string) (int, float64, error) {
	beats := 1.0
	base := tok
	if idx := strings.Index(tok, ":"); idx >= 0 {
		base = tok[:idx]
		var err error
		beats, err = parseBeat(tok[idx+1:])
		if err != nil {
			return 0, 0, fmt.Errorf("节拍无效: %q", tok)
		}
	}
	if len(base) < 2 {
		return 0, 0, fmt.Errorf("音符无效: %q", tok)
	}
	letter := strings.ToUpper(string(base[0]))
	semitone, ok := noteBase[letter]
	if !ok {
		return 0, 0, fmt.Errorf("不认识的音名: %q", tok)
	}
	rest := base[1:]
	accidental := 0
	for len(rest) > 0 && (rest[0] == '#' || rest[0] == 'b') {
		if rest[0] == '#' {
			accidental++
		} else {
			accidental--
		}
		rest = rest[1:]
	}
	octave, err := parseOctave(rest)
	if err != nil {
		return 0, 0, fmt.Errorf("八度无效: %q", tok)
	}
	// MIDI: C4 = 60
	pitch := (octave+1)*12 + semitone + accidental
	if pitch < 21 || pitch > 108 {
		return 0, 0, fmt.Errorf("音高超出范围: %q", tok)
	}
	return pitch, beats, nil
}

func parseBeat(s string) (float64, error) {
	var v float64
	if _, err := fmt.Sscanf(s, "%g", &v); err != nil {
		return 0, err
	}
	if v <= 0 || v > 16 {
		return 0, fmt.Errorf("节拍超出范围")
	}
	return v, nil
}

func parseOctave(s string) (int, error) {
	var v int
	if _, err := fmt.Sscanf(s, "%d", &v); err != nil {
		return 0, err
	}
	if v < 0 || v > 8 {
		return 0, fmt.Errorf("八度超出范围")
	}
	return v, nil
}

// ---------- 内置示例：欢乐颂片段 ----------

func demoScore() ([]Note, float64) {
	bpm := 120.0
	// 3 3 4 5 | 5 4 3 2 | 1 1 2 3 | 3. 2 2-
	seq := []struct {
		tok   string
		beats float64
	}{
		{"E4", 1}, {"E4", 1}, {"F4", 1}, {"G4", 1},
		{"G4", 1}, {"F4", 1}, {"E4", 1}, {"D4", 1},
		{"C4", 1}, {"C4", 1}, {"D4", 1}, {"E4", 1},
		{"E4", 1.5}, {"D4", 0.5}, {"D4", 2},
		{"E4", 1}, {"E4", 1}, {"F4", 1}, {"G4", 1},
		{"G4", 1}, {"F4", 1}, {"E4", 1}, {"D4", 1},
		{"C4", 1}, {"C4", 1}, {"D4", 1}, {"E4", 1},
		{"D4", 1.5}, {"C4", 0.5}, {"C4", 2},
	}
	text := ""
	for _, s := range seq {
		if s.beats == 1 {
			text += s.tok + " "
		} else {
			text += fmt.Sprintf("%s:%g ", s.tok, s.beats)
		}
	}
	notes, _ := parseTextNotation(text, bpm)
	return notes, bpm
}
