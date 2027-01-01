# WorkBuddy 中控（WorkBuddy Console）

一个开源的 **可安装 PWA 中控面板**，用来管理你自己的私有 `workbuddy-auto` 仓库里的 WorkBuddy 自动签到：账号池、分片（多台服务器/运行器）、触发签到、查看最近运行状态。

- **纯前端**：vanilla JavaScript，无框架、无构建步骤、无后台常驻进程。
- **浏览器直连 GitHub**：所有读写通过 GitHub REST API 完成，不经过任何第三方服务器。
- **按需占用**：打开网页或安装到桌面才占用内存，关闭页面即释放；Service Worker 只缓存页面外壳，**不使用**后台同步（background sync）、周期同步（periodic sync）或推送订阅（push）。
- **移动端友好**：响应式布局、大按钮、中文界面，适合在手机上操作。

在线地址（GitHub Pages）：<https://hrism37.github.io/workbuddy-console/>

> 本仓库是**通用工具代码**，不包含、也永远不应包含任何真实凭据、refresh_token、access_token、手机号或账号池数据。

---

## 功能

| 模块 | 说明 |
| --- | --- |
| 连接 | 粘贴自己的 GitHub PAT（fine-grained）+ 仓库 `owner/name`（默认 `Hrism37/workbuddy-auto`）+ 分支（默认 `main`）。连接时校验仓库可访问且为**私有**。 |
| 账号管理 | 列出账号（手机号脱敏 `前3****后4`）、模式、所属分片、启用开关、今日已签徽章；添加账号（粘贴 `refresh_token`，可选手机号/备注，写入 `pool.json`）；删除；切换模式（安全 `standard` / 高收益 `full`）；启用/停用；移动到其它分片（客户端校验每分片 ≤ 2，超限会提示新建分片）。 |
| 分片 / 服务器 | 列出分片（含账号数、容量 2、运行器、最近运行）；新建分片（写 `shards.json` + `pools/<name>.json` + `.github/workflows/workbuddy-shard-<name>.yml`）；改名（显示名称）、启用/停用、删除；编辑运行器标签（`ubuntu-latest` 或 `self-hosted, <标签>`）。 |
| 触发签到 | 对某分片 dispatch 对应 workflow（`inputs: shard / runner(JSON 数组字符串) / force / upstream_ref`），`force` 开关=强制全部；显示最近一次 run 的状态、结论和日志链接。 |
| 数据读写 | GitHub Contents API：GET 取 base64 内容与 sha，PUT 带 sha 更新（UTF-8 base64）；写冲突（409/422）时自动重新读取并重试一次；所有提交信息使用中文 `chore:` / `feat:` 前缀。 |

### 模式说明

- **安全**（`standard`）：标准安全任务集，较稳妥。
- **高收益**（`full`）：全部任务、拿满积分，收益高但风险相对更高。

（本期只实现这两种模式。）

---

## 使用前准备

1. 准备一个你自己的**私有**仓库，结构与 `Hrism37/workbuddy-auto` 一致，至少包含：
   - `pool.json`（账号池）
   - `shards.json`（分片登记表，可以不存在，缺失时按只有一个 `default` 分片处理）
   - `.github/workflows/workbuddy.yml`（主工作流）
2. 创建一个 **fine-grained Personal Access Token**：
   - Repository access：仅选择你的 `workbuddy-auto` 仓库。
   - Repository permissions：
     - **Contents: Read and write**（读写账号池、分片表、工作流文件）
     - **Actions: Read and write**（列出运行、触发 `workflow_dispatch`）
     - **Workflows: Read and write**（新建分片会写入 `.github/workflows/` 下的文件；GitHub 要求此权限才能提交工作流文件）
   - 有效期按需设置，建议较短（如 30 天），并定期轮换。
3. 用手机或电脑浏览器打开 <https://hrism37.github.io/workbuddy-console/>，粘贴 PAT 和仓库名，点击「连接并加载」。
4. 想当 App 用：浏览器菜单里选「安装应用 / 添加到主屏幕」。之后可以离线打开页面外壳（数据读写仍需联网）。

