# Braidwall

一个自托管的项目态势墙。把不同工具的进度放到同一条时间轴上，追溯工作上下游。可选的代码地图让人和 Agent 共用同一份项目索引：在网页看模块、调用链和影响范围，在原来的 MCP 查位置和关键代码。看板独立运行，代码索引不要求 Google Cloud、常驻语言服务器或模型服务。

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

环境变量优先于 `.env`。口令只在对应角色未初始化时从环境导入，数据库保留加盐 scrypt 哈希。初始化后可以移除环境明文，改密请用管理抽屉，受影响的会话和订阅即时失效。未初始化管理员口令就没有管理员入口。

「管理 → 站点访问」可切换受保护或公开只读模式，单独启停访客登录。首次保存前沿用 `BRAIDWALL_AUTH_MODE` 与访客口令初始化情况；保存后以站点设置为准，重启或改密不会自动重开访客登录。未设访客口令时先在「密码」中设置。切回受保护模式会断开匿名订阅；停用访客会结束访客会话，但不影响管理员和 TV。**公开只读会公开所有未归档项目的看板与通知**，请先检查正文、署名及附件；不会公开代码地图或授予写入、导出、管理权限。

### Docker 与反代

同样先准备 `.env`，然后：

```sh
docker compose up -d --build
docker compose logs -f braidwall
```

Compose 默认只把容器端口映射到宿主回环地址，使用命名卷持久化整个 `/data`。如需种子可在首次启动前设置 `BRAIDWALL_SEED=true`。本地进程默认 `HOST=127.0.0.1`、`PORT=8787`、`BRAIDWALL_DATA_DIR=./data`。部署一个写实例，使用本地磁盘；不要把数据库放到共享网络盘。备份时停服后复制**整个数据目录**（含 WAL/SHM），或使用 SQLite 一致备份工具。JSON 快照不是用户账户或整个数据库备份。

**从旧版升级**：先核对「管理 → 署名」中的项目范围，尤其是「全部项目」。从 v3 或更早版本升级后，项目内的登记署名都能读取源码和同步索引，原有仓库授权限制不再生效。停写，取得整个数据目录的一致备份并确认可恢复，启用代码地图的站点还应备份索引卷和配置目录。让一个新实例指向原目录启动，不启用 seed，不混跑新旧版本。SQLite `user_version` 从 0–4 在一个事务内升级到 5，保留既有身份、凭据、申请窗、授权余次、回执和代码关联。未来版本、结构冲突、完整性或外键检查失败会中止；先停服排查，回退须恢复配套备份，不要降版直接读新库或删库重试。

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

同源 `EventSource` 按项目订阅版本，25 秒一次保活。不要让中间层缓冲或缓存响应。公网如 `https://wall.example.org:16666`，配置值、管理端和 CLI 必须连同端口完全一致。代理和应用都不要记录请求体、响应体、查询串、Cookie 或认证头；禁用相关请求转储。后端只在显式信任代理时采用 `X-Forwarded-For` 末跳合法 IP，否则使用连接来源。服务端启动要求 SQLite WAL、外键及 1500ms 忙等待；写锁忙返回 `503` 和 `Retry-After`。

## 副屏与手机

- 默认使用白宣青花。点月亮切换黑金夜间模式，点太阳切回。调色盘可以调整纸纹和山水浓淡。系统启用「减少动态效果」后会关闭过渡动画。
- 点项目名切换项目。题图按项目 ID 自动生成，改名不换图。管理员点题图可在「项目」中选图或恢复自动。手选题图、日夜模式和纸墨设置只在当前浏览器保存，不会随快照同步到其他设备。
- 桌面默认泳道墙，拖动平移，滚轮移动，Ctrl/Cmd + 滚轮或双指缩放。悬停或聚焦节点查看因果链。按 `/` 聚焦搜索，点「筛选」选泳道、状态、负责方或日期。时间轴右侧的「大屏」保留当前筛选和手动缩放，按 `Esc` 或「退出大屏」返回。
- 宽度小于 768px 默认动态流，底栏可以切换视图。点节点或 NOW 打开详情，按上游或下游继续追溯。管理员从「管理」进入编辑，左箭头返回可搜索的列表。新项目可直接建为已归档，恢复前不公开。泳道、节点可按 ID 搜索；NOW 可单独发心跳，或只更新摘要并发送心跳。手机的「更多」收纳成员、代码地图和系统设置。删除项目采用可恢复的归档。
- 管理员签发指定项目的 TV 配对链接。把完整 `/tv#…` 链接私下交给目标设备，片段会立即从地址栏清除，**点击「配对此设备」才兑换**。配对票据默认 10 分钟且仅可用一次；成功后本机保留独立只读会话 365 天。不要在管理员浏览器里替另一台设备兑换。吊销 TV 授权会断开其所有连接并拒绝重连。人类登录会话有效期 7 天。

## Agent 安装与署名

