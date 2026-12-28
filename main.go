package main

import (
	"context"
	"embed"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

//go:embed web
var webFS embed.FS

func main() {
	port := flag.Int("port", 10030, "HTTP 监听端口")
	openPage := flag.Bool("open", true, "启动后自动在浏览器打开页面（-open=false 关闭）")
	flag.Parse()

	addr := fmt.Sprintf("0.0.0.0:%d", *port)

	dbPath := filepath.Join(exeDir(), "scoremotion.db")

	st, err := openStore(dbPath)
	if err != nil {
		log.Fatalf("打开数据库失败: %v", err)
	}
	defer st.Close()

	mux := http.NewServeMux()
	h := &Handlers{Store: st}

	root, _ := fs.Sub(webFS, "web")
	fileServer := http.FileServer(http.FS(root))

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			// 静态资源
			fileServer.ServeHTTP(w, r)
			return
		}
		serveIndex(w, root)
	})
	mux.HandleFunc("GET /assets/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".svg") {
			// 扁平化图标：长期缓存到浏览器本地
			w.Header().Set("Cache-Control", "public, max-age=604800")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fileServer.ServeHTTP(w, r)
	})
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		data, err := fs.ReadFile(root, "assets/icon.svg")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=604800")
		_, _ = w.Write(data)
	})

	mux.HandleFunc("GET /api/scores", h.listScores)
	mux.HandleFunc("POST /api/scores/midi", h.uploadMIDI)
	mux.HandleFunc("POST /api/scores/text", h.importText)
	mux.HandleFunc("POST /api/scores/generate", h.generate)
	mux.HandleFunc("POST /api/scores/demo", h.importDemo)
	mux.HandleFunc("GET /api/scores/{id}", h.getScore)
	mux.HandleFunc("DELETE /api/scores/{id}", h.deleteScore)
	mux.HandleFunc("POST /api/scores/{id}/plays", h.addPlay)

	// MCP 服务：POST /mcp = JSON-RPC 2.0 端点，GET /mcp = 文档 UI
	mcp := &mcpServer{store: st}
	portStr = strconv.Itoa(*port)
	mux.HandleFunc("POST /mcp", mcp.handleRPC)
	mux.HandleFunc("OPTIONS /mcp", mcp.handleOptions)
	mux.HandleFunc("GET /mcp", mcp.handleDocs)

	srv := &http.Server{
		Addr:              addr,
		Handler:           logRequest(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("监听失败: %v", err)
	}

	lanIP := detectLANIP()
	log.Printf("========================================")
	log.Printf("  可视化音符跳动系统 ScoreMotion")
	log.Printf("  本机访问:   http://localhost:%d", *port)
	log.Printf("  局域网访问: http://%s:%d", lanIP, *port)
	log.Printf("========================================")

	// 启动成功后自动在默认浏览器打开首页
	if *openPage {
		pageURL := fmt.Sprintf("http://localhost:%d/", *port)
		go func() {
			time.Sleep(200 * time.Millisecond)
			if err := openBrowser(pageURL); err != nil {
				log.Printf("自动打开浏览器失败: %v（请手动访问 %s）", err, pageURL)
			}
		}()
	}

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("HTTP 服务异常: %v", err)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)
	<-quit
	log.Println("正在退出...")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}

func serveIndex(w http.ResponseWriter, root fs.FS) {
	data, err := fs.ReadFile(root, "index.html")
	if err != nil {
		http.Error(w, "index.html missing", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

// openBrowser 用系统默认浏览器打开指定 URL（不阻塞主进程）。
func openBrowser(url string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	case "darwin":
		return exec.Command("open", url).Start()
	default:
		return exec.Command("xdg-open", url).Start()
	}
}

func detectLANIP() string {
	conn, err := net.Dial("udp", "223.5.5.5:53")
	if err != nil {
		return "127.0.0.1"
	}
	defer conn.Close()
	ip, _, err := net.SplitHostPort(conn.LocalAddr().String())
	if err != nil {
		return "127.0.0.1"
	}
	return ip
}

func logRequest(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		next.ServeHTTP(w, r)
		log.Printf("%s %s %s", r.Method, r.URL.Path, time.Since(start).Round(time.Millisecond))
	})
}

func exeDir() string {
	if exe, err := os.Executable(); err == nil {
		return filepath.Dir(exe)
	}
	return "."
}
