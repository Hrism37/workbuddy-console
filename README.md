# WorkBuddy 中控（WorkBuddy Console）

一个开源的 **可安装 PWA 中控面板**，用来管理你自己的私有 `workbuddy-auto` 仓库里的 WorkBuddy 自动签到：手机号 + 验证码或浏览器扫码授权添加账号、账号池管理、分片（服务器）管理、触发签到。

- **纯前端**：vanilla JavaScript，无框架、无构建步骤、无后台常驻进程。
- **浏览器直连 GitHub**：账号池、分片、workflow 的读写全部通过 GitHub REST API 完成，不经过任何第三方服务器。
- **按需占用**：打开网页或安装到桌面才占用内存，关闭页面即释放；Service Worker 只缓存页面外壳，**不使用**后台同步（background sync）、周期同步（periodic sync）或推送订阅（push）。
- **移动端友好**：单列布局、大按钮、中文界面，适合在手机上操作。
- **极简界面**：① 添加账号（验证码 / 浏览器扫码授权） ② 账号列表 ③ 分片 / 服务器 ④ 立即运行；高级功能（粘贴令牌导入、upstream_ref、安全说明）默认折叠。

在线地址（GitHub Pages）：<https://hrism37.github.io/workbuddy-console/>

> 本仓库是**通用工具代码**，不包含、也永远不应包含任何真实凭据、refresh_token、access_token、手机号或账号池数据。

---

## 功能

| 模块 | 说明 |
| --- | --- |
| 连接 | 粘贴自己的 GitHub PAT（fine-grained）+ 仓库 `owner/name`（默认 `Hrism37/workbuddy-auto`）+ 分支（默认 `main`）。连接时校验仓库可访问且为**私有**。 |
| 添加账号 | 两步极简：填手机号、选分片（显示 `当前数/2`）、可选备注 →「获取验证码」→ 输入短信验证码 →「添加账号」。登录在私有仓库的 GitHub Actions 里完成，成功后账号出现在列表。 |
| 浏览器授权登录 | 选分片、可选备注 →「生成授权链接」→ 手机扫码或电脑打开链接，在 WorkBuddy 官方页面完成授权 → 点「我已完成授权」。授权链接与二维码由中控在本地生成/展示，仅写入私有仓库的 `login-session.json`（5 分钟有效、不含令牌），Actions 确认后把令牌写入账号池并清除会话。 |
| 账号列表 | 脱敏手机号（`前3****后4`）、今日已签徽章、连续失败 / 已自动跳过徽章与「恢复重试」、模式切换（安全 / 高收益）、启用开关、移动分片、删除。 |
| 分片 / 服务器 | 列出分片（账号数/2、运行器）；新建分片（写 `shards.json` + `pools/<name>.json` + `.github/workflows/workbuddy-shard-<name>.yml`）；改名（显示名称）、启用/停用、删除；编辑运行器标签（`ubuntu-latest` 或 `self-hosted, <标签>`）。 |
| 立即运行 | 选择分片 + 可选「强制全部」→ 先尝试启用工作流（分片每日签完会自我停用），再 dispatch（`force` / `upstream_ref`，默认分片另传 `shard` / `runner`）；若仍因刚停用被拒，会稍后重新启用并重试一次。 |
| 高级 | 默认折叠的「粘贴令牌导入」：支持 `手机号:refresh_token` 或 `手机号:access_token:refresh_token` 逐行批量导入；`upstream_ref` 设置；安全说明。 |
| 数据读写 | GitHub Contents API：GET 取 base64 内容与 sha，PUT 带 sha 更新（UTF-8 base64）；写冲突（409/422）时自动重新读取并重试一次；所有提交信息使用中文 `chore:` / `feat:` 前缀，且只含脱敏手机号。 |

### 模式说明

- **安全**（`standard`）：标准安全任务集，较稳妥（新账号默认）。
- **高收益**（`full`）：全部任务、拿满积分，收益高但风险相对更高。

（本期只实现这两种模式。）

---

## 登录（短信 / 浏览器授权）为什么要走 GitHub Actions

浏览器**不能**直连 WorkBuddy 登录接口：`https://www.workbuddy.cn/v2/plugin/login/send-sms` 的 CORS 预检（OPTIONS）返回 404 且没有 `Access-Control-Allow-Origin`，带 Origin 的 POST 响应也没有该响应头。纯静态 PWA 无法读取响应，所以登录由**你私有仓库里的一个一次性 GitHub Actions 工作流**完成，中控只负责 dispatch 它。

