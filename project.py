# -*- coding: utf-8 -*-
"""一个项目一份 project.json，放在项目目录根下：

    output/jianpu2/<项目名>/
        project.json   提示词、参数、卡片清单、结果索引、合并记录
        assets/        原片 / 深度视频 / 参考图的副本
        <原片目录>/     一采结果 / 二采结果 / 合并结果 / cache（见 workspace.py）

为什么要有它：成片和 latent 一直存在磁盘上，但提示词、参数、素材本身只活在
画布（node.properties）和 input/ 里。画布没存住或者换台电脑，就只剩一堆不知道
当初写的什么提示词的视频。把这几样写进项目目录，拷走一个文件夹就能接着做。

素材是复制一份到 assets/ 的：input/ 是 ComfyUI 的公共上传区，项目目录要能独立搬走。
生成时仍然读 input 里那一份（VHS 只认 input），assets/ 是给人和别的机器看的那一份。

写盘一律 temp + os.replace，避免并发读到半个文件。schema 版本号留着，以后改结构好迁移。
"""

from __future__ import annotations

import json
import os
import shutil
import time

from aiohttp import web

import folder_paths

try:
    from . import workspace
except ImportError:          # 离线跑测试时没有包上下文
    import workspace

#: 项目文件版本。结构一改就加一，读的时候不认识就老实说「不认」而不是瞎套
SCHEMA = 2

#: 项目文件名（固定）
FILE = "project.json"

#: 素材副本目录名
ASSETS = "assets"

#: 卡片里只记这几个字段，前端多塞的垃圾一律不落盘。
#: dir 是这张卡在项目里的子目录名，算一次就固定下来，之后不再重算（序号会漂）。
CLIP_KEYS = ("id", "dir", "name", "file", "depthVideo", "maskBlack", "maskGreen",
             "refImages", "refIgnore", "refImageIgnore", "prompt", "frames",
             "startFrame", "segment", "results", "merged", "maskParams")

#: 面板参数
PARAM_KEYS = ("first_megapixels", "second_megapixels", "aspect_ratio",
              "segment_frames", "size_step")

#: 结果 / 合并片按阶段存
STAGE_KEYS = ("first", "second")

#: 老目录（加项目层之前）里的阶段子目录，用来判断一个目录是不是俭朴2 的产物
LEGACY_DIRS = (workspace.STAGE_DIRS["first"], workspace.STAGE_DIRS["second"],
               workspace.MERGED_DIR)


# ---------------------------------------------------------------- 路径


def dir_of(name: str) -> str:
    """项目名 -> 项目目录（相对 output，正斜杠）。不合法的名字返回空串。"""
    slug = workspace.project_slug(name)
    return "%s/%s" % (workspace.ROOT, slug) if slug else ""


def _abs(rel: str) -> str:
    return workspace.abs_output(rel)


# ---------------------------------------------------------------- 素材归档


def _input_abs(ref) -> str | None:
    """素材 ref -> input 目录里的绝对路径；越界 / 不存在都返回 None。

    上传后 ref 形如 {name, subfolder, type:"input"}，subfolder 可能为空。
    只认 input 根下的，别的 type（output/temp）不搬。
    """
    if isinstance(ref, str):
        ref = {"name": ref}
    if not isinstance(ref, dict):
        return None
    name = str(ref.get("name") or "").strip()
    sub = str(ref.get("subfolder") or "").strip().strip("/")
    kind = str(ref.get("type") or "input")
    if kind != "input" or not name:
        return None
    if ".." in name or ".." in sub:
        return None
    try:
        root = os.path.abspath(folder_paths.get_input_directory())
    except Exception:
        return None
    path = os.path.abspath(os.path.join(root, sub.replace("/", os.sep), name))
    if os.path.commonpath([root, path]) != root or not os.path.isfile(path):
        return None
    return path


