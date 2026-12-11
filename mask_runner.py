# -*- coding: utf-8 -*-
"""「遮罩视频」一键生成：拿面板上的原片，跑用户自己的遮罩工作流（SAM3 跟踪 + 遮罩扩散）。

和深度视频（depth_runner.py）完全同一套机制，差别只在多了一个输出和三个参数：

    POST /h3jianpu2/mask  {file, prompt?, max_objects?, expansion_px?, prefix?}
                                                        -> {ok, prompt_id}
    GET  /h3jianpu2/mask?prompt_id=...                  -> {ok, state, refs?, error?}

    * 模板 = 设置页「遮罩视频」栏「使用中」那套的 **API 文件**
    * 契约 = contracts/遮罩视频.json，落点按 **class + 标题** 绑定：
        VHS_LoadVideo「输入-原视频」        <- 面板上的原片
        CLIPTextEncode「输入-提示词」       <- 跟踪提示词
        SAM3_VideoTrack「视频跟踪」          <- 监控数量（max_objects）
        H3RelayExpandMask「遮罩扩散」        <- 扩散值（expansion_px）
        VHS_VideoCombine「输出-遮罩视频（黑）」<- 纯遮罩，落 input 叫 <原片名>-mask-black.mp4
        VHS_VideoCombine「输出-遮罩视频（绿）」<- 叠加预览，落 input 叫 <原片名>-mask-green.mp4
    * 提交 = API 原样，只写上面这些值。

绿的那个 Video Combine 在画布上 ``save_output`` 通常是关的，文件落在 temp；
这里按 ComfyUI 记录的 type 去取，不去改用户的图。
"""

from __future__ import annotations

import os
import shutil
import uuid

import folder_paths
from aiohttp import web
from server import PromptServer

try:
    from . import depth_runner as _dr
except ImportError:                      # 测试里单文件加载
    import depth_runner as _dr

#: 路由版本，/h3jianpu2/contract 会带上
#: 2：提交前把原片从项目 assets/ 补回 input（换机器后 input 是空的）
MASK_VERSION = 2

_CONTRACT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "contracts", "遮罩视频.json")

#: 契约里两个输出的 role
ROLE_BLACK = "mask_black"
ROLE_GREEN = "mask_green"


def _contract() -> dict:
    import json
    with open(_CONTRACT_FILE, encoding="utf-8") as handle:
        return json.load(handle)


def _spec(section: str, role: str) -> dict:
    return next((item for item in _contract().get(section) or []
                 if item.get("role") == role), {})


def resolve_template() -> str:
    try:
        from . import workflow_store as store
    except ImportError:
        import workflow_store as store
    name = store.active_name("mask")
    if not name:
        raise ValueError("设置页「遮罩视频」栏还没有使用中的工作流 —— "
                         "导入画布并点「使用」生成 API")
    return store.find_api(name)


def _params_of(payload: dict) -> dict:
    """从请求里取三个参数；没给的就不写（沿用画布上的值）。"""
    out = {}
    text = payload.get("prompt")
    if isinstance(text, str) and text.strip():
        out["mask_prompt"] = text.strip()
    for key, role, cast in (("max_objects", "track_count", int),
                            ("expansion_px", "mask_expand", int)):
        value = payload.get(key)
        if value is None or value == "":
            continue
        try:
            out[role] = cast(value)
        except (TypeError, ValueError):
            raise ValueError("参数 %s 不是整数：%r" % (key, value))
    return out