> 网络说明：GitHub REST API 支持浏览器跨域调用（CORS），本应用在浏览器内直接请求 `api.github.com`。若网络环境无法访问 GitHub，面板会提示网络错误；此时需要换网络或使用能访问 GitHub 的浏览器环境，而不是靠本应用绕过。

---

## 安全说明（请务必阅读）

- **PAT 只存在本机浏览器**的 `localStorage`（键名 `wbc.pat.v1`、`wbc.cfg.v1`），不会写入仓库、不会提交到任何文件、不会作为日志输出。任何能使用这台设备/这个浏览器配置的人都能读到它，请勿在公用设备上使用。
- 右上角「**清除凭据**」会立刻删除本机保存的 PAT 与仓库配置。换手机或清除浏览器数据后需要重新粘贴。
- 本应用**拒绝连接公开仓库**：账号池里有 `refresh_token`，一旦公开就是泄露。请保持 `workbuddy-auto` 仓库为私有。
- 不要把 `pool.json`、`pools/*.json`、`last-run*.json` 的内容贴到 issue、聊天、截图或任何公开位置。
- 本仓库公开代码中**不包含任何秘密**：没有 PAT、refresh_token、access_token、真实手机号或真实账号池数据；示例与占位符都是明显的假值。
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

- 每分片最多 **2** 个账号；建议总数不超过 8 个账号（约 4 个分片）。
- 分片名：小写字母/数字/连字符，1–20 位，`default` 为保留名。
- 非默认分片的工作流文件由本应用按模板生成，只定义了 `force` 和 `upstream_ref` 两个 `workflow_dispatch` 输入，因此对非默认分片 dispatch 时只发送这两个输入。

### 最近运行状态

- `GET /repos/{owner}/{repo}/actions/workflows/{workflow}/runs?per_page=1` 用于显示最近一次运行的**状态**（queued / in_progress / completed）、**结论**（success / failure / cancelled …）与**日志链接**。
- 分片池旁的最后运行摘要来自仓库内的 `last-run.json` / `last-runs/<name>.json`（若存在）。

---

## 本地开发与自检

无需安装依赖，也无需构建：

```bash
node --check js/api.js
node --check js/app.js
node --check sw.js
```

敏感信息扫描（应无真实凭据/手机号命中）：

```bash
grep -RniE 'ghp_|github_pat_|refresh_token"\s*:\s*"[A-Za-z0-9]|1[3-9][0-9]{9}' .
```

> 注意：项目源码中的手机号校验正则写作 `1[3-9]\d{9}`，不会命中上述 grep 模式；README 示例中不含任何真实手机号。

部署：推送到 `main` 分支会触发 `.github/workflows/deploy-pages.yml`，通过 GitHub Pages 发布静态站点；也可以在 Actions 页手动 `workflow_dispatch`。

> 首次部署前需要在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**（或调用 `POST /repos/{owner}/{repo}/pages` 并设 `build_type=workflow`）一次；之后推送即可自动发布。工作流里的 `GITHUB_TOKEN` 没有创建 Pages 站点的权限，所以这一步需要仓库管理员手动完成。

---

## 已知限制

- **仅浏览器直连 GitHub**：需要浏览器能访问 `api.github.com`；不提供代理或代理配置。
- **没有服务端调度**：签到的定时执行仍由你仓库里已有的 GitHub Actions 工作流负责，本应用只负责管理数据与手动触发。
- **PAT 不能自动续期**：过期后需要重新生成并粘贴。
- **改分片名为显示名称**：分片标识（决定工作流/池/记录文件路径）创建后不可改，避免破坏仓库内路径；显示名称与启用/停用、运行器标签可改。
- **默认分片运行器**：编辑默认分片运行器只影响手动 dispatch 时的 `runner` 输入；`workbuddy.yml` 中 `schedule` 触发的运行仍使用工作流里的固定 `runs-on`。如需独立运行器，请新建分片。
- `force=true` 会强制所有账号立即签到，可能产生额外调用/积分消耗，请谨慎使用。

---

## 许可

[MIT](./LICENSE)