- 你的私有仓库需要有两个文件（模板见 [`examples/private-repo/`](./examples/private-repo/)，复制到仓库根目录与 `.github/workflows/` 即可）：
  - `login_action.py` —— 只用 Python 标准库；`ACTION=send` 调发送验证码接口，`ACTION=login` 用验证码换 `refresh_token/access_token` 并写入目标分片账号池后提交推送（按最新 main 重试，防止与签到任务冲突）。
    `ACTION=browser` 调用 WorkBuddy 官方插件授权接口申请一个一次性授权链接（写入私有仓库 `login-session.json`，不打印、不含令牌）；`ACTION=browser-finish` 轮询授权结果，成功后校验并写入账号池。浏览器授权不需要短信，也不会把任何令牌暴露给中控。
  - `.github/workflows/workbuddy-login.yml` —— `workflow_dispatch` 输入：`action`、`phone`、`sms_code`、`session`、`shard`、`label`；`permissions: contents: write`。浏览器授权按 `session`（而非手机号）串行，避免同一账号的授权确认被并发取消。
- 每次添加 / 重新登录约消耗 **2 次 dispatch**（发送验证码约 1 分钟 + 换令牌并写账号池约 1 分钟），仅登录时发生。
- 短信验证码 **5 分钟内有效**，足够工作流排队+执行；中控会轮询该工作流最近运行（约 5 秒一次，最多约 3 分钟）显示排队/运行中/成功/失败。
- `login_action.py` 的输出只显示脱敏手机号，`refresh_token` / `access_token` 只写入账号池文件，**不进入 workflow 输入或日志**。
- `sms_code` 是 5 分钟短命验证码，会出现在**私有仓库**的 run 元数据与步骤 env 中（GitHub Actions 的平台行为）；因此仓库必须保持私有，且验证码用过即废。
- 若手机号已在其它分片，`login` 会把它移入目标分片并保留原模式/启用状态，同时保留跨分片容量校验（每分片 ≤ 4）。
- 发送/登录失败时，中控会读取失败 job 的日志（`GET actions/runs/{id}/jobs` → `GET actions/jobs/{id}/logs`），**只提取并显示关键那一行**（如「验证码发送失败：发送太频繁，请稍后再试」），不会展示整段日志。
- 浏览器授权链接 5 分钟内有效；中控轮询 `login-session.json` 更新二维码/状态（约 2.5 秒一次），授权成功后自动刷新账号列表并删除会话文件。点「取消这次授权」会删除会话文件，链接立即失效。若官方返回风控/错误信息，会在界面显示原因，不会把令牌写进日志。
- 「获取验证码」发送成功后按钮冷却 60 秒并显示倒计时，避免连续点击触发 WorkBuddy 官方限流；若失败原因含「发送太频繁」，界面会明确提示「上一次其实已经发送成功，请先看短信；等 1–2 分钟再试，只点一次」。
- 即使发送失败，验证码输入框和「添加账号」按钮仍然可用：上一次发送可能其实已成功，用户可直接填写已收到的验证码提交（提交时若手机号与最近一次发送的不一致会要求重新获取）。
- 连续快速点击时，中控在 `created_at ≥ 点击时间` 的运行里取**最早**的那条（才是本次 dispatch 触发的），避免把后一次点击的运行当成前一次的结果。
- 也可以在 Actions 页手动运行「WorkBuddy 短信登录（中控触发）」：先 `action=send`，再 `action=login` 并填验证码。

---

## 使用前准备

1. 准备一个你自己的**私有**仓库，结构与 `Hrism37/workbuddy-auto` 一致，至少包含：
   - `pool.json`（账号池）
   - `shards.json`（分片登记表；缺失时按只有一个 `default` 分片处理）
   - `.github/workflows/workbuddy.yml`（主签到工作流）
   - `login_action.py` 与 `.github/workflows/workbuddy-login.yml`（短信登录，模板见 [`examples/private-repo/`](./examples/private-repo/)）
2. 创建一个 **fine-grained Personal Access Token**：
   - Repository access：仅选择你的 `workbuddy-auto` 仓库。
   - Repository permissions：
     - **Contents: Read and write**（读写账号池、分片表、工作流文件）
     - **Actions: Read and write**（列出运行、触发 `workflow_dispatch`）
     - **Workflows: Read and write**（新建/修改 `.github/workflows/` 下的文件需要）
   - 有效期按需设置，建议较短（如 30 天），并定期轮换。
