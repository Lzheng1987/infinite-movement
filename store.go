package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	_ "modernc.org/sqlite"
)

// sortNotes 按起始时间稳定排序（前端二分查找与音频调度都依赖有序数组）
func sortNotes(notes []Note) {
	sort.SliceStable(notes, func(i, j int) bool { return notes[i].Start < notes[j].Start })
}

// Note 一个音符事件：起始秒、时长秒、MIDI 音高、力度 0-127
type Note struct {
	Start    float64 `json:"start"`
	Duration float64 `json:"duration"`
	Pitch    int     `json:"pitch"`
	Velocity int     `json:"velocity"`
}

// Score 一份乐谱
type Score struct {
	ID        int64   `json:"id"`
	Name      string  `json:"name"`
	Format    string  `json:"format"` // midi / text / demo
	BPM       float64 `json:"bpm"`
	Duration  float64 `json:"duration"`
	NoteCount int     `json:"noteCount"`
	Plays     int     `json:"plays"`
	CreatedAt string  `json:"createdAt"`
}

type store struct {
	db *sql.DB
}

func openStore(path string) (*store, error) {
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *store) migrate() error {
	_, err := s.db.Exec(`
CREATE TABLE IF NOT EXISTS scores (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	format TEXT NOT NULL,
	bpm REAL NOT NULL DEFAULT 120,
	duration REAL NOT NULL DEFAULT 0,
	note_count INTEGER NOT NULL DEFAULT 0,
	notes_json TEXT NOT NULL,
	plays INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scores_created ON scores(created_at);
`)
	return err
}

func (s *store) Close() error { return s.db.Close() }

func nowStr() string { return time.Now().Format("2006-01-02 15:04:05") }

func (s *store) insertScore(name, format string, bpm float64, notes []Note) (int64, error) {
	dur := 0.0
	for _, n := range notes {
		if end := n.Start + n.Duration; end > dur {
			dur = end
		}
	}
	sortNotes(notes)
	data, err := json.Marshal(notes)
	if err != nil {
		return 0, err
	}
	res, err := s.db.Exec(
		`INSERT INTO scores (name, format, bpm, duration, note_count, notes_json, plays, created_at)
		 VALUES (?,?,?,?,?,?,0,?)`,
		name, format, bpm, dur, len(notes), string(data), nowStr())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *store) listScores() ([]Score, error) {
	rows, err := s.db.Query(`SELECT id, name, format, bpm, duration, note_count, plays, created_at FROM scores ORDER BY id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Score
	for rows.Next() {
		var sc Score
		if err := rows.Scan(&sc.ID, &sc.Name, &sc.Format, &sc.BPM, &sc.Duration, &sc.NoteCount, &sc.Plays, &sc.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, sc)
	}
	return out, rows.Err()
}

func (s *store) getScore(id int64) (*Score, []Note, error) {
	var sc Score
	var data string
	err := s.db.QueryRow(`SELECT id, name, format, bpm, duration, note_count, plays, created_at, notes_json
		FROM scores WHERE id = ?`, id).
		Scan(&sc.ID, &sc.Name, &sc.Format, &sc.BPM, &sc.Duration, &sc.NoteCount, &sc.Plays, &sc.CreatedAt, &data)
	if err != nil {
		return nil, nil, err
	}
	var notes []Note
	if err := json.Unmarshal([]byte(data), &notes); err != nil {
		return nil, nil, err
	}
	sortNotes(notes) // 兼容旧数据：低音声部可能排在旋律之后
	return &sc, notes, nil
}

func (s *store) deleteScore(id int64) error {
	_, err := s.db.Exec(`DELETE FROM scores WHERE id = ?`, id)
	return err
}

func (s *store) addPlay(id int64) error {
	_, err := s.db.Exec(`UPDATE scores SET plays = plays + 1 WHERE id = ?`, id)
	return err
}
