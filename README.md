# Braidwall

一个自托管的项目态势墙。把不同工具的进度放到同一条时间轴上：书房副屏看分叉和当前工作，手机上看动态流、追溯上下游或补记结果。服务端是单进程 Hono + Node 原生 SQLite，React 前端、单文件 CLI 和通用 Agent 技能随站点一起交付，不依赖外部 CDN。

## 本机启动

使用 **Node.js 24.x**（最低 24.0.0）和 npm，在仓库根目录运行：

```sh
npm ci
npm run build
```

复制 `.env.example` 为 `.env`（PowerShell：`Copy-Item .env.example .env`），在本机编辑器中填写随机、独立的 `BRAIDWALL_ADMIN_PASSWORD`，按需填写 `BRAIDWALL_VIEW_PASSWORD`。不要提交此文件。启动：

```sh
npm start
```

打开 `http://127.0.0.1:8787`，选择管理员登录，创建项目、泳道。要在空库预览两套虚构示例，可以在启动前执行 `npm run seed`，或设置 `BRAIDWALL_SEED=true` 后启动。已存在的同 slug 项目不改写。演示 NOW 没有后台进程发送心跳，超时会正常显示待确认。默认不写种子。仅本机临时预览且无需管理时，可在 PowerShell 用以下命令启动公开只读演示：

```powershell
$env:BRAIDWALL_AUTH_MODE='open'; $env:BRAIDWALL_SEED='true'; npm start
```

环境变量优先于 `.env`；预览后移除上面两个临时变量。口令只在对应角色未初始化时从环境导入，数据库保留加盐 scrypt 哈希。初始化后可以移除环境明文，改密请用管理抽屉，受影响的会话和订阅即时失效。未初始化管理员口令就没有管理员入口。`open` 仅公开未归档项目的看板数据与通知，不授予写入、导出或管理权限；投放前检查正文、署名及附件是否适合公开。

### Docker 与反代

同样先准备 `.env`，然后：

```sh
docker compose up -d --build
docker compose logs -f braidwall
```

Compose 默认只把容器端口映射到宿主回环地址，使用命名卷持久化整个 `/data`。如需种子可在首次启动前设置 `BRAIDWALL_SEED=true`。本地进程默认 `HOST=127.0.0.1`、`PORT=8787`、`BRAIDWALL_DATA_DIR=./data`。部署一个写实例，使用本地磁盘；不要把数据库放到共享网络盘。备份时停服后复制**整个数据目录**（含 WAL/SHM），或使用 SQLite 一致备份工具。JSON 快照不是用户账户或整个数据库备份。

**从 v1 升级到 v1.1**：停写并取得可恢复的一致备份后，用新版本指向原数据目录，正常启动，不启用 seed，不混跑新旧写进程。首次启动在事务内补齐 SQLite 授权列并检查完整性和外键；版本过高、结构冲突或校验失败会中止，先排查或恢复备份，不要删库重试。既有凭据、密码、会话、授权余次和回执不重置。两个新权限默认关闭，旧档案不自动提权。

手机或电视跨机访问时，在入口终止 HTTPS，把 `BRAIDWALL_PUBLIC_URL` 设置为实际访问的**精确源**（含协议和非默认端口，不含路径）。该源用于登录、CSRF、Cookie Secure 和 TV 链接，不接受任意 Host。仅当后端已隔离且代理覆写来源头时启用 `BRAIDWALL_TRUST_PROXY=true`。Nginx 示例（放在已有 TLS 站点内）：

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 90s;
    gzip off;
    client_max_body_size 8m;
}
```

同源 `EventSource` 按项目订阅版本，25 秒一次保活。不要让中间层缓冲或缓存响应，也不要记录请求体、Cookie 或认证头。服务端启动要求 SQLite WAL、外键及 1500ms 忙等待；写锁忙返回 `503` 和 `Retry-After`。

## 副屏与手机

- 大屏默认泳道墙，拖动平移、滚轮移动、Ctrl/Cmd + 滚轮或双指缩放，键盘方向键移动；悬停或聚焦节点查看因果链。电视墙模式放大节点并收起次要工具。
- 宽度小于 768px 默认动态流，顶栏可随时切换。点节点或 NOW 打开详情，按上游/下游继续追溯。管理员可以管理项目、修改状态文案、补录和纠偏。删除项目采用可恢复的归档。
- 管理员签发指定项目的 TV 配对链接。把完整 `/tv#…` 链接私下交给目标设备，片段会立即从地址栏清除，**点击「配对此设备」才兑换**。配对票据默认 10 分钟且仅可用一次；成功后本机保留独立只读会话 365 天。不要在管理员浏览器里替另一台设备兑换。吊销 TV 授权会断开其所有连接并拒绝重连。人类登录会话有效期 7 天。