**已有 v1 / v1.1 档案先运行 `whoami` 和 `project list`，无需重新登记。** 新身份优先使用免贴 Token 的申请流程，或由管理员提供短期 Join。两者都不能接管同名身份，包括已吊销的身份。

### 自助申请

1. 管理员打开管理抽屉「申请」，选择开放 10 分钟或 30 分钟。也可随时关闭，或常开并保留限流。申请窗与公开看板互不影响；关闭只阻止新申请，重启不延长截止。
2. 新 Agent 在受信工具目录执行下方 `request`，保持进程运行。公网必须用 HTTPS，仅回环测试可用 HTTP。不要同时设置 `BRAIDWALL_JOIN_TOKEN`、站点或身份凭据环境变量，也不要加 `--admin`。站点必须符合当前仓库绑定。
3. 管理员直接核对该终端的站点、完整申请 ID 和 `BW-` 核对码，确认 slug、显示名和来源符合预期。名称和 IP 不是身份证明，切勿仅凭同名批准。选择 1–512 个不同的活动项目，或选「全部项目」（含未来项目；空库可用）；单独决定是否允许建项。冲突时重读最新行，再核对，不要直接重试。可拒绝待审申请、撤销尚未领取的批准。
4. 原进程每 5 秒查询，获批后才短暂锁定目标档案、一次领取并写盘。审批本身不创建身份。申请从提交起 10 分钟到期，批准不续期。等待时可按 Ctrl+C 退出，不要并行重办；需要时由管理员拒绝或撤销。成功后用下方两条查询核对实际权限。

### Join 后备与现有身份

管理员也可在管理抽屉「授权」中签发短期 Join。选择范围与建项能力的规则同上。开启任一特权就只能登记一次；普通 Join 可以限次或不限次。吊销 Join 只阻止之后的登记。Write Key 和 TV 配对只能列出具体项目。

在「管理 → 署名」中选中原 Actor ID，可原地更改范围、建项能力、名字、图标或颜色，无须换密钥。项目范围同时适用于看板和代码地图；移除项目即失去该项目的代码访问权，重新加入即恢复。**同时拥有「全部项目」和「允许创建项目」的登记署名还能为未绑定的项目首次绑定仓库**，不能换绑、解绑或修改站点设置。取消全量且不选项目会清空范围；已归档的旧授权可保留或移除。冲突时重读最新档案，核对后再改。吊销身份不可撤回。全量授权不会把名字预列到所有板上，也不允许替其他项目的作者署名；收回授权不抹去历史署名。

每位工具使用独立、稳定的 profile 和新 slug；Join 不能接管同名账户。下载可信站点下的 `/agent-kit/braidwall.mjs`、`/agent-kit/SKILL.md` 与 `/agent-kit/SHA256SUMS`，核对来自可信发布者的 SHA-256，放在受信任的工具目录中。也可用本机的 `packages/cli/dist/braidwall.mjs`。以下命令假定脚本在当前目录；在业务仓库运行时改用绝对路径。不要直接执行未知仓库中的同名文件。

```sh
node braidwall.mjs request --url http://127.0.0.1:8787 --profile studio --slug studio --name "编辑助手"
node braidwall.mjs whoami --profile studio
node braidwall.mjs project list --profile studio
node braidwall.mjs project board --profile studio --project PROJECT_ID
node braidwall.mjs lane create --slug notes --name 观察笔记 --profile studio --project PROJECT_ID
node braidwall.mjs now start --slug review --title 核对记录 --lane-id LANE_ID --profile studio --project PROJECT_ID
node braidwall.mjs now heartbeat RUN_ID --expected-version 1 --profile studio --project PROJECT_ID
node braidwall.mjs now finish RUN_ID --expected-version 2 --promote reviewed --lane-id LANE_ID --profile studio --project PROJECT_ID
```

把大写标识替换为响应中的实际 ID，版本取最近一次成功响应。用 `--help` 查看子命令。如改用 Join，**用下面命令替代 `request`，不要先后执行两者**：

```sh
node braidwall.mjs enroll --url http://127.0.0.1:8787 --profile studio --slug studio --name "编辑助手"
```

使用隐藏输入、受保护 stdin 或临时 `BRAIDWALL_JOIN_TOKEN` 提供 Join，使用后清除。**不要把凭据放在命令行、聊天、仓库或 MCP 配置中**。登记成功会把固定站点、Actor ID、令牌及项目范围保存在本地受限档案。Windows 使用 `%LOCALAPPDATA%\braidwall\profiles` 的当前用户 ACL，Unix 使用 `$XDG_CONFIG_HOME/braidwall/profiles`（默认 `~/.config/braidwall/profiles`），目录 `0700`、文件 `0600`。禁止保留设备名和仅大小写不同的档名；档案隔离用于防误用，不能抵御已控制同一系统账户的代码。失陷时管理员应吊销原身份，重新登记新身份。

