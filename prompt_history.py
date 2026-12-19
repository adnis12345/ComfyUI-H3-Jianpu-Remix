# -*- coding: utf-8 -*-
"""提示词历史：每次提交一采时把当时的提示词存一版，效果不好能翻出来恢复。

存储位置：
    output/jianpu2/<项目名>/prompt_history.sqlite
每个项目一份独立 SQLite 文件，整包拷走项目目录时历史跟着走。
project.json 里只记一个链接字段（文件名），真正的文本都在这个 sqlite 里，
不塞进 project.json —— 免得提示词改一次就重写整个项目文件。

路由（都挂在 ComfyUI 自己的 aiohttp 上）：
    POST /h3jianpu2/prompt-history  action=add   存一版
    POST /h3jianpu2/prompt-history  action=list  查某个片段的历史（倒序）

表结构（极简，别堆兜底）：
    id        自增主键
    ts        提交时间戳（秒）
    clip_id   片段 id（面板里那张原片的稳定 id）
    segment   段号
    prompt    当时的提示词全文
"""

from __future__ import annotations

import os
import sqlite3
import time

from aiohttp import web
from server import PromptServer

try:
    from . import project
except ImportError:          # 离线跑测试时没有包上下文
    import project

#: 历史文件名（放在项目目录下；project.json 里也只存这个名字作为链接）
#: 常量定义在 project.py，两边共用一份，别各写各的。
HISTORY_FILE = project.HISTORY_FILE


def db_path(name: str) -> str:
    """项目名 -> 历史 sqlite 的绝对路径。项目目录用 project.py 的口径算。"""
    rel = project.dir_of(str(name or "").strip())
    if not rel:
        raise ValueError("项目名不合法：%s" % name)
    return os.path.join(project._abs(rel), HISTORY_FILE)


def _table(conn: sqlite3.Connection) -> None:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS history ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "ts REAL NOT NULL, "
        "clip_id TEXT NOT NULL, "
        "segment INTEGER NOT NULL, "
        "prompt TEXT NOT NULL)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS ix_history_clip ON history(clip_id, id)")


def add(name: str, clip_id: str, segment: int, prompt: str) -> dict:
    """存一版。返回刚存进去那条（带 id/ts），方便前端即时刷新。"""
    path = db_path(name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    ts = time.time()
    with sqlite3.connect(path) as conn:
        _table(conn)
        cur = conn.execute(
            "INSERT INTO history(ts, clip_id, segment, prompt) VALUES(?,?,?,?)",
            (ts, str(clip_id or ""), max(1, int(segment or 1)), str(prompt or "")),
        )
        row_id = int(cur.lastrowid or 0)
    return {"id": row_id, "ts": ts, "clip_id": str(clip_id or ""),
            "segment": max(1, int(segment or 1)), "prompt": str(prompt or "")}


def remove(name: str, clip_id: str, entry_id: int) -> int:
    """删一条历史。限定 clip_id，避免误删别的片段的同 id 记录。返回删除行数。"""
    path = db_path(name)
    if not os.path.isfile(path):
        return 0
    with sqlite3.connect(path) as conn:
        _table(conn)
        cur = conn.execute(
            "DELETE FROM history WHERE id=? AND clip_id=?",
            (int(entry_id or 0), str(clip_id or "")),
        )
        return int(cur.rowcount or 0)


def list_for(name: str, clip_id: str, limit: int = 100) -> list[dict]:
    """某个片段的历史，最新在前。"""
    path = db_path(name)
    if not os.path.isfile(path):
        return []
    with sqlite3.connect(path) as conn:
        _table(conn)
        rows = conn.execute(
            "SELECT id, ts, clip_id, segment, prompt FROM history "
            "WHERE clip_id=? ORDER BY id DESC LIMIT ?",
            (str(clip_id or ""), max(1, min(500, int(limit or 100)))),
        ).fetchall()
    return [{"id": int(r[0]), "ts": float(r[1]), "clip_id": str(r[2]),
             "segment": int(r[3]), "prompt": str(r[4])} for r in rows]


async def handle_history(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    action = str(payload.get("action") or "list").strip().lower()
    name = str(payload.get("project") or "").strip()
    clip_id = str(payload.get("clip_id") or "").strip()
    if not name:
        return web.json_response({"ok": False, "error": "缺少项目名"}, status=400)

    try:
        if action == "add":
            entry = add(name, clip_id, payload.get("segment"), payload.get("prompt"))
            return web.json_response({"ok": True, "entry": entry})
        if action == "list":
            items = list_for(name, clip_id, payload.get("limit"))
            return web.json_response({"ok": True, "items": items, "file": HISTORY_FILE})
        if action in ("remove", "delete"):
            removed = remove(name, clip_id, payload.get("id"))
            return web.json_response({"ok": True, "removed": removed})
    except (OSError, ValueError, sqlite3.Error) as error:
        return web.json_response({"ok": False, "error": "%s: %s" % (type(error).__name__, error)},
                                 status=400)
    return web.json_response({"ok": False, "error": "不认识的 action：%s" % action}, status=400)


def register_routes() -> None:
    PromptServer.instance.routes.post("/h3jianpu2/prompt-history")(handle_history)
    print("[H3俭朴2] 提示词历史路由已注册：POST /h3jianpu2/prompt-history")