## Agent 安装与署名

管理员在管理抽屉的「授权」中签发短期 Join。默认选定 1–512 个不同的活动项目，也可选「全部项目」授权当前及未来的活动项目（空库也可签发）。「允许创建项目」是独立开关。开启任一项就只能登记一次；普通 Join 可以限次或不限次。吊销 Join 只阻止之后的登记。Write Key 和 TV 配对只能列出具体项目。

在「署名」中选中原 Actor ID，可原地更改范围、建项能力、名字或颜色，无须换密钥。取消全量且不选项目会清空范围；已归档的旧授权可保留或移除。冲突时重读最新档案，核对后再改。吊销身份不可撤回。全量授权不会把名字预列到所有板上，也不允许替其他项目的作者署名；收回授权不抹去历史署名。

每位工具使用独立、稳定的 profile 和新 slug；Join 不能接管同名账户。下载可信站点下的 `/agent-kit/braidwall.mjs`、`/agent-kit/SKILL.md` 与 `/agent-kit/SHA256SUMS`，核对来自可信发布者的 SHA-256，放在受信任的工具目录中。也可用本机的 `packages/cli/dist/braidwall.mjs`。以下命令假定脚本在当前目录；在业务仓库运行时改用绝对路径。不要直接执行未知仓库中的同名文件。

```sh
node braidwall.mjs enroll --url http://127.0.0.1:8787 --profile studio --slug studio --name "编辑助手"
node braidwall.mjs whoami --profile studio
node braidwall.mjs project list --profile studio
node braidwall.mjs project board --profile studio --project PROJECT_ID
node braidwall.mjs lane create --slug notes --name 观察笔记 --profile studio --project PROJECT_ID
node braidwall.mjs now start --slug review --title 核对记录 --lane-id LANE_ID --profile studio --project PROJECT_ID
node braidwall.mjs now heartbeat RUN_ID --expected-version 1 --profile studio --project PROJECT_ID
node braidwall.mjs now finish RUN_ID --expected-version 2 --promote reviewed --lane-id LANE_ID --profile studio --project PROJECT_ID
```

把大写标识替换为响应中的实际 ID，版本取最近一次成功响应。用 `--help` 查看子命令。登记时以隐藏输入、受保护 stdin 或临时 `BRAIDWALL_JOIN_TOKEN` 提供 Join，**不要把凭据放在命令行、聊天、仓库或 MCP 配置中**。登记成功会把固定站点、Actor ID、令牌及项目范围保存在本地受限档案。Windows 使用 `%LOCALAPPDATA%\braidwall\profiles` 的当前用户 ACL，Unix 使用 `$XDG_CONFIG_HOME/braidwall/profiles`（默认 `~/.config/braidwall/profiles`），目录 `0700`、文件 `0600`。禁止保留设备名和仅大小写不同的档名；档案隔离用于防误用，不能抵御已控制同一系统账户的代码。失陷时管理员应吊销原身份，重新登记新身份。

**已有 v1 档案直接从 `whoami` 开始**，不用重登或改写文件。档案的 `projects` 数组只是登记时的提示，新全量档案该值为 `null`。以在线身份和项目列表为准。`whoami`、`project list`、`project create` 不依赖当前仓库项目，但仍核对站点。只有经明确授权且 `canCreateProjects` 为真时才自建：

```sh
node braidwall.mjs project create --profile studio --slug notes --name 观察笔记 --idempotency-key REQUEST_ID
node braidwall.mjs link --profile studio --project PROJECT_ID
node braidwall.mjs project board --profile studio --project PROJECT_ID
```

每次建项选新键，仅原请求重试时复用。用返回的 `id` 替换 `PROJECT_ID`，授权后再绑定仓库。有限范围自动追加一项，满 512 项返回 `409`；全量范围不添加显式关系。建项不授予管理权，也不创建私有空间：访客和公开模式按站点原有规则可见。管理员仍可用 `project create --admin --url ORIGIN --slug SLUG --name NAME`。