3. 用手机或电脑浏览器打开 <https://hrism37.github.io/workbuddy-console/>，粘贴 PAT，仓库可直接填 `owner/name`（或粘贴完整 GitHub 链接），也可以从「从令牌可见仓库选择」里点选；分支留空即用默认分支。点击「连接并加载」。登录时可选择短信验证码，也可以在「浏览器授权登录」里生成二维码/链接。
4. 想当 App 用：浏览器菜单里选「安装应用 / 添加到主屏幕」。之后可以离线打开页面外壳（数据读写仍需联网）。

> 网络说明：GitHub REST API 支持浏览器跨域调用（CORS），本应用在浏览器内直接请求 `api.github.com`。若网络环境无法访问 GitHub，面板会提示网络错误；此时需要换网络或使用能访问 GitHub 的浏览器环境。

---

## 安全说明（请务必阅读）

- **PAT 只存在本机浏览器**的 `localStorage`（键名 `wbc.pat.v1`、`wbc.cfg.v1`），不会写入仓库、不会提交到任何文件、不会作为日志输出。任何能使用这台设备/这个浏览器配置的人都能读到它，请勿在公用设备上使用。
- 右上角「**清除凭据**」会立刻删除本机保存的 PAT 与仓库配置。换手机或清除浏览器数据后需要重新粘贴。
- 本应用**拒绝连接公开仓库**：账号池里有 `refresh_token`，一旦公开就是泄露。请保持 `workbuddy-auto` 仓库为私有。
- 不要把 `pool.json`、`pools/*.json`、`last-run*.json` 的内容贴到 issue、聊天、截图或任何公开位置。
- 本仓库公开代码中**不包含任何秘密**：没有 PAT、refresh_token、access_token、真实手机号或真实账号池数据；示例与占位符（如 `13800000000`）都是明显的假值。
- 短信验证码只出现在你私有仓库的 Actions 输入/运行记录中（5 分钟短命），登录脚本日志与中控界面只展示脱敏手机号；`refresh_token` 只写入账号池文件。
- 浏览器授权只在私有仓库生成 `login-session.json`（5 分钟有效、仅含授权链接与状态，不含 `refresh_token` / `access_token`）；授权链接不会出现在日志或中控的提交信息中。请保持仓库私有，成功后中控会删除会话文件。
- 本应用没有服务端，不收集、不上传任何数据；它只以你的 PAT 身份直接调用 GitHub API。
- 不在 `localStorage` 之外持久化任何内容。Service Worker 不缓存 API 响应，也不做后台同步/推送。
- `.gitignore` 已忽略本地的 `pool.json`、`pools/`、`last-run.json`、`last-runs/`、`data/`、`*.token` 等敏感文件；如果不小心在本地 clone 出这些文件，不会被误提交。

---

## 数据格式参考

### `pool.json`

```json
{
  "version": 1,
  "updated": "2027-01-01 00:00",
  "accounts": {
    "<示例手机号，结构示意>": {
      "phone": "<示例手机号>",
      "label": "示例备注",
      "mode": "standard",
      "enabled": true,
      "shard": "default",
      "rt": "<refresh_token，此处为示例占位>",
      "at": "",
      "rtUpdated": "2027-01-01 00:00",
      "lastSuccessDate": "",
      "updated": "2027-01-01 00:00"
    }
  }
}
```

- `mode`：`standard`（安全）或 `full`（高收益）。
- `lastSuccessDate`：最近一次成功签到的北京日期（`YYYY-MM-DD`）；等于今天时界面显示「今日已签」。
- `shard`：账号所属分片名；`default` 表示默认分片。

### `shards.json`

```json
{
  "version": 1,
  "shards": {
    "s2": {
      "label": "服务器 2",
      "enabled": true,
      "runner": ["self-hosted", "wb-s2"],
      "workflow": "workbuddy-shard-s2.yml",
      "pool": "pools/s2.json",
      "lastRun": "last-runs/s2.json"
    }
  }
}
```

`default` 分片隐式存在，不需要写进 `shards.json`：它对应 `pool.json`、`last-run.json`、`workbuddy.yml`、运行器默认 `ubuntu-latest`（可在界面编辑，编辑后写入 `shards.json` 的 `default` 条目，仅影响手动 dispatch）。

### 分片约束