def build_prompt(source: str, source_stem: str, params: dict) -> tuple[dict, dict]:
    """按契约加载模板、写几处值，其余原样提交。返回 (prompt, {role: 节点id})。"""
    import json
    import copy

    contract = _contract()
    path = resolve_template()
    with open(path, encoding="utf-8") as handle:
        template = json.load(handle)
    if not isinstance(template, dict) or not template:
        raise ValueError("遮罩模板不是 API 格式（应为 {节点id: {class_type, inputs}}）")
    prompt = copy.deepcopy(template)

    dangling = _dr._dangling(prompt)
    if dangling:
        raise ValueError("遮罩工作流有悬空连线（画布上连到了已删除的节点）：%s"
                         % "；".join(dangling[:4]))

    # 1) 原片
    in_spec = next((item for item in contract.get("inputs") or []
                    if item.get("role") == "source"), {})
    load_id = _dr._find_one(prompt, in_spec, "原视频输入")
    prompt[load_id]["inputs"][in_spec.get("key") or "video"] = source

    # 2) 三个参数
    for spec in contract.get("params") or []:
        role = str(spec.get("role") or "")
        if role not in params:
            continue
        nid = _dr._find_one(prompt, spec, "%s" % (spec.get("label") or role))
        keys = spec.get("keys")
        key = keys[0] if isinstance(keys, list) and keys else (
            next(iter(keys.values())) if isinstance(keys, dict) and keys else "value")
        prompt[nid]["inputs"][key] = params[role]

    # 3) 两个输出各给一个前缀：黑的是主产物，绿的跟着同名走
    ids = {}
    for role, tail in ((ROLE_BLACK, "black"), (ROLE_GREEN, "green")):
        spec = _spec("outputs", role)
        nid = _dr._find_one(prompt, spec, "%s输出" % (spec.get("label") or role))
        prompt[nid]["inputs"][spec.get("key") or "filename_prefix"] = \
            "jp2mask_%s_%s" % (source_stem, tail)
        ids[role] = nid

    print("[H3俭朴2] 遮罩：用模板 %s（加载器 #%s，黑 #%s / 绿 #%s）"
          % (os.path.basename(path), load_id, ids[ROLE_BLACK], ids[ROLE_GREEN]))
    return prompt, ids


def _entry_prompt(entry: dict) -> dict:
    return _dr._entry_prompt(entry)


def _bound_id(entry: dict, role: str) -> str:
    spec = _spec("outputs", role)
    hits = _dr._find_nodes(_entry_prompt(entry), spec)
    return hits[0] if len(hits) == 1 else ""


def _files_of(entry: dict, role: str) -> list:
    save_id = _bound_id(entry, role)
    outputs = (entry.get("outputs") or {}).get(save_id) or {}
    return outputs.get("gifs") or outputs.get("videos") or outputs.get("images") or []


def _take_file(entry: dict, role: str, target_name: str) -> dict | None:
    """把某个输出节点的第一个文件搬进 input，按固定名字覆盖。"""
    files = _files_of(entry, role)
    if not files:
        return None
    item = files[0]
    filename = os.path.basename(str(item.get("filename") or ""))
    subfolder = str(item.get("subfolder") or "")
    # VHS 会把绝对路径一起报上来（fullpath）；其它保存节点没给就按 type 拼
    src = str(item.get("fullpath") or "")
    if not src or not os.path.isfile(src):
        kind = str(item.get("type") or "output")
        root = (folder_paths.get_temp_directory() if kind == "temp"
                else folder_paths.get_output_directory())
        src = os.path.join(root, subfolder, filename)
    if not os.path.isfile(src):
        return None

    dst = os.path.join(folder_paths.get_input_directory(), target_name)
    if os.path.realpath(src) != os.path.realpath(dst):
        tmp = dst + ".part"
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)          # 原子覆盖，读的人不会拿到半个文件
    return {"name": target_name, "subfolder": "", "type": "input"}


def _refs_of(entry: dict) -> dict:
    """两路结果各自搬进 input：<原片名>-mask-black.mp4 / <原片名>-mask-green.mp4。

    名字按原片算：加载器里读的是中转名（jp2src_...），剥掉前缀才是用户认得的那个。
    """
    stem = _dr._source_stem(_dr._prompt_source(_entry_prompt(entry)))
    if not stem:
        return {}
    black = _take_file(entry, ROLE_BLACK, "%s-mask-black.mp4" % stem)
    green = _take_file(entry, ROLE_GREEN, "%s-mask-green.mp4" % stem)
    out = {}
    if black:
        out["black"] = black
    if green:
        out["green"] = green
    return out