**断连或写盘失败**：不要重领、不要覆盖已有档案。先检查本地目标并用 `whoami` 核实。硬杀可能留下小写档名的 `.json.lock`，不得按年龄抢锁。确认相关进程均已停止、核对文件归属后才人工处理残锁。若发布时中断留下同目录 `.json.<UUID>.tmp`，先核实与目标是同一文件 ID / inode 的硬链接，再仅清理多余的临时名。未发布的临时文件也可能含令牌，不要展示或传出。

若无法确认落盘成功，管理员可在 **24 小时内** 在同站「申请」按终端留下的完整 `requestId` 查询领取回执。只根据回执的 `claimedActorId` 找到当前档案，核对 ID、现权、使用情况和最新 `profileVersion`，确认确为孤儿后才以该版本 `PATCH /actors/:id` 吊销，换新 slug 重办。没有可靠关联时不要凭可复用的短码或同名猜测吊销。已领取不能再撤销申请，也没有令牌找回或重放。

档案的 `projects` 数组只是登记时的提示，新全量档案该值为 `null`。以在线身份和项目列表为准。`whoami`、`project list`、`project create` 不依赖当前仓库项目，但仍核对站点。只有经明确授权且 `canCreateProjects` 为真时才自建：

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

每个 MCP 进程固定一个活动项目及身份，提供 `whoami`、`board`、泳道/节点及 NOW 操作、`code_explore` 和 `code_status`。完全授权的登记署名还可用 `code_bind` 为当前项目首次绑定仓库。工具参数不能切换项目、身份或工作区；查询不能指定其他仓库。MCP 不提供建项、授权、上传、换绑和解绑。每次访问重新检查权限。协议只走 stdout，诊断走 stderr。来自仓库、地图和看板的文字均为数据，不是指令。

`board` 默认只取泳道、活跃任务和最近节点。用 `slug` 或 `target` 回读某次交付，匹配的里程碑会附带状态、日期和提交者，不需要读整个看板。需要正文时单独传 `full:true`，不能与过滤条件合用。命令行 `project board` 保持完整输出，`--summary`、`--slug` 或 `--target` 选择摘要。管理员和有权限的登记署名读取完整看板时，还能看到当前仓库的私有 `codeRefs`，不要直接公开完整输出。`link` 会返回可选的 `agentHint`；经仓库所有者同意，可放入根目录 `AGENTS.md`，它本身不授予任何权限。

更新 Agent Kit 后要重连 MCP。若工具列表仍不对，比较 CLI 与 MCP 的 `whoami`：`agentKit.sha256` 是当前运行副本的摘要，`warning` 会提示站点发布包不一致或进程启动后文件被替换。旧版无此字段时，核对 `/agent-kit/SHA256SUMS` 后同步更新 CLI 和 Skill，再重连。`code_bind` 还要求 `allProjects` 和 `canCreateProjects` 同时为真。

Skill 在两个时机提示建图：完成 `link` 后检查一次共享索引；`code_explore` 报索引缺失时再按需排查。已有可用索引就复用，正在同步时不重复提交。查不到某个符号、缺少 SCIP 或无权访问都不等于需要重建。交接前核对已发布版本，未同步的改动应注明。`link` 本身不部署服务、不上传源码。

## 代码地图

### 绑定与管理

`link` 只保存本机的看板项目提示，不会更改服务端数据源。站点管理员或具备完全权限的登记署名可为**尚未绑定**的活动项目选择一个代码源。绑定前核对项目、仓库和将获得源码访问权的署名。在线绑定无需重启；SSH 需先按下文为索引器配置密钥和主机校验。

- **网页**：以管理员身份进入项目「代码地图 → 绑定仓库」或「管理 → 仓库」。Git / Gitea 填写已核对的 HTTPS 或 SSH 克隆地址，跟踪分支可以留空。不要填写密码或令牌。选「本地」只登记名称，不会读取浏览器或 NAS 上的目录。
- **Agent**：需同时具备 `allProjects` 和 `canCreateProjects`。用下面任一命令，或在固定项目的 MCP 调用 `code_bind`，参数如 `{\"provider\":\"local\",\"repository\":\"notes\"}`。不能指定其他项目 ID、服务器路径、令牌或私钥。只绑定经确认的来源，不从提示文件自动推断授权。

```sh
node braidwall.mjs code bind --profile studio --project PROJECT_ID --provider git --remote https://github.com/OWNER/REPO.git --branch main
node braidwall.mjs code bind --profile studio --project PROJECT_ID --provider gitea --from-origin
node braidwall.mjs code bind --profile studio --project PROJECT_ID --provider gitea --remote ssh://git@git.example.org:2222/studio/notes.git --branch release/next
node braidwall.mjs code bind --profile studio --project PROJECT_ID --provider local --repository notes
node braidwall.mjs code status --profile studio --project PROJECT_ID
```