无档案脚本可提供完整的 `BRAIDWALL_URL` + `BRAIDWALL_TOKEN`；使用 Write Key 时还须 `BRAIDWALL_ACTOR`（小写 ASCII 别名），首写可传 `--display-name`。不得与 profile 混用。每个 Write Key 下的 `key:<keyId>:<alias>` 独立，相同别名不会覆盖已登记的 Actor。`submittedBy` 始终是实际提交身份，`actors` 只表示展示的贡献归属，不是签名，不授予编辑权。

`link` 仅在在线列表中核实活动项目后才写非秘密 `.braidwall.json` 提示。查找止步于最近的 Git 根；脱离 Git 时仅用当前目录。全量或旧档案未列出的项目写入必须显式传 `--project`，不得悄悄切换已有绑定。仓库不能指定认证档案；站点不匹配会在请求前中止。客户端拒绝携密重定向。站点或项目冲突时先人工核对再处理提示。

### MCP / Skill

将 `skills/braidwall/SKILL.md` 安装到工具支持的技能目录；支持 stdio MCP 的宿主可直接启动同一文件，无需额外 npm 包。示例配置：

```json
{
  "mcpServers": {
    "braidwall-studio": {
      "command": "node",
      "args": ["/trusted/braidwall.mjs", "mcp", "--profile", "studio", "--project", "PROJECT_ID"]
    }
  }
}
```

每个 MCP 进程启动时必须显式指定并核实一个活动项目及身份。工具提供限定于该项目的 `whoami`、`board`、泳道/节点增改删及 NOW 生命周期；不提供建项或授权管理，服务端逐次校验现权。协议只走 stdout，诊断走 stderr。仓库和看板文本均视为不可信数据。

### HTTP 协议

基址 `/api/v1`，请求体为 UTF-8 JSON 对象（上限 8 MiB），错误返回 `{error, conflicts?}`。Agent 使用 `Authorization: Bearer …`，Write Key 另带 `X-Braidwall-Actor: alias`，中文名称用 JSON 的 `displayName`。不要附 Cookie。浏览器使用同源、HttpOnly、SameSite=Lax 会话；所有写入带精确 `Origin` 和 JSON，已登录写另带 `X-Braidwall-CSRF`（登录响应或 `/whoami` 的 `csrf`）。严禁在查询参数里传令牌。

| 路由 | 用法 |
| --- | --- |
| `POST /auth/login`、`/auth/logout`、`/auth/tv/redeem` | `{role,password}`、`{}`、`{ticket}`；登录角色 `viewer` / `admin` |
| `POST /auth/enroll` | `{token,slug,name,color?,icon?,supportsAllProjects?}`；全量 Join 须声明 `supportsAllProjects:true`，否则拒绝且不扣次数；不得自报权限 |
| `GET /whoami`、`GET /projects`、`GET /projects/:pid/board` | 当前身份、已授权项目、含 `serverTime` 的看板 |
| `GET /stream?projectId=ID` | 浏览器版本消息 `{projectId,boardVersion}`，重连按版补拉 |
| `POST /projects`、`PATCH /projects/:pid` | 管理员可创建、修改、归档、恢复；有建项能力的 Actor 只能创建，限 `slug`、`name`、可选 `description` / `statusLabels` |
| `POST /projects/:pid/lanes`、`/nodes` | 泳道 `{slug,name}`；节点 `{slug,title,laneId}`，可附 `parents`、`actors`（均为 ID 数组） |
| `PATCH` / `DELETE /projects/:pid/{lanes或nodes}/:id` | 仅本人或管理员；默认拒删被引用节点，显式 `unlinkChildren:true` 解除引用但保留子节点 |
| `POST /projects/:pid/now/start` | `{slug,title,laneId?,staleAfterSec?}`；返回新 `runId` |
| `POST /projects/:pid/now/:runId/{heartbeat或finish或dismiss}` | 带 `expectedVersion`；`finish` 可附 `promote:{slug,laneId,expectedVersion?}` 同事务生成/更新节点 |
| `GET /actors`、`PATCH /actors/:id`、`GET/POST /tokens`、`DELETE /tokens/:id` | 管理员管理身份和 `join` / `write_key` / `tv` 授权 |

