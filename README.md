# 无限乐章（ScoreMotion）

> 郑同学-无限乐章

基于 Go 单二进制（另提供 Node.js 版本）+ Three.js 的 3D 空间乐谱可视化与算法作曲系统。把 MIDI、文本记谱或实时生成的乐谱铺展成双轨大谱表，彩色音符小球沿旋律跳跃、拖尾、激起涟漪，并同步用 Web Audio 合成器演奏；同时内置 Streamable HTTP MCP 服务，可供 AI 助手直接调用作曲与乐谱库能力。

## 功能特性

- **3D 大谱表可视化**：高音/低音双谱表五线谱，音符时值符号（全/二分/四分/八分/十六分）、斜向符杠、彩色弹跳小球、点阵拖尾、同色光带、落地涟漪与重力粒子；支持鼠标拖拽旋转、滚轮缩放和镜头跟随。
- **两种视觉主题**：白昼（浅色谱面）/ 霓虹（暗色发光），以及小球配色、大小、拖尾长度、粒子开关、和弦「分身聚合 / 经典多音」效果，设置自动保存到浏览器本地。
- **8 种钢琴音色**：三角钢琴、明亮钢琴、电钢琴、叮当钢琴、Rhodes、Wurlitzer、羽管键琴、Clavinet，由 Web Audio 多泛音合成 + lookahead 精确调度，无需外部音频文件。
- **算法作曲**：可调调性（C~B，支持升降号）、音阶（自然大调 / 自然小调 / 五声音阶）、风格（随机漫步 / 音阶跑动 / 和弦琶音 / 流行旋律 / 柱式和弦）、BPM、小节数、音符密度、随机种子、低音声部；支持 I-V-vi-IV 等和声进行，结果存入乐谱库。
- **乐谱导入**：纯 Go 解析标准 MIDI（Format 0/1，含变速）；文本记谱（如 `C4 D#4 E4:2 R [C4 E4 G4]:2`）；和弦进行记谱（如 `[C]、[G7]:1`）。
- **乐谱库**：SQLite（纯 Go 驱动 `modernc.org/sqlite`）持久化，记录 BPM、时长、音符数、播放次数，支持列表、读取、播放计数、删除。
- **播放控制**：播放/暂停/停止、0.5x~1.5x 速度、音量、进度条拖动跳转、时间轴缩放、空格快捷键。
- **内置 MCP 服务**：Streamable HTTP（JSON-RPC 2.0），访问 `GET /mcp` 查看在线文档与接入示例，`POST /mcp` 为协议端点。

## 技术栈

| 层次 | 技术 |
| --- | --- |
| 后端（Go 版） | Go 1.26，标准库 `net/http`、`embed`，纯 Go SQLite `modernc.org/sqlite` |
| 后端（Node.js 版） | Node.js 20+，仅内置模块（`http`/`fs`/`os`/`path`），零第三方依赖；JSON 文件持久化或内存模式 |
| 前端 | 原生 HTML/CSS/JS，Three.js r128 + OrbitControls（已内嵌，无 CDN 依赖），Web Audio API |
| 部署 | Go 版前后端资源编入单个可执行文件；Node.js 版单进程服务，支持函数计算/容器等 Node 20 托管环境 |

## 快速开始

需要 Go 1.26+（或直接使用已编译的可执行文件）。

```bash
# 克隆后在项目根目录运行
go run . -port 10030
```

编译单文件版本：

```bash
go build -trimpath -ldflags "-s -w" -o scoremotion.exe .
./scoremotion.exe -port 10030
```

启动后访问：

- 本机：<http://localhost:10030>
- 局域网：<http://<本机IP>:10030>（启动日志会自动打印）

`-port` 可自定义监听端口，数据库自动创建在可执行文件同目录的 `scoremotion.db`。

### Node.js 版本

需要 Node.js 20+，无需 `npm install`（零第三方依赖），与 Go 版共用同一套前端与 HTTP/MCP 接口。

```bash
cd nodejs
node server.js -port 10030      # 或 npm start
```