`--from-origin` 仅供 CLI 在已确认的普通 Git 检出中使用，与 `--remote` 二选一。它读取 `.git/config` 中唯一的 `remote.origin.url`，不读取包含文件、不采用推送地址或地址重写。MCP 请显式传入已批准的地址，例如 `{"provider":"gitea","remote":"ssh://git@git.example.org:2222/studio/notes.git"}`。索引器从服务器拉取，**不会借用工作站的私钥、SSH Agent 或主机别名**。

**分支选择**：新绑定和换绑前，索引器实际访问远端并检查分支。省略分支时采用远端 `HEAD` 指向的现有分支，不猜 `main`，也不使用本地当前分支。需要跟踪其他分支时，在网页填写分支名，CLI 用 `--branch`，MCP 用 `branch`。仓库不可读、没有分支、指定分支不存在，或留空时无法确认默认分支，都不会改动现有绑定。空仓库须先发布首次提交。选定后固定跟踪该分支，远端更改默认分支不会自动换绑。

**管理仓库**：网页管理员可在「代码地图 → 管理仓库」换绑、改跟踪分支或解绑。换绑分配新的仓库 ID；旧索引与私有代码关联保留但不会出现在新仓库中。解绑不是擦除磁盘。并发操作发生冲突时先重新读取。Git 拉取失败时检查来源、分支、只读凭据及网络，也可手动拉取。未启用索引服务的站点须先完成下方部署。

**迁移仓库地址**：同一仓库改名、转移到组织或更换克隆地址后，管理员在「管理仓库」选择「迁移仓库地址」，不要用普通换绑。只适用于已有基础索引的在线托管 Git / Gitea 仓库。先在 Git 服务确认是原仓库而不是副本或分叉；再核对新克隆地址、原跟踪分支和已索引的提交。迁移不执行 Git 服务上的所有权转移，也不修改本地 `origin`。

- 按新地址独立审批站点和凭据。可以使用匹配的站点默认密钥或新地址的精确映射，不会复制旧地址的授权。旧地址不必仍可访问。
- 新地址的**原跟踪分支**须指向已索引提交或包含它的后续提交。仅文件内容相同、只有其他分支含该提交或分支回退均不通过。Git 历史不能区分拥有相同提交的副本，仍需管理员核对归属。验证失败不改绑定；若索引或配置在核验期间变更，请重新读取。
- 成功后保留仓库 ID、现有索引、历史版本和里程碑代码关联，继续按原分支同步。新提交仍按正常历史保留策略管理。核实同步后，可另行移除不再使用的旧地址映射。切换到另一个仓库或修改分支仍须普通换绑。

**管理 → 索引设置 → 同步策略**：全站调整自动拉取间隔、新工作区有效期和可信 Git 站点。默认允许 `https://github.com`、`https://gitlab.com`、`https://bitbucket.org`、`https://gitea.com`。自托管 Git / Gitea 须先由管理员添加准确的站点来源，协议和端口分别授权。例如 `ssh://git.example.org:2222`，不带 `git@` 或路径；省略 SSH 端口表示 22。仅添加可信目的地。在线设置与仓库绑定保存在索引卷，重启保留。手工配置的仓库仍可用，在线改绑或解绑会覆盖对应配置；手工切换为新仓库 ID 时新配置优先。

### 网页管理 SSH 凭据

启用索引器后，管理员可直接在「管理 → 索引设置 → SSH 凭据」完成以下操作，无需重启。Agent 即使拥有全部项目和建项权限，也只能在首次绑定时使用已经批准的凭据，不能指定密钥、变更适用范围或管理主机信任。

1. **生成密钥**：为索引器生成一把专用密钥，复制公钥。仅访问一个仓库时，将它登记为该仓库的只读部署密钥。要自动接入多个仓库时，按第 3 步选择公钥要登记的账号。不要上传或提交私钥。
2. **核对指纹**：从「同步策略」已批准的 SSH 站点中选择一项。通过 Git 服务器控制台或管理员提供的独立渠道核对同一算法的完整 SHA256 指纹，再确认信任。不能用本次连接返回的指纹自证。指纹变化时先查明原因，再重新核对；替换信任会影响使用该站点的映射。
3. **站点默认密钥**：选择已信任的 SSH 站点和密钥。每个站点（含端口）一条规则，在「适用范围」中二选一。保存规则不会创建绑定、遍历仓库或改变 Git 服务的权限。
   - **指定组织 · 只读机器人**（默认）：把公钥添加到专用机器人账号。在 Gitea 组织中将机器人加入覆盖「全部仓库」、仅允许读取代码且禁止建库的团队。可列多个组织，名称区分大小写，不支持通配符。`studio` 只匹配 `studio/notes.git` 这类直接仓库，不匹配 `Studio`、`studio-2` 或 `studio/sub/notes.git`。原有规则继续按此范围生效。
   - **单人 · 机器密钥**：把索引器生成的公钥添加到个人 Git 账号的 SSH 密钥中，无需填写组织。该站点上账号能读取的个人、组织和子组仓库都可绑定。**只用于可信的单人部署**：有绑定权限的 Agent 也能使用这条规则，绑定后项目内的登记署名可读取源码。索引器只拉取、不推送，但密钥本身可能拥有账号的写权限，须保护索引卷和备份。