def archive_assets(rel: str, clips: list[dict]) -> list[dict]:
    """把整个项目用到的素材复制到 <项目>/assets/，返回清单。

    同一份素材（同名同大小）已经在里面就不再拷，避免每次保存都搬几百 MB。
    同名但大小不同 = 用户换了片子，覆盖掉。
    """
    jobs: list[tuple[str, object]] = []
    for clip in clips:
        jobs.append(("source", clip.get("file")))
        jobs.append(("depth", clip.get("depthVideo")))
        jobs.append(("mask_black", clip.get("maskBlack")))
        jobs.append(("mask_green", clip.get("maskGreen")))
        jobs.extend(("ref", ref) for ref in (clip.get("refImages") or []))

    try:
        dst_dir = os.path.join(_abs(rel), ASSETS)
    except ValueError:
        return []
    made = []
    seen = set()          # 多张卡可能共用同一张参考图：同一个文件只记一条
    for role, ref in jobs:
        src = _input_abs(ref)
        if not src:
            continue
        name = os.path.basename(src)
        if name in seen:
            continue
        seen.add(name)
        dst = os.path.join(dst_dir, name)
        try:
            size = os.path.getsize(src)
            if os.path.isfile(dst) and os.path.getsize(dst) == size:
                made.append({"role": role, "name": name, "bytes": size})
                continue
            os.makedirs(dst_dir, exist_ok=True)
            shutil.copy2(src, dst)
            made.append({"role": role, "name": name, "bytes": size})
        except OSError as error:
            print("[H3俭朴2] 素材归档失败（%s）：%s" % (name, error))
    return made


# ---------------------------------------------------------------- 读写


def _clean_clip(clip: dict, index: int, known: dict | None = None) -> dict:
    clip = clip if isinstance(clip, dict) else {}
    out = {}
    for key in CLIP_KEYS:
        if key in clip:
            out[key] = clip[key]
    if not isinstance(out.get("prompt"), str):
        out["prompt"] = ""
    if not isinstance(out.get("refImages"), list):
        out["refImages"] = []
    # 参考视频「忽略」开关：下标即槽位（0=原片、1=深度…），true 表示这一路不喂给 H3
    if not isinstance(out.get("refIgnore"), list):
        out["refIgnore"] = []
    # 参考图逐张忽略，和 refImages 同下标同长度
    if not isinstance(out.get("refImageIgnore"), list):
        out["refImageIgnore"] = []
    if not isinstance(out.get("results"), dict):
        out["results"] = {}
    if not isinstance(out.get("merged"), dict):
        out["merged"] = {}
    # dir 算一次就固定：优先用传上来的，其次用上一次落盘时同 id 的记录，
    # 都没有才现算。卡片顺序一变索引就漂，重算会把目录换掉、轨道上的成片全失踪。
    name = str(out.get("dir") or "").strip().strip("/")
    if not name and known:
        name = str(known.get(str(out.get("id") or "")) or "").strip("/")
    if not name:
        name = workspace.clip_dir(index, clip, str(clip.get("id") or ""))
    out["dir"] = name
    return out


def _clean_params(params: dict) -> dict:
    params = params if isinstance(params, dict) else {}
    return {key: params[key] for key in PARAM_KEYS if key in params}


def _clean_clips(clips, known: dict | None = None) -> list[dict]:
    if not isinstance(clips, list):
        return []
    return [_clean_clip(item, i, known) for i, item in enumerate(clips)]


def _write(rel: str, data: dict) -> None:
    """原子写一份 project.json（temp + os.replace，别让并发读到半个文件）。"""
    path = _abs("%s/%s" % (rel, FILE))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = path + ".tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=1)
    os.replace(temp, path)


