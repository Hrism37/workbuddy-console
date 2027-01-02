/*
 * WorkBuddy 中控 — 前端应用逻辑（vanilla JS，无框架、无构建）
 * 所有数据操作用户自己的私有仓库，通过 GitHub REST API 直连完成。
 * PAT 与连接配置只存本机 localStorage（键 wbc.pat.v1 / wbc.cfg.v1），
 * 绝不写入仓库、不拼进 URL、不打印到控制台。
 *
 * 账号登录（短信验证码）不走浏览器直连 WorkBuddy 接口（对方无 CORS 头），
 * 而是 dispatch 私有仓库的 .github/workflows/workbuddy-login.yml，由 Actions 执行。
 */
(function () {
  'use strict';

  var WB = window.WB;
  var LS_CFG = 'wbc.cfg.v1';
  var LS_PAT = 'wbc.pat.v1';
  var MAX_PER_SHARD = WB.DEFAULTS.maxAccountsPerShard;
  var LOGIN_WORKFLOW = 'workbuddy-login.yml';
  var LOGIN_WORKFLOW_PATH = '.github/workflows/' + LOGIN_WORKFLOW;
  var LOGIN_SESSION_PATH = 'login-session.json';
  var POLL_INTERVAL = 5000;
  var POLL_LIMIT = 180000;
  // 账号卡片的 data-key 用临时句柄（不把真实手机号写进 DOM）
  var keyHandles = {};

  function browserBlank() {
    return {
      stage: 'idle',
      session: '',
      shard: '',
      label: '',
      authUrl: '',
      message: '',
      msgType: '',
      maskedOwner: '',
      expiresAt: '',
      expiresAtEpoch: 0,
      runUrl: '',
      pollTimer: 0,
      gen: 0,
      qrUrl: '',
      successFinalized: false
    };
  }

  /* ------------------------------------------------------------------ *
   * 状态
   * ------------------------------------------------------------------ */
  var state = {
    cfg: {
      owner: WB.DEFAULTS.owner,
      repo: WB.DEFAULTS.repo,
      branch: 'main',
      branchExplicit: false,
      upstreamRef: WB.DEFAULTS.upstreamRef
    },
    token: '',
    connected: false,
    connecting: false,
    busy: false,
    client: null,
    repoInfo: null,
    shards: null,
    pools: {},
    poolErrors: {},
    poolMissing: {},
    today: WB.beijingToday(),
    connError: '',
    notice: '',
    diagLines: [],
    fileCheck: null,
    repos: [],
    sms: { stage: 'idle', phone: '', shard: '', label: '', sent: false, msg: '', msgType: '', runUrl: '', resendAt: 0 },
    browser: browserBlank(),
    runMsg: '',
    runMsgType: '',
    triggerDiag: null
  };

  /* ------------------------------------------------------------------ *
   * 小工具
   * ------------------------------------------------------------------ */
  function $(id) {
    return document.getElementById(id);
  }

  function h(value) {
    return WB.escapeHtml(value);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function errText(e) {
    if (!e) return '未知错误';
    return e.message ? String(e.message) : String(e);
  }

  var toastTimer = null;
  var resendTimer = null;
  function toast(message, type) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast show ' + (type || 'info');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = 'toast';
    }, type === 'bad' ? 7000 : 4200);
  }

  function parseRepoFull(text) {
    return WB.parseRepoInput(text);
  }

  function beijingToday() {
    return WB.beijingToday();
  }

  /* ------------------------------------------------------------------ *
   * localStorage（PAT 与连接配置；其它一律不持久化）
   * ------------------------------------------------------------------ */
  function loadCfgFromStorage() {
    try {
      var raw = localStorage.getItem(LS_CFG);
      if (!raw) return;
      var cfg = JSON.parse(raw);
      if (cfg && typeof cfg === 'object') {
        if (typeof cfg.owner === 'string' && cfg.owner) state.cfg.owner = cfg.owner;
        if (typeof cfg.repo === 'string' && cfg.repo) state.cfg.repo = cfg.repo;
        if (typeof cfg.branch === 'string' && cfg.branch) state.cfg.branch = cfg.branch;
        state.cfg.branchExplicit = cfg.branchExplicit === true;
        if (typeof cfg.upstreamRef === 'string' && cfg.upstreamRef) state.cfg.upstreamRef = cfg.upstreamRef;
      }
    } catch (e) {
      /* localStorage 不可用或内容损坏：按未保存处理 */
    }
  }

  function saveCfgToStorage() {
    try {
      localStorage.setItem(LS_CFG, JSON.stringify({
        owner: state.cfg.owner,
        repo: state.cfg.repo,
        branch: state.cfg.branch,
        branchExplicit: !!state.cfg.branchExplicit,
        upstreamRef: state.cfg.upstreamRef
      }));
    } catch (e) { /* 忽略存储失败 */ }
  }

  function loadPatFromStorage() {
    try {
      return localStorage.getItem(LS_PAT) || '';
    } catch (e) {
      return '';
    }
  }

  function savePatToStorage(pat) {
    try {
      if (pat) localStorage.setItem(LS_PAT, pat);
      else localStorage.removeItem(LS_PAT);
    } catch (e) { /* 忽略存储失败 */ }
  }

  function clearSmsState() {
    state.sms = { stage: 'idle', phone: '', shard: '', label: '', sent: false, msg: '', msgType: '', runUrl: '', resendAt: 0 };
    if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
  }

  function clearCreds(askConfirm) {
    if (askConfirm) {
      if (!confirm('将清除本机浏览器中保存的 PAT 与连接配置并断开连接；仓库里的文件不受影响。确认清除？')) return;
    }
    savePatToStorage('');
    try { localStorage.removeItem(LS_CFG); } catch (e) { /* ignore */ }
    state.token = '';
    state.client = null;
    state.connected = false;
    state.repoInfo = null;
    state.shards = null;
    state.pools = {};
    state.poolErrors = {};
    state.poolMissing = {};
    state.connError = '';
    state.notice = '';
    state.diagLines = [];
    state.fileCheck = null;
    state.triggerDiag = null;
    state.repos = [];
    state.cfg.branchExplicit = false;
    state.runMsg = '';
    state.runMsgType = '';
    clearSmsState();
    resetBrowserState();
    var patInput = $('inpPat');
    if (patInput) patInput.value = '';
    var branchInput = $('inpBranch');
    if (branchInput) branchInput.value = '';
    var repoPickWrap = $('repoPickWrap');
    if (repoPickWrap) repoPickWrap.hidden = true;
    render();
    toast('已清除本机保存的凭据', 'ok');
  }

  /* ------------------------------------------------------------------ *
   * 连接与数据加载
   * ------------------------------------------------------------------ */
  async function connect() {
    if (state.busy || state.connecting) return;
    var token = $('inpPat').value.trim();
    var repoStr = $('inpRepo').value.trim();
    var branchInput = $('inpBranch').value.trim();
    state.connError = '';
    state.notice = '';
    state.diagLines = [];
    state.fileCheck = null;

    if (!token) {
      state.connError = '请先粘贴 GitHub PAT';
      render();
      return;
    }
    if (/\s/.test(token)) {
      state.connError = 'PAT 中不应包含空白字符，请重新复制';
      render();
      return;
    }
    var parsed = parseRepoFull(repoStr);
    if (!parsed) {
      state.connError = '仓库格式应为 owner/name 或 GitHub 链接，例如 Hrism37/workbuddy-auto';
      render();
      return;
    }

    state.connecting = true;
    render();
    try {
      var client = new WB.GhClient({
        owner: parsed.owner,
        repo: parsed.repo,
        branch: branchInput || 'main',
        upstreamRef: state.cfg.upstreamRef || WB.DEFAULTS.upstreamRef
      }, token);
      var repo = await client.getRepo();
      if (repo && repo.private === false) {
        throw new Error(
          '该仓库是公开仓库：账号池会保存 refresh_token，禁止在公开仓库使用本中控。请改用私有仓库。'
        );
      }

      // 分支自动纠正：留空 / 仅大小写不同 / 分支不存在 → 使用仓库默认分支
      var defaultBranch = String(repo.default_branch || 'main');
      var resolvedBranch = defaultBranch;
      var notice = '';
      if (branchInput) {
        if (branchInput === defaultBranch) {
          resolvedBranch = branchInput;
        } else if (branchInput.toLowerCase() === defaultBranch.toLowerCase()) {
          resolvedBranch = defaultBranch;
          notice = '已改用默认分支 ' + defaultBranch + '（原填 ' + branchInput + ' 与默认分支仅大小写不同）';
        } else {
          var branchInfo = await client.getBranch(branchInput);
          if (branchInfo) {
            resolvedBranch = branchInput;
          } else {
            resolvedBranch = defaultBranch;
            notice = '分支 ' + branchInput + ' 不存在，已改用默认分支 ' + defaultBranch;
          }
        }
      }
      client.cfg.branch = resolvedBranch;

      var cfg = {
        owner: parsed.owner,
        repo: parsed.repo,
        branch: resolvedBranch,
        branchExplicit: !!branchInput,
        upstreamRef: state.cfg.upstreamRef || WB.DEFAULTS.upstreamRef
      };
      state.cfg = cfg;
      state.notice = notice;
      state.token = token;
      state.client = client;
      state.repoInfo = repo;
      state.connected = true;
      resetBrowserState();
      saveCfgToStorage();
      savePatToStorage(token);
      $('inpPat').value = '';
      if (branchInput && resolvedBranch !== branchInput && $('inpBranch')) {
        $('inpBranch').value = resolvedBranch;
      }
      state.shards = WB.normalizeShards(null);
      try {
        await reloadAll();
      } catch (e) {
        toast('仓库数据加载失败：' + errText(e), 'bad');
      }
      if (notice) toast(notice, 'warn');
    } catch (e) {
      state.connected = false;
      state.client = null;
      state.token = '';
      state.connError = errText(e);
      await runDiagnostics(token, parsed, e);
    } finally {
      state.connecting = false;
      render();
    }
  }

  async function reloadAll() {
    if (!state.client) return;
    var client = state.client;
    var regFile = await client.getFile('shards.json');
    var reg = WB.normalizeShards(null);
    if (regFile.exists) {
      var parsed = null;
      try {
        parsed = JSON.parse(regFile.text);
      } catch (e) {
        throw new Error('仓库里的 shards.json 不是有效的 JSON，请先修复该文件');
      }
      reg = WB.normalizeShards(parsed);
    }
    if (state.client !== client) return;
    state.shards = reg;
    state.pools = {};
    state.poolErrors = {};
    state.poolMissing = {};
    var shards = WB.shardList(reg);
    await Promise.all(shards.map(function (sh) {
      return loadShardData(sh, client);
    }));
    try {
      await checkRequiredFiles(client);
    } catch (e) {
      /* 必需文件检查失败不影响主流程 */
    }
    try {
      await resumeBrowserSession();
    } catch (e) {
      /* 恢复授权会话失败不影响主流程 */
    }
  }

  async function loadShardData(sh, client) {
    var name = sh.name;
    var poolRel = WB.poolRel(sh);
    try {
      var file = await client.getFile(poolRel);
      if (state.client !== client) return;
      if (!file.exists) {
        state.pools[name] = WB.normalizePool(null);
        state.poolMissing[name] = true;
        return;
      }
      var json = null;
      try { json = JSON.parse(file.text); } catch (e) { json = null; }
      if (json === null) {
        state.pools[name] = WB.normalizePool(null);
        state.poolErrors[name] = '文件不是有效的 JSON';
        return;
      }
      state.pools[name] = WB.normalizePool(json);
      state.poolMissing[name] = false;
    } catch (e) {
      if (state.client !== client) return;
      state.pools[name] = WB.normalizePool(null);
      state.poolErrors[name] = errText(e);
    }
  }

  /* ------------------------------------------------------------------ *
   * 连接自检 / 必需文件检查 / 令牌可见仓库选择
   * ------------------------------------------------------------------ */
  async function runDiagnostics(token, parsed, primaryErr) {
    var lines = [];
    var diag = new WB.GhClient({
      owner: parsed.owner,
      repo: parsed.repo,
      branch: state.cfg.branch || 'main',
      upstreamRef: state.cfg.upstreamRef
    }, token);

    // ① 令牌属于哪个账号
    var me = null;
    try {
      me = await diag.getUser();
      lines.push({ tone: 'ok', text: '① 令牌属于账号：' + (me.login || '（未返回登录名）') });
    } catch (e) {
      lines.push({
        tone: 'bad',
        text: '① 读取令牌账号失败：' + errText(e) + (e.status === 401 ? '。令牌可能已过期或被撤销，请重新创建。' : '')
      });
    }

    // ② 目标仓库 GET 结果
    var repoStatus = primaryErr && primaryErr.status ? primaryErr.status : 0;
    try {
      var repo = await diag.getRepo();
      repoStatus = 200;
      lines.push({
        tone: 'ok',
        text: '② 仓库 ' + parsed.owner + '/' + parsed.repo + '：可访问（HTTP 200）' +
          (repo.private === false ? '（公开仓库，本中控会拒绝使用）' : '')
      });
    } catch (e) {
      repoStatus = e.status || 0;
      lines.push({
        tone: 'bad',
        text: '② 仓库 ' + parsed.owner + '/' + parsed.repo + '：HTTP ' + (e.status || '网络失败') +
          '（' + errText(e) + '）'
      });
    }

    // ③ 令牌可见仓库里有没有名字相近的
    var repos = null;
    try {
      repos = await diag.listMyRepos();
    } catch (e) {
      lines.push({ tone: 'warn', text: '③ 无法列出令牌可见的仓库：' + errText(e) });
    }
    if (repos) {
      var want = (parsed.owner + '/' + parsed.repo).toLowerCase();
      var near = repos.filter(function (r) {
        var full = String((r && r.full_name) || '').toLowerCase();
        return /workbuddy|workbody/.test(full) || full === want;
      });
      if (near.length) {
        lines.push({
          tone: 'warn',
          text: '③ 令牌可见的相近仓库：' + near.slice(0, 5).map(function (r) {
            return String(r.full_name || '?') + (r.private ? '（私有）' : '（公开）');
          }).join('、') + '。你是不是想选其中一个？'
        });
      } else {
        lines.push({ tone: 'warn', text: '③ 令牌可见仓库中没有名称相近（含 workbuddy / workbody）的仓库。' });
      }
    }

    // ④ 令牌账号与仓库 owner 不一致
    var meLogin = me && me.login ? String(me.login) : '';
    if (meLogin && meLogin.toLowerCase() !== parsed.owner.toLowerCase()) {
      lines.push({
        tone: 'bad',
        text: '④ 该令牌属于账号 ' + meLogin + '，看不到 ' + parsed.owner + ' 的私有仓库；请用 ' + parsed.owner +
          ' 账号创建 PAT，或在 fine-grained PAT 里勾选该仓库并给 Contents 读写。'
      });
    }

    // ⑤ 401 / 403 指引
    if (repoStatus === 401) {
      lines.push({ tone: 'bad', text: '⑤ HTTP 401：令牌无效或已过期，请重新创建 PAT 后再连接。' });
    } else if (repoStatus === 403) {
      lines.push({
        tone: 'warn',
        text: '⑤ HTTP 403：权限不足或触发限流。请确认 fine-grained PAT 已勾选该私有仓库，并授予 Contents 读写、Actions 读写（修改工作流还需 Workflows 读写）。'
      });
    }

    state.diagLines = lines;
  }

  function renderDiag() {
    var box = $('connDiag');
    var body = $('connDiagBody');
    if (!box || !body) return;
    var lines = state.diagLines || [];
    if (!lines.length) {
      box.hidden = true;
      box.open = false;
      body.innerHTML = '';
      return;
    }
    box.hidden = false;
    body.innerHTML = lines.map(function (l) {
      return '<div class="msg ' + h(l.tone || '') + '">' + h(l.text) + '</div>';
    }).join('');
    box.open = true;
  }

  /* ------------------------------------------------------------------ *
   * 触发工作流：workflow_dispatch 优先；403/404 自动回退 repository_dispatch
   * （fine-grained PAT 没有 Actions 写权限时，repository_dispatch 只需 Contents 写）
   * ------------------------------------------------------------------ */
  var FALLBACK_NO_RUN_WAIT = 45000;

  function tokenKindText(prefix) {
    if (/^github_pat_/.test(prefix || '')) return 'fine-grained PAT';
    if (/^ghp_/.test(prefix || '')) return 'classic PAT';
    if (/^gh[ousr]_/.test(prefix || '')) return '其它 GitHub 令牌';
    return '未知类型';
  }

  function triggerDiagLines(d) {
    var lines = [];
    var p = d.probe || null;
    lines.push({ tone: 'bad', text: '触发目标：' + d.workflowFile + '（回退事件 ' + d.eventType + '）' });
    if (p && p.token) {
      lines.push({
        tone: '',
        text: '令牌类型：' + tokenKindText(p.token.prefix) + '（前缀 ' + (p.token.prefix || '无') + '，长度 ' + p.token.length + '；不显示令牌内容）'
      });
    }
    if (p && p.user) {
      if (p.user.ok) {
        lines.push({ tone: 'ok', text: '令牌账号：' + (p.user.login || '（未知）') + '（GET /user → ' + p.user.status + '）' });
      } else {
        lines.push({ tone: 'bad', text: '令牌账号：GET /user 失败（HTTP ' + p.user.status + '）：' + (p.user.raw || p.user.message || '') });
      }
    }
    if (p && p.repo) {
      if (p.repo.ok) {
        var perms = p.repo.permissions || {};
        lines.push({
          tone: 'ok',
          text: '仓库 ' + (p.repo.full_name || '') + '：pull=' + (perms.pull === true) + '，push=' + (perms.push === true) +
            '，admin=' + (perms.admin === true) + '（GET repo → ' + p.repo.status + '）'
        });
      } else {
        lines.push({ tone: 'bad', text: '仓库读取：GET repo 失败（HTTP ' + p.repo.status + '）：' + (p.repo.raw || p.repo.message || '') });
      }
    }
    if (p && p.actions) {
      if (p.actions.ok) {
        lines.push({
          tone: 'ok',
          text: 'Actions 读：可用（GET actions/workflows → ' + p.actions.status +
            (p.actions.total !== null && p.actions.total !== undefined ? '，工作流数 ' + p.actions.total : '') + '）'
        });
      } else {
        lines.push({ tone: 'bad', text: 'Actions 读：不可用（GET actions/workflows → ' + p.actions.status + '）：' + (p.actions.raw || p.actions.message || '') });
      }
    }
    lines.push({ tone: 'bad', text: 'workflow_dispatch 原始报错：' + errText(d.first) });
    lines.push({ tone: 'bad', text: 'repository_dispatch（' + d.eventType + '）原始报错：' + errText(d.second) });
    var s1 = d.first && d.first.status;
    var s2 = d.second && d.second.status;
    var fine = !!(p && p.token && /^github_pat_/.test(p.token.prefix || ''));
    var conclusion;
    if (s1 === 404 && s2 === 404) {
      conclusion = '两端点都 404 → 仓库名或令牌权限不对：确认 owner/name 正确，且令牌能看到该私有仓库';
    } else if (s2 === 401) {
      conclusion = '令牌无效或已过期（401）→ 请重新创建 PAT 后再试';
    } else if (s1 === 403 && s2 === 403) {
      conclusion = '两者都 403 → 需要 Contents 读写' +
        (fine ? '（fine-grained PAT：Repository access 选中该仓库，把 Contents 设为 Read and write）' : '（classic PAT：需要 repo（私有仓库）scope）');
    } else if (s2 === 403) {
      conclusion = 'repository_dispatch 也 403 → 需要 Contents 读写' +
        (fine ? '（fine-grained PAT：把该仓库的 Contents 设为 Read and write）' : '（classic PAT：需要 repo（私有仓库）scope）');
    } else if (s2 === 404) {
      conclusion = 'repository_dispatch 也 404 → 需要 Contents 读写，并确认仓库名正确';
    } else {
      conclusion = '两端点均失败（workflow_dispatch HTTP ' + s1 + '，repository_dispatch HTTP ' + s2 + '）→ 先确保有 Contents 读写';
    }
    if (p && p.actions && !p.actions.ok && p.actions.status === 403) {
      conclusion += '；另外 Actions 读被拒（403），查看运行记录需要在令牌里加 Actions: Read';
    }
    lines.push({ tone: 'warn', text: '结论：' + conclusion });
    return lines;
  }

  function renderTriggerDiag() {
    var box = $('triggerDiagBox');
    var body = $('triggerDiagBody');
    if (!box || !body) return;
    var d = state.triggerDiag;
    if (!d) {
      box.hidden = true;
      box.open = false;
      body.innerHTML = '';
      return;
    }
    box.hidden = false;
    body.innerHTML = triggerDiagLines(d).map(function (l) {
      return '<div class="msg ' + h(l.tone || '') + '">' + h(l.text) + '</div>';
    }).join('');
    box.open = true;
  }

  /**
   * 触发工作流：
   * 1) 先 POST actions/workflows/{file}/dispatches（workflow_dispatch）；
   * 2) 若返回 403/404，自动回退 POST /dispatches（repository_dispatch，事件 wbc-login / wbc-run）；
   * 3) 回退也失败时，探测权限并把两处原始报错保存在 state.triggerDiag 里展示。
   * 返回 { workflowFile, via: 'workflow_dispatch' | 'repository_dispatch', eventType }。
   */
  async function triggerWorkflow(workflowFile, inputs) {
    var client = state.client;
    if (!client) throw new Error('连接已断开，请重新连接');
    state.triggerDiag = null;
    renderTriggerDiag();
    var firstErr = null;
    try {
      await client.dispatchWorkflow(workflowFile, inputs);
      return { workflowFile: workflowFile, via: 'workflow_dispatch', eventType: '' };
    } catch (e) {
      firstErr = e;
      if (!(e && (e.status === 403 || e.status === 404))) throw e;
    }
    var eventType = WB.dispatchEventType(workflowFile);
    var secondErr = null;
    try {
      await client.repositoryDispatch(eventType, inputs);
    } catch (e2) {
      secondErr = e2;
    }
    if (!secondErr) {
      return { workflowFile: workflowFile, via: 'repository_dispatch', eventType: eventType };
    }
    var probe = null;
    try { probe = await client.probePermissions(); } catch (e3) { probe = null; }
    state.triggerDiag = {
      workflowFile: workflowFile,
      eventType: eventType,
      first: firstErr,
      second: secondErr,
      probe: probe
    };
    renderTriggerDiag();
    var err = new Error(
      '触发 GitHub Actions 失败：workflow_dispatch 报错「' + errText(firstErr) + '」；自动回退 repository_dispatch（' +
      eventType + '）也失败「' + errText(secondErr) + '」。详见下方「触发诊断」'
    );
    err.triggerDiag = state.triggerDiag;
    throw err;
  }

  function noListenerMessage(workflowFile, eventType, path) {
    return '已用 repository_dispatch 触发，但仓库里没有工作流监听 ' + eventType + '，需要先更新私有仓库的工作流（在 ' +
      (path || ('.github/workflows/' + workflowFile)) + ' 的 on: 下加入 repository_dispatch: types: [' + eventType + ']）';
  }

  /* ------------------------------------------------------------------ *
   * 读取失败运行的真实原因：只抓关键那一行，绝不整段粘贴日志
   * ------------------------------------------------------------------ */
  var SMS_FAIL_TIP = '上一次发送可能其实已成功，若已收到短信可直接填写验证码提交。';
  var REASON_PRIMARY = /(验证码发送失败：|添加账号失败：|登录失败：|手机号格式不正确：|未知 ACTION：|WB[_:]|生成授权链接失败：|浏览器授权失败：|授权会话失败：|授权会话已过期|授权会话不存在|授权会话缺少|授权凭据校验失败：|授权成功但|授权链接已生成但|目标分片不存在：|目标分片已停用：)/;
  var REASON_SECONDARY = /(验证码已发送|登录成功：|授权成功：|该授权会话已完成)/;

  function sanitizeLogLine(line) {
    var s = String(line || '').replace(/\r/g, '').trim();
    // 去掉 Actions 行首时间戳，去掉可能的敏感令牌形态
    s = s.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, '');
    s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, '[已隐藏]');
    s = s.replace(/\bgithub_pat_[A-Za-z0-9_]+/g, '[已隐藏]');
    s = s.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[已隐藏]');
    if (s.length > 300) s = s.slice(0, 300) + '…';
    return s;
  }

  function extractRunFailureReason(logText) {
    var text = String(logText || '');
    if (!text) return '';
    var lines = text.split(/\r?\n/);
    var i;
    // 先找明确的失败原因行，再退而找结果行
    for (i = 0; i < lines.length; i++) {
      if (REASON_PRIMARY.test(lines[i])) return sanitizeLogLine(lines[i]);
    }
    for (i = 0; i < lines.length; i++) {
      if (REASON_SECONDARY.test(lines[i])) return sanitizeLogLine(lines[i]);
    }
    return '';
  }

  /**
   * 运行失败时读取该 run 的失败 job 日志，返回匹配到的那一行（读不到返回 ''）。
   * GET actions/runs/{id}/jobs → 取 conclusion 非 success 的 job → GET actions/jobs/{id}/logs。
   */
  async function fetchRunFailureReason(client, run) {
    if (!client || !run || !run.id) return '';
    var jobs = [];
    try {
      jobs = await client.listRunJobs(run.id);
    } catch (e) {
      jobs = [];
    }
    if (!Array.isArray(jobs) || !jobs.length) return '';
    var failed = jobs.filter(function (j) {
      return j && j.id && j.conclusion && j.conclusion !== 'success' && j.conclusion !== 'skipped';
    });
    var ordered = failed.length ? failed : jobs.filter(function (j) { return j && j.id; });
    for (var i = 0; i < ordered.length; i++) {
      try {
        var log = await client.getJobLog(ordered[i].id);
        var reason = extractRunFailureReason(log);
        if (reason) return reason;
      } catch (e2) { /* 单个 job 日志读不到就试下一个 */ }
    }
    return '';
  }

  function startResendCountdown() {
    if (resendTimer) {
      clearInterval(resendTimer);
      resendTimer = null;
    }
    renderSms();
    resendTimer = setInterval(function () {
      var sms = state.sms;
      if (!sms || !sms.resendAt || Date.now() >= sms.resendAt) {
        clearInterval(resendTimer);
        resendTimer = null;
        if (sms) sms.resendAt = 0;
        renderSms();
        return;
      }
      renderSms();
    }, 1000);
  }

  async function checkRequiredFiles(client) {
    var checks = [
      { path: 'shards.json', label: 'shards.json（分片注册表）' },
      { path: 'pool.json', label: 'pool.json（默认分片账号池）' },
      { path: '.github/workflows/workbuddy.yml', label: '.github/workflows/workbuddy.yml' },
      { path: '.github/workflows/workbuddy-login.yml', label: '.github/workflows/workbuddy-login.yml' }
    ];
    if (state.shards) {
      WB.shardList(state.shards).forEach(function (sh) {
        var p = WB.poolRel(sh);
        if (p !== 'pool.json' && !checks.some(function (c) { return c.path === p; })) {
          checks.push({ path: p, label: p + '（分片 ' + sh.name + ' 账号池）' });
        }
      });
    }
    var results = await Promise.all(checks.map(function (c) {
      return client.getFile(c.path).then(function (f) {
        return { path: c.path, label: c.label, exists: !!(f && f.exists) };
      }, function (e) {
        return { path: c.path, label: c.label, exists: false, error: errText(e) };
      });
    }));
    if (state.client !== client) return;
    state.fileCheck = { branch: client.cfg.branch, results: results };
    renderFileCheck();
  }

  function renderFileCheck() {
    var box = $('fileCheckBox');
    var body = $('fileCheckBody');
    var sum = $('fileCheckSummary');
    if (!box || !body) return;
    var fc = state.fileCheck;
    if (!fc) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    var missing = fc.results.filter(function (r) { return !r.exists; });
    if (sum) sum.textContent = missing.length ? '（缺 ' + missing.length + ' 项）' : '（全部 ✓）';
    body.innerHTML = fc.results.map(function (r) {
      if (r.exists) return '<div class="msg ok">✓ ' + h(r.label) + '</div>';
      return '<div class="msg bad">✗ ' + h(r.label) + ' 缺失：该文件不在分支 ' + h(fc.branch) + ' 上' +
        (r.error ? '（' + h(r.error) + '）' : '') + '</div>';
    }).join('');
  }

  async function loadRepoPicker() {
    var wrap = $('repoPickWrap');
    var sel = $('selMyRepo');
    var patInput = $('inpPat');
    if (!wrap || !sel || !patInput) return;
    var token = patInput.value.trim();
    if (!token || /\s/.test(token)) return;
    try {
      var list = await new WB.GhClient({
        owner: state.cfg.owner,
        repo: state.cfg.repo,
        branch: state.cfg.branch,
        upstreamRef: state.cfg.upstreamRef
      }, token).listMyRepos();
      if (!$('inpPat') || $('inpPat').value.trim() !== token) return; // 令牌已改，丢弃旧结果
      state.repos = list;
      if (!list.length) {
        wrap.hidden = true;
        return;
      }
      sel.innerHTML = '<option value="-1">从令牌可见仓库选择（' + list.length + ' 个）</option>' +
        list.map(function (r, i) {
          return '<option value="' + i + '">' + h(r.full_name || '') +
            (r.private ? ' · 私有' : ' · 公开') + ' · 默认分支 ' + h(r.default_branch || 'main') + '</option>';
        }).join('');
      sel.value = '-1';
      wrap.hidden = false;
    } catch (e) {
      /* 加载失败就静默隐藏，不阻塞手填 */
      state.repos = [];
      wrap.hidden = true;
    }
  }

  /* ------------------------------------------------------------------ *
   * 账号操作（每个写操作 = contents API 读 → 改 → 带 sha 写，冲突重试一次）
   * ------------------------------------------------------------------ */
  function requireShard(name) {
    var sh = state.shards && state.shards.shards ? state.shards.shards[name] : null;
    if (!sh) throw new Error('分片不存在：' + name);
    return sh;
  }

  async function accountOp(shardName, key, mutateAcc, message, okMessage) {
    var sh = requireShard(shardName);
    var res = await state.client.updateJsonFile(WB.poolRel(sh), message, function (base) {
      var pool = WB.normalizePool(base);
      var acc = pool.accounts[key];
      if (!acc) throw new Error('账号不存在（可能已被其它操作删除），请刷新后重试');
      mutateAcc(acc, pool);
      if (acc.shard && acc.shard !== shardName) {
        throw new Error('账号登记的分片是 ' + acc.shard + '，与当前分片不一致，请刷新后重试');
      }
      acc.shard = shardName;
      acc.updated = WB.beijingNow();
      pool.updated = WB.beijingNow();
      return { value: pool };
    });
    state.pools[shardName] = WB.normalizePool(res.value);
    if (res.changed) toast(okMessage, 'ok');
  }

  function setAccountMode(shardName, key, mode) {
    if (mode !== 'standard' && mode !== 'full') throw new Error('不支持的模式：' + mode);
    return withBusy(async function () {
      var pool = state.pools[shardName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      if (!acc) throw new Error('账号不存在，请刷新');
      if ((acc.mode === 'full' ? 'full' : 'standard') === mode) return;
      var tag = WB.accountTag(key, acc);
      await accountOp(
        shardName,
        key,
        function (a) { a.mode = mode; },
        'chore: 切换账号 ' + tag + ' 为' + (mode === 'full' ? '高收益' : '安全') + '模式',
        '已切换为' + (mode === 'full' ? '高收益' : '安全') + '模式'
      );
    });
  }

  function toggleAccount(shardName, key, enabled) {
    return withBusy(async function () {
      var pool = state.pools[shardName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      if (!acc) throw new Error('账号不存在，请刷新');
      if ((acc.enabled !== false) === enabled) return;
      var tag = WB.accountTag(key, acc);
      var wasSkipped = !!acc.autoSkipped;
      await accountOp(
        shardName,
        key,
        function (a) {
          a.enabled = !!enabled;
          if (enabled) {
            // 重新启用即视为恢复：清空失败计数与自动跳过标记
            delete a.autoSkipped;
            delete a.autoSkippedAt;
            delete a.autoSkipReason;
            delete a.failStreak;
            delete a.lastFailDate;
            delete a.lastFailReason;
          }
        },
        'chore: ' + (enabled ? '启用' : '停用') + '账号 ' + tag,
        enabled ? (wasSkipped ? '账号已重新启用，失败计数已清空' : '账号已启用') : '账号已停用'
      );
    });
  }

  function resumeAccount(shardName, key) {
    return withBusy(async function () {
      var pool = state.pools[shardName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      if (!acc) throw new Error('账号不存在，请刷新');
      var tag = WB.accountTag(key, acc);
      await accountOp(
        shardName,
        key,
        function (a) {
          a.enabled = true;
          delete a.autoSkipped;
          delete a.autoSkippedAt;
          delete a.autoSkipReason;
          delete a.failStreak;
          delete a.lastFailDate;
          delete a.lastFailReason;
        },
        'chore: 恢复自动跳过的账号 ' + tag,
        '账号已恢复，失败计数已清空'
      );
    });
  }

  function deleteAccount(shardName, key) {
    return withBusy(async function () {
      var sh = requireShard(shardName);
      var pool = state.pools[shardName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      var tag = acc ? WB.accountTag(key, acc) : WB.maskPhone(key);
      if (!confirm('确认从分片「' + (sh.label || shardName) + '」删除账号 ' + tag + '？此操作会立即写入仓库账号池。')) return;
      var res = await state.client.updateJsonFile(
        WB.poolRel(sh),
        'chore: 删除账号 ' + tag + '（分片 ' + shardName + '）',
        function (base) {
          var p = WB.normalizePool(base);
          if (!p.accounts[key]) return { unchanged: true, value: p };
          delete p.accounts[key];
          p.updated = WB.beijingNow();
          return { value: p };
        }
      );
      state.pools[shardName] = WB.normalizePool(res.value);
      toast(res.changed ? '账号已删除' : '账号已不存在（可能已被其它操作删除）', res.changed ? 'ok' : 'warn');
    });
  }

  function moveAccount(key, fromName, toName) {
    return withBusy(async function () {
      if (fromName === toName) return;
      var from = requireShard(fromName);
      var to = requireShard(toName);
      var pool = state.pools[fromName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      if (!acc) throw new Error('账号不存在，请刷新后重试');
      var tag = WB.accountTag(key, acc);

      // 1) 先写入目标分片：容量与重复校验在 mutate 里基于最新远端内容完成
      var moved = Object.assign({}, acc, { shard: toName });
      var targetRes = await state.client.updateJsonFile(
        WB.poolRel(to),
        'feat: 移动账号 ' + tag + ' 从分片 ' + fromName + ' 到分片 ' + toName,
        function (base) {
          var p = WB.normalizePool(base);
          if (p.accounts[key]) throw new Error('目标分片 ' + toName + ' 已有同一账号标识，无法移动');
          var count = Object.keys(p.accounts).length;
          if (count >= MAX_PER_SHARD) {
            throw new Error(
              '目标分片 ' + toName + ' 已有 ' + count + ' 个账号（每分片最多 ' + MAX_PER_SHARD +
              ' 个）。请先新建分片，或移动/删除该分片里的账号'
            );
          }
          var copy = Object.assign({}, moved, { updated: WB.beijingNow() });
          p.accounts[key] = copy;
          p.updated = WB.beijingNow();
          return { value: p };
        }
      );
      state.pools[toName] = WB.normalizePool(targetRes.value);

      // 2) 再从源分片移除；失败则尽力回滚目标分片
      try {
        var srcRes = await state.client.updateJsonFile(
          WB.poolRel(from),
          'chore: 从分片 ' + fromName + ' 移出账号 ' + tag,
          function (base) {
            var p = WB.normalizePool(base);
            if (!p.accounts[key]) return { unchanged: true, value: p };
            delete p.accounts[key];
            p.updated = WB.beijingNow();
            return { value: p };
          }
        );
        state.pools[fromName] = WB.normalizePool(srcRes.value);
      } catch (e) {
        var rollbackNote = '';
        try {
          var rb = await state.client.updateJsonFile(
            WB.poolRel(to),
            'chore: 回滚移入账号 ' + tag,
            function (base) {
              var p = WB.normalizePool(base);
              if (!p.accounts[key]) return { unchanged: true, value: p };
              delete p.accounts[key];
              p.updated = WB.beijingNow();
              return { value: p };
            }
          );
          state.pools[toName] = WB.normalizePool(rb.value);
          rollbackNote = '，已回滚目标分片';
        } catch (e2) {
          rollbackNote = '；回滚也失败了，请手动检查目标分片 ' + toName + ' 是否多出该账号';
        }
        throw new Error('移出源分片失败：' + errText(e) + rollbackNote);
      }

      toast('已移动到分片 ' + toName + '（' + (to.label || toName) + '）', 'ok');
    });
  }

  /* ------------------------------------------------------------------ *
   * 短信登录：通过私有仓库 workbuddy-login.yml 完成（Actions 执行，无 CORS 问题）
   * ------------------------------------------------------------------ */
  function loginProgressText(run) {
    if (!run) return '正在触发 GitHub Actions（短信登录）…';
    var st = String(run.status || '');
    if (st === 'queued' || st === 'waiting' || st === 'pending' || st === 'requested') {
      return 'GitHub Actions 排队中（通常 1 分钟内开始）…';
    }
    if (st === 'in_progress') return 'GitHub Actions 运行中（约 1 分钟）…';
    return '正在读取 GitHub Actions 结果…';
  }

  function runFailText(run) {
    var st = String(run && run.status || '');
    var c = String(run && run.conclusion || '');
    if (st === 'completed' && c === 'failure') return '工作流执行失败';
    if (c === 'cancelled') return '工作流被取消';
    if (c === 'timed_out') return '工作流超时';
    if (c === 'skipped') return '工作流被跳过';
    if (c === 'startup_failure') return '工作流启动失败';
    return 'GitHub Actions 未完成（' + (c || st || '未知') + '）';
  }

  function pollLoginRun(inputs, onProgress) {
    return (async function () {
      var client = state.client;
      if (!client) throw new Error('连接已断开，请重新连接');
      var wfFile = await client.getFile(LOGIN_WORKFLOW_PATH);
      if (!wfFile.exists) {
        throw new Error(
          '私有仓库缺少 ' + LOGIN_WORKFLOW_PATH + '。请先把短信登录工作流加入 workbuddy-auto 仓库（见 README「短信登录」），再试'
        );
      }
      var prevId = null;
      try {
        var prev = await client.latestRun(LOGIN_WORKFLOW);
        prevId = prev ? prev.id : null;
      } catch (e) { /* 只用于区分新旧运行，失败不影响触发 */ }
      var startedAt = Date.now();
      // GitHub 的 created_at 只精确到秒，向下取整避免“同一秒创建的运行”被漏掉
      var startedSec = Math.floor(startedAt / 1000) * 1000;
      onProgress(null);
      var trigger = await triggerWorkflow(LOGIN_WORKFLOW, inputs);
      var via = trigger.via;
      var eventType = trigger.eventType || '';
      var deadline = startedAt + POLL_LIMIT;
      var found = null;
      var foundFresh = false;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL);
        if (state.client !== client) throw new Error('连接已断开，请重新连接后查看结果');
        var list = null;
        try {
          list = await client.listRuns(LOGIN_WORKFLOW, 8);
        } catch (e) {
          list = null;
        }
        if (list) {
          var fresh = [];
          var recent = [];
          for (var i = 0; i < list.length; i++) {
            var r = list[i];
            if (!r || r.id === prevId) continue;
            var created = Date.parse(r.created_at || '') || 0;
            if (created >= startedSec) fresh.push(r);
            else if (created >= startedAt - 120000) recent.push(r);
          }
          // 优先“本次触发”：created_at ≥ startedAt 的运行里取最早的一条
          if (fresh.length) {
            fresh.sort(function (a, b) {
              return ((Date.parse(a.created_at || '') || 0) - (Date.parse(b.created_at || '') || 0)) ||
                ((a.id || 0) - (b.id || 0));
            });
            found = fresh[0];
            foundFresh = true;
          } else if (!found && recent.length) {
            // 退回 −120s 窗口：取 120 秒内最新的一条
            recent.sort(function (a, b) {
              return ((Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0)) ||
                ((b.id || 0) - (a.id || 0));
            });
            found = recent[0];
          }
          if (found && foundFresh && found.status === 'completed') return found;
          onProgress(found);
          if (!fresh.length && via === 'repository_dispatch' && Date.now() - startedAt >= FALLBACK_NO_RUN_WAIT) {
            var noRun = new Error(noListenerMessage(LOGIN_WORKFLOW, eventType, LOGIN_WORKFLOW_PATH));
            noRun.listenMissing = true;
            throw noRun;
          }
        }
      }
      var err = new Error('等待 GitHub Actions 结果超时');
      err.timeout = true;
      err.run = found;
      throw err;
    })();
  }

  function smsFail(msg, type, runUrl) {
    state.sms.stage = 'failed';
    // 不清空 sms.sent，也不禁用验证码输入框：上一次发送可能其实已成功，
    // 用户手里可能还有 5 分钟内有效的验证码，必须允许直接填写提交。
    state.sms.msg = msg;
    state.sms.msgType = type || 'bad';
    state.sms.runUrl = runUrl || '';
    renderSms();
  }

  function sendSmsCode() {
    var phone = $('inpPhone').value.trim();
    var shardName = $('inpAccShard').value || 'default';
    var label = $('inpLabel').value.trim().slice(0, 40);
    var sms = state.sms;
    if (sms.stage === 'sending') return;

    if (!WB.isPhone(phone)) return smsFail('请输入正确的 11 位手机号');
    var sh = state.shards.shards[shardName];
    if (!sh) return smsFail('分片不存在：' + shardName + '，请先新建分片');
    if (sh.enabled === false) return smsFail('分片 ' + shardName + ' 已停用，请先启用或换一个分片');
    var target = state.pools[shardName] || WB.normalizePool(null);
    if (!target.accounts[phone] && WB.poolCount(target) >= MAX_PER_SHARD) {
      return smsFail('分片 ' + shardName + ' 已满（' + MAX_PER_SHARD + '/' + MAX_PER_SHARD + '）。请新建分片，或把账号移到其它分片');
    }

    sms.stage = 'sending';
    sms.sent = false;
    sms.phone = phone;
    sms.shard = shardName;
    sms.label = label;
    sms.msg = '正在后台发送验证码（不用等）：手机收到短信后可直接填写验证码并点「添加账号」。';
    sms.msgType = '';
    sms.runUrl = '';
    renderSms();

    // 后台触发并跟踪发送结果：不占用 busy，验证码输入框和「添加账号」始终可用
    var gen = (sms.gen = (sms.gen || 0) + 1);
    (async function () {
      function stale() { return state.sms !== sms || sms.gen !== gen; }
      try {
        var run = await pollLoginRun(
          { action: 'send', phone: phone, shard: shardName, label: label },
          function (r) {
            if (stale()) return;
            sms.msg = '正在后台发送验证码：' + loginProgressText(r) + '（收到短信即可直接填写）';
            renderSms();
          }
        );
        if (stale()) return;
        if (run.conclusion === 'success') {
          sms.stage = 'sent';
          sms.sent = true;
          sms.msg = '验证码已发送（5 分钟内有效），请输入短信验证码。';
          sms.msgType = 'ok';
          sms.runUrl = '';
          sms.resendAt = Date.now() + 60000;
          startResendCountdown();
          var codeEl = $('inpCode');
          if (codeEl) codeEl.focus();
          renderSms();
        } else {
          var sendReason = await fetchRunFailureReason(state.client, run);
          if (stale()) return;
          var tooFrequent = /发送太频繁/.test(sendReason);
          var sendMsg = '发送验证码失败：' + runFailText(run) + '。';
          if (sendReason) {
            sendMsg += '失败原因：' + sendReason + '。';
            if (tooFrequent) {
              sendMsg += 'WorkBuddy 官方接口限流：上一次其实已经发送成功，请先看短信；等 1–2 分钟再试，只点一次。';
            }
          } else {
            sendMsg += '常见原因：发送太频繁、手机号不可用，或登录工作流未正确配置。';
          }
          sendMsg += SMS_FAIL_TIP;
          smsFail(sendMsg, 'bad', run.html_url || '');
          if (tooFrequent) {
            sms.resendAt = Date.now() + 60000;
            startResendCountdown();
          }
        }
      } catch (e) {
        if (stale()) return;
        if (e && e.timeout) {
          sms.stage = 'sent';
          sms.sent = true;
          sms.msg = '等待 GitHub Actions 结果超时。若手机已收到验证码，可直接输入验证码并点「添加账号」；否则可稍后再点「获取验证码」。';
          sms.msgType = 'warn';
          sms.runUrl = e.run && e.run.html_url ? e.run.html_url : '';
          sms.resendAt = Date.now() + 60000;
          startResendCountdown();
          renderSms();
          return;
        }
        smsFail('发送验证码失败：' + errText(e));
      }
    })();
  }

  function loginWithSms() {
    return withBusy(async function () {
      var phone = $('inpPhone').value.trim();
      var code = $('inpCode').value.trim();
      var shardName = $('inpAccShard').value || 'default';
      var label = $('inpLabel').value.trim().slice(0, 40);
      var sms = state.sms;

      if (!WB.isPhone(phone)) return smsFail('请输入正确的 11 位手机号');
      if (!/^\d{4,8}$/.test(code)) return smsFail('请输入 4–8 位数字验证码');
      if (!state.shards.shards[shardName]) return smsFail('分片不存在：' + shardName);

      // 作废仍在后台轮询的发送任务，避免覆盖本次登录状态
      var gen = (sms.gen = (sms.gen || 0) + 1);
      sms.stage = 'logging';
      sms.msg = '正在验证并添加账号（GitHub Actions）…';
      sms.msgType = '';
      sms.runUrl = '';
      renderSms();

      var run;
      try {
        run = await pollLoginRun(
          { action: 'login', phone: phone, sms_code: code, shard: shardName, label: label },
          function (r) {
            sms.msg = r ? loginProgressText(r).replace('短信登录', '添加账号') : '正在触发 GitHub Actions（添加账号）…';
            renderSms();
          }
        );
      } catch (e) {
        if (e && e.timeout) {
          sms.msg = '等待结果超时。请到 GitHub Actions 查看 ' + LOGIN_WORKFLOW + ' 的结果，稍后点「刷新」。';
          sms.msgType = 'warn';
          sms.runUrl = e.run && e.run.html_url ? e.run.html_url : '';
          renderSms();
          return;
        }
        smsFail('添加账号失败：' + errText(e));
        return;
      }

      if (run.conclusion === 'success') {
        state.sms = { stage: 'idle', phone: '', shard: '', label: '', sent: false, msg: '账号已添加。', msgType: 'ok', runUrl: '', resendAt: 0 };
        if (resendTimer) { clearInterval(resendTimer); resendTimer = null; }
        $('inpCode').value = '';
        $('inpPhone').value = '';
        $('inpLabel').value = '';
        renderSms();
        try {
          await reloadAll();
        } catch (e) {
          toast('已添加，但刷新数据失败：' + errText(e), 'warn');
        }
        toast('账号已添加', 'ok');
      } else {
        var loginReason = await fetchRunFailureReason(state.client, run);
        var loginMsg = '添加账号失败：' + runFailText(run) + '。';
        if (loginReason) {
          loginMsg += '失败原因：' + loginReason + '。';
          if (/验证码/.test(loginReason) && /(错误|过期|不正确)/.test(loginReason)) {
            loginMsg += '请重新「获取验证码」获取新的验证码后再试。';
          }
        } else {
          loginMsg += '常见原因：验证码错误或已过期（5 分钟有效）、分片已满、或写入冲突。请重新「获取验证码」后再试。';
        }
        smsFail(loginMsg, 'bad', run.html_url || '');
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 浏览器授权登录：官方页面扫码/打开链接，Actions 只写私有会话文件
   * ------------------------------------------------------------------ */
  function browserProgressText(run) {
    if (!run) return '正在触发 GitHub Actions…';
    var st = String(run.status || '');
    if (st === 'queued' || st === 'waiting' || st === 'pending' || st === 'requested') {
      return 'GitHub Actions 排队中（通常 1 分钟内开始）…';
    }
    if (st === 'in_progress') return 'GitHub Actions 运行中…';
    return '正在读取 GitHub Actions 结果…';
  }

  function newBrowserSessionId() {
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    var s = '';
    for (var j = 0; j < bytes.length; j++) s += ('0' + bytes[j].toString(16)).slice(-2);
    return s;
  }

  function browserActive() {
    var st = state.browser && state.browser.stage;
    return st === 'starting' || st === 'waiting' || st === 'pending' || st === 'finishing';
  }

  function browserCanFinish() {
    var b = state.browser;
    if (!b || !b.session) return false;
    if (b.stage !== 'waiting' && b.stage !== 'pending') return false;
    if (b.expiresAtEpoch && Math.floor(Date.now() / 1000) >= b.expiresAtEpoch) return false;
    return true;
  }

  function browserExpired() {
    var b = state.browser;
    return !!(b && b.expiresAtEpoch && Math.floor(Date.now() / 1000) >= b.expiresAtEpoch);
  }

  function stopBrowserPolling() {
    var b = state.browser;
    if (!b) return;
    if (b.pollTimer) { clearTimeout(b.pollTimer); b.pollTimer = 0; }
    b.gen = (b.gen || 0) + 1;
  }

  function scheduleBrowserPoll(gen) {
    var b = state.browser;
    if (!b || b.gen !== gen) return;
    if (b.stage !== 'waiting' && b.stage !== 'pending' && b.stage !== 'finishing') return;
    if (b.pollTimer) { clearTimeout(b.pollTimer); b.pollTimer = 0; }
    b.pollTimer = setTimeout(function () {
      if (!state.browser || state.browser.gen !== gen) return;
      state.browser.pollTimer = 0;
      browserPollTick(gen);
    }, 2500);
  }

  function restartBrowserPolling() {
    stopBrowserPolling();
    var b = state.browser;
    if (b && (b.stage === 'waiting' || b.stage === 'pending' || b.stage === 'finishing')) {
      scheduleBrowserPoll(b.gen);
    }
  }

  function resetBrowserState() {
    var old = state.browser;
    if (old && old.pollTimer) clearTimeout(old.pollTimer);
    var gen = ((old && old.gen) || 0) + 1;
    state.browser = browserBlank();
    state.browser.gen = gen;
    var box = $('browserQrWrap');
    if (box) box.innerHTML = '';
    renderBrowser();
  }

  async function fetchBrowserSession(client) {
    var c = client || state.client;
    if (!c) return null;
    var file;
    try {
      file = await c.getFile(LOGIN_SESSION_PATH);
    } catch (e) {
      return null;
    }
    if (!file || !file.exists) return null;
    var d;
    try { d = JSON.parse(file.text); } catch (e) { return null; }
    if (!d || typeof d !== 'object' || !d.session) return null;
    return d;
  }

  function applyBrowserSession(sess) {
    if (!sess || !sess.session) return false;
    var b = state.browser;
    b.session = String(sess.session);
    b.shard = String(sess.shard || b.shard || 'default');
    b.label = String(sess.label || '');
    b.authUrl = String(sess.authUrl || '');
    b.message = String(sess.message || '');
    b.maskedOwner = String(sess.maskedOwner || b.maskedOwner || '');
    b.expiresAt = String(sess.expiresAt || '');
    b.expiresAtEpoch = Number(sess.expiresAtEpoch || 0);
    var status = String(sess.status || '');
    if (status === 'waiting' || status === 'pending' || status === 'finishing') {
      b.stage = status;
      b.msgType = status === 'pending' ? 'warn' : '';
    } else if (status === 'success') {
      b.stage = 'success';
      b.msgType = 'ok';
      if (!b.message) b.message = '授权成功，账号已更新';
    } else if (status === 'expired') {
      b.stage = 'error';
      b.msgType = 'warn';
      b.authUrl = '';
      b.message = b.message || '授权链接已过期，请重新生成';
    } else if (status === 'error') {
      b.stage = 'error';
      b.msgType = 'bad';
      b.authUrl = '';
      b.message = b.message || '授权失败，请重新生成授权链接';
    } else {
      b.stage = 'waiting';
      b.msgType = '';
    }
    if ((b.stage === 'waiting' || b.stage === 'pending') && browserExpired()) {
      b.stage = 'error';
      b.msgType = 'warn';
      b.authUrl = '';
      b.message = '授权链接已过期，请重新生成';
    }
    return true;
  }

  function renderBrowserQr(url) {
    var box = $('browserQrWrap');
    if (!box) return;
    box.innerHTML = '';
    if (!url) return;
    if (!window.qrcode) {
      box.innerHTML = '<div class="hint">二维码组件未加载，请复制链接打开</div>';
      return;
    }
    try {
      var qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      var count = qr.getModuleCount();
      var cell = 4;
      var margin = 2;
      var size = (count + margin * 2) * cell;
      var canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      canvas.setAttribute('aria-label', 'WorkBuddy 授权二维码');
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#0b0f14';
      for (var r = 0; r < count; r++) {
        for (var c = 0; c < count; c++) {
          if (qr.isDark(r, c)) ctx.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
        }
      }
      box.appendChild(canvas);
    } catch (e) {
      box.innerHTML = '<div class="hint">二维码生成失败，请复制链接打开</div>';
    }
  }

  function browserExpiryText(b) {
    var epoch = Number(b.expiresAtEpoch || 0);
    if (!epoch) return '';
    var remain = epoch - Math.floor(Date.now() / 1000);
    if (remain <= 0) return '授权链接已过期，请重新生成';
    var m = Math.floor(remain / 60);
    var s = remain % 60;
    return '授权链接有效期至 ' + (b.expiresAt || '') + '（剩余 ' + m + ' 分 ' + (s < 10 ? '0' : '') + s + ' 秒）';
  }

  function renderBrowser() {
    var b = state.browser || browserBlank();
    var msgEl = $('browserMsg');
    var wrap = $('browserLinkWrap');
    var btnStart = $('btnBrowserStart');
    var btnFinish = $('btnBrowserFinish');
    var btnCancel = $('btnBrowserCancel');
    var link = $('browserLink');
    var qrWrap = $('browserQrWrap');
    var expEl = $('browserExpiry');
    if (!msgEl && !wrap && !btnStart) return;

    var showLink = !!(b.authUrl && (b.stage === 'waiting' || b.stage === 'pending' || b.stage === 'finishing'));
    if (wrap) wrap.hidden = !showLink;
    if (msgEl) {
      var html = h(b.message || '');
      if (b.runUrl && /^https:\/\/github\.com\//.test(b.runUrl)) {
        html += (b.message ? ' ' : '') +
          '<a class="link" target="_blank" rel="noopener noreferrer" href="' + h(b.runUrl) + '">查看运行详情</a>';
      }
      msgEl.innerHTML = html;
      msgEl.className = 'msg' + (b.msgType === 'bad' ? ' bad' : (b.msgType === 'ok' ? ' ok' : (b.msgType === 'warn' ? ' warn' : '')));
    }
    if (btnStart) {
      if (!state.shards) state.shards = WB.normalizeShards(null);
      btnStart.disabled = state.busy || !state.connected || b.stage === 'starting' || b.stage === 'finishing';
      btnStart.textContent = b.stage === 'starting' ? '正在生成授权链接…' :
        (b.stage === 'finishing' ? '正在确认授权…' :
          ((b.stage === 'waiting' || b.stage === 'pending') ? '重新生成授权链接' : '生成授权链接'));
    }
    if (btnFinish) {
      btnFinish.hidden = !showLink;
      btnFinish.disabled = state.busy || b.stage === 'finishing' || !browserCanFinish();
      btnFinish.textContent = b.stage === 'finishing' ? '正在确认授权…' : '我已完成授权';
    }
    if (btnCancel) {
      btnCancel.hidden = !showLink;
      btnCancel.disabled = state.busy || b.stage === 'finishing';
    }
    if (link) {
      if (showLink) {
        link.href = b.authUrl;
        link.textContent = b.authUrl;
      } else {
        link.href = '#';
        link.textContent = '';
      }
    }
    if (showLink) {
      if (b.qrUrl !== b.authUrl) {
        renderBrowserQr(b.authUrl);
        b.qrUrl = b.authUrl;
      }
    } else if (b.qrUrl) {
      if (qrWrap) qrWrap.innerHTML = '';
      b.qrUrl = '';
    }
    if (expEl) expEl.textContent = showLink ? browserExpiryText(b) : '';
  }

  async function finalizeBrowserSuccess() {
    var b = state.browser;
    if (!b) return;
    if (b.successFinalized) { renderBrowser(); return; }
    b.successFinalized = true;
    var client = state.client;
    var sessionId = b.session;
    stopBrowserPolling();
    b.stage = 'success';
    b.msgType = 'ok';
    b.authUrl = '';
    b.expiresAt = '';
    b.expiresAtEpoch = 0;
    if (!b.message) b.message = '授权成功，账号已更新';
    renderBrowser();
    toast('授权成功，账号已更新', 'ok');
    if (client) {
      try {
        await reloadAll();
      } catch (e) {
        toast('已授权，但刷新数据失败：' + errText(e), 'warn');
      }
      try {
        var cur = await fetchBrowserSession(client);
        if (cur && cur.session === sessionId) {
          await client.deleteFile(LOGIN_SESSION_PATH, 'chore: 清理浏览器授权会话');
        }
      } catch (e) { /* 清理会话文件失败不影响授权结果 */ }
    }
    if (state.browser && state.browser.session === sessionId) renderBrowser();
  }

  async function browserPollTick(gen) {
    var b = state.browser;
    if (!b || b.gen !== gen) return;
    if (b.stage !== 'waiting' && b.stage !== 'pending' && b.stage !== 'finishing') return;
    var client = state.client;
    if (!client) {
      b.stage = 'error'; b.msgType = 'warn';
      b.message = '连接已断开，请重新连接后刷新';
      b.authUrl = '';
      stopBrowserPolling();
      renderBrowser();
      return;
    }
    var sess = await fetchBrowserSession(client);
    if (!state.browser || state.browser.gen !== gen || state.client !== client) return;
    b = state.browser;
    if (!sess) {
      b.stage = 'error'; b.msgType = 'warn';
      b.message = '授权会话文件 login-session.json 不存在，请重新生成授权链接';
      b.authUrl = '';
      stopBrowserPolling();
      renderBrowser();
      return;
    }
    if (sess.session !== b.session) {
      b.stage = 'error'; b.msgType = 'warn';
      b.message = '授权会话已被新的会话替换，请重新生成';
      b.authUrl = '';
      stopBrowserPolling();
      renderBrowser();
      return;
    }
    applyBrowserSession(sess);
    b = state.browser;
    if (b.stage === 'success') {
      await finalizeBrowserSuccess();
      return;
    }
    if (b.stage === 'error') {
      stopBrowserPolling();
      renderBrowser();
      return;
    }
    renderBrowser();
    scheduleBrowserPoll(gen);
  }

  async function resumeBrowserSession() {
    var b = state.browser;
    if (!b || (b.stage !== 'idle' && b.stage !== 'error')) return;
    var client = state.client;
    if (!client) return;
    var sess = await fetchBrowserSession(client);
    if (!state.browser || state.client !== client) return;
    b = state.browser;
    if (b.stage !== 'idle' && b.stage !== 'error') return;
    if (!sess) return;
    applyBrowserSession(sess);
    b = state.browser;
    renderBrowser();
    if (b.stage === 'success') {
      await finalizeBrowserSuccess();
      return;
    }
    if (b.stage === 'waiting' || b.stage === 'pending' || b.stage === 'finishing') {
      restartBrowserPolling();
    }
  }

  function startBrowserLogin() {
    return withBusy(async function () {
      var client = state.client;
      if (!client) throw new Error('连接已断开，请重新连接');
      var shardName = $('inpBrowserShard') ? ($('inpBrowserShard').value || 'default') : 'default';
      var sh = state.shards && state.shards.shards ? state.shards.shards[shardName] : null;
      if (!sh) throw new Error('分片不存在：' + shardName);
      if (sh.enabled === false) throw new Error('分片 ' + shardName + ' 已停用，请先启用或换一个分片');
      var labelEl = $('inpBrowserLabel');
      var label = labelEl ? labelEl.value.trim().slice(0, 40) : '';
      if (browserActive() && !confirm('已有一个进行中的授权会话，重新生成会替换它。确认重新生成？')) return;
      resetBrowserState();
      var sessionId = newBrowserSessionId();
      var b = state.browser;
      b.stage = 'starting';
      b.session = sessionId;
      b.shard = shardName;
      b.label = label;
      b.message = '正在生成授权链接（GitHub Actions）…';
      b.msgType = '';
      renderBrowser();

      var run;
      try {
        run = await pollLoginRun(
          { action: 'browser', session: sessionId, shard: shardName, label: label },
          function (r) {
            if (!state.browser || state.browser.session !== sessionId) return;
            state.browser.message = '正在生成授权链接：' + browserProgressText(r);
            renderBrowser();
          }
        );
      } catch (e) {
        if (!state.browser || state.browser.session !== sessionId) return;
        if (e && e.timeout) {
          var sessT = await fetchBrowserSession(client);
          if (state.browser && state.browser.session === sessionId && sessT && sessT.session === sessionId) {
            applyBrowserSession(sessT);
            b = state.browser;
            if (b.stage === 'waiting' || b.stage === 'pending') {
              restartBrowserPolling();
              renderBrowser();
              return;
            }
          }
          b = state.browser;
          b.stage = 'error'; b.msgType = 'warn';
          b.message = '等待授权链接生成超时。请稍后点「刷新」查看 login-session.json 是否已生成；若仍没有，请重新生成。';
          b.runUrl = e.run && e.run.html_url ? e.run.html_url : '';
          renderBrowser();
          return;
        }
        b = state.browser;
        b.stage = 'error'; b.msgType = 'bad';
        b.message = '生成授权链接失败：' + errText(e);
        renderBrowser();
        return;
      }
      if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
      b = state.browser;
      if (run.conclusion !== 'success') {
        var reason = await fetchRunFailureReason(client, run);
        if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
        b = state.browser;
        b.stage = 'error'; b.msgType = 'bad';
        b.message = '生成授权链接失败：' + runFailText(run) + (reason ? '。失败原因：' + reason : '。请到 GitHub Actions 查看运行详情。');
        b.runUrl = run.html_url || '';
        renderBrowser();
        return;
      }
      var sess = await fetchBrowserSession(client);
      if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
      if (!sess || sess.session !== sessionId) {
        b = state.browser;
        b.stage = 'error'; b.msgType = 'warn';
        b.message = '工作流已完成，但没有找到授权会话文件 login-session.json。请确认登录工作流已更新，或重新生成。';
        b.runUrl = run.html_url || '';
        renderBrowser();
        return;
      }
      applyBrowserSession(sess);
      b = state.browser;
      if (b.stage === 'success') { await finalizeBrowserSuccess(); return; }
      if (b.stage === 'waiting' || b.stage === 'pending') {
        restartBrowserPolling();
        renderBrowser();
      } else {
        renderBrowser();
      }
    });
  }

  function finishBrowserLogin() {
    return withBusy(async function () {
      var client = state.client;
      if (!client) throw new Error('连接已断开，请重新连接');
      var b = state.browser;
      if (!b || !b.session || !b.authUrl) throw new Error('当前没有进行中的授权会话，请先生成授权链接');
      if (b.stage === 'success') return;
      if (!browserCanFinish()) {
        if (browserExpired()) throw new Error('授权链接已过期，请重新生成');
        throw new Error('请等待授权链接生成后再确认');
      }
      var sessionId = b.session;
      var shardName = b.shard || 'default';
      var label = b.label || '';
      stopBrowserPolling();
      b.stage = 'finishing';
      b.msgType = '';
      b.message = '正在确认授权（通常 1 分钟内）…';
      renderBrowser();
      var run;
      try {
        run = await pollLoginRun(
          { action: 'browser-finish', session: sessionId, shard: shardName, label: label },
          function (r) {
            if (!state.browser || state.browser.session !== sessionId) return;
            if (state.browser.stage === 'success') return;
            state.browser.message = '正在确认授权：' + browserProgressText(r);
            state.browser.stage = 'finishing';
            renderBrowser();
          }
        );
      } catch (e) {
        if (!state.browser || state.browser.session !== sessionId) return;
        var sessT = await fetchBrowserSession(client);
        if (state.browser && state.browser.session === sessionId && sessT && sessT.session === sessionId) {
          applyBrowserSession(sessT);
          if (state.browser.stage === 'success') { await finalizeBrowserSuccess(); return; }
        }
        b = state.browser;
        if (b.stage === 'success') return;
        b.stage = 'pending';
        b.msgType = (e && e.timeout) ? 'warn' : 'bad';
        b.message = (e && e.timeout)
          ? '等待确认超时。请确认官方授权是否已完成，然后再次点击「我已完成授权」。'
          : '确认授权失败：' + errText(e);
        b.runUrl = e && e.run && e.run.html_url ? e.run.html_url : '';
        if (browserCanFinish()) restartBrowserPolling();
        renderBrowser();
        return;
      }
      if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
      var sess = await fetchBrowserSession(client);
      if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
      if (sess && sess.session === sessionId) applyBrowserSession(sess);
      b = state.browser;
      if (b.stage === 'success') { await finalizeBrowserSuccess(); return; }
      if (run.conclusion !== 'success') {
        var reason = await fetchRunFailureReason(client, run);
        if (state.client !== client || !state.browser || state.browser.session !== sessionId) return;
        b = state.browser;
        b.stage = 'error'; b.msgType = 'bad';
        b.message = '确认授权失败：' + runFailText(run) + (reason ? '。失败原因：' + reason : '。请到 GitHub Actions 查看运行详情。');
        b.runUrl = run.html_url || '';
        renderBrowser();
        return;
      }
      if (b.stage === 'error') { renderBrowser(); return; }
      if (!sess || sess.session !== sessionId) {
        b.stage = 'error'; b.msgType = 'warn';
        b.message = '授权已确认，但没有找到授权会话文件 login-session.json；请到 GitHub Actions 查看运行结果。';
        b.runUrl = run.html_url || '';
        renderBrowser();
        return;
      }
      if (b.stage === 'success') { await finalizeBrowserSuccess(); return; }
      b.stage = 'pending';
      b.msgType = 'warn';
      b.message = '尚未完成授权，请在官方页面完成授权后再次点击「我已完成授权」';
      if (browserCanFinish()) restartBrowserPolling();
      renderBrowser();
    });
  }

  function cancelBrowserSession() {
    return withBusy(async function () {
      var client = state.client;
      if (!client) throw new Error('连接已断开，请重新连接');
      var b = state.browser;
      if (!b || !b.session) return;
      if (!confirm('取消这次浏览器授权？已生成的授权链接会失效。')) return;
      var sessionId = b.session;
      stopBrowserPolling();
      b.message = '正在取消授权会话…';
      b.msgType = '';
      b.stage = 'finishing';
      renderBrowser();
      try {
        var cur = await fetchBrowserSession(client);
        if (cur && cur.session === sessionId) {
          await client.deleteFile(LOGIN_SESSION_PATH, 'chore: 取消浏览器授权会话');
        }
      } catch (e) {
        toast('取消时会话文件清理失败：' + errText(e), 'warn');
      }
      if (state.browser && state.browser.session === sessionId) {
        resetBrowserState();
        state.browser.message = '已取消这次授权';
        state.browser.msgType = 'ok';
        renderBrowser();
      }
    });
  }

  function copyBrowserLink() {
    var url = state.browser && state.browser.authUrl;
    if (!url) { toast('还没有授权链接，请先生成', 'warn'); return; }
    function done(ok) {
      toast(ok ? '已复制授权链接' : '复制失败，请长按链接手动复制', ok ? 'ok' : 'warn');
    }
    function fallback() {
      var ok = false;
      try {
        var ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (e) { ok = false; }
      done(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () { done(true); }, fallback);
      return;
    }
    fallback();
  }

  /* ------------------------------------------------------------------ *
   * 高级：粘贴 refresh_token 导入（可批量）
   * ------------------------------------------------------------------ */
  function parseAdvancedTokens(text, defaultPhone) {
    var map = {};
    var errors = [];
    var lines = String(text || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    lines.forEach(function (line) {
      var parts = line.split(':').map(function (s) { return s.trim(); });
      var phone = '';
      var rt = '';
      var at = '';
      if (parts.length >= 2 && WB.isPhone(parts[0])) {
        phone = parts[0];
        if (parts.length === 2) {
          rt = parts[1];
        } else {
          at = parts[1];
          rt = parts.slice(2).join(':');
        }
      } else if (parts.length === 1 && WB.isPhone(defaultPhone) && line.length >= 16) {
        phone = defaultPhone;
        rt = line;
      }
      if (!phone || !rt || rt.length < 16 || /\s/.test(rt)) {
        errors.push('格式错误：' + (line.length > 20 ? line.slice(0, 20) + '…' : line));
        return;
      }
      if (at && (at.length < 16 || /\s/.test(at))) {
        errors.push('access_token 格式错误（手机号 ' + WB.maskPhone(phone) + '）');
        return;
      }
      map[phone] = { phone: phone, rt: rt, at: at };
    });
    var entries = Object.keys(map).map(function (k) { return map[k]; });
    return { entries: entries, errors: errors };
  }

  function setAdvMsg(msg, bad) {
    var el = $('advMsg');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'msg' + (bad ? ' bad' : '');
  }

  function importTokens() {
    return withBusy(async function () {
      var shardName = $('inpAdvShard').value || 'default';
      var sh = requireShard(shardName);
      if (sh.enabled === false) throw new Error('分片 ' + shardName + ' 已停用，请先启用');
      var text = $('inpRt').value.trim();
      var defaultPhone = $('inpAdvPhone').value.trim();
      var label = $('inpAdvLabel').value.trim().slice(0, 40);
      setAdvMsg('');
      if (!text) { setAdvMsg('请粘贴 refresh_token（每行一个账号，格式：手机号:refresh_token）', true); return; }
      var parsed = parseAdvancedTokens(text, defaultPhone);
      if (parsed.errors.length) { setAdvMsg(parsed.errors.join('；'), true); return; }
      if (!parsed.entries.length) { setAdvMsg('没有可用令牌', true); return; }

      // 跨分片重复检查：同一手机号不允许同时出现在两个分片
      var shards = WB.shardList(state.shards);
      for (var i = 0; i < parsed.entries.length; i++) {
        var e = parsed.entries[i];
        for (var j = 0; j < shards.length; j++) {
          var other = shards[j];
          if (other.name === shardName) continue;
          var op = state.pools[other.name] || WB.normalizePool(null);
          if (op.accounts[e.phone]) {
            setAdvMsg('手机号 ' + WB.maskPhone(e.phone) + ' 已在分片 ' + other.name + '，请先用账号卡片的「移动分片」调整', true);
            return;
          }
        }
      }
      var target = state.pools[shardName] || WB.normalizePool(null);
      var fresh = 0;
      parsed.entries.forEach(function (e) { if (!target.accounts[e.phone]) fresh++; });
      var have = WB.poolCount(target);
      if (have + fresh > MAX_PER_SHARD) {
        setAdvMsg('分片 ' + shardName + ' 最多 ' + MAX_PER_SHARD + ' 个账号：当前 ' + have + ' 个，本次将新增 ' + fresh + ' 个。请新建分片或先移动账号', true);
        return;
      }

      var now = WB.beijingNow();
      var minute = WB.beijingMinute();
      var commitMsg = parsed.entries.length === 1
        ? 'feat: 导入账号 ' + WB.maskPhone(parsed.entries[0].phone) + ' 到分片 ' + shardName
        : 'feat: 批量导入 ' + parsed.entries.length + ' 个账号到分片 ' + shardName;
      var res = await state.client.updateJsonFile(WB.poolRel(sh), commitMsg, function (base) {
        var p = WB.normalizePool(base);
        var addCount = 0;
        parsed.entries.forEach(function (e) { if (!p.accounts[e.phone]) addCount++; });
        if (Object.keys(p.accounts).length + addCount > MAX_PER_SHARD) {
          throw new Error('分片 ' + shardName + ' 账号已满（最多 ' + MAX_PER_SHARD + ' 个），请刷新后重试');
        }
        parsed.entries.forEach(function (e) {
          var acc = p.accounts[e.phone] || {
            phone: e.phone, label: '', mode: 'standard', enabled: true,
            rt: '', at: '', rtUpdated: '', shard: shardName, lastSuccessDate: ''
          };
          acc.phone = e.phone;
          acc.rt = e.rt;
          acc.at = e.at || '';
          acc.rtUpdated = minute;
          if (label) acc.label = label;
          acc.shard = shardName;
          if (acc.mode !== 'full') acc.mode = 'standard';
          if (typeof acc.enabled !== 'boolean') acc.enabled = true;
          acc.updated = now;
          p.accounts[e.phone] = acc;
        });
        p.updated = now;
        return { value: p };
      });
      state.pools[shardName] = WB.normalizePool(res.value);
      $('inpRt').value = '';
      setAdvMsg('');
      toast('已导入 ' + parsed.entries.length + ' 个账号到分片 ' + shardName, 'ok');
    });
  }

  /* ------------------------------------------------------------------ *
   * 分片操作
   * ------------------------------------------------------------------ */
  function renameShard(name) {
    return withBusy(async function () {
      var sh = requireShard(name);
      var next = prompt(
        '新的显示名称（最多 40 字）。分片标识 ' + name + ' 不变；工作流、账号池路径仅由标识决定。',
        sh.label || name
      );
      if (next === null) return;
      next = String(next).trim().slice(0, 40);
      if (!next) throw new Error('名称不能为空');
      if (next === (sh.label || name)) return;
      var res = await state.client.updateJsonFile(
        'shards.json',
        'chore: 重命名分片 ' + name + ' 为 ' + next,
        function (base) {
          var reg = WB.normalizeShards(base);
          var cur = reg.shards[name];
          if (!cur) throw new Error('分片不存在：' + name);
          cur.label = next;
          return { value: WB.registryForWrite(reg) };
        }
      );
      state.shards = WB.normalizeShards(res.value);
      toast('已重命名分片 ' + name, 'ok');
    });
  }

  function editRunner(name) {
    return withBusy(async function () {
      var sh = requireShard(name);
      var cur = (sh.runner || []).join(', ');
      var next = prompt(
        '运行器标签（逗号分隔）：\n· GitHub 托管填 ubuntu-latest\n· 自托管 runner 填 self-hosted, wb-' + name +
        '\n仅允许字母/数字/._-，最多 8 个标签。',
        cur
      );
      if (next === null) return;
      var runner = WB.normalizeRunner(next);
      if (!runner) throw new Error('运行器标签格式不正确：仅字母/数字/._-，多个用逗号分隔');
      if (runner.join(',') === (sh.runner || []).join(',')) return;

      if (name === 'default') {
        var resDef = await state.client.updateJsonFile(
          'shards.json',
          'chore: 更新分片 default 的运行器',
          function (base) {
            var reg = WB.normalizeShards(base);
            var cur2 = reg.shards[name];
            if (!cur2) throw new Error('分片不存在：' + name);
            cur2.runner = runner;
            return { value: WB.registryForWrite(reg) };
          }
        );
        state.shards = WB.normalizeShards(resDef.value);
        toast('默认分片运行器已更新（手动触发时生效；定时任务仍按 workbuddy.yml 默认值）', 'warn');
        return;
      }

      // 非默认分片：先重写工作流 YAML（runs-on 固化在模板里），再更新 shards.json；失败回滚工作流
      var wfPath = '.github/workflows/' + WB.workflowOf(sh);
      var newSh = Object.assign({}, sh, { runner: runner });
      await state.client.putFile(
        wfPath,
        WB.shardWorkflowYaml(newSh),
        'chore: 更新分片 ' + name + ' 的运行器'
      );
      try {
        var res = await state.client.updateJsonFile(
          'shards.json',
          'chore: 更新分片 ' + name + ' 的运行器',
          function (base) {
            var reg = WB.normalizeShards(base);
            var cur2 = reg.shards[name];
            if (!cur2) throw new Error('分片不存在：' + name);
            cur2.runner = runner;
            return { value: WB.registryForWrite(reg) };
          }
        );
        state.shards = WB.normalizeShards(res.value);
      } catch (e) {
        var rollbackNote = '';
        try {
          await state.client.putFile(
            wfPath,
            WB.shardWorkflowYaml(sh),
            'chore: 回滚分片 ' + name + ' 的运行器'
          );
          rollbackNote = '（已尝试回滚工作流）';
        } catch (e2) {
          rollbackNote = '（回滚工作流也失败，请手动检查 ' + wfPath + '）';
        }
        throw new Error('更新分片注册表失败：' + errText(e) + rollbackNote);
      }
      toast('运行器已更新，工作流 ' + WB.workflowOf(sh) + ' 已重新生成', 'ok');
    });
  }

  function toggleShard(name, enabled) {
    return withBusy(async function () {
      var sh = requireShard(name);
      if ((sh.enabled !== false) === enabled) return;
      var res = await state.client.updateJsonFile(
        'shards.json',
        'chore: ' + (enabled ? '启用' : '停用') + '分片 ' + name,
        function (base) {
          var reg = WB.normalizeShards(base);
          var cur = reg.shards[name];
          if (!cur) throw new Error('分片不存在：' + name);
          cur.enabled = !!enabled;
          return { value: WB.registryForWrite(reg) };
        }
      );
      state.shards = WB.normalizeShards(res.value);
      toast(enabled ? '分片 ' + name + ' 已启用' : '分片 ' + name + ' 已停用（预检会跳过该分片）', 'ok');
    });
  }

  function addShard() {
    return withBusy(async function () {
      var name = $('inpShardName').value.trim().toLowerCase();
      var label = $('inpShardLabel').value.trim().slice(0, 40) || name;
      var runner = WB.normalizeRunner($('inpShardRunner').value.trim() || 'ubuntu-latest');

      if (!WB.shardNameOk(name)) {
        throw new Error('分片名需为 1–20 位小写字母/数字/连字符，且以字母或数字开头');
      }
      if (name === 'default') throw new Error('default 是保留分片名');
      if (!runner) throw new Error('运行器标签格式不正确：仅字母/数字/._-，多个用逗号分隔');
      if (state.shards.shards[name]) throw new Error('分片 ' + name + ' 已存在');

      var sh = {
        name: name,
        label: label,
        runner: runner,
        enabled: true,
        workflow: 'workbuddy-shard-' + name + '.yml',
        pool: 'pools/' + name + '.json',
        lastRun: 'last-runs/' + name + '.json',
        created: WB.beijingNow()
      };
      var wfPath = '.github/workflows/' + sh.workflow;

      // 预先检查同名文件，避免覆盖已有工作流/账号池
      var existingWf = await state.client.getFile(wfPath);
      if (existingWf.exists) {
        throw new Error('工作流文件 ' + wfPath + ' 已存在，请换一个分片名，或先在仓库中清理该文件');
      }
      var existingPool = await state.client.getFile(sh.pool);
      if (existingPool.exists) {
        throw new Error('账号池文件 ' + sh.pool + ' 已存在，请换一个分片名，或先在仓库中清理该文件');
      }

      // 1) 写工作流
      await state.client.putFile(
        wfPath,
        WB.shardWorkflowYaml(sh),
        'feat: 添加账号分片 ' + name + ' 的工作流'
      );

      // 2) 登记 shards.json；失败则回滚工作流
      try {
        var res = await state.client.updateJsonFile(
          'shards.json',
          'chore: 注册账号分片 ' + name,
          function (base) {
            var reg = WB.normalizeShards(base);
            if (reg.shards[name]) throw new Error('分片 ' + name + ' 已存在');
            reg.shards[name] = Object.assign({}, sh);
            return { value: WB.registryForWrite(reg) };
          }
        );
        state.shards = WB.normalizeShards(res.value);
      } catch (e) {
        try {
          await state.client.deleteFile(wfPath, 'chore: 回滚分片 ' + name + ' 的工作流');
        } catch (e2) { /* 忽略回滚失败 */ }
        throw new Error('写入分片注册表失败：' + errText(e));
      }

      // 3) 初始化账号池
      try {
        var poolRes = await state.client.updateJsonFile(
          sh.pool,
          'chore: 初始化账号池 ' + sh.pool,
          function (base) {
            if (base) return { unchanged: true, value: base };
            return { value: { version: 1, updated: WB.beijingNow(), accounts: {} } };
          }
        );
        state.pools[name] = WB.normalizePool(poolRes.value);
      } catch (e) {
        state.pools[name] = WB.normalizePool(null);
        toast('分片已创建，但账号池初始化失败：' + errText(e) + '（可稍后重试添加账号）', 'warn');
      }
      try {
        await checkRequiredFiles(state.client);
      } catch (e3) {
        /* 文件检查失败不影响分片创建 */
      }
      $('inpShardName').value = '';
      $('inpShardLabel').value = '';
      $('inpShardRunner').value = 'ubuntu-latest';
      toast('分片 ' + name + ' 已创建：工作流 ' + sh.workflow + '、账号池 ' + sh.pool + ' 已生成', 'ok');
    });
  }

  function deleteShard(name) {
    return withBusy(async function () {
      if (name === 'default') throw new Error('默认分片不能删除');
      var sh = requireShard(name);

      // 用仓库里的最新账号池再确认一次是否为空，避免误删
      var poolJson = await state.client.getJson(WB.poolRel(sh));
      var count = poolJson.exists ? WB.poolCount(WB.normalizePool(poolJson.json)) : 0;
      if (count > 0) {
        throw new Error('该分片还有 ' + count + ' 个账号，请先把账号移到其它分片或删除');
      }
      if (!confirm('确认删除分片「' + (sh.label || name) + '」？\n将移除 shards.json 登记项，并删除其工作流、账号池与运行记录文件，不可撤销。')) {
        return;
      }

      // 1) 先从注册表移除（权威数据），失败则不动其它文件
      var res = await state.client.updateJsonFile(
        'shards.json',
        'chore: 移除账号分片 ' + name,
        function (base) {
          var reg = WB.normalizeShards(base);
          if (!reg.shards[name]) throw new Error('分片不存在：' + name);
          delete reg.shards[name];
          return { value: WB.registryForWrite(reg) };
        }
      );
      state.shards = WB.normalizeShards(res.value);

      // 2) 尽力清理相关文件
      var files = [
        '.github/workflows/' + WB.workflowOf(sh),
        WB.poolRel(sh),
        WB.lastRunRel(sh)
      ];
      var warnings = [];
      for (var i = 0; i < files.length; i++) {
        try {
          await state.client.deleteFile(files[i], 'chore: 清理分片 ' + name + ' 的 ' + files[i]);
        } catch (e) {
          warnings.push(files[i] + '：' + errText(e));
        }
      }
      delete state.pools[name];
      delete state.poolErrors[name];
      delete state.poolMissing[name];
      try {
        await checkRequiredFiles(state.client);
      } catch (e3) {
        /* 文件检查失败不影响分片删除 */
      }
      toast(
        '分片 ' + name + ' 已移除' + (warnings.length ? '；部分文件删除失败：' + warnings.join('；') : ''),
        warnings.length ? 'warn' : 'ok'
      );
    });
  }

  /* ------------------------------------------------------------------ *
   * 立即运行
   * ------------------------------------------------------------------ */
  function setRunMsg(msg, type) {
    state.runMsg = msg || '';
    state.runMsgType = type || '';
    var el = $('runMsg');
    if (!el) return;
    el.textContent = state.runMsg;
    el.className = 'msg' + (state.runMsgType ? ' ' + state.runMsgType : '');
  }

  function runSelected() {
    return withBusy(async function () {
      var name = $('selRunShard').value;
      if (!name) throw new Error('请选择要运行的分片');
      var sh = requireShard(name);
      if (sh.enabled === false) throw new Error('分片 ' + name + ' 已停用，请先启用');
      var forceEl = $('chkRunForce');
      var force = !!(forceEl && forceEl.checked);
      var inputs = WB.buildDispatchInputs(sh, force, state.cfg.upstreamRef);
      var client = state.client;
      var wf = WB.workflowOf(sh);
      var startedAt = Date.now();
      var startedSec = Math.floor(startedAt / 1000) * 1000;
      var prevId = null;
      try {
        var prev = await client.latestRun(wf);
        prevId = prev ? prev.id : null;
      } catch (e) { /* 只用于区分新旧运行，失败不影响触发 */ }
      var trigger = await triggerWorkflow(wf, inputs);
      if (trigger.via === 'repository_dispatch') {
        setRunMsg('已用 repository_dispatch 触发，正在确认仓库里是否有工作流监听 ' + trigger.eventType + '…', 'warn');
      }
      // 确认本次触发的新运行（created_at ≥ startedAt 的最早一条），最多等 45 秒
      var found = null;
      while (Date.now() - startedAt < FALLBACK_NO_RUN_WAIT) {
        await sleep(POLL_INTERVAL);
        if (state.client !== client) throw new Error('连接已断开，请重新连接后查看结果');
        var list = null;
        try {
          list = await client.listRuns(wf, 8);
        } catch (e2) {
          list = null;
        }
        if (!list) continue;
        var fresh = [];
        for (var i = 0; i < list.length; i++) {
          var r = list[i];
          if (!r || r.id === prevId) continue;
          var created = Date.parse(r.created_at || '') || 0;
          if (created >= startedSec) fresh.push(r);
        }
        if (fresh.length) {
          fresh.sort(function (a, b) {
            return ((Date.parse(a.created_at || '') || 0) - (Date.parse(b.created_at || '') || 0)) ||
              ((a.id || 0) - (b.id || 0));
          });
          found = fresh[0];
          break;
        }
      }
      if (!found) {
        if (trigger.via === 'repository_dispatch') throw new Error(noListenerMessage(wf, trigger.eventType));
        throw new Error('已触发，但在 45 秒内没有确认到新的运行；请到 GitHub Actions 页面查看（可能仍在排队或被限流）');
      }
      if (found.status === 'completed' && found.conclusion && found.conclusion !== 'success' &&
          found.conclusion !== 'neutral' && found.conclusion !== 'skipped') {
        var reason = await fetchRunFailureReason(client, found);
        setRunMsg(
          '分片「' + (sh.label || name) + '」运行失败（' + runFailText(found) + '）' +
            (reason ? '。失败原因：' + reason : '。常见原因：令牌失效、分片已满或账号池写入冲突，请到 GitHub Actions 查看。'),
          'bad'
        );
        toast('运行失败', 'bad');
        return;
      }
      setRunMsg(
        '已触发分片「' + (sh.label || name) + '」的签到' + (force ? '（强制全部）' : '（仅今日未签）') +
          (trigger.via === 'repository_dispatch' ? '（经 repository_dispatch 回退）' : '') +
          (found.status === 'completed' ? '，已完成' : (found.status === 'in_progress' ? '，运行中' : '，排队中')) +
          '，可在 GitHub Actions 查看结果。',
        'ok'
      );
      toast('已触发运行', 'ok');
    });
  }

  /* ------------------------------------------------------------------ *
   * 通用忙碌锁
   * ------------------------------------------------------------------ */
  async function withBusy(fn) {
    if (state.busy) {
      toast('上一个操作还在进行中，请稍候…', 'warn');
      return;
    }
    state.busy = true;
    render();
    try {
      await fn();
    } catch (e) {
      toast(errText(e), 'bad');
    } finally {
      state.busy = false;
      render();
    }
  }

  /* ------------------------------------------------------------------ *
   * 渲染
   * ------------------------------------------------------------------ */
  function flattenAccounts() {
    var list = [];
    var handles = {};
    var n = 0;
    WB.shardList(state.shards).forEach(function (sh) {
      var pool = state.pools[sh.name] || WB.normalizePool(null);
      Object.keys(pool.accounts || {})
        .map(function (key) { return { key: key, acc: pool.accounts[key] || {} }; })
        .sort(function (a, b) {
          return String(b.acc.updated || '').localeCompare(String(a.acc.updated || ''));
        })
        .forEach(function (item) {
          var handle = 'k' + (n++);
          handles[handle] = item.key;
          list.push({ key: item.key, acc: item.acc, shard: sh, handle: handle });
        });
    });
    keyHandles = handles;
    return list;
  }

  function accountCard(item) {
    var sh = item.shard;
    var key = item.key;
    var acc = item.acc || {};
    var mode = acc.mode === 'full' ? 'full' : 'standard';
    var enabled = acc.enabled !== false;
    var todayDone = (acc.lastSuccessDate || '') === state.today;
    var safeKey = h(item.handle || '');
    var safeShard = h(sh.name);
    var shardOpts = WB.shardList(state.shards).map(function (s) {
      return '<option value="' + h(s.name) + '"' + (s.name === sh.name ? ' selected' : '') + '>' +
        h(s.label || s.name) + '</option>';
    }).join('');
    var title = WB.accountTitle(key, acc);

    return '' +
      '<article class="card acc' + (enabled ? '' : ' disabled') + '">' +
        '<div class="acc-head">' +
          '<div class="acc-id">' +
            '<div class="acc-name">' + h(title) +
              (todayDone
                ? '<span class="tag ok">今日已签</span>'
                : '<span class="tag dim">今日未签</span>') +
              (acc.rt ? '' : '<span class="tag bad">缺少令牌</span>') +
              (acc.autoSkipped
                ? '<span class="tag bad">已自动跳过' +
                    (acc.failStreak ? '·连续失败' + h(String(acc.failStreak)) + '天' : '') + '</span>'
                : (acc.failStreak
                    ? '<span class="tag dim">连续失败' + h(String(acc.failStreak)) + '天</span>'
                    : '')) +
            '</div>' +
            '<div class="acc-sub">分片 ' + h(sh.label || sh.name) +
              (acc.lastSuccessDate ? ' · 最近成功 ' + h(acc.lastSuccessDate) : '') +
              (acc.lastFailDate ? ' · 最近失败 ' + h(acc.lastFailDate) : '') + '</div>' +
          '</div>' +
          '<label class="toggle"><input type="checkbox" data-action="toggle-account" data-key="' + safeKey +
            '" data-shard="' + safeShard + '"' + (enabled ? ' checked' : '') + '><span>' +
            (enabled ? '已启用' : '已停用') + '</span></label>' +
        '</div>' +
        '<div class="seg" role="group" aria-label="签到模式">' +
          '<button type="button" class="' + (mode === 'standard' ? 'on' : '') +
            '" data-action="set-mode" data-mode="standard" data-key="' + safeKey + '" data-shard="' + safeShard +
            '">安全<span>标准·安全</span></button>' +
          '<button type="button" class="' + (mode === 'full' ? 'on' : '') +
            '" data-action="set-mode" data-mode="full" data-key="' + safeKey + '" data-shard="' + safeShard +
            '">高收益<span>全部·拿满积分</span></button>' +
        '</div>' +
        '<div class="acc-foot">' +
          '<select data-action="move-account" data-key="' + safeKey + '" data-shard="' + safeShard +
            '" aria-label="移动账号到其它分片">' + shardOpts + '</select>' +
          (acc.autoSkipped
            ? '<button type="button" class="btn small" data-action="resume-account" data-key="' + safeKey +
              '" data-shard="' + safeShard + '">恢复重试</button>'
            : '') +
          '<button type="button" class="btn danger small" data-action="delete-account" data-key="' + safeKey +
            '" data-shard="' + safeShard + '">删除</button>' +
        '</div>' +
      '</article>';
  }

  function shardCard(sh) {
    var name = sh.name;
    var pool = state.pools[name] || WB.normalizePool(null);
    var count = WB.poolCount(pool);
    var enabled = sh.enabled !== false;
    var safeName = h(name);
    var poolErr = state.poolErrors && state.poolErrors[name]
      ? '<div class="run bad">账号池读取失败：' + h(state.poolErrors[name]) + '</div>'
      : '';
    var poolMissing = state.poolMissing && state.poolMissing[name]
      ? '<div class="run dim">账号池文件尚不存在（' + h(WB.poolRel(sh)) + '），首次添加账号时会创建</div>'
      : '';

    return '' +
      '<article class="card shard' + (enabled ? '' : ' disabled') + '">' +
        '<div class="shard-head">' +
          '<div class="shard-id">' +
            '<div class="shard-name">' + h(sh.label || name) + ' <span class="tag">' + safeName + '</span></div>' +
            '<div class="shard-sub">账号 ' + count + '/' + MAX_PER_SHARD +
              ' · 运行器 ' + h((sh.runner || []).join(', ')) + '</div>' +
          '</div>' +
          '<label class="toggle"><input type="checkbox" data-action="toggle-shard" data-shard="' + safeName +
            '"' + (enabled ? ' checked' : '') + '><span>' + (enabled ? '已启用' : '已停用') + '</span></label>' +
        '</div>' +
        poolErr + poolMissing +
        '<div class="row shard-actions">' +
          '<button type="button" class="btn small" data-action="rename-shard" data-shard="' + safeName + '">改名</button>' +
          '<button type="button" class="btn small" data-action="edit-runner" data-shard="' + safeName + '">运行器</button>' +
          (name === 'default'
            ? '<span class="hint-inline">默认分片不可删除</span>'
            : '<button type="button" class="btn small danger" data-action="delete-shard" data-shard="' + safeName + '">删除</button>') +
        '</div>' +
      '</article>';
  }

  function renderSummary() {
    var list = flattenAccounts();
    var total = list.length;
    var enabled = list.filter(function (a) { return a.acc.enabled !== false; }).length;
    var done = list.filter(function (a) { return (a.acc.lastSuccessDate || '') === state.today; }).length;
    var shards = WB.shardList(state.shards);
    var shardCount = shards.length;
    var warnings = [];
    if (total > WB.DEFAULTS.maxAccountsTotal) {
      warnings.push('账号数 ' + total + ' 超过建议上限 ' + WB.DEFAULTS.maxAccountsTotal + '（每分片 ' + WB.DEFAULTS.maxAccountsPerShard + ' 个 × ' + Math.ceil(WB.DEFAULTS.maxAccountsTotal / WB.DEFAULTS.maxAccountsPerShard) + ' 分片）；超出部分 Actions 分钟数可能不够');
    }
    if (shardCount > WB.DEFAULTS.maxShards) {
      warnings.push('分片数 ' + shardCount + ' 超过建议的 ' + WB.DEFAULTS.maxShards + ' 个；空分片的定时预检也会消耗 Actions 分钟');
    }
    var html = '' +
      '<div class="card stat-card">' +
        '<div class="stat"><div class="stat-num">' + total + '</div><div class="stat-label">账号</div></div>' +
        '<div class="stat"><div class="stat-num">' + done + '<span class="stat-sub">/' + (enabled || total || 0) +
          '</span></div><div class="stat-label">今日已签</div></div>' +
        '<div class="stat"><div class="stat-num">' + shardCount + '</div><div class="stat-label">分片</div></div>' +
        '<div class="stat"><div class="stat-num ok">' + (state.busy ? '…' : '在线') + '</div><div class="stat-label">连接</div></div>' +
      '</div>';
    if (warnings.length) {
      html += '<div class="notice warn">' + warnings.map(function (w) { return '<div>' + h(w) + '</div>'; }).join('') + '</div>';
    }
    $('summary').innerHTML = html;
    $('repoLine').innerHTML = '仓库 <strong>' + h(state.cfg.owner + '/' + state.cfg.repo) + '</strong> · 分支 ' +
      h(state.cfg.branch) + ' · 私有 ' + (state.repoInfo && state.repoInfo.private ? '是' : '否') +
      ' · 今天（北京）' + h(state.today) +
      (state.busy ? ' · <span class="busy">处理中…</span>' : '');
  }

  function renderShardSelects() {
    var shards = WB.shardList(state.shards);
    function options(withCount) {
      return shards.map(function (s) {
        var n = WB.poolCount(state.pools[s.name] || WB.normalizePool(null));
        var tail = s.enabled === false ? '，已停用' : '';
        return '<option value="' + h(s.name) + '">' + h(s.label || s.name) +
          (withCount ? '（' + n + '/' + MAX_PER_SHARD + tail + '）' : (tail ? '（已停用）' : '')) + '</option>';
      }).join('');
    }
    ['inpAccShard', 'inpAdvShard', 'inpBrowserShard'].forEach(function (id) {
      var sel = $(id);
      if (!sel) return;
      var prev = sel.value;
      sel.innerHTML = options(true);
      if (prev && shards.some(function (s) { return s.name === prev; })) sel.value = prev;
    });
    var runSel = $('selRunShard');
    if (runSel) {
      var prevRun = runSel.value;
      runSel.innerHTML = options(false);
      if (prevRun && shards.some(function (s) { return s.name === prevRun; })) runSel.value = prevRun;
    }
  }

  function renderSms() {
    var sms = state.sms;
    var btnSend = $('btnSendSms');
    if (!btnSend) return;
    var busy = state.busy;
    var sending = sms.stage === 'sending';
    var logging = sms.stage === 'logging';
    var waitSec = sms.resendAt ? Math.ceil((sms.resendAt - Date.now()) / 1000) : 0;
    var cooling = waitSec > 0;
    // 任何情况下都允许输入验证码；只有 busy（正在验证）时才禁用提交按钮
    btnSend.disabled = busy || cooling || sending;
    btnSend.textContent = cooling
      ? '重新获取验证码（' + waitSec + ' 秒）'
      : (sending ? '正在发送…' : (sms.sent ? '重新获取验证码' : '获取验证码'));
    var btnLogin = $('btnLogin');
    if (btnLogin) {
      btnLogin.disabled = busy;
      btnLogin.textContent = logging ? '正在验证并添加…' : '添加账号';
    }
    var inpCode = $('inpCode');
    if (inpCode) inpCode.disabled = false;
    var msgEl = $('smsMsg');
    if (msgEl) {
      var html = h(sms.msg || '');
      if (sms.runUrl && /^https:\/\/github\.com\//.test(sms.runUrl)) {
        html += (sms.msg ? ' ' : '') +
          '<a class="link" target="_blank" rel="noopener noreferrer" href="' + h(sms.runUrl) + '">查看运行详情</a>';
      }
      msgEl.innerHTML = html;
      msgEl.className = 'msg' + (sms.msgType === 'bad' ? ' bad' : (sms.msgType === 'ok' ? ' ok' : (sms.msgType === 'warn' ? ' warn' : '')));
    }
  }

  function renderConnected() {
    renderSummary();

    var noticeEl = $('connNotice');
    if (noticeEl) {
      noticeEl.hidden = !state.notice;
      noticeEl.textContent = state.notice || '';
    }
    renderFileCheck();
    renderTriggerDiag();

    var list = flattenAccounts();
    $('accountCount').textContent = list.length + ' 个';
    $('shardCount').textContent = WB.shardList(state.shards).length + ' 个';

    var accountListEl = $('accountList');
    if (!list.length) {
      accountListEl.innerHTML = '<div class="empty">还没有账号。在上面输入手机号，获取验证码即可添加。</div>';
    } else {
      accountListEl.innerHTML = list.map(accountCard).join('');
    }

    var shards = WB.shardList(state.shards);
    $('shardList').innerHTML = shards.map(shardCard).join('');
    renderShardSelects();
    renderSms();
    renderBrowser();

    var runEl = $('runMsg');
    if (runEl) {
      runEl.textContent = state.runMsg;
      runEl.className = 'msg' + (state.runMsgType ? ' ' + state.runMsgType : '');
    }

    var refInput = $('inpUpstreamRef');
    if (refInput && document.activeElement !== refInput) {
      refInput.value = state.cfg.upstreamRef || WB.DEFAULTS.upstreamRef;
    }
  }

  function renderTop() {
    var statusEl = $('topStatus');
    var btnRefresh = $('btnRefresh');
    btnRefresh.hidden = !state.connected;
    btnRefresh.disabled = state.busy || state.connecting;
    if (state.connecting) {
      statusEl.textContent = '连接中…';
      statusEl.className = 'top-status';
      return;
    }
    if (state.connected) {
      statusEl.textContent = state.busy ? '处理中…' : (state.cfg.owner + '/' + state.cfg.repo);
      statusEl.className = 'top-status ok';
      return;
    }
    statusEl.textContent = state.busy ? '处理中…' : '未连接';
    statusEl.className = 'top-status';
  }

  function renderConnect() {
    var btnConnect = $('btnConnect');
    btnConnect.disabled = state.connecting || state.busy;
    btnConnect.textContent = state.connecting ? '连接中…' : '连接并加载';
    var msg = $('connMsg');
    msg.textContent = state.connError || '';
    msg.className = 'msg' + (state.connError ? ' bad' : '');
    renderDiag();
  }

  function render() {
    state.today = beijingToday();
    $('connectView').hidden = state.connected;
    $('appView').hidden = !state.connected;
    document.body.classList.toggle('is-connected', state.connected);
    renderTop();
    if (!state.connected) {
      renderConnect();
      return;
    }
    if (!state.shards) state.shards = WB.normalizeShards(null);
    try {
      renderConnected();
    } catch (e) {
      toast('界面渲染出错：' + errText(e), 'bad');
    }
  }

  /* ------------------------------------------------------------------ *
   * 事件绑定
   * ------------------------------------------------------------------ */
  function onClick(ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-action]') : null;
    if (!btn || btn.disabled) return;
    var action = btn.getAttribute('data-action');
    var shard = btn.getAttribute('data-shard') || '';
    var key = keyHandles[btn.getAttribute('data-key') || ''] || '';

    if (action === 'set-mode') {
      if (!key) return;
      setAccountMode(shard, key, btn.getAttribute('data-mode'));
    } else if (action === 'delete-account') {
      if (!key) return;
      deleteAccount(shard, key);
    } else if (action === 'resume-account') {
      if (!key) return;
      resumeAccount(shard, key);
    } else if (action === 'rename-shard') {
      renameShard(shard);
    } else if (action === 'edit-runner') {
      editRunner(shard);
    } else if (action === 'delete-shard') {
      deleteShard(shard);
    }
  }

  function onChange(ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var action = t.getAttribute('data-action');
    if (!action) return;
    var shard = t.getAttribute('data-shard') || '';
    var key = keyHandles[t.getAttribute('data-key') || ''] || '';

    if (action === 'toggle-account') {
      if (!key) return;
      toggleAccount(shard, key, !!t.checked);
    } else if (action === 'toggle-shard') {
      toggleShard(shard, !!t.checked);
    } else if (action === 'move-account') {
      if (!key) return;
      moveAccount(key, shard, t.value);
    }
  }

  function bindEvents() {
    $('connectForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      connect();
    });
    $('addAccountForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (state.busy) return;
      if ($('inpCode').value.trim()) loginWithSms();
      else sendSmsCode();
    });
    $('advImportForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      importTokens();
    });
    $('addShardForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      addShard();
    });
    $('btnSendSms').addEventListener('click', function () {
      if (!state.busy) sendSmsCode();
    });
    $('btnLogin').addEventListener('click', function () {
      if (!state.busy) loginWithSms();
    });
    var browserForm = $('browserForm');
    if (browserForm) {
      browserForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        if (!state.busy) startBrowserLogin();
      });
    }
    var btnBrowserFinish = $('btnBrowserFinish');
    if (btnBrowserFinish) {
      btnBrowserFinish.addEventListener('click', function () {
        if (!state.busy) finishBrowserLogin();
      });
    }
    var btnBrowserCancel = $('btnBrowserCancel');
    if (btnBrowserCancel) {
      btnBrowserCancel.addEventListener('click', function () {
        if (!state.busy) cancelBrowserSession();
      });
    }
    var btnBrowserCopy = $('btnBrowserCopy');
    if (btnBrowserCopy) {
      btnBrowserCopy.addEventListener('click', function () {
        copyBrowserLink();
      });
    }
    var btnBrowserOpen = $('btnBrowserOpen');
    if (btnBrowserOpen) {
      btnBrowserOpen.addEventListener('click', function () {
        var url = state.browser && state.browser.authUrl;
        if (url) window.open(url, '_blank', 'noopener,noreferrer');
      });
    }
    $('btnRunNow').addEventListener('click', function () {
      if (!state.busy) runSelected();
    });
    var inpPhone = $('inpPhone');
    if (inpPhone) {
      inpPhone.addEventListener('input', function () {
        var sms = state.sms;
        if (sms.sent && sms.phone !== inpPhone.value.trim()) {
          sms.sent = false;
          sms.stage = 'idle';
          sms.msg = '手机号已更改：可直接填写该手机号收到的验证码提交。';
          sms.msgType = 'warn';
          sms.runUrl = '';
          renderSms();
        }
      });
    }
    var patInput = $('inpPat');
    if (patInput) {
      patInput.addEventListener('change', function () { loadRepoPicker(); });
      patInput.addEventListener('blur', function () { loadRepoPicker(); });
    }
    var repoPick = $('selMyRepo');
    if (repoPick) {
      repoPick.addEventListener('change', function () {
        var idx = parseInt(repoPick.value, 10);
        var repo = (idx >= 0 && state.repos) ? state.repos[idx] : null;
        if (!repo) return;
        if ($('inpRepo')) $('inpRepo').value = repo.full_name || '';
        if ($('inpBranch')) $('inpBranch').value = repo.default_branch || 'main';
      });
    }
    var runSel = $('selRunShard');
    if (runSel) {
      runSel.addEventListener('change', function () {
        setRunMsg('');
      });
    }
    $('btnRefresh').addEventListener('click', function () {
      if (!state.connected) return;
      withBusy(async function () {
        await reloadAll();
        toast('已刷新仓库数据', 'ok');
      });
    });
    $('btnClearCred').addEventListener('click', function () {
      clearCreds(true);
    });
    var refInput = $('inpUpstreamRef');
    if (refInput) {
      refInput.addEventListener('change', function () {
        var v = refInput.value.trim();
        state.cfg.upstreamRef = v || WB.DEFAULTS.upstreamRef;
        saveCfgToStorage();
        toast('已保存 upstream_ref（仅本机浏览器）', 'ok');
      });
    }
    document.addEventListener('click', onClick);
    document.addEventListener('change', onChange);
  }

  /* ------------------------------------------------------------------ *
   * Service Worker：只做离线外壳与安装，不做任何后台活动
   * ------------------------------------------------------------------ */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js').catch(function () {
      /* 注册失败不影响主功能（例如非 HTTPS 环境） */
    });
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  function init() {
    loadCfgFromStorage();
    var repoInput = $('inpRepo');
    if (repoInput) repoInput.value = state.cfg.owner + '/' + state.cfg.repo;
    var branchInput = $('inpBranch');
    if (branchInput) branchInput.value = state.cfg.branchExplicit ? state.cfg.branch : '';
    bindEvents();
    registerServiceWorker();

    var savedPat = loadPatFromStorage();
    if (savedPat) {
      $('inpPat').value = savedPat;
      connect();
    } else {
      render();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
