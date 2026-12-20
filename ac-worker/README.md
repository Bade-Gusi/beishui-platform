# 背水反作弊 · 心跳接收端（Cloudflare Worker）

进服大厅是 GitHub Pages 静态站，不能直接收 POST，所以心跳由这个 Worker 接收并统计，大厅再读取 `/ac/status` 显示在线守护人数。

## 部署步骤

```bash
cd ac-worker
npm install -g wrangler          # 已装可跳过
wrangler login                   # 或 set CLOUDFLARE_API_TOKEN
wrangler kv namespace create AC_KV
# 把输出的 id 填进 wrangler.toml 的 [[kv_namespaces]] id
wrangler secret put AC_SHARED_KEY   # 输入与客户端 config.json 相同的 SharedKey
wrangler deploy
```

部署后得到形如 `https://bsp-ac.<子域>.workers.dev` 的地址，然后：

1. 改 `room/data/anticheat.json`：
   - `heartbeatUrl`: `https://bsp-ac.<子域>.workers.dev/ac/heartbeat`
   - `statusUrl`: `https://bsp-ac.<子域>.workers.dev/ac/status`
2. 确认客户端 `config.json` 的 `SharedKey` 与 Worker 密钥一致（正式分发前换成强随机串）。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/ac/heartbeat` | 客户端心跳（含 SteamID、目标服务器 ID/地址、检测结果），HMAC-SHA256 验签，KV 存 90 秒 |
| GET | `/ac/status` | `{ ok, online, healthy, running, servers: { "bsp-main": { online, healthy } }, updatedAt }`，供大厅显示 |
| GET | `/ac/player?steamId=7656...` | 查询某个玩家的最近心跳（游戏服插件/管理端核对用） |
| GET | `/ac/bans` | 查看封禁列表（调试/管理用，正式环境建议加保护） |
| OPTIONS | * | CORS 预检，允许 `https://bade-gusi.github.io` |

## 封禁（红色「已被封禁」状态）

在 KV 写入 `ban:<steamId>` 或 `ban:<clientId>`，值为 JSON：

```bash
wrangler kv key put --binding AC_KV --remote "ban:76561199047235579" '{"reason":"使用第三方作弊软件","until":"2027-01-01"}'
```

命中封禁的心跳会返回 `403 {"ok":false,"banned":true,"reason":"...","until":"..."}`，客户端立即进入红色「已被封禁」状态并停止上报。

## 网站点击进服 → 拉起本地反作弊

客户端启动时会在 `HKCU\Software\Classes\bspac` 注册自定义协议（无需管理员）。
大厅在反作弊开启时，玩家点击任意「进服 / 快速进入」会先打开 `bspac://join?server=bsp-main&address=frp-hip.com:30355&name=...`：

1. 浏览器询问时点「打开」→ 拉起 `BSPAntiCheat.exe`（已运行则通过命名管道把参数转给已有窗口）。
2. 客户端自动进入「已开启」，立即扫描并发送一次心跳，之后每 15 秒一次。
3. 心跳携带当前登录的 SteamID64 与目标服务器 ID，Worker `/ac/status` 可按服务器统计人数，`/ac/player` 可按 SteamID 核对。

## 本地联调（不部署也能演示）

```bash
node ac-worker/mock-server.mjs 8765
```

它同时托管 `room/` 静态页和 `/ac/heartbeat`、`/ac/status`、`/ac/player`，并自动把空的 `heartbeatUrl/statusUrl` 指向本机。
把客户端 `config.json` 的 `SiteConfigUrl` 临时改成 `http://127.0.0.1:8765/data/anticheat.json` 即可全链路演示。
开发用封禁接口：`POST /ac/dev/ban`、`POST /ac/dev/unban`（`{"clientId":"..."}` 或 `{"steamId":"..."}`，本脚本独有）。

## 防重放与客户端标识（v0.4.0 起）

- 心跳响应带一次性 `challenge`（KV 存 `chl:<clientId>`，180 秒过期）；客户端下一跳必须原样带回 `challenge`，成功后服务端立刻轮换；不同步返回 409 并附带新挑战，客户端自动重试一次。
- 心跳携带 `clientHash`（客户端 exe 的 SHA-256），可用于识别被改包/伪造的客户端。
- 客户端检测能力：模块关键字（作弊/注入/调试器）、**幽灵模块**（进程里还挂着但磁盘文件已删除的模块）、第三方覆盖层待复核、核心文件 SHA-256（首次/切换进程/约每 60 秒复检）。