def save(name: str, payload: dict) -> dict:
    """写一份 project.json，返回写进去的内容（含 dir 和每张卡的目录）。"""
    rel = dir_of(name)
    if not rel:
        raise ValueError("项目名不合法：%s" % name)

    # 上一次落盘的 id -> dir：前端万一没带 dir（老画布 / 手改过的画布），
    # 按 id 认回来，绝不因为「这次没传」就把目录换掉
    old = read(rel)
    known = {}
    if old:
        for item in old.get("clips") or []:
            if isinstance(item, dict) and item.get("id") and item.get("dir"):
                known[str(item["id"])] = str(item["dir"])

    clips = _clean_clips(payload.get("clips"), known)
    data = {
        "schema": SCHEMA,
        "name": os.path.basename(rel),
        "dir": rel,
        "updated": time.time(),
        "active": str(payload.get("active") or ""),
        "params": _clean_params(payload.get("params") or {}),
        "clips": clips,
    }
    if payload.get("archive"):
        data["assets"] = archive_assets(rel, clips)
    else:
        # 不归档时保留上一次的清单，别每次存提示词都把素材记录抹掉
        if old and isinstance(old.get("assets"), list):
            data["assets"] = old["assets"]

    _write(rel, data)
    return data


def read(rel: str) -> dict | None:
    """按项目目录（相对 output）读 project.json；没有 / 坏了 / 版本不认都返回 None。

    项目身份以**目录名**为准。整目录复制出来的副本里，project.json 的 name/dir 还是
    源项目的值：不纠正的话，列表里两个项目都显示「当前」、点副本打开的仍是源项目、
    保存也写回源目录。读的时候按所在目录纠正，让列表/打开/保存三处认同一个身份。
    """
    try:
        path = _abs("%s/%s" % (rel, FILE))
    except ValueError:
        return None
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as error:
        print("[H3俭朴2] project.json 读不动（%s）：%s" % (path, error))
        return None
    if not isinstance(data, dict) or int(data.get("schema") or 0) != SCHEMA:
        return None
    folder = os.path.basename(str(rel).rstrip("\\/"))
    if folder:
        data["name"] = folder
        data["dir"] = str(rel).replace("\\", "/")
    return data


def load(name: str) -> dict | None:
    rel = dir_of(name)
    return read(rel) if rel else None


def create(name: str) -> dict:
    """新建一个空项目。同名已存在就报错，绝不覆盖别人的目录。"""
    rel = dir_of(name)
    if not rel:
        raise ValueError("项目名不合法：%s" % name)
    path = _abs(rel)
    if os.path.exists(os.path.join(path, FILE)) or _legacy_dirs(path):
        raise ValueError("项目「%s」已经存在" % os.path.basename(rel))
    os.makedirs(path, exist_ok=True)
    return save(os.path.basename(rel), {"clips": [], "params": {}})


# ---------------------------------------------------------------- 列表


def _legacy_dirs(path: str) -> list[str]:
    """老结构（项目层之前）留下的阶段目录，有这个就说明里面已经有产物。"""
    return [name for name in LEGACY_DIRS if os.path.isdir(os.path.join(path, name))]


def _clip_hint(clip: dict) -> str:
    return str((clip.get("file") or {}).get("name") or clip.get("name") or "")


def list_projects() -> list[dict]:
    """output/jianpu2 下所有项目目录，按更新时间倒序。

    带 project.json 的是新项目；只有阶段目录没有 project.json 的，是加项目层
    之前留下的老目录，标成 legacy 让前端提示「打开会升级」，而不是装作没有。
    """
    try:
        root = _abs(workspace.ROOT)
    except ValueError:
        return []
    if not os.path.isdir(root):
        return []

    items = []
    for name in sorted(os.listdir(root)):
        full = os.path.join(root, name)
        if not os.path.isdir(full):
            continue
        data = read("%s/%s" % (workspace.ROOT, name))
        if data:
            clips = data.get("clips") or []
            items.append({
                "name": str(data.get("name") or name),
                "dir": "%s/%s" % (workspace.ROOT, name),
                "updated": float(data.get("updated") or 0.0),
                "clips": [{"name": _clip_hint(clip), "dir": clip.get("dir") or "",
                           "prompt": str(clip.get("prompt") or "")[:80]} for clip in clips],
                "legacy": False,
                "broken": False,
            })
            continue
        stages = _legacy_dirs(full)
        # 有 project.json 却读不出来（版本比插件新 / 文件坏了）也要列出来：
        # 装作没有的话用户只看到「项目不见了」，连文件在哪都不知道
        broken = os.path.isfile(os.path.join(full, FILE))
        if not stages and not broken:
            continue
        try:
            stamp = max([os.path.getmtime(os.path.join(full, s)) for s in stages]
                        + [os.path.getmtime(os.path.join(full, FILE)) if broken else 0.0])
        except OSError:
            stamp = 0.0
        items.append({
            "name": name,
            "dir": "%s/%s" % (workspace.ROOT, name),
            "updated": stamp,
            "clips": ([{"name": name, "dir": "", "prompt": ""}] if stages else []),
            "legacy": bool(stages) and not broken,
            "broken": broken,
        })
    items.sort(key=lambda item: item["updated"], reverse=True)
    return items


