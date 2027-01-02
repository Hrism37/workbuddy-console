/*
 * WorkBuddy 中控 — GitHub REST API 客户端与纯数据工具
 * 纯浏览器脚本（无框架、无构建、无模块），全部请求直连 https://api.github.com。
 * 安全约定：本文件不保存、不打印、不提交任何令牌；令牌只由调用方从本机 localStorage 传入。
 */
(function (global) {
  'use strict';

  var WB = (global.WB = global.WB || {});

  /* ------------------------------------------------------------------ *
   * 常量（与 workbuddy-auto 仓库约定一致）
   * ------------------------------------------------------------------ */
  WB.DEFAULTS = {
    owner: 'Hrism37',
    repo: 'workbuddy-auto',
    branch: 'main',
    // 上游 WorkBuddy-Daily 锁定版本（v74 对应提交），与 workbuddy.yml 的 workflow_dispatch 默认值一致
    upstreamRef: '6d9c7f58ad5bf8a68270546c0fd08a84a33d3ab7',
    maxAccountsPerShard: 4,
    maxAccountsTotal: 8,
    maxShards: 4
  };

  WB.MODES = {
    standard: { key: 'standard', label: '安全', full: '标准·安全', desc: '只跑签到与成长中心领取类任务' },
    full: { key: 'full', label: '高收益', full: '全部·拿满积分', desc: '跟随上游默认，执行全部任务（含对话/桌面类，风险更高）' }
  };

  /* ------------------------------------------------------------------ *
   * 时间 / 文本 / 校验
   * ------------------------------------------------------------------ */
  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  /** 北京时间（UTC+8）日期 YYYY-MM-DD；todayStr 用于「今日已签」徽章 */
  WB.beijingToday = function (date) {
    var d = new Date((date ? date.getTime() : Date.now()) + 8 * 3600 * 1000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  };

  /** 北京时间完整时间串 YYYY-MM-DD HH:MM:SS */
  WB.beijingNow = function (date) {
    var d = new Date((date ? date.getTime() : Date.now()) + 8 * 3600 * 1000);
    return (
      d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
      ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds())
    );
  };

  /** 北京时间分钟精度 YYYY-MM-DD HH:MM（rtUpdated 格式） */
  WB.beijingMinute = function (date) {
    return WB.beijingNow(date).slice(0, 16);
  };

  WB.isPhone = function (s) {
    return /^1[3-9]\d{9}$/.test(String(s || '').trim());
  };

  /** 脱敏：11 位手机号显示 前3****后4；其它标识原样保留（由调用方决定是否显示） */
  WB.maskPhone = function (phone) {
    var s = String(phone || '').trim();
    if (WB.isPhone(s)) return s.slice(0, 3) + '****' + s.slice(7);
    return s;
  };

  WB.escapeHtml = function (value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  /**
   * 仓库地址归一化：接受 owner/name、完整 GitHub URL（含 .git / 尾斜杠 / 首尾空白）、
   * SSH 形式 git@github.com:owner/name.git 或 ssh://git@github.com/owner/name.git。
   * 返回 {owner, repo}；无法识别返回 null。
   */
  WB.parseRepoInput = function (input) {
    var s = String(input || '').trim();
    if (!s) return null;
    s = s.replace(/^ssh:\/\/git@github\.com\//i, '');
    s = s.replace(/^git@github\.com:/i, '');
    s = s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '');
    s = s.replace(/[?#].*$/, '');
    s = s.replace(/\/+$/, '');
    s = s.replace(/\.git$/i, '');
    var parts = s.split('/');
    if (parts.length !== 2) return null;
    var owner = parts[0].trim();
    var repo = parts[1].trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    if (/^\.+$/.test(owner) || /^\.+$/.test(repo)) return null;
    return { owner: owner, repo: repo };
  };

  /** 生成浏览器内随机标识（crypto 可用时优先，否则退化为时间戳 + 随机数） */
  WB.randomId = function (prefix) {
    var bytes = new Uint8Array(5);
    if (global.crypto && global.crypto.getRandomValues) {
      global.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    var hex = Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    return (prefix || 'acc') + '-' + hex;
  };

  /**
   * 运行器标签归一化：接受数组或逗号分隔字符串。
   * 返回标签数组；任何标签不合法返回 null。与 workbuddy-auto/server.js 的 normalizeRunner 同规则。
   */
  WB.normalizeRunner = function (input) {
    var arr;
    if (Array.isArray(input)) arr = input.map(function (s) { return String(s).trim(); });
    else arr = String(input || '').split(',').map(function (s) { return s.trim(); });
    arr = arr.filter(Boolean);
    if (!arr.length) return null;
    if (arr.length > 8) return null;
    if (arr.some(function (l) { return !/^[A-Za-z0-9._-]+$/.test(l) || l.length > 64; })) return null;
    return arr;
  };

  WB.shardNameOk = function (name) {
    return /^[a-z0-9][a-z0-9-]{0,19}$/.test(String(name || ''));
  };

  /* ------------------------------------------------------------------ *
   * Base64（UTF-8 安全）
   * ------------------------------------------------------------------ */
  WB.utf8ToBase64 = function (str) {
    var bytes = new TextEncoder().encode(String(str));
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  };

  WB.base64ToUtf8 = function (b64) {
    var raw = String(b64 || '').replace(/\s+/g, '');
    var bin = atob(raw);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  };

  /* ------------------------------------------------------------------ *
   * 数据结构归一化
   * ------------------------------------------------------------------ */
  WB.defaultShardEntry = function () {
    return {
      name: 'default',
      label: '默认（GitHub 托管）',
      runner: ['ubuntu-latest'],
      enabled: true,
      workflow: 'workbuddy.yml',
      pool: 'pool.json',
      lastRun: 'last-run.json'
    };
  };

  WB.poolRel = function (sh) {
    return (sh && sh.pool) || (sh && sh.name === 'default' ? 'pool.json' : 'pools/' + sh.name + '.json');
  };

  WB.lastRunRel = function (sh) {
    return (sh && sh.lastRun) || (sh && sh.name === 'default' ? 'last-run.json' : 'last-runs/' + sh.name + '.json');
  };

  WB.workflowOf = function (sh) {
    return (sh && sh.workflow) || (sh && sh.name === 'default' ? 'workbuddy.yml' : 'workbuddy-shard-' + sh.name + '.yml');
  };

  function normalizeShard(raw, name) {
    var sh = raw && typeof raw === 'object' ? raw : {};
    var n = String(sh.name || name);
    var runner = WB.normalizeRunner(sh.runner) || ['ubuntu-latest'];
    return {
      name: n,
      label: String(sh.label || (n === 'default' ? '默认（GitHub 托管）' : n)).slice(0, 40),
      runner: runner,
      enabled: sh.enabled !== false,
      workflow: sh.workflow || (n === 'default' ? 'workbuddy.yml' : 'workbuddy-shard-' + n + '.yml'),
      pool: sh.pool || (n === 'default' ? 'pool.json' : 'pools/' + n + '.json'),
      lastRun: sh.lastRun || (n === 'default' ? 'last-run.json' : 'last-runs/' + n + '.json'),
      created: sh.created || '',
      nameFixed: n
    };
  }

  /** 归一化 shards.json：default 分片隐式存在（文件缺失或未登记时补齐） */
  WB.normalizeShards = function (data) {
    var reg = data && typeof data === 'object' ? data : {};
    var src = reg.shards && typeof reg.shards === 'object' ? reg.shards : {};
    var out = { version: 1, shards: {}, updated: reg.updated || '' };
    if (!src.default) src = Object.assign({ default: WB.defaultShardEntry() }, src);
    Object.keys(src).forEach(function (k) {
      if (!src[k] || typeof src[k] !== 'object') return;
      out.shards[k] = normalizeShard(src[k], k);
    });
    if (!out.shards.default) out.shards.default = normalizeShard(WB.defaultShardEntry(), 'default');
    return out;
  };

  /** 有序分片列表：default 在最前，其余按名称 */
  WB.shardList = function (reg) {
    var shards = reg && reg.shards ? reg.shards : {};
    return Object.keys(shards)
      .sort(function (a, b) {
        if (a === 'default') return -1;
        if (b === 'default') return 1;
        return a.localeCompare(b);
      })
      .map(function (k) { return shards[k]; });
  };

  WB.normalizePool = function (data) {
    var d = data && typeof data === 'object' ? data : {};
    var accounts = d.accounts && typeof d.accounts === 'object' && !Array.isArray(d.accounts) ? d.accounts : {};
    return { version: 1, updated: d.updated || '', accounts: accounts };
  };

  /** 分片账号计数 */
  WB.poolCount = function (pool) {
    return pool && pool.accounts ? Object.keys(pool.accounts).length : 0;
  };

  /** 去重后的可写分片登记表（写回 shards.json 时保留 default 条目，兼容 workbuddy-auto 的读取方式） */
  WB.registryForWrite = function (reg) {
    var out = { version: 1, shards: {} };
    WB.shardList(reg).forEach(function (sh) {
      var entry = {
        name: sh.name,
        label: sh.label,
        runner: Array.isArray(sh.runner) ? sh.runner : [sh.runner],
        enabled: sh.enabled !== false,
        workflow: WB.workflowOf(sh),
        pool: WB.poolRel(sh),
        lastRun: WB.lastRunRel(sh)
      };
      if (sh.created) entry.created = sh.created;
      out.shards[sh.name] = entry;
    });
    return out;
  };

  /* ------------------------------------------------------------------ *
   * 非默认分片的 GitHub Actions 工作流模板
   * 与 workbuddy-auto/server.js 的 shardWorkflowYaml 保持一致。
   * ------------------------------------------------------------------ */
  WB.shardWorkflowYaml = function (sh) {
    var name = String(sh.name);
    var wfFile = (sh && sh.workflow) || ('workbuddy-shard-' + name + '.yml');
    var runner = Array.isArray(sh.runner) && sh.runner.length
      ? '[' + sh.runner.join(', ') + ']'
      : 'ubuntu-latest';
    return [
      'name: WorkBuddy 自动签到（' + name + '）',
      '',
      'on:',
      '  schedule:',
      '    # 北京时间 04:00 主签到 / 10:00 / 16:00 / 22:00 补跑（cron 为 UTC）',
      '    - cron: "0 20 * * *"',
      '    - cron: "0 2 * * *"',
      '    - cron: "0 8 * * *"',
      '    - cron: "0 14 * * *"',
      '  workflow_dispatch:',
      '    inputs:',
      '      force:',
      '        description: "强制运行全部账号（忽略今日已完成）"',
      '        required: false',
      '        default: "false"',
      '      upstream_ref:',
      '        description: "上游版本（默认锁定 v74）"',
      '        required: false',
      '        default: "' + WB.DEFAULTS.upstreamRef + '"',
      '  # 中控也可以用 repository_dispatch 触发（client_payload：force / upstream_ref）。',
      '  repository_dispatch:',
      '    types: [wbc-run]',
      '',
      'permissions:',
      '  contents: write',
      '  actions: write',
      '  issues: write',
      '',
      'concurrency:',
      '  group: workbuddy-' + name,
      '  cancel-in-progress: false',
      '',
      'jobs:',
      '  checkin:',
      '    runs-on: ' + runner,
      '    timeout-minutes: 120',
      '    env:',
      '      TZ: Asia/Shanghai',
      '      WORKBUDDY_NOTIFY: "0"',
      '      WORKBUDDY_MP_GAP: "45"',
      '      WORKBUDDY_TIMEOUT: "5400"',
      '      WORKBUDDY_SHARD: "' + name + '"',
      "      WORKBUDDY_FORCE: ${{ inputs.force || github.event.client_payload.force || 'false' }}",
      '      WORKFLOW_SHARD: "' + name + '"',
      '      WORKFLOW_FILE: "' + wfFile + '"',
      '    steps:',
      '      - name: 拉取账号池与本仓库',
      '        uses: actions/checkout@v4',
      '',
      '      - name: 预检（决定是否需要运行）',
      '        id: gate',
      '        run: python3 gate.py',
      '',
      '      - name: 拉取上游 WorkBuddy-Daily（锁定版本）',
      "        if: steps.gate.outputs.run == 'true'",
      '        uses: actions/checkout@v4',
      '        with:',
      '          repository: L0NE-6/WorkBuddy-Daily',
      "          ref: ${{ inputs.upstream_ref || github.event.client_payload.upstream_ref || vars.UPSTREAM_REF || '" + WB.DEFAULTS.upstreamRef + "' }}",
      '          path: upstream',
      '          persist-credentials: false',
      '',
      '      - name: 安装 Python',
      "        if: steps.gate.outputs.run == 'true'",
      '        uses: actions/setup-python@v5',
      '        with:',
      '          python-version: "3.11"',
      '',
      '      - name: 安装依赖',
      "        if: steps.gate.outputs.run == 'true'",
      '        run: pip install -r upstream/requirements.txt',
      '',
      '      - name: 执行签到',
      "        if: steps.gate.outputs.run == 'true'",
      '        env:',
      '          WORKBUDDY_RUN_MODE: ${{ steps.gate.outputs.mode }}',
      '        run: python runner.py',
      '',
      '      - name: 提交令牌与运行记录',
      "        if: always() && steps.gate.outputs.run == 'true'",
      '        run: |',
      '          git config user.name "workbuddy-bot"',
      '          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
      '          if [ ! -f .runner/pending/index.json ]; then',
      '            echo "没有待提交数据"',
      '            exit 0',
      '          fi',
      '          for attempt in 1 2 3 4; do',
      '            git fetch origin main',
      '            git reset --hard FETCH_HEAD',
      '            python3 commit_state.py',
      '            git add -A',
      '            if git diff --cached --quiet; then',
      '              echo "无变更"',
      '              exit 0',
      '            fi',
      '            git commit -m "chore: sync tokens and run record [$WORKBUDDY_SHARD] [skip ci]"',
      '            if git push origin HEAD:main; then',
      '              echo "已推送"',
      '              exit 0',
      '            fi',
      '            sleep 3',
      '          done',
      '          echo "推送失败"',
      '          exit 1',
      '',
      '      - name: 自动停用与跳过通知',
      '        if: always()',
      '        env:',
      '          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
      '        run: python3 autostop.py',
      ''
    ].join('\n');
  };

  /* ------------------------------------------------------------------ *
   * GitHub API 错误与提示
   * ------------------------------------------------------------------ */
  function GhError(message, status, data) {
    this.name = 'GhError';
    this.message = message;
    this.status = status || 0;
    this.data = data || null;
    if (Error.captureStackTrace) Error.captureStackTrace(this, GhError);
  }
  GhError.prototype = Object.create(Error.prototype);
  GhError.prototype.constructor = GhError;
  WB.GhError = GhError;

  function friendlyMessage(status, data) {
    var raw = data && typeof data === 'object' && data.message ? String(data.message) : '';
    if (status === 0) return '网络请求失败（请检查网络连接；离线时仅能查看外壳页面）';
    if (status === 401) return '令牌无效或已过期，请检查 GitHub PAT 是否正确、是否过期';
    if (status === 403) {
      if (/rate limit/i.test(raw)) {
        return '已触发 GitHub API 限流，请稍后再试（响应头会给出恢复时间）' + (raw ? '（GitHub 原文：' + raw + '）' : '');
      }
      return '权限不足（HTTP 403）：需要对该私有仓库具备 Contents 读写；创建/更新工作流文件还需要 Workflows 读写；触发运行需要 Actions 读写（或用 repository_dispatch）' +
        '（GitHub 原文：' + (raw || '（空）') + '）';
    }
    if (status === 404) {
      return '找不到资源（仓库、分支或文件不存在，或令牌无权访问该私有仓库）（GitHub 原文：' + (raw || '（空）') + '）';
    }
    if (status === 409) return '内容冲突（文件已被其它操作修改），请重试';
    if (status === 422) return '请求被拒绝（HTTP 422）' + (raw ? '：' + raw : '，常见原因：文件已存在/缺少 sha、工作流未定义某个 input、分支保护');
    if (status === 429) return '请求过于频繁，请稍后再试';
    if (status >= 500) return 'GitHub 服务暂时不可用（HTTP ' + status + '），请稍后再试';
    return 'GitHub 请求失败（HTTP ' + status + '）' + (raw ? '：' + raw : '');
  }

  function errOf(e) {
    if (!e) return '未知错误';
    return e.message ? String(e.message) : String(e);
  }

  /* ------------------------------------------------------------------ *
   * GitHub REST 客户端
   * ------------------------------------------------------------------ */
  function GhClient(cfg, token) {
    this.cfg = {
      owner: String(cfg.owner || '').trim(),
      repo: String(cfg.repo || '').trim(),
      branch: String(cfg.branch || 'main').trim() || 'main'
    };
    this.token = String(token || '').trim();
  }

  GhClient.prototype._url = function (path) {
    return (
      '/repos/' + encodeURIComponent(this.cfg.owner) + '/' + encodeURIComponent(this.cfg.repo) + path
    );
  };

  GhClient.prototype._contentsPath = function (filePath) {
    var encoded = String(filePath)
      .split('/')
      .map(function (seg) { return encodeURIComponent(seg); })
      .join('/');
    return this._url('/contents/' + encoded);
  };

  /**
   * 通用请求：非 2xx 抛出 GhError（带友好提示）。
   * 令牌仅放在 Authorization 请求头中，不写日志、不进 URL。
   */
  GhClient.prototype.request = async function (method, apiPath, body) {
    var headers = {
      Authorization: 'Bearer ' + this.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    var init = { method: method, headers: headers, cache: 'no-store' };
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    var res;
    try {
      res = await fetch('https://api.github.com' + apiPath, init);
    } catch (e) {
      throw new GhError(friendlyMessage(0, null), 0, null);
    }
    var text = '';
    try {
      text = await res.text();
    } catch (e) {
      text = '';
    }
    var data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = text; }
    }
    if (!res.ok) {
      throw new GhError(friendlyMessage(res.status, data), res.status, data);
    }
    return data;
  };

  /** 校验仓库可访问并返回仓库信息（同时验证令牌、仓库名、分支存在性） */
  GhClient.prototype.getRepo = async function () {
    var repo = await this.request('GET', this._url(''));
    if (!repo || typeof repo !== 'object') throw new GhError('仓库信息读取失败', 500, null);
    return repo;
  };

  /** 当前令牌所属账号（GET /user）——用于连接自检提示 */
  GhClient.prototype.getUser = async function () {
    var user = await this.request('GET', '/user');
    if (!user || typeof user !== 'object') throw new GhError('令牌账号信息读取失败', 500, null);
    return user;
  };

  /** 令牌可见仓库列表（GET /user/repos），用于连接页的仓库选择器 */
  GhClient.prototype.listMyRepos = async function () {
    var data = await this.request(
      'GET',
      '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member'
    );
    if (!Array.isArray(data)) throw new GhError('仓库列表读取失败', 500, null);
    return data;
  };

  /** 探测分支是否存在（GET /repos/{o}/{r}/branches/{branch}）；404 返回 null */
  GhClient.prototype.getBranch = async function (branch) {
    try {
      var data = await this.request(
        'GET',
        this._url('/branches/' + encodeURIComponent(String(branch || '')))
      );
      return data && typeof data === 'object' ? data : null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };

  /** 读取 contents API 中的文件；不存在返回 {exists:false}，其它错误抛出 */
  GhClient.prototype.getFile = async function (filePath) {
    var data;
    try {
      data = await this.request(
        'GET',
        this._contentsPath(filePath) + '?ref=' + encodeURIComponent(this.cfg.branch)
      );
    } catch (e) {
      if (e.status === 404) return { exists: false, sha: null, text: '' };
      throw e;
    }
    if (Array.isArray(data)) throw new GhError('路径是目录而不是文件：' + filePath, 400, null);
    if (!data || typeof data.content !== 'string' || data.encoding !== 'base64') {
      throw new GhError('无法读取文件内容（可能超过 1MB）：' + filePath, 500, null);
    }
    return { exists: true, sha: data.sha, text: WB.base64ToUtf8(data.content) };
  };

  /** 读取并解析 JSON；不存在返回 {exists:false, json:null} */
  GhClient.prototype.getJson = async function (filePath) {
    var file = await this.getFile(filePath);
    if (!file.exists) return { exists: false, sha: null, json: null };
    var json = null;
    try {
      json = JSON.parse(file.text);
    } catch (e) {
      throw new GhError('仓库中的 ' + filePath + ' 不是有效的 JSON', 500, null);
    }
    return { exists: true, sha: file.sha, json: json };
  };

  /**
   * 写入文本文件（新建或更新）。
   * 规则：先 GET 拿 sha，PUT 时带上；遇到 409/422 冲突时重新读取重试一次（共两次尝试）。
   */
  GhClient.prototype.putFile = async function (filePath, text, message) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      var cur = await this.getFile(filePath);
      var body = {
        message: message,
        content: WB.utf8ToBase64(text),
        branch: this.cfg.branch
      };
      if (cur.exists && cur.sha) body.sha = cur.sha;
      try {
        return await this.request('PUT', this._contentsPath(filePath), body);
      } catch (e) {
        lastErr = e;
        if ((e.status === 409 || e.status === 422) && attempt === 0) continue;
        throw e;
      }
    }
    throw lastErr;
  };

  /**
   * 删除文件；文件不存在视为成功（deleted:false）。
   * 删除同样先 GET 拿最新 sha。
   */
  GhClient.prototype.deleteFile = async function (filePath, message) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      var cur = await this.getFile(filePath);
      if (!cur.exists) return { deleted: false };
      try {
        var res = await this.request('DELETE', this._contentsPath(filePath), {
          message: message,
          sha: cur.sha,
          branch: this.cfg.branch
        });
        return { deleted: true, res: res };
      } catch (e) {
        lastErr = e;
        if ((e.status === 409 || e.status === 422) && attempt === 0) continue;
        throw e;
      }
    }
    throw lastErr;
  };

  /**
   * 对 JSON 文件做「读取 → 修改 → 写回」。
   * mutate(base) 接收解析后的 JSON（文件不存在时为 null），返回：
   *   { value: <要写回的对象>, unchanged: true }  → 不写
   *   { value: <要写回的对象> }                    → 写回（自动补全 updated 由调用方处理）
   * mutate 抛出的普通 Error 会原样冒泡（业务校验失败）。
   * 遇到 409/422 冲突时重新读取并重新执行 mutate，最多两次写入尝试。
   */
  GhClient.prototype.updateJsonFile = async function (filePath, message, mutate) {
    var lastErr = null;
    for (var attempt = 0; attempt < 2; attempt++) {
      var cur = await this.getFile(filePath);
      var base = null;
      if (cur.exists) {
        try {
          base = JSON.parse(cur.text);
        } catch (e) {
          throw new GhError('仓库中的 ' + filePath + ' 不是有效的 JSON', 500, null);
        }
      }
      var result = mutate(base);
      if (!result || result.unchanged) {
        return { changed: false, value: result ? result.value : null };
      }
      var body = {
        message: message,
        content: WB.utf8ToBase64(JSON.stringify(result.value, null, 2) + '\n'),
        branch: this.cfg.branch
      };
      if (cur.exists && cur.sha) body.sha = cur.sha;
      try {
        var res = await this.request('PUT', this._contentsPath(filePath), body);
        return { changed: true, value: result.value, commit: res && res.commit ? res.commit.sha : '' };
      } catch (e) {
        lastErr = e;
        if ((e.status === 409 || e.status === 422) && attempt === 0) continue;
        throw e;
      }
    }
    throw lastErr;
  };

  /** 启用被停用的工作流（需要 Actions 写权限；已启用时 GitHub 也返回成功） */
  GhClient.prototype.enableWorkflow = async function (workflowFile) {
    var wf = encodeURIComponent(workflowFile);
    await this.request('PUT', this._url('/actions/workflows/' + wf + '/enable'));
    return true;
  };

  /**
   * 触发 workflow_dispatch（返回 204 时 data 为 null）。
   * 签到工作流在今日全部完成后会自我停用，所以触发前先尝试启用；
   * 若仍因工作流刚被停用而返回 409/422/403，则稍后重新启用再重试一次。
   */
  GhClient.prototype.dispatchWorkflow = async function (workflowFile, inputs) {
    var wf = encodeURIComponent(workflowFile);
    var body = { ref: this.cfg.branch, inputs: inputs };
    try {
      await this.enableWorkflow(workflowFile);
    } catch (e) {
      /* 启用失败不在这里抛出：已启用但 PAT 无 Actions 写权限时仍可直接 dispatch，失败交由下面统一处理 */
    }
    try {
      await this.request('POST', this._url('/actions/workflows/' + wf + '/dispatches'), body);
    } catch (e) {
      if (!e || [403, 409, 422].indexOf(e.status) < 0) throw e;
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
      try {
        await this.enableWorkflow(workflowFile);
      } catch (e2) {
        /* 保留下面重试 dispatch 的报错 */
      }
      await this.request('POST', this._url('/actions/workflows/' + wf + '/dispatches'), body);
    }
    return true;
  };

  /**
   * 触发 repository_dispatch 事件（POST /repos/{o}/{r}/dispatches）。
   * 工作流不存在该 event_type 时 GitHub 也会返回 204，不会报错——由调用方轮询确认是否出现新运行。
   * fine-grained PAT 只需 Contents 写权限即可触发该端点，是 workflow_dispatch 403 时的回退通道。
   */
  GhClient.prototype.repositoryDispatch = async function (eventType, payload) {
    await this.request('POST', this._url('/dispatches'), {
      event_type: eventType,
      client_payload: payload || {}
    });
    return true;
  };

  /**
   * 触发失败时的权限探测（只读，结构化返回 status + 原始 message；不返回令牌内容）。
   * - user:  GET /user（令牌账号）
   * - repo:  GET /repos/{o}/{r}（含 permissions 的 pull/push/admin）
   * - actions: GET /repos/{o}/{r}/actions/workflows?per_page=1（Actions 读）
   */
  GhClient.prototype.probePermissions = async function () {
    var t = String(this.token || '');
    var m = /^([A-Za-z]+(?:_[A-Za-z]+)*_)/.exec(t);
    var out = {
      token: { prefix: m ? m[1] : '', length: t.length },
      user: null,
      repo: null,
      actions: null
    };
    async function probe(fn) {
      try {
        var data = await fn();
        return { status: 200, ok: true, data: data || null, message: '', raw: '' };
      } catch (e) {
        return {
          status: (e && e.status) || 0,
          ok: false,
          data: null,
          message: errOf(e),
          raw: e && e.data && e.data.message ? String(e.data.message) : ''
        };
      }
    }
    var self = this;
    var me = await probe(function () { return self.getUser(); });
    out.user = {
      status: me.status,
      ok: me.ok,
      login: me.data && me.data.login ? String(me.data.login) : '',
      message: me.message,
      raw: me.raw
    };
    var repo = await probe(function () { return self.getRepo(); });
    out.repo = {
      status: repo.status,
      ok: repo.ok,
      full_name: repo.data && repo.data.full_name ? String(repo.data.full_name) : '',
      private: !!(repo.data && repo.data.private),
      permissions: (repo.data && repo.data.permissions) || null,
      message: repo.message,
      raw: repo.raw
    };
    var act = await probe(function () {
      return self.request('GET', self._url('/actions/workflows?per_page=1'));
    });
    out.actions = {
      status: act.status,
      ok: act.ok,
      total: act.data && typeof act.data.total_count === 'number' ? act.data.total_count : null,
      message: act.message,
      raw: act.raw
    };
    return out;
  };

  /** 查询某个工作流最近一次运行（GET actions/workflows/{file}/runs） */
  GhClient.prototype.latestRun = async function (workflowFile) {
    var wf = encodeURIComponent(workflowFile);
    var data = await this.request(
      'GET',
      this._url('/actions/workflows/' + wf + '/runs?per_page=1')
    );
    var runs = data && Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    return runs[0] || null;
  };

  /** 列出某个工作流最近的若干次运行（GET actions/workflows/{file}/runs） */
  GhClient.prototype.listRuns = async function (workflowFile, perPage) {
    var wf = encodeURIComponent(workflowFile);
    var n = Math.max(1, Math.min(30, perPage || 5));
    var data = await this.request(
      'GET',
      this._url('/actions/workflows/' + wf + '/runs?per_page=' + n)
    );
    return data && Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
  };

  /** 某次运行的 job 列表（GET actions/runs/{id}/jobs） */
  GhClient.prototype.listRunJobs = async function (runId) {
    var data = await this.request(
      'GET',
      this._url('/actions/runs/' + encodeURIComponent(String(runId)) + '/jobs')
    );
    return data && Array.isArray(data.jobs) ? data.jobs : [];
  };

  /** 某个 job 的日志纯文本（GET actions/jobs/{id}/logs，GitHub 会 302 到日志下载地址，fetch 自动跟随） */
  GhClient.prototype.getJobLog = async function (jobId) {
    var data = await this.request(
      'GET',
      this._url('/actions/jobs/' + encodeURIComponent(String(jobId)) + '/logs')
    );
    return typeof data === 'string' ? data : '';
  };

  /**
   * 根据工作流文件选择 repository_dispatch 事件类型：
   * 登录工作流（文件名含 login）→ wbc-login；签到工作流 → wbc-run。
   */
  WB.dispatchEventType = function (workflowFile) {
    return /login/.test(String(workflowFile || '')) ? 'wbc-login' : 'wbc-run';
  };

  /**
   * 构造 workflow_dispatch 的 inputs。
   * - 默认分片：workbuddy.yml 定义了 shard / runner / force / upstream_ref，全部传入；
   *   其中 runner 必须是 JSON 数组字符串（如 ["ubuntu-latest"]）。
   * - 非默认分片：生成的 workbuddy-shard-<name>.yml 只定义了 force / upstream_ref，
   *   shard 与 runner 已固化在工作流内；若多传未定义的 input，GitHub 会返回 422。
   */
  WB.buildDispatchInputs = function (sh, force, upstreamRef) {
    var inputs = {
      force: force ? 'true' : 'false',
      upstream_ref: String(upstreamRef || WB.DEFAULTS.upstreamRef)
    };
    if (sh.name === 'default') {
      inputs.shard = 'default';
      inputs.runner = JSON.stringify(Array.isArray(sh.runner) && sh.runner.length ? sh.runner : ['ubuntu-latest']);
    }
    return inputs;
  };

  /** 账号展示名：脱敏手机号；没有手机号时用备注或内部标识 */
  WB.accountTitle = function (key, acc) {
    var phone = acc && acc.phone ? acc.phone : key;
    if (WB.isPhone(phone)) return WB.maskPhone(phone);
    var label = acc && acc.label ? String(acc.label) : '';
    var id = WB.maskPhone(phone) || '未命名账号';
    return label ? id + '（' + label + '）' : id;
  };

  /** 提交信息里使用的短标识（只含脱敏信息，绝不含令牌） */
  WB.accountTag = function (key, acc) {
    var phone = acc && acc.phone ? acc.phone : key;
    return WB.isPhone(phone) ? WB.maskPhone(phone) : String(phone);
  };

  WB.GhError = GhError;
  WB.GhClient = GhClient;
})(typeof window !== 'undefined' ? window : globalThis);