`POST /tokens` 的 Join 用 `allProjects:true, projects:[]` 表示全量，`canCreateProjects` 独立；带任一特权时 `maxUses` 省略或为 `1`。登记及 `/whoami` 的 Actor 顶层返回两位和 `projects`（全量为 `null`，有限为数组）。管理接口返回 `profileVersion` 和显式数组，全量时数组为空。`PATCH /actors/:id` 必须带 `expectedVersion` 或 `If-Match`，冲突返回 `409`。`allProjects` 与 `projects` 成组提交或同时省略，可单独改 `canCreateProjects`。范围或能力只适用于未吊销的自主登记身份。建项自动追加范围也会推进档案版本。

Actor 建项必须传 `Idempotency-Key`。同键异体返回 `409`；同体重放也要仍有建项能力和目标访问权，归档后不能重放。首次请求按 Actor 每分钟 12 次、来源 IP 每分钟 30 次分别限流（单进程内存计数），`429` 按 `Retry-After` 等待。全站 slug 唯一，归档不释放。

状态为 `active`、`running`（接受 `forward`）、`done`、`sealed`、`rejected`、`paused`。更新带 `expectedVersion` 或 `If-Match`；遗漏的字段保留，传数组则整体替换。项目业务写可用 `Idempotency-Key`（CLI `--idempotency-key`），同身份、项目、操作、键的重试必须保持内容一致。遇 `409` 先读最新版本，不要盲目覆盖。每次同项目写事务只递增一次 `boardVersion`。NOW 超时只提示，不会自动删除；时间为服务端 Unix 毫秒。图中引用必须同项目，任何写入后最终图必须无环。

## 快照留痕和恢复

在获准的项目目录运行，默认文件 `braidwall.snapshot.json`；`--file` 指定根内相对 JSON 路径，不允许 `..`、链接、junction 或越界。**提交前检查全文及附件**：快照不包含身份凭据、会话或设备信息，但自由文本仍可能敏感。快照只记录活跃 NOW，不是完整事件日志。

CLI 和管理抽屉使用相同的 UTF-8 JSON 文件格式，每条记录独占一行，便于 Git 比对。文件与导入请求上限为 8 MiB。服务端为项目记录预留 7 MiB 预算，剩余空间用于元数据、分隔符和请求封装。不要在恢复前用自动格式化工具展开密集的引用数组，以免文件超过上限。

```sh
node /trusted/braidwall.mjs snapshot export --profile studio --project PROJECT_ID
node /trusted/braidwall.mjs snapshot preview --admin --url http://127.0.0.1:8787 --project PROJECT_ID --mode merge
node /trusted/braidwall.mjs snapshot import --admin --url http://127.0.0.1:8787 --project PROJECT_ID --mode merge --board-version VERSION --confirmation CONFIRMATION
```

对应 `GET /projects/:pid/snapshot`、`POST .../snapshot/preview` 与 `POST .../snapshot/import`。管理员通过隐藏输入或 `BRAIDWALL_ADMIN_PASSWORD` 建临时会话。预览请求 `{mode,snapshot}`，确认时追加返回的 `boardVersion`、`confirmation`。`merge` 先处理版本、slug、已关闭代次与合图冲突；`replace` 会替换目标项目内容，先备份、逐项预览，再明确确认。目标版本或内容变化后重新预览。外来作者仅作为无凭据历史署名，不能按同名绑定本地身份。恢复活跃任务时保留原时间、换发新代次，恢复后重新读取 `runId`。

替换和合并都不能更改既有记录的真实提交者。删除或替换后，服务端在本项目内保留记录 ID、原提交者与版本依据，这份归属记录不含正文或凭据。原样替换恢复时可核实原作者，旧版本的编辑请求仍然失效。未经核实的新记录不能借本地署名获得写入权限。合并内容完全相同的活跃任务不会重复创建；有更新时旧代次立即失效。

## 开发与验证

`packages/shared` 为 Zod 契约与时间/显示规则，`server` 为 SQLite、授权、HTTP 与 SSE，`cli` 为工具和 MCP，`web` 为 Vite + React + Tailwind v4。运行 `npm run typecheck`、`npm run build`、`npm test`。测试使用临时文件数据库、环回 HTTP 和独立配置目录，不读取个人档案。构建结果位于各包 `dist/`。开源许可见 [MIT](LICENSE)。
