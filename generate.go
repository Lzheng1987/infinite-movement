package main

import (
	"fmt"
	"math/rand"
	"strings"
	"time"
)

// ---------- 乐谱生成器：算法作曲 ----------

type genParams struct {
	Name    string  `json:"name"`
	Key     string  `json:"key"`   // C D E F G A B（可带 #/b）
	Scale   string  `json:"scale"` // major / minor / pentatonic
	BPM     float64 `json:"bpm"`
	Bars    int     `json:"bars"`    // 小节数
	Style   string  `json:"style"`   // random / scale / arp / pop
	Density float64 `json:"density"` // 0.2 - 1.0
	Seed    int64   `json:"seed"`    // 0 = 随机
	Bass    bool    `json:"bass"`    // 是否生成低音声部
}

var scaleIntervals = map[string][]int{
	"major":      {0, 2, 4, 5, 7, 9, 11},
	"minor":      {0, 2, 3, 5, 7, 8, 10},
	"pentatonic": {0, 2, 4, 7, 9},
}

var scaleNameCN = map[string]string{
	"major": "自然大调", "minor": "自然小调", "pentatonic": "五声音阶",
}

var styleNameCN = map[string]string{
	"random": "随机漫步", "scale": "音阶跑动", "arp": "和弦琶音", "pop": "流行旋律", "chord": "柱式和弦",
}

// 大调常用和声进行 I V vi IV（以半音为根音偏移）
var majorProg = [][]int{{0, 4, 7}, {7, 11, 14}, {9, 12, 16}, {5, 9, 12}}

// 小调进行 i VI III VII
var minorProg = [][]int{{0, 3, 7}, {8, 12, 15}, {3, 7, 10}, {10, 14, 17}}

func keyRoot(key string) (int, error) {
	if len(key) < 1 {
		return 0, fmt.Errorf("调性无效")
	}
	letter := strings.ToUpper(string(key[0]))
	sem, ok := noteBase[letter]
	if !ok {
		return 0, fmt.Errorf("不认识的调性: %q", key)
	}
	for _, c := range key[1:] {
		if c == '#' {
			sem++
		} else if c == 'b' {
			sem--
		} else {
			return 0, fmt.Errorf("调性无效: %q", key)
		}
	}
	return ((sem % 12) + 12) % 12, nil
}

// scalePitch 取音阶第 idx 度（支持正负越过八度），基准八度 octave。
// Go 的 % 对负数返回负余数，必须先把 deg 归一化到 [0,n)，否则 intervals[deg] 负下标 panic
func scalePitch(root int, intervals []int, idx int, octave int) int {
	n := len(intervals)
	oct, deg := idx/n, idx%n
	if deg < 0 {
		deg += n
		oct--
	}
	return (octave+1)*12 + root + intervals[deg] + 12*oct
}