- 每分片最多 **4** 个账号；建议总数不超过 8 个账号（约 2 个分片）。
- 分片名：小写字母/数字/连字符，1–20 位，`default` 为保留名。
- 非默认分片的工作流文件由本应用按模板生成，只定义了 `force` 和 `upstream_ref` 两个 `workflow_dispatch` 输入，因此对非默认分片 dispatch 时只发送这两个输入。

---

## 本地开发与自检

无需安装依赖，也无需构建：

```bash
node --check js/api.js
node --check js/app.js
node --check sw.js
grep -RniE 'background sync|periodicSync|pushManager|showNotification' js/ sw.js   # 应无命中
```

敏感信息扫描（应无真实凭据/手机号命中）：

```bash
grep -RniE 'ghp_|github_pat_|refresh_token"\s*:\s*"[A-Za-z0-9]|1[3-9][0-9]{9}' .
```

> 注意：项目源码中的手机号校验正则写作 `1[3-9]\d{9}`，不会命中上述 grep 模式；README 与示例中的 `13800000000` 是占位假值。

部署：推送到 `main` 分支会触发 `.github/workflows/deploy-pages.yml`，通过 GitHub Pages 发布静态站点；也可以在 Actions 页手动 `workflow_dispatch`。

> 首次部署前需要在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**（或调用 `POST /repos/{owner}/{repo}/pages` 并设 `build_type=workflow`）一次；之后推送即可自动发布。工作流里的 `GITHUB_TOKEN` 没有创建 Pages 站点的权限，所以这一步需要仓库管理员手动完成。

### 每次部署必须 bump 版本（缓存维护）

GitHub Pages 的 HTML 响应带 `cache-control: max-age=600`，浏览器 HTTP 缓存会复用旧页面；Service Worker 如果只做 cache-first，旧 `app.js` / `styles.css` 也会一直被复用。因此**每次改动前端并部署时**都要同步改三处版本号（当前为 `v11`）：

1. `sw.js`：`var CACHE = 'wbc-shell-v11'` 里的版本号加一，并把 `SHELL` 列表里的 `?v=`（含 `js/qrcode.js`）同步更新；
2. `index.html`：`<html data-build="v11">`、`styles.css?v=11`、`js/qrcode.js?v=11`、`js/api.js?v=11`、`js/app.js?v=11` 以及页脚小字 `build v11` 同步更新；
3. 部署后用 `curl https://hrism37.github.io/workbuddy-console/` 验证页面含新的 `?v=` 与 `build` 标识，并 `curl .../sw.js` 确认 `wbc-shell-v11`。

`sw.js` 的导航与静态资源都采用 **network-first**（`fetch(..., {cache:'no-store'})` 绕过 HTTP 缓存，成功后写回新缓存，离线时回退缓存），所以只要 HTML 与资源 URL 的版本号变了，旧缓存会自动失效并被清理。用户侧若仍看到旧界面，做一次**强制刷新**（下拉刷新/清除该站点数据）或**无痕窗口**打开验证即可。

---

## 排错：连接报 404

「连接并加载」提示 `找不到资源（仓库、分支或文件不存在，或令牌无权访问该私有仓库）` 时，展开连接表单下方的「**连接自检**」按顺序核对：

1. **令牌账号不匹配（最常见）**：自检会显示「该令牌属于账号 A，看不到 B 的私有仓库」。私有仓库只有 owner 或被授权的协作者账号能看到——请确认你是在**仓库 owner 账号 B** 下创建 PAT，而不是其它小号（例如在 GitHub 右上角从头像确认当前登录账号）。`/user/repos` 列表里没有目标仓库就是这种情况。
2. **fine-grained PAT 没勾选该仓库**：创建 PAT 时 Repository access 选 **Only select repositories → 勾选 workbuddy-auto**；Repository permissions 至少授予 **Contents: Read and write**、**Actions: Read and write**（新建/修改 `.github/workflows/` 文件还需 **Workflows: Read and write**）。权限不足时自检会显示 `HTTP 403` 指引。
3. **仓库名拼错或粘贴成链接**：仓库框支持 `owner/name`、`https://github.com/owner/repo`、`https://github.com/owner/repo.git`、`git@github.com:owner/repo.git`，会自动拆出并归一化；PAT 填好并离开输入框后，还会出现「从令牌可见仓库选择」下拉，直接点选即可填好仓库与默认分支。
4. **分支大小写/不存在**：分支框留空即用默认分支；如果填写的分支只与默认分支大小写不同（例如 `MAin`），或该分支不存在，连接时会自动改用默认分支并提示「已改用默认分支 main」。连接成功后展开主界面的「**必需文件检查**」可确认 `shards.json`、`pool.json`、`.github/workflows/workbuddy.yml`、`.github/workflows/workbuddy-login.yml` 是否在当前分支上。
5. **401 / 403**：401 表示 PAT 无效或已过期（重新创建）；403 表示权限不足或被限流（检查仓库勾选与权限，稍后再试）。