async def handle_mask(request: web.Request) -> web.Response:
    """提交一次遮罩生成。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    ref = _dr._ref_of(payload.get("file"))
    if not ref["name"]:
        return web.json_response({"ok": False, "error": "没有原片"}, status=400)

    _dr._restore_assets(str(payload.get("project") or ""), ref)
    source = "/".join(bit for bit in (ref["subfolder"], ref["name"]) if bit)
    try:
        src_path = _dr._safe_input_path(source)
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    try:
        params = _params_of(payload)
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    # 换成这次专属的文件名，理由同深度：VHS 的缓存键是路径+mtime，不换名字
    # 点一次生成就可能直接拿回上一版
    try:
        source = _dr._stage_source(src_path, source)
    except OSError as error:
        return web.json_response({
            "ok": False, "error": "没法把原片挂到 input 目录：%s" % error,
        }, status=400)

    stem = os.path.splitext(os.path.basename(ref["name"]))[0][:40]
    try:
        prompt, ids = build_prompt(source, stem, params)
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    # 遮罩图里挂了批处理管理器的话，一次提交只跑一批，这里不追踪 —— 先把话说清楚
    if _dr._batch_ids(prompt):
        return web.json_response({
            "ok": False,
            "error": "遮罩工作流里挂了 VHS Batch Manager，一键生成不支持分批续跑；"
                     "把批处理管理器删掉再保存一次",
        }, status=400)

    try:
        from . import runner as jp2_runner
    except ImportError:
        import runner as jp2_runner

    client_id = "h3jp2-mask-" + uuid.uuid4().hex[:12]
    status, data = await jp2_runner._post_prompt(request, prompt, client_id, "none")
    if status != 200 or not data.get("prompt_id"):
        return web.json_response({
            "ok": False,
            "error": data.get("error") or "提交被拒绝",
            "node_errors": data.get("node_errors") or {},
        }, status=400)

    print("[H3俭朴2] 遮罩生成已提交 %s：%s" % (data.get("prompt_id"), source))
    return web.json_response({
        "ok": True, "prompt_id": data.get("prompt_id"), "source": source,
        "bindings": ids,
    })


async def handle_mask_status(request: web.Request) -> web.Response:
    """问一次「好了没」。好了就把两个文件搬进 input 并返回 ref。"""
    import aiohttp

    prompt_id = str(request.query.get("prompt_id") or "").strip()
    if not prompt_id:
        return web.json_response({"ok": False, "error": "缺少 prompt_id"}, status=400)

    port = getattr(PromptServer.instance, "port", None) or 8188
    origin = "http://127.0.0.1:%s" % port

    entry = None
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get("%s/history/%s" % (origin, prompt_id)) as resp:
                history = await resp.json()
        entry = history.get(prompt_id) if isinstance(history, dict) else None
    except Exception as error:
        return web.json_response({"ok": False, "error": "查历史失败：%s" % error}, status=502)

    if not entry:
        return web.json_response({"ok": True, "state": _dr._queue_state(prompt_id)})

    status = entry.get("status") or {}
    if status.get("completed") is False or str(status.get("status_str") or "") == "error":
        detail = "prompt_id: %s\n%s" % (prompt_id, _dr._history_error_full(entry))
        short = _dr._history_error(entry) or detail.splitlines()[0]
        print("[H3俭朴2] 遮罩失败 %s\n%s\n" % (prompt_id, detail))
        return web.json_response({"ok": True, "state": "error", "error": short,
                                  "detail": detail, "prompt_id": prompt_id})

    black_files = _files_of(entry, ROLE_BLACK)
    green_files = _files_of(entry, ROLE_GREEN)
    if not black_files and not green_files:
        detail = "outputs: %s" % (
            {role: _files_of(entry, role) for role in (ROLE_BLACK, ROLE_GREEN)})
        error = "跑完了但两个 Video Combine 都没产出文件（是不是被旁路了？）"
        print("[H3俭朴2] 遮罩没出片 %s：%s\n%s\n" % (prompt_id, error, detail))
        return web.json_response({"ok": True, "state": "error", "error": error,
                                  "detail": detail, "prompt_id": prompt_id})

    refs = _refs_of(entry)
    if not refs:
        error = "视频生成过，但 output/temp 里的源文件找不到了；重跑一次就行"
        detail = "black: %s\ngreen: %s" % (black_files, green_files)
        return web.json_response({"ok": True, "state": "error", "error": error,
                                  "detail": detail, "prompt_id": prompt_id})

    return web.json_response({"ok": True, "state": "done", "refs": refs})


def register_routes() -> None:
    routes = PromptServer.instance.routes
    table = (
        ("post", "/h3jianpu2/mask", handle_mask),
        ("get", "/h3jianpu2/mask", handle_mask_status),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:      # 热重载时重复注册，跳过即可
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