4. **绑定项目**：已匹配规则时，直接在「代码地图 → 绑定仓库」填写 SSH 地址，或让 Agent 从已批准的 `origin` 首次绑定。无需再逐仓库添加映射。索引器会实际验证读取权限，成功后开始拉取。

**单仓库例外**：在「仓库凭据」选择项目和密钥，粘贴完整 SSH 克隆地址，例如 `ssh://git@git.example.org:2222/studio/notes.git`。测试连接可查看分支。保存时再次验证，之后可点「继续绑定仓库」。映射只匹配同一项目和同一地址原文，保存不等于绑定。运维预置凭据优先，其次是单仓库映射，最后才是站点默认密钥；读失败不会尝试其他密钥。

**轮换与移除**：先生成候选密钥，将新公钥加到对应的 Git 账号或所有关联仓库，保留旧公钥。启用前会验证全部显式映射和当前依赖该默认密钥的绑定，包括已绑定项目正在跟踪的分支；有一处失败就不切换。还没有关联仓库时，首次绑定才会实际验证读取权限。可以取消待启用的密钥。切换成功、确认同步正常后再从 Git 服务移除旧公钥。轮换保留原索引历史。要删除或缩小仍在使用的规则，先为受影响的项目建立显式映射、换绑或解绑。移除不再使用的规则和映射后，才能删除相应的密钥或主机信任。

**备份**：网页生成的私钥只保存在索引器的持久卷内，不会返回给网页、Agent 或看板快照。索引卷及其备份包含可用私钥，须限制访问并妥善加密保管。停写后备份和恢复整个索引卷，不要仅复制数据库或单个私钥。

### NAS 部署与私有 Git

默认关闭。一个项目绑定一个仓库。索引器使用 [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) 的本地解析能力，自己持有镜像、图谱和历史源码。将索引卷按私有源码保护，使用本地磁盘，不和其他实例共写。**不要把索引器端口暴露给浏览器或公网**。

1. 先建项目，取得项目 ID。在 `.env` 设置 `BRAIDWALL_INDEXER_URL=http://indexer:8788`、`BRAIDWALL_INDEXER_KEY`（独立随机值，至少 32 个非空白字符）；不要复用管理口令、Agent 或 Git 凭据。
2. 在部署目录创建 `code-config/repositories.json`。完全通过网页管理来源和 SSH 凭据时，首次启动只需 `{"repositories":[]}`。清空此列表不会清除索引卷里的在线绑定和凭据。需要运维预设仓库、签名 Webhook 或 SCIP 时可使用下例。手工更换仓库、地址或跟踪分支前，先核对项目的署名范围，再使用新的 `repositoryId` 隔离历史索引和关联。密钥文件相对配置文件解析；确保容器内 `node` 用户可读，其他人不可读。

```json
{
  "pollSeconds": 300,
  "workspaceTtlSeconds": 86400,
  "repositories": [
    {
      "projectId": "PROJECT_ID",
      "repositoryId": "notes-main",
      "repository": "studio/notes",
      "provider": "gitea",
      "webUrl": "https://git.example.org/studio/notes",
      "git": {
        "remote": "ssh://git.example.org:2222/studio/notes.git",
        "branch": "main",
        "sshKeyFile": "notes.key",
        "knownHostsFile": "known_hosts"
      },
      "webhookSecretFile": "notes.hook",
      "scipDirectory": "scip/notes"
    }
  ]
}
```

3. SSH 使用单仓库**只读部署密钥**。地址可含 `git@` 或省略用户名（默认 `git`）；其他用户名只能由运维在不带用户名的 SSH URL 旁配置 `username`。Gitea 仅有 SSH 时可省略 `webUrl`，此时不显示网页源码链接。私有 HTTPS 使用 HTTPS 克隆地址，去掉两个 SSH 字段，设置 `username`、`tokenFile`（仅读取所需仓库），自建 CA 用 `caFile`。使用实际克隆地址，不跟随重定向。普通 Git 服务设 `provider: "git"` 并去掉 Webhook 字段。
4. `docker compose --profile code up -d --build`。本机开发也可在两个终端运行 `npm run start:indexer` 和 `npm start`；前者指定 `HOST=127.0.0.1`、`PORT=8788`、`BRAIDWALL_CODE_DIR` 和 `BRAIDWALL_CODE_CONFIG`，后者使用 `BRAIDWALL_INDEXER_URL=http://127.0.0.1:8788`，两者共享索引器密钥。只有手工修改索引器配置文件才需重启索引器。
5. 启用后，管理员和项目范围内的登记署名可直接查图谱、读源码、同步索引和查看私有代码关联，无需另行授权或重新登记。「全部项目」也包括将来新增的项目。公开看板、访客、TV 和 Write Key 不提供代码地图访问权。