---

## 排错：触发运行报 403（权限不足）

点「获取验证码」或「立即运行」时提示 `权限不足（HTTP 403）`（附有 GitHub 原文，例如 `Resource not accessible by personal access token`）：

1. **中控会自动回退**：先尝试 `POST /actions/workflows/{file}/dispatches`（workflow_dispatch，需要 Actions 写权限），若返回 403/404，会自动改用 `POST /repos/{o}/{r}/dispatches`（`repository_dispatch`，事件 `wbc-login` / `wbc-run`，fine-grained PAT 只需该仓库的 **Contents: Read and write**）。成功回退时页面照常显示「已触发」。
2. **私有仓库工作流必须已更新**：`workbuddy-login.yml` 需在 `on:` 下声明 `repository_dispatch: types: [wbc-login]`，`workbuddy.yml` 需声明 `repository_dispatch: types: [wbc-run]`（分片工作流 `workbuddy-shard-*.yml` 同理，`types: [wbc-run]`）。若回退触发后 45 秒内没有出现新运行，页面会提示「已用 repository_dispatch 触发，但仓库里没有工作流监听 wbc-login / wbc-run，需要先更新私有仓库的工作流」。
3. **两个通道都失败**：页面会自动展开「**触发诊断**」面板，显示：令牌类型（只显示 `github_pat_` / `ghp_` 等前缀与长度，绝不显示令牌本身）、令牌账号、仓库 `permissions`（pull/push/admin）、Actions 读是否可用、两处原始报错，以及一行结论。常见结论：
   - 两者都 403 → fine-grained PAT 请把该仓库的 **Contents** 设为 **Read and write**；classic PAT 需要 `repo`（私有仓库）+ `workflow` scope。
   - 仅 workflow_dispatch 403 → 已自动改用 repository_dispatch，无需 Actions 读写。
   - Actions 读 403（查看运行状态/日志需要）→ 在令牌里加 **Actions: Read**。
4. 修改令牌后回到连接页重新粘贴并「连接并加载」，再重试即可。

---

## 已知限制

- **仅浏览器直连 GitHub**：需要浏览器能访问 `api.github.com`；不提供代理或代理配置。
- **没有服务端调度**：签到的定时执行仍由你仓库里已有的 GitHub Actions 工作流负责，本应用只负责管理数据与手动触发。
- **分片工作流会自动停用/启用**：每个分片当日全部账号签完由 `autostop.py` 自我停用，避免后续定时空跑耗分钟；每天 03:30 与 09:30（北京时间）由 `workbuddy-wake.yml` 的 `wake.py` 按账号池状态重新启用或停用。连续 3 天（`WORKBUDDY_AUTO_SKIP_DAYS`）失败的账号会被自动跳过并发 GitHub issue 通知，面板点「恢复重试」或开关重新启用即可恢复；重新短信登录也会清空失败计数。
- **短信登录依赖私有仓库工作流**：浏览器无法直接调 WorkBuddy 登录接口（无 CORS），所以每个账号的「获取验证码 + 添加」各触发一次 Actions，单次约 1–3 分钟；离线或 Actions 不可用时无法添加账号。失败时界面会给出工作流失败原因与运行详情链接；更具体的原因（验证码过期 / 分片已满等）请点开运行日志查看。
- **PAT 不能自动续期**：过期后需要重新生成并粘贴。
- **改分片名为显示名称**：分片标识（决定工作流/池/记录文件路径）创建后不可改，避免破坏仓库内路径；显示名称与启用/停用、运行器标签可改。
- **默认分片运行器**：编辑默认分片运行器只影响手动 dispatch 时的 `runner` 输入；`workbuddy.yml` 中 `schedule` 触发的运行仍使用工作流里的固定 `runs-on`。如需独立运行器，请新建分片。
- **极简界面不展示最近运行状态**：运行结果请在 GitHub Actions 页面查看；本应用只在触发时确认「已触发」。
- `force=true` 会强制所有账号立即签到，可能产生额外调用/积分消耗，请谨慎使用。

---

## 许可

[MIT](./LICENSE)