# ---------------------------------------------------------------- 打开（含老目录升级）


def _parse_legacy_name(folder: str) -> str:
    """`01_00_ab12cd` -> `00`。认不出来就用目录名本身。"""
    parts = str(folder or "").split("_")
    if len(parts) >= 2 and parts[0].isdigit() and len(parts[0]) == 2:
        return parts[1] or folder
    return folder


def upgrade_legacy(folder: str) -> str | None:
    """把老目录升级成「项目 / 原片子目录」两层，返回原片目录名。

    老结构是 output/jianpu2/01_原片_指纹/一采结果/，没有项目层。打开时把它
    整包挪进 output/jianpu2/<目录名>/<目录名>/，一次 move，同盘瞬时完成。
    只在用户主动点「打开」时做，不碰没被点开的目录。
    """
    rel = "%s/%s" % (workspace.ROOT, folder)
    base = _abs(rel)
    stages = _legacy_dirs(base)
    if not stages:
        return None
    dest = os.path.join(base, folder)
    os.makedirs(dest, exist_ok=True)
    for sub in stages + [workspace.CACHE_DIR]:
        src = os.path.join(base, sub)
        if not os.path.isdir(src):
            continue
        target = os.path.join(dest, sub)
        if os.path.exists(target):
            continue
        try:
            shutil.move(src, target)
        except OSError as error:
            print("[H3俭朴2] 老目录升级失败（%s）：%s" % (sub, error))
            return None
    print("[H3俭朴2] 老目录已升级为项目：%s" % rel)
    return folder


def open_project(name: str) -> dict:
    """打开一个项目：读 project.json；老目录先升级再生成一份。

    老目录里的原片信息已经丢了（目录名里只剩压过的名字），所以卡片 name 能还原
    就还原，file 留空 —— 前端会提示「这个旧项目的原片要重新选一次」，
    成片、缓存、提示词都还在。
    """
    rel = dir_of(name)
    if not rel:
        raise ValueError("项目名不合法：%s" % name)
    data = read(rel)
    if data:
        return data

    base = _abs(rel)
    if not _legacy_dirs(base):
        raise ValueError("没有这个项目：%s" % name)

    folder = upgrade_legacy(os.path.basename(rel))
    if not folder:
        raise ValueError("老目录升级失败：%s（产物还在，没动）" % name)
    return save(os.path.basename(rel), {
        "active": "",
        "params": {},
        "clips": [{
            "id": "clip-legacy-%s" % folder,
            "dir": folder,
            "name": _parse_legacy_name(folder),
            "prompt": "",
            "results": {},
            "merged": {},
        }],
    })


# ---------------------------------------------------------------- 导入


def _looks_like_project(path: str) -> bool:
    return os.path.isfile(os.path.join(path, FILE)) or bool(_legacy_dirs(path))


def scan_path(raw: str) -> list[dict]:
    """扫一个本机路径，列出能导入的项目。

    给的是项目目录本身，就只报它一个；给的是上一层（比如桌面上放了几个项目），
    就把它下面像项目的子目录都报出来。不递归，免得扫到 model 目录里去。
    """
    path = os.path.abspath(os.path.expanduser(str(raw or "").strip()))
    if not os.path.isdir(path):
        raise ValueError("不是文件夹：%s" % raw)
    if _looks_like_project(path):
        return [{"name": os.path.basename(path.rstrip("\\/")), "path": path,
                 "legacy": not os.path.isfile(os.path.join(path, FILE))}]
    items = []
    for name in sorted(os.listdir(path)):
        full = os.path.join(path, name)
        if os.path.isdir(full) and _looks_like_project(full):
            items.append({"name": name, "path": full,
                          "legacy": not os.path.isfile(os.path.join(full, FILE))})
    return items


