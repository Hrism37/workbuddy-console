/*
 * WorkBuddy 中控 — 前端应用逻辑（vanilla JS，无框架、无构建）
 * 所有数据操作用户自己的私有仓库，通过 GitHub REST API 直连完成。
 * PAT 与连接配置只存本机 localStorage（键 wbc.pat.v1 / wbc.cfg.v1），
 * 绝不写入仓库、不拼进 URL、不打印到控制台。
 */
(function () {
  'use strict';

  var WB = window.WB;
  var LS_CFG = 'wbc.cfg.v1';
  var LS_PAT = 'wbc.pat.v1';
  var MAX_PER_SHARD = WB.DEFAULTS.maxAccountsPerShard;

  /* ------------------------------------------------------------------ *
   * 状态
   * ------------------------------------------------------------------ */
  var state = {
    cfg: {
      owner: WB.DEFAULTS.owner,
      repo: WB.DEFAULTS.repo,
      branch: 'main',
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
    runs: {},
    lastRuns: {},
    force: {},
    today: WB.beijingToday(),
    connError: ''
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

  function errText(e) {
    if (!e) return '未知错误';
    return e.message ? String(e.message) : String(e);
  }

  var toastTimer = null;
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
    var parts = String(text || '').trim().split('/');
    if (parts.length !== 2) return null;
    var owner = parts[0].trim();
    var repo = parts[1].trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    return { owner: owner, repo: repo };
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
    state.runs = {};
    state.lastRuns = {};
    state.force = {};
    state.connError = '';
    var patInput = $('inpPat');
    if (patInput) patInput.value = '';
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
    var branch = $('inpBranch').value.trim() || 'main';
    state.connError = '';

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
      state.connError = '仓库格式应为 owner/name，例如 Hrism37/workbuddy-auto';
      render();
      return;
    }
    var cfg = {
      owner: parsed.owner,
      repo: parsed.repo,
      branch: branch,
      upstreamRef: state.cfg.upstreamRef || WB.DEFAULTS.upstreamRef
    };

    state.connecting = true;
    render();
    try {
      var client = new WB.GhClient(cfg, token);
      var repo = await client.getRepo();
      if (repo && repo.private === false) {
        throw new Error(
          '该仓库是公开仓库：账号池会保存 refresh_token，禁止在公开仓库使用本中控。请改用私有仓库。'
        );
      }
      state.cfg = cfg;
      state.token = token;
      state.client = client;
      state.repoInfo = repo;
      state.connected = true;
      saveCfgToStorage();
      savePatToStorage(token);
      $('inpPat').value = '';
      state.shards = WB.normalizeShards(null);
      try {
        await reloadAll();
      } catch (e) {
        toast('仓库数据加载失败：' + errText(e), 'bad');
      }
    } catch (e) {
      state.connected = false;
      state.client = null;
      state.token = '';
      state.connError = errText(e);
    } finally {
      state.connecting = false;
      render();
    }
  }

  async function reloadAll() {
    if (!state.client) return;
    var regFile = await state.client.getFile('shards.json');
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
    state.shards = reg;
    state.pools = {};
    state.poolErrors = {};
    state.poolMissing = {};
    state.runs = {};
    state.lastRuns = {};
    var shards = WB.shardList(reg);
    await Promise.all(shards.map(function (sh) {
      return loadShardData(sh);
    }));
  }

  async function loadShardData(sh) {
    var client = state.client;
    var name = sh.name;
    var poolRel = WB.poolRel(sh);
    var lastRel = WB.lastRunRel(sh);

    var poolTask = client.getFile(poolRel).then(function (file) {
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
    }).catch(function (e) {
      state.pools[name] = WB.normalizePool(null);
      state.poolErrors[name] = errText(e);
    });

    var lastTask = client.getFile(lastRel).then(function (file) {
      if (!file.exists) { state.lastRuns[name] = null; return; }
      try { state.lastRuns[name] = JSON.parse(file.text); } catch (e) { state.lastRuns[name] = null; }
    }).catch(function () {
      state.lastRuns[name] = null;
    });

    var runTask = client.latestRun(WB.workflowOf(sh)).then(function (run) {
      state.runs[name] = { run: run, error: '' };
    }).catch(function (e) {
      state.runs[name] = { run: null, error: errText(e) };
    });

    await Promise.all([poolTask, lastTask, runTask]);
  }

  async function refreshRunFor(name) {
    var sh = state.shards && state.shards.shards ? state.shards.shards[name] : null;
    if (!sh || !state.client) return;
    try {
      var run = await state.client.latestRun(WB.workflowOf(sh));
      state.runs[name] = { run: run, error: '' };
    } catch (e) {
      state.runs[name] = { run: null, error: errText(e) };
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
      await accountOp(
        shardName,
        key,
        function (a) { a.enabled = !!enabled; },
        'chore: ' + (enabled ? '启用' : '停用') + '账号 ' + tag,
        enabled ? '账号已启用' : '账号已停用'
      );
    });
  }

  function deleteAccount(shardName, key) {
    return withBusy(async function () {
      var sh = requireShard(shardName);
      var pool = state.pools[shardName] || WB.normalizePool(null);
      var acc = pool.accounts[key];
      var tag = acc ? WB.accountTag(key, acc) : key;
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
      var targetRes;
      try {
        targetRes = await state.client.updateJsonFile(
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
      } catch (e) {
        throw e;
      }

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

  function addAccount() {
    return withBusy(async function () {
      var rt = $('inpRt').value.trim();
      var phone = $('inpPhone').value.trim();
      var label = $('inpLabel').value.trim().slice(0, 40);
      var shardName = $('inpAccShard').value || 'default';

      if (!rt) throw new Error('请粘贴 refresh_token');
      if (/\s/.test(rt)) throw new Error('refresh_token 中不应包含空白字符；请重新复制完整令牌');
      if (rt.length < 16) throw new Error('refresh_token 长度异常，请确认复制完整');
      if (phone && !WB.isPhone(phone)) {
        throw new Error('手机号格式不正确：需为 11 位手机号；不填请留空');
      }
      var sh = requireShard(shardName);
      if (sh.enabled === false) throw new Error('目标分片已停用，请先启用再添加账号');

      var key = phone || WB.randomId('acc');
      var masked = phone ? WB.maskPhone(phone) : key;

      // 同一手机号不能同时出现在其它分片
      if (phone) {
        var names = Object.keys(state.pools);
        for (var i = 0; i < names.length; i++) {
          if (names[i] === shardName) continue;
          var other = state.pools[names[i]];
          if (other && other.accounts && other.accounts[phone]) {
            throw new Error('该手机号已存在于分片 ' + names[i] + '，请先移动或删除该账号');
          }
        }
      }

      var existingBefore = !!(state.pools[shardName] && state.pools[shardName].accounts && state.pools[shardName].accounts[key]);
      var res = await state.client.updateJsonFile(
        WB.poolRel(sh),
        (existingBefore ? 'chore: 更新账号 ' : 'feat: 添加账号 ') + masked + ' 到分片 ' + shardName,
        function (base) {
          var pool = WB.normalizePool(base);
          var existing = pool.accounts[key];
          if (!existing) {
            var count = Object.keys(pool.accounts).length;
            if (count >= MAX_PER_SHARD) {
              throw new Error(
                '分片 ' + shardName + ' 已有 ' + count + ' 个账号（每分片最多 ' + MAX_PER_SHARD +
                ' 个）。请新建分片，或先移动/删除账号'
              );
            }
          }
          var now = WB.beijingNow();
          var acc = existing || {
            phone: phone || '',
            label: '',
            mode: 'standard',
            enabled: true,
            shard: shardName,
            rt: '',
            at: '',
            rtUpdated: '',
            lastSuccessDate: '',
            updated: ''
          };
          if (phone) acc.phone = phone;
          if (label) acc.label = label;
          acc.rt = rt;
          acc.rtUpdated = WB.beijingMinute();
          acc.shard = shardName;
          acc.enabled = acc.enabled !== false;
          acc.mode = acc.mode === 'full' ? 'full' : 'standard';
          acc.updated = now;
          pool.accounts[key] = acc;
          pool.updated = now;
          return { value: pool };
        }
      );
      state.pools[shardName] = WB.normalizePool(res.value);
      state.poolMissing[shardName] = false;
      $('inpRt').value = '';
      $('inpPhone').value = '';
      $('inpLabel').value = '';
      toast(
        existingBefore
          ? '账号 ' + masked + ' 已存在，令牌已更新'
          : '已添加账号 ' + masked + ' 到分片 ' + shardName,
        'ok'
      );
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
        toast(
          '默认分片运行器已更新：仅影响本中控手动触发的运行；定时任务仍按 workbuddy.yml 内置的 runner 默认值执行',
          'warn'
        );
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
      state.runs[name] = { run: null, error: '' };
      state.lastRuns[name] = null;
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
      delete state.runs[name];
      delete state.lastRuns[name];
      delete state.force[name];
      toast(
        '分片 ' + name + ' 已移除' + (warnings.length ? '；部分文件删除失败：' + warnings.join('；') : ''),
        warnings.length ? 'warn' : 'ok'
      );
    });
  }

  function runShard(name) {
    return withBusy(async function () {
      var sh = requireShard(name);
      if (sh.enabled === false) throw new Error('分片已停用，请先启用再运行');
      var force = !!state.force[name];
      var inputs = WB.buildDispatchInputs(sh, force, state.cfg.upstreamRef);
      await state.client.dispatchWorkflow(WB.workflowOf(sh), inputs);
      toast(
        '已触发分片 ' + name + ' 的签到' + (force ? '（强制全部）' : '（补跑：仅今日未签）') +
        '。GitHub 启动需要几秒，稍后会自动刷新最近运行状态。',
        'ok'
      );
      setTimeout(function () {
        if (!state.connected) return;
        refreshRunFor(name).then(function () {
          if (state.connected) render();
        }).catch(function () { /* 忽略延迟刷新错误 */ });
      }, 6000);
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
  function runStatusText(status, conclusion) {
    var st = String(status || '');
    if (st === 'queued' || st === 'waiting' || st === 'requested' || st === 'pending') return '排队中';
    if (st === 'in_progress') return '运行中';
    if (st === 'completed') {
      var map = {
        success: '成功',
        failure: '失败',
        cancelled: '已取消',
        timed_out: '超时',
        skipped: '已跳过',
        neutral: '完成',
        action_required: '需要处理',
        stale: '已过期'
      };
      return map[conclusion] || (conclusion ? String(conclusion) : '已完成');
    }
    return st || '未知';
  }

  function runTagClass(status, conclusion) {
    var st = String(status || '');
    if (st === 'queued' || st === 'in_progress' || st === 'waiting' || st === 'requested' || st === 'pending') return 'warn';
    if (st === 'completed') {
      if (conclusion === 'success' || conclusion === 'neutral') return 'ok';
      if (conclusion === 'skipped') return 'dim';
      return 'bad';
    }
    return 'dim';
  }

  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var b = new Date(d.getTime() + 8 * 3600 * 1000);
    return b.getUTCFullYear() + '-' + pad2(b.getUTCMonth() + 1) + '-' + pad2(b.getUTCDate()) +
      ' ' + pad2(b.getUTCHours()) + ':' + pad2(b.getUTCMinutes());
  }

  function flattenAccounts() {
    var list = [];
    WB.shardList(state.shards).forEach(function (sh) {
      var pool = state.pools[sh.name] || WB.normalizePool(null);
      Object.keys(pool.accounts || {})
        .map(function (key) { return { key: key, acc: pool.accounts[key] || {} }; })
        .sort(function (a, b) {
          return String(b.acc.updated || '').localeCompare(String(a.acc.updated || ''));
        })
        .forEach(function (item) {
          list.push({ key: item.key, acc: item.acc, shard: sh });
        });
    });
    return list;
  }

  function accountCard(item) {
    var sh = item.shard;
    var key = item.key;
    var acc = item.acc || {};
    var mode = acc.mode === 'full' ? 'full' : 'standard';
    var enabled = acc.enabled !== false;
    var todayDone = (acc.lastSuccessDate || '') === state.today;
    var safeKey = h(key);
    var safeShard = h(sh.name);
    var shardOpts = WB.shardList(state.shards).map(function (s) {
      return '<option value="' + h(s.name) + '"' + (s.name === sh.name ? ' selected' : '') + '>' +
        h(s.label || s.name) + '</option>';
    }).join('');

    return '' +
      '<article class="card acc' + (enabled ? '' : ' disabled') + '">' +
        '<div class="acc-head">' +
          '<div class="acc-id">' +
            '<div class="acc-name">' + h(WB.accountTitle(key, acc)) +
              (todayDone
                ? '<span class="tag ok">今日已签</span>'
                : '<span class="tag dim">今日未签</span>') +
              (acc.rt ? '' : '<span class="tag bad">缺少令牌</span>') +
            '</div>' +
            (acc.label ? '<div class="acc-label">' + h(acc.label) + '</div>' : '') +
            '<div class="acc-sub">分片 ' + h(sh.label || sh.name) +
              (acc.lastSuccessDate ? ' · 最近成功 ' + h(acc.lastSuccessDate) : '') +
              ' · 更新 ' + h(acc.updated || '—') + '</div>' +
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
    var runInfo = state.runs[name];
    var run = runInfo && runInfo.run;
    var last = state.lastRuns[name];
    var safeName = h(name);

    var runHtml;
    if (run) {
      var status = run.status || '';
      var conclusion = run.conclusion || '';
      runHtml = '<div class="run">' +
        '<span class="tag ' + runTagClass(status, conclusion) + '">' + h(runStatusText(status, conclusion)) + '</span>' +
        '<span class="run-time">' + h(fmtTime(run.created_at)) +
          (run.run_number ? ' · #' + h(run.run_number) : '') + '</span>' +
        (run.html_url
          ? ' <a class="link" href="' + h(run.html_url) + '" target="_blank" rel="noopener">查看日志</a>'
          : '') +
        '</div>';
    } else if (runInfo && runInfo.error) {
      runHtml = '<div class="run dim">最近运行：读取失败（' + h(runInfo.error) + '）</div>';
    } else {
      runHtml = '<div class="run dim">最近运行：暂无记录</div>';
    }

    var lastHtml = '';
    if (last) {
      lastHtml = '<div class="run dim">上次运行摘要：' + (last.ok ? '成功' : '有失败') +
        ' · ' + h(last.accounts != null ? last.accounts : '?') + ' 个账号' +
        (last.finishedAt ? ' · ' + h(last.finishedAt) : '') + '</div>';
    }
    var poolErr = state.poolErrors && state.poolErrors[name]
      ? '<div class="run bad">账号池读取失败：' + h(state.poolErrors[name]) + '</div>'
      : '';
    var poolMissing = state.poolMissing && state.poolMissing[name]
      ? '<div class="run dim">账号池文件尚不存在（' + h(WB.poolRel(sh)) + '），首次添加账号时会自动创建</div>'
      : '';

    return '' +
      '<article class="card shard' + (enabled ? '' : ' disabled') + '">' +
        '<div class="shard-head">' +
          '<div class="shard-id">' +
            '<div class="shard-name">' + h(sh.label || name) + ' <span class="tag">' + safeName + '</span></div>' +
            '<div class="shard-sub">账号 ' + count + '/' + MAX_PER_SHARD +
              ' · 运行器 ' + h((sh.runner || []).join(', ')) + '</div>' +
            '<div class="shard-sub">工作流 ' + h(WB.workflowOf(sh)) + '</div>' +
          '</div>' +
          '<label class="toggle"><input type="checkbox" data-action="toggle-shard" data-shard="' + safeName +
            '"' + (enabled ? ' checked' : '') + '><span>' + (enabled ? '已启用' : '已停用') + '</span></label>' +
        '</div>' +
        runHtml + lastHtml + poolErr + poolMissing +
        '<div class="row run-row">' +
          '<button type="button" class="btn primary" data-action="run-shard" data-shard="' + safeName + '"' +
            (enabled ? '' : ' disabled') + '>立即运行</button>' +
          '<label class="force"><input type="checkbox" data-action="force-shard" data-shard="' + safeName + '"' +
            (state.force[name] ? ' checked' : '') + '><span>强制全部</span></label>' +
        '</div>' +
        '<div class="row shard-actions">' +
          '<button type="button" class="btn small" data-action="rename-shard" data-shard="' + safeName + '">改名</button>' +
          '<button type="button" class="btn small" data-action="edit-runner" data-shard="' + safeName + '">运行器</button>' +
          (name === 'default'
            ? '<span class="hint-inline">默认分片不可删除</span>'
            : '<button type="button" class="btn small danger" data-action="delete-shard" data-shard="' + safeName + '">删除</button>') +
        '</div>' +
        (name === 'default'
          ? '<p class="hint">默认分片的运行器：本中控手动触发时会作为 runner 输入传入；定时任务仍按 workbuddy.yml 的默认值。</p>'
          : '') +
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
      warnings.push('账号数 ' + total + ' 超过建议上限 ' + WB.DEFAULTS.maxAccountsTotal + '（每分片 2 个 × 4 分片）；超出部分 Actions 分钟数可能不够');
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

  function renderAccountShardOptions() {
    var sel = $('inpAccShard');
    var prev = sel.value;
    var shards = WB.shardList(state.shards);
    sel.innerHTML = shards.map(function (s) {
      var pool = state.pools[s.name] || WB.normalizePool(null);
      var n = WB.poolCount(pool);
      return '<option value="' + h(s.name) + '">' + h(s.label || s.name) +
        '（' + n + '/' + MAX_PER_SHARD + (s.enabled === false ? '，已停用' : '') + '）</option>';
    }).join('');
    if (prev && shards.some(function (s) { return s.name === prev; })) sel.value = prev;
  }

  function renderConnected() {
    renderSummary();

    var list = flattenAccounts();
    $('accountCount').textContent = list.length + ' 个';
    $('shardCount').textContent = WB.shardList(state.shards).length + ' 个';

    var accountListEl = $('accountList');
    if (!list.length) {
      accountListEl.innerHTML = '<div class="empty">还没有账号。展开下面的「＋ 添加账号」，粘贴 refresh_token 即可加入账号池。</div>';
    } else {
      accountListEl.innerHTML = list.map(accountCard).join('');
    }

    var shards = WB.shardList(state.shards);
    $('shardList').innerHTML = shards.map(shardCard).join('');

    renderAccountShardOptions();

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
    var key = btn.getAttribute('data-key') || '';

    if (action === 'set-mode') {
      setAccountMode(shard, key, btn.getAttribute('data-mode'));
    } else if (action === 'delete-account') {
      deleteAccount(shard, key);
    } else if (action === 'run-shard') {
      runShard(shard);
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
    var key = t.getAttribute('data-key') || '';

    if (action === 'toggle-account') {
      toggleAccount(shard, key, !!t.checked);
    } else if (action === 'toggle-shard') {
      toggleShard(shard, !!t.checked);
    } else if (action === 'move-account') {
      moveAccount(key, shard, t.value);
    } else if (action === 'force-shard') {
      state.force[shard] = !!t.checked;
    }
  }

  function bindEvents() {
    $('connectForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      connect();
    });
    $('addAccountForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      addAccount();
    });
    $('addShardForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      addShard();
    });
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
    if (branchInput) branchInput.value = state.cfg.branch;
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