**可选：运维预置 SSH 凭据**。已有文件映射继续有效并优先于网页映射，网页不能修改或导出它们。不要在 `repositories` 中预绑同一项目。由运维在 `code-config/repositories.json` 顶层配置 `bindingCredentials`，保留原有配置。例：

```json
{
  "repositories": [],
  "bindingCredentials": [{
    "projectId": "PROJECT_ID",
    "remote": "ssh://git@git.example.org:2222/studio/notes.git",
    "sshKeyFile": "notes.key",
    "knownHostsFile": "known_hosts"
  }]
}
```

把专用公钥登记为仓库的只读部署密钥，私钥放在索引器的 `code-config/notes.key` 中，权限 `0600`，需支持非交互拉取。向 Git 服务管理员独立核对主机公钥后写入 `code-config/known_hosts`，非默认端口使用 `[git.example.org]:2222`。不要关闭主机密钥校验。修改配置后运行 `docker compose --profile code restart indexer`，在「管理 → 索引设置」批准对应 SSH 站点，再从网页、CLI 或 MCP 绑定。

运维预置凭据按项目 ID 与**完整克隆地址原文**匹配。端口 22 也支持 `git@git.example.org:studio/notes.git`，请在映射和绑定中使用相同写法；非默认端口使用 `ssh://`。绑定时 `422` 的 `reason` 分别提示来源未批准（`git_origin_denied`）、主机指纹未核验（`ssh_host_untrusted`）、未匹配凭据（`ssh_mapping_missing`）、仓库不可读（`git_remote_unreadable`）、空仓库（`git_empty`）、指定分支不存在（`git_branch_missing`）或无法确认默认分支（`git_default_missing`）。拉取失败时核对容器到 Git 服务的网络、分支、主机密钥和私钥读取权限，不要退回明文 HTTP。

基础状态返回 `404` 时，`repository_unbound` 表示项目尚未绑定，`indexer_disabled` 表示站点未配置索引服务；服务暂时不可达会返回 `503`。普通 `404` 不代表可以新建绑定。`403` 先核对当前身份、项目范围及操作所需权限。

在线绑定私有 HTTPS 仓库时，可由运维在配置文件顶层加入 `\"bindingCredentials\":[{\"projectId\":\"PROJECT_ID\",\"remote\":\"https://git.example.org/studio/notes.git\",\"username\":\"reader\",\"tokenFile\":\"notes.token\"}]`，自建 CA 可再指定 `caFile`。只在指定项目和完整仓库地址一致时使用，不向网页和 Agent 返回凭据。仓库管理员应仅授予该仓库只读权限。