def _unique_slug(slug: str) -> str:
    """目标目录重名时加 -2、-3…；一个都不覆盖。"""
    base = _abs(workspace.ROOT)
    candidate, n = slug, 1
    while os.path.exists(os.path.join(base, candidate)):
        n += 1
        candidate = "%s-%d" % (slug, n)
    return candidate


def import_project(src_path: str, name: str = "") -> dict:
    """把一个外部项目文件夹整个复制进 output/jianpu2，然后打开它。

    复制而不是移动：源目录是用户的备份，动它是越界。同名已存在时自动加后缀，
    也绝不覆盖 output 里已有的项目。
    """
    src = os.path.abspath(os.path.expanduser(str(src_path or "").strip()))
    if not os.path.isdir(src):
        raise ValueError("不是文件夹：%s" % src_path)
    if not _looks_like_project(src):
        raise ValueError("这里没有俭朴2 的项目（找不到 project.json 或 一采结果）")

    want = workspace.project_slug(name) or workspace.project_slug(os.path.basename(src.rstrip("\\/")))
    if not want:
        raise ValueError("项目名不合法")
    slug = _unique_slug(want)
    dest = _abs("%s/%s" % (workspace.ROOT, slug))

    shutil.copytree(src, dest)
    print("[H3俭朴2] 已导入项目：%s -> %s" % (src, dest))

    data = read("%s/%s" % (workspace.ROOT, slug))
    if data:
        # 目录可能因为重名被改了后缀：json 里的 name/dir 跟着改，别让面板显示旧路径
        rel = "%s/%s" % (workspace.ROOT, slug)
        if data.get("name") != slug or data.get("dir") != rel:
            data["name"] = slug
            data["dir"] = rel
            data["updated"] = time.time()
            _write(rel, data)
        return data
    # 导入的是老目录：走一次升级，产物当场可用
    return open_project(slug)


# ---------------------------------------------------------------- 路由


async def handle_project(request: web.Request) -> web.Response:
    """项目接口。action 决定做什么：

    create  新建（name）
    open    打开（name），老目录会升级
    save    存一份（name + clips/params/active，archive=true 时归档素材）
    list    列出 output/jianpu2 里的项目
    scan    扫一个本机路径，看有什么能导入（path）
    import  导入（path，可选 name）
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    action = str(payload.get("action") or "list").strip().lower()
    name = str(payload.get("name") or "").strip()

    try:
        if action == "list":
            return web.json_response({"ok": True, "projects": list_projects()})
        if action == "scan":
            return web.json_response({"ok": True, "items": scan_path(payload.get("path") or "")})
        if action == "create":
            data = create(name)
            return web.json_response({"ok": True, "project": data})
        if action == "open":
            data = open_project(name)
            return web.json_response({"ok": True, "project": data})
        if action == "import":
            data = import_project(payload.get("path") or "", name)
            return web.json_response({"ok": True, "project": data})
        if action == "save":
            data = save(name, payload)
            return web.json_response({
                "ok": True, "dir": data["dir"], "updated": data["updated"],
                # 前端把还没落过盘的卡片目录认领回去，之后一律用这个
                "dirs": [{"id": clip.get("id") or "", "dir": clip["dir"]}
                         for clip in data["clips"]],
            })
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": "%s: %s" % (type(error).__name__, error)},
                                 status=400)
    return web.json_response({"ok": False, "error": "不认识的 action：%s" % action}, status=400)


def register_routes() -> None:
    from server import PromptServer

    PromptServer.instance.routes.post("/h3jianpu2/project")(handle_project)
    print("[H3俭朴2] 项目文件路由已注册：POST /h3jianpu2/project")