- 本机访问 <http://localhost:10030>；`-port` / `PORT` 环境变量可指定端口（默认 10030）。
- 乐谱库默认持久化到 `nodejs/scoremotion.node.json`；设置 `SCOREMOTION_DATA_FILE` 可改路径，设置 `SCOREMOTION_STORE=memory` 则不落盘仅驻留内存（适用于无持久磁盘的云端部署）。
- 运行单元测试：`cd nodejs && npm test`。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/scores` | 列出全部乐谱 |
| `GET` | `/api/scores/{id}` | 获取乐谱及完整音符事件 |
| `DELETE` | `/api/scores/{id}` | 删除乐谱 |
| `POST` | `/api/scores/{id}/plays` | 播放次数 +1 |
| `POST` | `/api/scores/midi` | 上传 `.mid` 文件（表单字段 `file`，最大 20MB） |
| `POST` | `/api/scores/text` | 导入文本记谱 `{name, text, bpm}` |
| `POST` | `/api/scores/generate` | 算法生成乐谱，参数见 `genParams` |
| `POST` | `/api/scores/demo` | 导入内置示例乐谱 |
| `GET` / `POST` / `OPTIONS` | `/mcp` | MCP 文档 UI / JSON-RPC 2.0 端点 / CORS 预检 |

音符事件结构：`{start, duration, pitch, velocity}`，其中 `start`/`duration` 单位为秒，`pitch` 为 MIDI 音高，`velocity` 为 0~127 力度。

## MCP 工具

| 工具 | 说明 |
| --- | --- |
| `list_scores` | 列出乐谱库中的全部乐谱 |
| `get_score` | 按 ID 读取乐谱及全部音符事件 |
| `generate_score` | 算法作曲并存入乐谱库 |
| `import_text_score` | 用文本记谱导入乐谱 |
| `write_chords` | 按和弦进行生成并导入乐谱 |
| `delete_score` | 按 ID 删除乐谱 |

客户端接入示例（Streamable HTTP）：

```json
{
  "mcpServers": {
    "scoremotion": { "url": "http://localhost:10030/mcp" }
  }
}
```

## 项目结构

```text
.
├── main.go                     # 入口、路由、内嵌静态资源、优雅退出
├── handlers.go                 # HTTP API 处理器
├── store.go                    # SQLite 建表与 CRUD、Note/Score 数据结构
├── score.go                    # MIDI 解析、文本记谱解析、示例乐谱
├── generate.go                 # 算法作曲（音阶、和声进行、风格、低音声部）
├── mcp.go                      # Streamable HTTP MCP 服务与文档 UI
├── go.mod / go.sum             # Go 模块依赖
├── nodejs/                     # Node.js 版本（与 Go 版功能对等，零第三方依赖）
│   ├── server.js               # 入口、路由、静态资源服务、优雅退出
│   ├── package.json            # 包元数据与脚本（npm start / npm test）
│   ├── lib/
│   │   ├── handlers.js         # HTTP API 处理器（含零依赖 multipart 解析）
│   │   ├── store.js            # 乐谱库（JSON 文件持久化 / 内存模式）
│   │   ├── midi.js             # 标准 MIDI 文件解析
│   │   ├── notation.js         # 文本记谱、和弦名解析、内置示例
│   │   ├── generate.js         # 算法作曲（音阶、和声进行、风格、低音声部）
│   │   └── mcp.js              # Streamable HTTP MCP 服务与文档 UI
│   └── test/smoke.test.js      # node:test 单元测试
└── web/
    ├── index.html              # 页面结构
    └── assets/
        ├── app.js              # Three.js 场景、动画、Web Audio 合成器、交互
        ├── style.css           # 界面与双主题样式
        └── lib/                # 内嵌 Three.js r128 与 OrbitControls
```

## 开源协议

本项目采用 [MIT License](LICENSE) 开源。

内嵌的 Three.js（r128）与 OrbitControls 亦遵循 MIT License，版权归其原作者所有。