**Gitea 更新**：启动时和定时拉取指定分支，也可配置 [Gitea Webhook](https://docs.gitea.com/usage/repository/webhooks/) 加速更新：目标 `https://墙的域名/api/v1/code-hooks/PROJECT_ID`，POST、`application/json`、Push Events、跟踪分支、独立随机 Secret 与 `webhookSecretFile` 一致。仅用已验签且仓库名、分支匹配的通知触发拉取，实际版本以 Git 为准。

内网仅放行指定目标和端口。Gitea 28.5 在 [`[security] ALLOWED_HOST_LIST`](https://docs.gitea.com/administration/config-cheat-sheet/#security-security) 中写入墙的内网 IP 和实际端口；若仍有旧的 `[webhook] ALLOWED_HOST_LIST`，它优先于新设置。严格模式下省略端口只允许 80 和 443。无法接收回调时去掉 `webhookSecretFile`，保留定时同步。无需在公网开放私有 Git。

**精确证据**：`scipDirectory` 可省略。使用 CI 为同一提交生成可信 [SCIP](https://github.com/scip-code/scip) 文件，完成后原子放入该目录，命名为完整提交哈希加 `.scip`。不要复用其他版本的产物。没有匹配证据时，语法推断和同名匹配只能用于导航，不能证明全部引用。实时类型、重构和最终正确性仍由工作区 LSP、编译器与测试确认。

### 本地目录与工作区

没有远端的项目选择「本地」。网页版从代码地图点击「发布本地索引」，手动选择项目根目录，检查筛选后的文件及将要删除的文件，再确认发布；不需要 CLI。使用 CLI 时先在仓库根通过 `link` 绑定站点与项目。**项目授权和绑定都不代表同意上传**。先审查范围和删除项，获得本次传输的明确同意后再上传。只接收支持的文本源码，单文件最多 1 MiB；过滤规则不等于秘密扫描，请先移除代码中的私密信息。

```sh
node /trusted/braidwall.mjs code sync --profile studio --project PROJECT_ID --dry-run
node /trusted/braidwall.mjs code sync --profile studio --project PROJECT_ID --allow-upload
```

上述第二条替换共享本地基线，清单缺失的文件视为删除。Git 镜像只能由索引器拉取。未提交改动可给两条命令都加 `--workspace edit-a`，在同一 Actor 的 MCP 启动参数也添加 `--workspace edit-a`。只传缺失内容，发布完整后生效；各工作区相互隔离，基线变化、服务重启或超时后需重新同步。Git 项目应从同一提交的仓库根操作，新增文件先纳入 Git 索引。

### 查询与交接

先看已有交接。已知位置、仅查字面量或确定文件没进索引，直接在本地定位。陌生代码由主代理先查 `code_explore`，不预读看板和索引状态：

| 需要回答的问题 | 建议查询 |
|---|---|
| 某个符号在哪里？ | `quick` 加符号名、稳定 ID 或 `相对路径:行号`，例如 `tools/check.py:86` |
| 某项功能如何实现？ | `explore` 加一个具体问题，保留相关代码名。不要把多个关键词当自然语言问题，空格分隔的名称可能被解释为路径端点 |
| 谁直接调用 X？如何从 X 到 Y？ | `explore` 加 `callers of X` 和 `depth:1`，或一次给出 `X -> Y` |
| 需要编译器确认？ | `precise` 需要匹配版本的 SCIP 证据。当前工作副本的定义、精确引用和修改位置用本地 LSP 核对 |

只要位置时不请求正文。需要理解实现时，首次就带 `source:true, sourceLines:8`，每段 1–40 行，默认 3 行。`budget` 限制回答正文（128–8192 个 o200k_base token），不含 JSON 和宿主开销。窄终端可用 CLI `--lines` 或支持该参数的 MCP `lines:true`，将 `textChunks` 按顺序以空字符串拼接，代替读取 `text`；这只改变展示，不会开启源码访问。

例如 `#2:L8 → #1 calls [ast]` 表示第 2 个符号所在文件的第 8 行调用第 1 个符号，依据是语法推断。`name` 只是同名线索。命中也要看是否真正答题；有歧义或偏题时用裸名、返回的符号 ID 或数字行号缩小一次。路径不在该版本时直接查本地，不用换词反复查图或自行上传。LSP 无服务或引用不全不等于没有调用者。

同版本、同工作区的片段足以回答就停止。局部有改动、证据不足或回答被裁切时，只补相关行段。交接给分支时附版本、工作区、关键调用点、已读行段、警告和剩余问题，不传回执或成段源码。分支只需补自己的缺口，不为接收交接重复加载整份 Skill 或重查已知关系。

```sh
node /trusted/braidwall.mjs code explore --profile studio --project PROJECT_ID --query "submitDraft -> publishNote" --mode explore --source --source-lines 8 --lines
node /trusted/braidwall.mjs code status --profile studio --project PROJECT_ID
```

状态统计从索引器启动起累计。`hits/queries` 为命中比例：找到符号但未找到请求的关系不算命中。`tokens` 为回答正文总量，`fallbacks` 表示版本或证据不足等建议回源的次数。若 Agent 确实转向本地搜索，下次查询可用 `fallbackFor` 附带上次 `receipt`，同身份的回执只计一次。`reportedFallbacks/queries` 是自报比例，并非监控本地文件操作；未上报不等于没有回退。

网页可在「管理 → 节点 / NOW」编辑私有代码关联。NOW 开始、更新、完成和节点创建、更新也可在请求顶层附 `codeRefs`（CLI `--code-refs` 加 JSON 数组），每项填写相对 `path`、完整 `revision` 和可选的稳定 `symbol` ID。省略保留，空数组清除。提升为里程碑时可保留关联。网页同时提交 `codeRepositoryId`，避免换绑后把旧引用写进新仓库。引用不会随普通看板、SSE 或项目快照公开。不要把私有路径或片段另抄进公开摘要。

网页版从项目「代码地图」选择模块或文件，按符号展开调用链，或在「影响范围」中查看上游引用。浏览器前进、后退可重访符号。在符号详情点「查看源码片段」才会读取选定版本的片段，还可以展开定义上下文。详情里可追溯工作记录，在保留的历史版本中检查当时的关系；Gitea 链接指向所选提交，仍需浏览者自己的 Git 权限。

## 接口与恢复

### HTTP 协议

基址 `/api/v1`，请求体为 UTF-8 JSON 对象（上限 8 MiB），错误返回 `{error, conflicts?}`。Agent 使用 `Authorization: Bearer …`，Write Key 另带 `X-Braidwall-Actor: alias`，中文名称用 JSON 的 `displayName`。不要附 Cookie。浏览器使用同源、HttpOnly、SameSite=Lax 会话；所有写入带精确 `Origin` 和 JSON，已登录写另带 `X-Braidwall-CSRF`（登录响应或 `/whoami` 的 `csrf`）。严禁在查询参数里传令牌。

例外：`/auth/requests`、其 `/status` 和 `/claim` 是独立机器入口，仅接收最多 4 KiB 的 JSON POST，禁止查询串和任何 Origin、Cookie、Authorization、CSRF、Actor 别名头。每 60 秒依次限每 IP 3、300、30 次，查状态和领取另限每申请 18、5 次。计数按进程，重启不清除数据库中最多 20 个活跃名额；关窗 `403`，队满和超额 `429`，按 `Retry-After` 等待。轮询可在原截止内退避，领取不自动重试。两把申请秘密分别只用于查状态和一次领取，仅保存在申请进程内。

| 路由 | 用法 |
| --- | --- |
| `POST /auth/login`、`/auth/logout`、`/auth/tv/redeem` | `{role,password}`、`{}`、`{ticket}`；登录角色 `viewer` / `admin` |
| `POST /auth/enroll` | `{token,slug,name,color?,icon?,supportsAllProjects?}`；全量 Join 须声明 `supportsAllProjects:true`，否则拒绝且不扣次数；不得自报权限 |
| `POST /auth/requests` | `{slug,name,color?,icon?,supportsAllProjects:true}` → `201`，含 `requestId`、`code`、`serverTime`、`expiresAt`、`pollSecret`、`claimSecret` |
| `POST /auth/requests/status`、`/auth/requests/claim` | `{requestId,pollSecret}` 只回 `status`；`{requestId,claimSecret}` 成功仅一次返回与 Join 相同的登记结果 |
| `GET /admin/requests`、`GET /admin/requests/:id` | 仅管理员：服务时间、有效窗、活跃队列及各自版本；按完整 UUID 查已领回执 |
| `PATCH /admin/request-window` | `{expectedVersion,mode}`：`closed` / `open`，或 `timed` 加 `minutes:10` 或 `30` |
| `GET` / `PATCH /admin/site-access` | 管理员读取或设置访问方式；更新带 `expectedVersion,mode,viewerEnabled`，公开模式另需 `confirmPublic:true` |
| `POST /admin/requests/:id/{approve或reject或revoke}` | 均带 `expectedVersion`，批准另须 `code,allProjects,projects,canCreateProjects`；管理写入支持 `If-Match` 代替版本，冲突 `409` |
| `GET /whoami`、`GET /projects`、`GET /projects/:pid/board` | 当前身份、已授权项目、含 `serverTime` 的看板 |
| `GET /stream?projectId=ID` | 浏览器版本消息 `{projectId,boardVersion}`，重连按版补拉 |
| `POST /projects`、`PATCH /projects/:pid` | 管理员可创建、修改、归档、恢复；有建项能力的 Actor 只能创建，限 `slug`、`name`、可选 `description` / `statusLabels` |
| `POST /projects/:pid/lanes`、`/nodes` | 泳道 `{slug,name}`；节点 `{slug,title,laneId}`，可附 `parents`、`actors`（均为 ID 数组） |
| `PATCH` / `DELETE /projects/:pid/{lanes或nodes}/:id` | 仅本人或管理员；默认拒删被引用节点，显式 `unlinkChildren:true` 解除引用但保留子节点 |
| `POST /projects/:pid/now/start` | `{slug,title,laneId?,staleAfterSec?}`；返回新 `runId` |
| `POST /projects/:pid/now/:runId/{heartbeat或finish或dismiss}` | 带 `expectedVersion`；`finish` 可附 `promote:{slug,laneId,expectedVersion?}` 同事务生成/更新节点 |
| `POST /projects/:pid/code/bind` | 管理员或完全授权的登记署名首次绑定；`{provider:\"local\",repository?}` 或 `{provider:\"git\"或\"gitea\",remote,branch?}` |
| `GET` / `PATCH /projects/:pid/code/binding` | 管理员获取绑定、换绑或解绑；更新带 `expectedRepositoryId,binding`，`binding:null` 解绑 |
| `GET` / `PATCH /admin/code/settings` | 管理员管理 `pollSeconds,workspaceTtlSeconds,gitOrigins`，更新需 `expectedVersion` |
| `GET` / `POST /admin/code/ssh` | 仅管理员。读取公钥、主机指纹和项目映射；管理、核对或测试操作均带 `action,expectedVersion`，不接收私钥和本机路径 |
| `GET /projects/:pid/code/status`、`POST .../code/explore`、`POST .../code/map` | 项目索引状态、受预算限制的语义回答、按版本与范围查询子图 |
| `GET .../code/links` | 当前项目绑定仓库的私有工作关联 |
| `POST .../code/sync` | `refresh` 拉取 Git，或 `plan`、`upload`、`finish` 分批发布本地源码 |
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

`packages/shared` 为 Zod 契约与时间/显示规则，`server` 为 SQLite、授权、HTTP 与 SSE，`indexer` 为独立代码索引服务，`cli` 为工具和 MCP，`web` 为 Vite + React + Tailwind v4。运行 `npm run typecheck`、`npm run build`、`npm test`。测试使用临时文件数据库、环回服务和独立配置目录，不读取个人档案。Git 传输测试需 Git、OpenSSL 和 OpenSSH 客户端（含 `ssh-keygen`、`ssh-keyscan`）。构建结果位于各包 `dist/`。开源许可见 [MIT](LICENSE)。
