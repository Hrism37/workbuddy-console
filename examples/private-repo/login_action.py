#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WorkBuddy 登录（GitHub Actions 一次性任务，由 WorkBuddy 中控 dispatch 触发）。

环境变量：
  ACTION   send = 发送验证码；login = 用验证码换令牌；
           browser = 申请官方浏览器授权链接；browser-finish = 确认授权并写入账号池
  PHONE    11 位手机号（send / login）
  SMS_CODE 短信验证码（仅 login）
  SESSION  浏览器授权会话标识（browser / browser-finish 必填）
  SHARD    目标分片名（默认 default）
  LABEL    备注（可选，最多 40 字）

安全约定：绝不打印 sms_code / refresh_token / access_token / authUrl；日志只出现脱敏手机号。
令牌只写入私有仓库的账号池文件（pool.json / pools/<分片>.json），授权链接只写入私有仓库的
login-session.json（不含任何令牌），随提交推送回仓库供中控读取。
"""
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent
TZ = timezone(timedelta(hours=8))
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PHONE_RE = re.compile(r"^1[3-9]\d{9}$")
CODE_RE = re.compile(r"^\d{4,8}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_ACCOUNTS_PER_SHARD = 4
API = "https://www.workbuddy.cn"
SESSION_FILE = "login-session.json"
SESSION_TTL = 300
PENDING_CODE = 11217
AUTH_STATE_URL = os.environ.get(
    "WORKBUDDY_AUTH_STATE_URL",
    "https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy",
)
AUTH_TOKEN_URL = os.environ.get(
    "WORKBUDDY_AUTH_TOKEN_URL",
    "https://www.workbuddy.cn/v2/plugin/auth/token",
)


def now_str():
    return datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S")


def now_minute():
    return now_str()[:16]


def mask_phone(phone):
    p = str(phone or "").strip()
    if len(p) == 11 and p.isdigit():
        return p[:3] + "****" + p[7:]
    return "***"


def official(pathname, payload):
    """POST 到 WorkBuddy 官方接口，返回 {http, json, err}；不返回/不打印任何响应原文。"""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        API + pathname,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/plain, */*",
            "Origin": "https://www.workbuddy.cn",
            "Referer": "https://www.workbuddy.cn/",
            "User-Agent": UA,
            "Content-Length": str(len(body)),
        },
    )
    http = 0
    raw = ""
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            http = resp.status
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        http = exc.code
        try:
            raw = exc.read().decode("utf-8", "replace")
        except Exception:
            raw = ""
    except Exception as exc:  # 超时、DNS、连接失败等
        return {"http": 0, "json": None, "err": "网络请求失败：" + str(exc)}
    try:
        data = json.loads(raw)
    except Exception:
        data = None
    return {"http": http, "json": data if isinstance(data, dict) else None, "err": ""}


def http_ok(res):
    return isinstance(res.get("http"), int) and 200 <= res["http"] < 300


def api_ok(res):
    d = res.get("json") or {}
    return http_ok(res) and d.get("code") in (None, 0)


def browser_request(url, method, payload=None):
    """匿名调用官方插件授权接口；返回 {http, json, err}，不打印响应原文。"""
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/plain, */*",
        "Origin": "https://www.workbuddy.cn",
        "Referer": "https://www.workbuddy.cn/",
        "User-Agent": UA,
        "X-Domain": "www.workbuddy.cn",
        "X-No-Authorization": "true",
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
        "X-No-Department-Info": "true",
    }
    if body is not None:
        headers["Content-Length"] = str(len(body))
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    http = 0
    raw = ""
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            http = resp.status
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        http = exc.code
        try:
            raw = exc.read().decode("utf-8", "replace")
        except Exception:
            raw = ""
    except Exception as exc:
        return {"http": 0, "json": None, "err": "网络请求失败：" + str(exc)}
    try:
        data = json.loads(raw)
    except Exception:
        data = None
    return {"http": http, "json": data if isinstance(data, dict) else None, "err": ""}


def safe_msg(text, limit=200):
    s = str(text or "")
    s = re.sub(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[已隐藏]", s)
    return s[:limit]


def jwt_payload(token):
    try:
        part = str(token or "").split(".")[1]
        part += "=" * (-len(part) % 4)
        data = json.loads(base64.urlsafe_b64decode(part).decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def validate_browser_tokens(at, rt):
    """校验浏览器授权返回的 AT/RT 结构；不打印令牌原文。"""
    errors = []
    allowed = {
        "https://www.codebuddy.cn/auth/realms/copilot",
        "https://www.workbuddy.cn/auth/realms/copilot",
        "https://copilot.tencent.com/auth/realms/copilot",
    }
    for name, tok, expected in (("access_token", at, "Bearer"), ("refresh_token", rt, "Offline")):
        if not isinstance(tok, str) or tok.count(".") != 2 or not tok.startswith("eyJ"):
            errors.append("%s 不是三段式 JWT" % name)
            continue
        payload = jwt_payload(tok)
        typ = str(payload.get("typ") or "")
        iss = str(payload.get("iss") or "")
        if typ and typ != expected:
            errors.append("%s 的 typ 异常" % name)
        if iss and iss not in allowed:
            errors.append("%s 的签发域异常" % name)
    return errors


def read_session():
    try:
        d = json.loads((ROOT / SESSION_FILE).read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def write_session(session_id, fields, replace=False, commit_msg="chore: 更新浏览器授权会话"):
    """把授权会话写入私有仓库 login-session.json（不含令牌），提交推送并处理冲突。"""
    ensure_git_identity()
    last = "写入重试次数用尽"
    for _ in range(3):
        rc, _ = git("fetch", "origin", "main")
        if rc != 0:
            last = "拉取仓库失败"
            time.sleep(3)
            continue
        git("reset", "--hard", "FETCH_HEAD")
        cur = read_session()
        data = {} if (replace or cur.get("session") != session_id) else cur
        data.update(fields)
        data["version"] = 1
        data["session"] = session_id
        data["updatedAt"] = now_str()
        (ROOT / SESSION_FILE).write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        git("add", "--", SESSION_FILE)
        rc, _ = git("diff", "--cached", "--quiet")
        if rc == 0:
            return True, ""
        rc, _ = git("commit", "-m", commit_msg)
        if rc != 0:
            last = "提交失败"
            time.sleep(2)
            continue
        rc, _ = git("push", "origin", "HEAD:main")
        if rc == 0:
            return True, ""
        last = "推送到仓库失败"
        time.sleep(3)
    return False, last


def browser_error(session_id, shard, label, message):
    if not session_id:
        return
    write_session(
        session_id,
        {
            "status": "error",
            "shard": shard,
            "target": shard,
            "label": label,
            "maskedOwner": "",
            "authUrl": "",
            "state": "",
            "message": safe_msg(message, 300),
            "expiresAt": "",
            "expiresAtEpoch": 0,
        },
        replace=True,
        commit_msg="chore: 浏览器授权失败",
    )


def poll_browser_token(state, timeout_s=60, interval=2.0):
    """轮询官方授权结果；返回 {status: success|pending|error, ...}。"""
    join = "&" if "?" in AUTH_TOKEN_URL else "?"
    url = AUTH_TOKEN_URL + join + "state=" + quote(str(state or ""))
    deadline = time.time() + max(1, int(timeout_s or 60))
    while time.time() < deadline:
        res = browser_request(url, "GET")
        d = res.get("json") or {}
        data = d.get("data") if isinstance(d.get("data"), dict) else {}
        at = data.get("accessToken") or data.get("access_token") or d.get("accessToken") or d.get("access_token") or ""
        rt = data.get("refreshToken") or data.get("refresh_token") or d.get("refreshToken") or d.get("refresh_token") or ""
        if at and rt:
            return {"status": "success", "at": str(at), "rt": str(rt)}
        if at and not rt:
            return {"status": "error", "message": "授权响应缺少 refresh_token"}
        code = d.get("code")
        if code in (PENDING_CODE, 0, None):
            time.sleep(interval)
            continue
        msg = safe_msg(d.get("msg") or d.get("error") or "", 160)
        return {"status": "error", "message": "授权轮询失败：" + (msg or "未知错误")}
    return {
        "status": "pending",
        "message": "尚未完成授权，请在官方页面完成授权后再次点击「我已完成授权」",
    }


def do_send(phone):
    res = official("/v2/plugin/login/send-sms", {"phone": phone, "login_method": "phone"})
    if api_ok(res):
        print("验证码已发送（5 分钟内有效），手机号 " + mask_phone(phone))
        return 0
    d = res.get("json") or {}
    msg = str(d.get("msg") or d.get("error") or res.get("err") or ("HTTP %s" % res.get("http")))
    if "12155" in msg or d.get("code") == 12155:
        msg = "发送太频繁，请稍后再试"
    print("验证码发送失败：%s（手机号 %s）" % (msg, mask_phone(phone)))
    return 1


def load_shards():
    try:
        d = json.loads((ROOT / "shards.json").read_text(encoding="utf-8"))
        if isinstance(d, dict) and isinstance(d.get("shards"), dict) and d["shards"].get("default"):
            return d
    except Exception:
        pass
    return {
        "version": 1,
        "shards": {
            "default": {
                "name": "default",
                "label": "默认（GitHub 托管）",
                "runner": ["ubuntu-latest"],
                "enabled": True,
                "workflow": "workbuddy.yml",
                "pool": "pool.json",
                "lastRun": "last-run.json",
            }
        },
    }


def pool_rel(sh):
    p = sh.get("pool") if isinstance(sh, dict) else None
    if p:
        return str(p)
    name = (sh or {}).get("name") or "default"
    return "pool.json" if name == "default" else "pools/%s.json" % name


def safe_path(rel):
    p = (ROOT / rel).resolve()
    root = str(ROOT.resolve())
    if p != ROOT.resolve() and not str(p).startswith(root + os.sep):
        raise ValueError("非法账号池路径")
    return p


def read_pool(rel):
    try:
        d = json.loads(safe_path(rel).read_text(encoding="utf-8"))
        accs = d.get("accounts") if isinstance(d, dict) else None
        return {
            "version": 1,
            "updated": (d.get("updated") or "") if isinstance(d, dict) else "",
            "accounts": accs if isinstance(accs, dict) else {},
        }
    except Exception:
        return {"version": 1, "updated": "", "accounts": {}}


def write_pool(rel, pool):
    p = safe_path(rel)
    p.parent.mkdir(parents=True, exist_ok=True)
    pool["version"] = 1
    pool["updated"] = now_str()
    p.write_text(json.dumps(pool, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def git(*args):
    try:
        r = subprocess.run(
            ["git"] + list(args),
            cwd=str(ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        return r.returncode, r.stdout or ""
    except Exception as exc:
        return 1, str(exc)


def ensure_git_identity():
    """提交前确保仓库有 git 身份（Actions checkout 默认未设置）。"""
    name = git("config", "user.name")
    if name[0] != 0 or not (name[1] or "").strip():
        git("config", "user.name", "workbuddy-bot")
    email = git("config", "user.email")
    if email[0] != 0 or not (email[1] or "").strip():
        git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")


def apply_and_push(target_name, phone, rt, at, label):
    """在最新 main 上写入/移动账号并推送；冲突时重试。返回 (ok, message)。"""
    ensure_git_identity()
    last = "写入重试次数用尽"
    for attempt in range(1, 5):
        rc, _ = git("fetch", "origin", "main")
        if rc != 0:
            last = "拉取仓库失败"
            time.sleep(3)
            continue
        git("reset", "--hard", "FETCH_HEAD")

        shards = load_shards()
        target = (shards.get("shards") or {}).get(target_name)
        if not target:
            return False, "目标分片不存在：" + target_name
        if target.get("enabled") is False:
            return False, "目标分片已停用：" + target_name

        t_rel = pool_rel(target)
        t_pool = read_pool(t_rel)

        # 目标分片容量校验：已在该分片更新令牌不占新名额；从别处移入需占名额
        if phone not in t_pool["accounts"] and len(t_pool["accounts"]) >= MAX_ACCOUNTS_PER_SHARD:
            return (
                False,
                "分片 %s 已有 %d 个账号（每台服务器最多 %d 个）。请新建分片，或先移动/删除账号"
                % (target_name, len(t_pool["accounts"]), MAX_ACCOUNTS_PER_SHARD),
            )

        # 查找该手机号当前所在分片
        old_name, old_rel, old_pool = None, None, None
        for name, sh in (shards.get("shards") or {}).items():
            if not isinstance(sh, dict):
                continue
            rel = pool_rel(sh)
            pool = read_pool(rel)
            if phone in pool["accounts"]:
                if name != target_name:
                    old_name, old_rel, old_pool = name, rel, pool
                break

        added = phone not in t_pool["accounts"]
        existing = t_pool["accounts"].get(phone) or {}
        acc = {
            "phone": phone,
            "label": existing.get("label") or "",
            "mode": "full" if existing.get("mode") == "full" else "standard",
            "enabled": existing.get("enabled") is not False,
            "rt": "",
            "at": "",
            "rtUpdated": "",
            "shard": target_name,
        }
        carry_exclude = (
            "rt", "at", "shard", "updated", "rtUpdated",
            # 重新登录即视为恢复：清空失败计数与自动跳过标记
            "failStreak", "lastFailDate", "lastFailReason",
            "autoSkipped", "autoSkippedAt", "autoSkipReason",
        )
        acc.update({k: v for k, v in existing.items() if k not in carry_exclude})
        if added and old_pool and phone in old_pool["accounts"]:
            oa = old_pool["accounts"][phone]
            acc["mode"] = "full" if oa.get("mode") == "full" else "standard"
            acc["enabled"] = oa.get("enabled") is not False
            acc["label"] = oa.get("label") or ""
        if label:
            acc["label"] = label
        acc["phone"] = phone
        acc["rt"] = rt
        acc["at"] = at
        acc["shard"] = target_name
        acc["rtUpdated"] = now_minute()
        acc["updated"] = now_str()
        t_pool["accounts"][phone] = acc
        write_pool(t_rel, t_pool)

        paths = [t_rel]
        moved_from = None
        if old_rel is not None and old_rel != t_rel:
            old_pool["accounts"].pop(phone, None)
            write_pool(old_rel, old_pool)
            paths.append(old_rel)
            moved_from = old_name

        git("add", "--", *paths)
        rc, _ = git("diff", "--cached", "--quiet")
        if rc == 0:
            if moved_from:
                return True, "账号已移入分片 " + target_name
            if added:
                return True, "账号已加入分片 " + target_name
            return True, "令牌已更新，账号已在分片 " + target_name

        rc, _ = git("commit", "-m", "chore: 登录更新账号 %s（分片 %s）" % (mask_phone(phone), target_name))
        if rc != 0:
            last = "提交失败"
            time.sleep(2)
            continue
        rc, _ = git("push", "origin", "HEAD:main")
        if rc == 0:
            if moved_from:
                return True, "账号已移入分片 " + target_name
            if added:
                return True, "账号已加入分片 " + target_name
            return True, "令牌已更新，账号已在分片 " + target_name
        last = "推送到仓库失败"
        time.sleep(3)
    return False, "写入账号池失败（%s），请稍后重试" % last


def do_login(phone, code, shard, label):
    shards = load_shards()
    target = (shards.get("shards") or {}).get(shard)
    if not target:
        print("登录失败：目标分片不存在（%s）" % shard)
        return 1
    if target.get("enabled") is False:
        print("登录失败：目标分片已停用（%s）" % shard)
        return 1

    res = official("/v2/plugin/login/token", {"phone": phone, "sms_code": code, "login_method": "phone"})
    d = res.get("json") or {}
    if not api_ok(res):
        dc = d.get("code")
        if dc == 14704:
            msg = "验证码错误或已过期"
        elif res.get("http") == 0:
            msg = res.get("err") or "网络错误"
        else:
            raw = str(d.get("msg") or d.get("error") or ("HTTP %s" % res.get("http")))
            if ":" in raw:
                raw = raw.split(":")[-1].strip()
            msg = raw or "登录失败"
        if "login_risk_control_blocked" in msg:
            msg = (
                "WorkBuddy 风控拦截（login_risk_control_blocked，来源是 GitHub Actions 出口 IP，"
                "不是验证码错误）。请勿连续重试，等待一段时间后再试；"
                "或改用中控「高级」里的 refresh_token 导入"
            )
        print("登录失败：%s（手机号 %s，请重新获取验证码）" % (msg, mask_phone(phone)))
        return 1

    at = (
        d.get("access_token")
        or d.get("accessToken")
        or d.get("token")
        or ((d.get("data") or {}).get("access_token") if isinstance(d.get("data"), dict) else "")
        or ((d.get("data") or {}).get("accessToken") if isinstance(d.get("data"), dict) else "")
        or ((d.get("data") or {}).get("token") if isinstance(d.get("data"), dict) else "")
        or ""
    )
    rt = (
        d.get("refresh_token")
        or d.get("refreshToken")
        or ((d.get("data") or {}).get("refresh_token") if isinstance(d.get("data"), dict) else "")
        or ((d.get("data") or {}).get("refreshToken") if isinstance(d.get("data"), dict) else "")
        or ""
    )
    if not rt:
        print("登录失败：接口未返回 refresh_token（HTTP %s，手机号 %s）" % (res.get("http"), mask_phone(phone)))
        return 1

    git("config", "user.name", "workbuddy-bot")
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
    ok, msg = apply_and_push(shard, phone, str(rt), str(at), label)
    if ok:
        print("登录成功：%s（手机号 %s）" % (msg, mask_phone(phone)))
        return 0
    print("登录失败：%s（手机号 %s）" % (msg, mask_phone(phone)))
    return 1


def start_browser(session_id, shard, label):
    if not SESSION_RE.match(session_id):
        print("浏览器授权失败：会话标识格式不正确")
        return 1
    shards = load_shards()
    target = (shards.get("shards") or {}).get(shard)
    if not target:
        msg = "目标分片不存在：" + shard
        browser_error(session_id, shard, label, msg)
        print(msg)
        return 1
    if target.get("enabled") is False:
        msg = "目标分片已停用：" + shard
        browser_error(session_id, shard, label, msg)
        print(msg)
        return 1

    res = browser_request(AUTH_STATE_URL, "POST", {})
    d = res.get("json") or {}
    data = d.get("data") if isinstance(d.get("data"), dict) else {}
    state = str(data.get("state") or "")
    auth_url = str(data.get("authUrl") or "")
    if not http_ok(res) or not state or not auth_url:
        msg = safe_msg(d.get("msg") or d.get("error") or res.get("err") or ("HTTP %s" % res.get("http")))
        browser_error(session_id, shard, label, "生成授权链接失败：" + msg)
        print("生成授权链接失败：%s" % msg)
        return 1
    if not auth_url.startswith("https://"):
        browser_error(session_id, shard, label, "生成授权链接失败：链接协议异常")
        print("生成授权链接失败：链接协议异常")
        return 1

    expires_epoch = int(time.time()) + SESSION_TTL
    expires_at = datetime.fromtimestamp(expires_epoch, TZ).strftime("%Y-%m-%d %H:%M:%S")
    ok, werr = write_session(
        session_id,
        {
            "status": "waiting",
            "shard": shard,
            "target": shard,
            "label": label,
            "maskedOwner": "",
            "authUrl": auth_url,
            "state": state,
            "message": "请使用手机扫码，或在电脑浏览器打开链接完成官方授权（5 分钟内有效）",
            "createdAt": now_str(),
            "expiresAt": expires_at,
            "expiresAtEpoch": expires_epoch,
            "runUrl": "",
        },
        replace=True,
        commit_msg="chore: 创建浏览器授权会话",
    )
    if not ok:
        print("授权链接已生成但写入仓库失败：%s" % werr)
        return 1
    print("浏览器授权会话已创建（链接 5 分钟内有效，未打印到日志）")
    return 0


def do_browser_finish(session_id, shard, label):
    if not SESSION_RE.match(session_id):
        print("浏览器授权失败：会话标识格式不正确")
        return 1
    sess = read_session()
    if not sess or sess.get("session") != session_id:
        print("授权会话不存在或已被新的会话替换，请重新发起")
        return 1
    status = str(sess.get("status") or "")
    if status == "success":
        print("该授权会话已完成，无需重复确认")
        return 0
    if status == "error":
        print("授权会话失败：%s" % safe_msg(sess.get("message")))
        return 1
    if status == "expired":
        print("授权会话已过期，请重新发起")
        return 1

    target_name = str(sess.get("shard") or shard or "default")
    label = str(sess.get("label") or label or "")
    state = str(sess.get("state") or "")
    if not state:
        msg = "授权会话缺少 state，请重新发起"
        browser_error(session_id, target_name, label, msg)
        print(msg)
        return 1
    expires_epoch = int(sess.get("expiresAtEpoch") or 0)
    if expires_epoch and int(time.time()) >= expires_epoch:
        write_session(
            session_id,
            {
                "status": "expired",
                "authUrl": "",
                "state": "",
                "message": "授权链接已过期，请重新发起",
            },
            commit_msg="chore: 浏览器授权会话过期",
        )
        print("授权会话已过期，请重新发起")
        return 1

    result = poll_browser_token(state, timeout_s=55)
    if result.get("status") == "error":
        msg = result.get("message") or "授权失败，请重新发起"
        browser_error(session_id, target_name, label, msg)
        print(msg)
        return 1
    if result.get("status") == "pending":
        write_session(
            session_id,
            {"status": "pending", "message": result.get("message") or "尚未完成授权"},
            commit_msg="chore: 浏览器授权仍在等待",
        )
        print(result.get("message") or "尚未完成授权")
        return 0

    at = result.get("at") or ""
    rt = result.get("rt") or ""
    errors = validate_browser_tokens(at, rt)
    if errors:
        msg = "授权凭据校验失败：" + "；".join(errors)
        browser_error(session_id, target_name, label, msg)
        print(msg)
        return 1
    phone = str(jwt_payload(at).get("preferred_username") or "").strip()
    if not PHONE_RE.match(phone):
        msg = "授权成功但未能识别手机号，请使用手机号验证码登录或联系维护者"
        browser_error(session_id, target_name, label, msg)
        print(msg)
        return 1

    ok, msg = apply_and_push(target_name, phone, rt, at, label)
    if not ok:
        browser_error(session_id, target_name, label, "授权成功但写入账号池失败：" + str(msg))
        print("授权成功但写入账号池失败：%s" % msg)
        return 1

    wok, werr = write_session(
        session_id,
        {
            "status": "success",
            "shard": target_name,
            "target": target_name,
            "label": label,
            "maskedOwner": mask_phone(phone),
            "message": "授权成功：" + str(msg),
            "authUrl": "",
            "state": "",
            "expiresAt": "",
            "expiresAtEpoch": 0,
        },
        commit_msg="chore: 浏览器授权成功",
    )
    if not wok:
        print("账号已写入，但授权状态写入失败：%s" % werr)
    print("授权成功：%s（手机号 %s）" % (msg, mask_phone(phone)))
    return 0


def main():
    action = (os.environ.get("ACTION") or "").strip().lower()
    phone = (os.environ.get("PHONE") or "").strip()
    code = (os.environ.get("SMS_CODE") or "").strip()
    session_id = (os.environ.get("SESSION") or "").strip()
    shard = (os.environ.get("SHARD") or "").strip() or "default"
    label = (os.environ.get("LABEL") or "").strip()[:40]

    if action == "send":
        if not PHONE_RE.match(phone):
            print("手机号格式不正确：需为 11 位手机号")
            return 1
        return do_send(phone)
    if action == "login":
        if not PHONE_RE.match(phone) or not CODE_RE.match(code):
            print("登录失败：手机号或验证码格式不正确（验证码为 4–8 位数字）")
            return 1
        return do_login(phone, code, shard, label)
    if action == "browser":
        return start_browser(session_id, shard, label)
    if action == "browser-finish":
        return do_browser_finish(session_id, shard, label)
    print("未知 ACTION：需为 send、login、browser 或 browser-finish")
    return 1


if __name__ == "__main__":
    sys.exit(main())
