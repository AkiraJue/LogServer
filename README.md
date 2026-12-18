# LogServer

轻量级 HTTP 日志采集与查看工具，面向 Unity 编辑器、局域网设备与游戏服务器，统一查看日志。

![LogServer 页面截图](screenshot.png)

## 特性

- **ASP.NET Core Minimal API**（.NET 8）+ **SQLite**（WAL 模式）
- **异步写入队列**：`POST /log` 立即返回，批量落库，不阻塞 HTTP
- **批量写入**：JSON 数组或 `POST /log/batch`
- **历史查询**：按级别、来源、关键词、时间范围筛选
- **自动清理**：按 `RetentionDays` 删除过期日志
- **Web UI 虚拟列表**：仅渲染可视区域 DOM 节点，支持百万级数据浏览
- **SSE 实时推送**：日志落库后通过 `GET /api/logs/stream` 推送到浏览器（历史搜索模式仍用 HTTP 分页）

## 快速开始

```bash
cd src/LogServer.Api
dotnet run
```

浏览器打开：<http://127.0.0.1:5199>

默认监听 `0.0.0.0:5199`，局域网设备可通过 `http://<本机IP>:5199/log` 写入。

## 配置（appsettings.json）

| 项 | 说明 | 默认 |
|---|---|---|
| `LogServer:DatabasePath` | SQLite 文件路径 | `data/logs.db` |
| `LogServer:RetentionDays` | 保留天数，`0` 禁用清理 | `7` |
| `LogServer:QueueCapacity` | 内存队列容量 | `100000` |
| `LogServer:BatchSize` | 每批写入条数 | `500` |
| `LogServer:BatchFlushMs` | 批刷新间隔(ms) | `100` |

## HTTP API

### `POST /log`

单条或 JSON 数组批量写入（`Content-Type: application/json`）。

单条示例：

```json
{
  "timestampMs": 1716800000123,
  "level": "Info",
  "source": "Unity-Editor",
  "message": "Player spawned",
  "stackTrace": null,
  "tags": "gameplay"
}
```

批量（请求体为数组）：

```json
[
  { "level": "Warning", "source": "Server", "message": "High latency" },
  { "level": "Error", "source": "Server", "message": "Connection lost" }
]
```

### `POST /log/batch`

```json
{
  "entries": [
    { "level": "Info", "source": "Device-A", "message": "hello" }
  ]
}
```

### `GET /api/logs`

| 参数 | 说明 |
|---|---|
| `limit` | 条数，默认 200，最大 3000 |
| `afterId` | 仅返回 id 大于该值的更新日志（升序，用于增量刷新） |

### `GET /api/logs/stream`（SSE）

`Content-Type: text/event-stream`。每条新写入并落库的日志以 `data: {json}\` 事件推送。页面默认连接此端点实现实时 tail；**历史搜索**模式不连接 SSE，改用 `beforeId` 分页。
| `beforeId` | 游标分页（加载更早日志） |
| `level` | Verbose / Debug / Info / Warning / Error |
| `source` | 来源过滤 |
| `search` | 消息/堆栈/标签模糊搜索 |
| `from` / `to` | 时间戳(ms) 范围 |
| `includeTotal` | 是否返回匹配总数（默认 `false`，大数据量时较慢） |
| `includeStack` | 是否返回堆栈字段（默认 `false`，列表查询更轻） |

文本搜索 ≥2 字符时使用 **FTS5** 全文索引；单字符退化为 `message LIKE`。

### 其它

- `GET /api/sources` — 来源列表
- `GET /api/stats` — 统计与队列丢弃数
- `POST /api/cleanup` — 手动触发过期清理
- `GET /health` — 健康检查

## curl 示例

```bash
curl -X POST http://127.0.0.1:5199/log -H "Content-Type: application/json" -d "{\"level\":\"Info\",\"source\":\"curl\",\"message\":\"test line\"}"
```

## Unity 集成

参见 [examples/UnityLogClient.cs](examples/UnityLogClient.cs)。将脚本挂到场景对象，设置 `serverUrl` 为 LogServer 地址即可转发 `Debug.Log`。

生产环境建议在 Unity 侧使用 `System.Text.Json` 或 Newtonsoft 发送 JSON 数组批量，减少 HTTP 次数。

## 架构说明

```
客户端 (Unity / 设备 / 服务)
        │ POST /log
        ▼
   HTTP 立即 202 Accepted
        │
        ▼
  Channel 内存队列 ──► 批量 INSERT (SQLite WAL)
        │
        ▼
   Web UI 虚拟滚动 ◄── GET /api/logs（按日期查历史）/ SSE（实时）

### Web UI 默认行为

- **未选开始/结束日期**：不拉历史，仅通过 SSE 显示**打开页面之后**写入的日志（最多保留 3000 条）；级别/来源/搜索只作用于当前实时缓冲。
- **选择了开始或结束日期**：按日期（及级别/来源/搜索）从数据库加载；可配合「历史搜索」向上翻页。

## 许可证

MIT