func generateScore(p genParams) ([]Note, genParams, error) {
	if p.BPM <= 0 {
		p.BPM = 100
	}
	if p.BPM > 220 {
		p.BPM = 220
	}
	if p.Bars <= 0 {
		p.Bars = 8
	}
	if p.Bars > 64 {
		p.Bars = 64
	}
	if p.Density <= 0 {
		p.Density = 0.6
	}
	if _, err := keyRoot(p.Key); err != nil {
		return nil, p, err
	}
	intervals, ok := scaleIntervals[p.Scale]
	if !ok {
		return nil, p, fmt.Errorf("不支持的音阶类型: %q", p.Scale)
	}
	if _, ok := styleNameCN[p.Style]; !ok {
		p.Style = "random"
	}
	if p.Seed == 0 {
		p.Seed = time.Now().UnixNano() % 100000
	}
	rng := rand.New(rand.NewSource(p.Seed))

	root, _ := keyRoot(p.Key)
	melodyOct := 4
	var prog [][]int
	if p.Scale == "minor" {
		prog = minorProg
	} else {
		prog = majorProg
	}

	beatSec := 60.0 / p.BPM
	var notes []Note

	emit := func(pitch int, start, dur float64, vel int) {
		notes = append(notes, Note{Start: start, Duration: dur, Pitch: pitch, Velocity: vel})
	}

	// 旋律节奏型（拍数序列）
	rhythmPool := [][]float64{
		{1, 1, 1, 1},
		{0.5, 0.5, 1, 1, 1},
		{1, 0.5, 0.5, 1, 0.5, 0.5},
		{0.5, 0.5, 0.5, 0.5, 1, 1},
		{1.5, 0.5, 1, 1},
		{0.5, 0.5, 1.5, 0.5, 1},
	}

	curIdx := 0 // 音阶度数游标

	for bar := 0; bar < p.Bars; bar++ {
		barStart := float64(bar) * 4 * beatSec
		chord := prog[bar%len(prog)]

		switch p.Style {
		case "scale": // 音阶跑动：上/下行八分音符
			dir := 1
			if bar%2 == 1 {
				dir = -1
			}
			base := (bar * 2) % 7
			for i := 0; i < 8; i++ {
				idx := base + dir*i
				t := barStart + float64(i)*0.5*beatSec
				emit(scalePitch(root, intervals, idx, melodyOct), t, 0.5*beatSec*0.92, 92)
			}

		case "arp": // 琶音分解：1-5-3-5-8-5-3-5 八分音符
			pattern := []int{0, 2, 1, 2, 3, 2, 1, 2} // 和弦音索引
			for i, ci := range pattern {
				semi := chord[ci%len(chord)] + 12*(ci/len(chord))
				pitch := (melodyOct+1)*12 + root + semi
				t := barStart + float64(i)*0.5*beatSec
				emit(pitch, t, 0.5*beatSec*0.92, 90)
			}

		case "chord": // 柱式和弦：每小节两个和弦块，整块同时发声 → 前端识别为和弦并分身跳跃
			for block := 0; block < 2; block++ {
				ch := prog[(bar+block)%len(prog)]
				dur := 2 * beatSec * 0.94
				for _, semi := range ch {
					emit((melodyOct+1)*12+root+semi, barStart+float64(block)*2*beatSec, dur, 92)
				}
			}

		case "pop": // 流行旋律：强拍和弦音 + 弱拍经过音
			strong := []int{0, 1, 2} // 和弦音轮换
			pos := 0.0
			si := 0
			for pos < 4.0 {
				var beats float64
				var pitch int
				if si%2 == 0 { // 强拍落在和弦音
					semi := chord[strong[si%len(strong)]%len(chord)]
					pitch = (melodyOct+1)*12 + root + semi
					beats = 1
					if rng.Float64() < 0.3 {
						beats = 1.5
					}
				} else { // 弱拍音阶经过音
					step := rng.Intn(3) - 1 // -1,0,1
					curIdx += step
					if curIdx < 0 {
						curIdx = 0
					}
					if curIdx > 13 {
						curIdx = 13
					}
					pitch = scalePitch(root, intervals, curIdx, melodyOct)
					beats = 0.5
				}
				emit(pitch, barStart+pos*beatSec, beats*beatSec*0.92, 96)
				pos += beats
				si++
			}

		default: // random 随机漫步
			rhythm := rhythmPool[rng.Intn(len(rhythmPool))]
			if rng.Float64() < p.Density*0.4 {
				rhythm = rhythmPool[rng.Intn(len(rhythmPool))]
			}
			pos := 0.0
			for _, beats := range rhythm {
				if pos >= 4.0 {
					break
				}
				// 步进：倾向小步，偶发跳进
				step := 0
				r := rng.Float64()
				switch {
				case r < 0.3:
					step = 1
				case r < 0.55:
					step = -1
				case r < 0.7:
					step = 2
				case r < 0.8:
					step = -2
				case r < 0.85:
					step = 4
				}
				curIdx += step
				if curIdx < -3 {
					curIdx = -3
				}
				if curIdx > 13 {
					curIdx = 13
				}
				emit(scalePitch(root, intervals, curIdx, melodyOct),
					barStart+pos*beatSec, beats*beatSec*0.92, 88+rng.Intn(20))
				pos += beats
			}
		}

		// 低音声部：每小节根音（换和弦时低八度长音）
		if p.Bass {
			bassPitch := (3)*12 + root + chord[0] // 八度3根音
			emit(bassPitch, barStart, 2*beatSec*0.95, 70)
			emit(bassPitch+7, barStart+2*beatSec, 2*beatSec*0.95, 62)
		}
	}

	if p.Name == "" {
		scaleCn := map[string]string{"major": "大调", "minor": "小调", "pentatonic": "五声"}[p.Scale]
		p.Name = fmt.Sprintf("生成 · %s%s%s ·#%d", strings.ToUpper(p.Key), scaleCn, styleNameCN[p.Style], p.Seed%10000)
	}
	return notes, p, nil
}
