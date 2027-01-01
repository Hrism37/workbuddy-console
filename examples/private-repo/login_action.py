#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WorkBuddy 短信登录（GitHub Actions 一次性任务，由 WorkBuddy 中控 dispatch 触发）。

环境变量：
  ACTION   send = 发送验证码；login = 用验证码换令牌并写入账号池
  PHONE    11 位手机号
  SMS_CODE 短信验证码（仅 login）
  SHARD    目标分片名（默认 default）
  LABEL    备注（可选，最多 40 字）

安全约定：绝不打印 sms_code / refresh_token / access_token；日志只出现脱敏手机号。
令牌只写入私有仓库的账号池文件（pool.json / pools/<分片>.json），并随提交推送回仓库。
"""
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

ROOT = Path(__file__).resolve().parent
TZ = timezone(timedelta(hours=8))
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PHONE_RE = re.compile(r"^1[3-9]\d{9}$")
CODE_RE = re.compile(r"^\d{4,8}$")
MAX_ACCOUNTS_PER_SHARD = 4
API = "https://www.workbuddy.cn"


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


def apply_and_push(target_name, phone, rt, at, label):
    """在最新 main 上写入/移动账号并推送；冲突时重试。返回 (ok, message)。"""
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
        acc.update({k: v for k, v in existing.items() if k not in ("rt", "at", "shard", "updated", "rtUpdated")})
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


def main():
    action = (os.environ.get("ACTION") or "").strip().lower()
    phone = (os.environ.get("PHONE") or "").strip()
    code = (os.environ.get("SMS_CODE") or "").strip()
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
    print("未知 ACTION：需为 send 或 login")
    return 1


if __name__ == "__main__":
    sys.exit(main())
