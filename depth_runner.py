# -*- coding: utf-8 -*-
"""「深度视频」一键生成：拿面板上的原片，跑用户自己的深度工作流。

面板只做两件事：喂一个文件、等一个结果。

    POST /h3jianpu2/depth  {file}                       -> {ok, prompt_id, save_id}
    GET  /h3jianpu2/depth?prompt_id=...                 -> {ok, state, ref?, error?}

和动作迁移（runner.py）同一套机制：

    * 模板 = 设置页「转深度视频」栏「使用中」那套的 **API 文件**
      （设置页点「使用/生成 API」，浏览器把它转成 API 落到 api/深度视频/）
    * 契约 = contracts/深度视频.json，落点按 **class + 标题** 绑定：
        VHS_LoadVideo「输入-原视频」      <- 面板上的原片
        VHS_VideoCombine「输出-深度视频」 <- 输出前缀 jp2depth/<原片名>
    * 提交 = API 原样，只写上面两处值。中间接什么（ReShot / Video Depth
      Anything / 批处理管理器 / 音频 / 视频信息）全部听图里的，画布上改的
      帧率、画质、编码参数原样生效。

历史包袱都删了：以前按连线拓扑认分支（ReShot / VDA 二选一）、手工翻译
widgets_values、给节点起 jp2_depth_* 别名 —— API 由浏览器转换后这些都不需要。
"""

from __future__ import annotations

import json
import os
import shutil
import time
import uuid

import aiohttp
import folder_paths
from aiohttp import web
from server import PromptServer

#: 路由版本，/h3jianpu2/contract 会带上，用来确认跑的是不是重启后的代码
#: …（1~13 见 git 历史：批处理续跑、中转文件、进度判定这些行为都不变）
#: 14：改成契约机制 —— 模板用设置页「使用中」那栏的 API 文件，落点按
#:     class+标题 绑定（输入-原视频 / 输出-深度视频）；按拓扑认分支、
#:     手工翻译 widgets、jp2_depth_* 别名整套删除，提交即 API 原样
#: 15：提交前把原片从项目 assets/ 补回 input（换机器后 input 是空的）
DEPTH_VERSION = 15


# ---------------------------------------------------------------- 契约与模板


#: 深度契约：contracts/深度视频.json，与动作迁移同一套机制。
_CONTRACT_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "contracts", "深度视频.json")


def _depth_contract() -> dict:
    with open(_CONTRACT_FILE, encoding="utf-8") as handle:
        return json.load(handle)


def _spec_of(contract: dict, section: str, role: str) -> dict:
    """inputs / outputs 里按 role 取一份绑定（class + 标题）。"""
    return next((spec for spec in contract.get(section) or []
                 if spec.get("role") == role), {})


def _node_title(node: dict) -> str:
    return str(((node.get("_meta") or {}).get("title") or node.get("class_type") or "")).strip()


def _find_nodes(prompt: dict, spec: dict) -> list[str]:
    cls = str(spec.get("class") or "")
    title = str(spec.get("title") or "")
    hits = []
    for nid, node in prompt.items():
        if not isinstance(node, dict):
            continue
        if cls and node.get("class_type") != cls:
            continue
        if title and _node_title(node) != title:
            continue
        hits.append(str(nid))
    return hits


def _find_one(prompt: dict, spec: dict, what: str) -> str:
    """按 class+标题找一个节点；找不到 / 命中多个都报错，绝不猜。"""
    hits = _find_nodes(prompt, spec)
    label = "%s（%s「%s」）" % (what, spec.get("class") or "?", spec.get("title") or "?")
    if not hits:
        raise ValueError("工作流里找不到%s —— 标题要一字不差" % label)
    if len(hits) > 1:
        raise ValueError("%s 命中 %d 个（#%s），标题必须唯一"
                         % (label, len(hits), "、#".join(hits)))
    return hits[0]


def _dangling(prompt: dict) -> list[str]:
    """模板不该有悬空引用；有就是画布上有节点连到了已删除的东西。"""
    problems = []
    for node_id, node in prompt.items():
        for key, value in (node.get("inputs") or {}).items():
            if isinstance(value, list) and len(value) == 2 and str(value[0]) not in prompt:
                problems.append("#%s 的 %s 指向已删除的 #%s" % (node_id, key, value[0]))
    return problems


def resolve_template() -> str:
    """深度模板 = 设置页「转深度视频」栏「使用中」那套的 API 文件。

    不再按时间猜、也不偷偷换用别的文件；选错/没配都把原因说清楚。
    """
    try:
        from . import workflow_store as store
    except ImportError:              # 测试里单文件加载
        try:
            import workflow_store as store
        except ImportError:
            store = None
    if store is None:
        raise ValueError("加载不到工作流仓库模块，找不到深度模板")
    name = store.active_name("depth")
    if not name:
        raise ValueError("设置页「转深度视频」栏还没有使用中的工作流 —— "
                         "导入画布并点「使用」生成 API")
    return store.find_api(name)


def build_prompt(source: str, prefix: str) -> tuple[dict, str]:
    """按契约加载模板、写两处值，其余原样提交。返回 (prompt, 输出节点 id)。

    以前这里按连线拓扑认分支（ReShot / VDA 二选一）、手工翻译 widgets_values、
    再给节点起 jp2_depth_* 别名 —— 现在全部删掉：API 由浏览器转换好，
    契约绑定两个落点，中间接什么全部听图里的。
    """
    contract = _depth_contract()
    path = resolve_template()
    with open(path, encoding="utf-8") as handle:
        prompt = json.load(handle)
    if not isinstance(prompt, dict) or not prompt:
        raise ValueError("深度模板不是 API 格式（应为 {节点id: {class_type, inputs}}）")
    dangling = _dangling(prompt)
    if dangling:
        raise ValueError("深度工作流有悬空连线（画布上连到了已删除的节点）：%s"
                         % "；".join(dangling[:4]))

    in_spec = _spec_of(contract, "inputs", "source")
    out_spec = _spec_of(contract, "outputs", "depth")
    load_id = _find_one(prompt, in_spec, "原视频输入")
    save_id = _find_one(prompt, out_spec, "深度视频输出")
    prompt[load_id]["inputs"][in_spec.get("key") or "video"] = source
    prompt[save_id]["inputs"][out_spec.get("key") or "filename_prefix"] = prefix
    print("[H3俭朴2] 深度：用模板 %s（加载器 #%s -> 输出 #%s）"
          % (os.path.basename(path), load_id, save_id))
    return prompt, save_id


def _bound_id(prompt: dict | None, section: str, role: str) -> str:
    """从（提交过的）prompt 里按契约找落点节点 id；找不到返回空串。

    用于读 history / queue 里的旧提交 —— ComfyUI 存的就是我们提交的那份，
    落点 id 和契约绑定都在里面，后端重启也不丢。
    """
    spec = _spec_of(_depth_contract(), section, role)
    hits = _find_nodes(prompt or {}, spec)
    return hits[0] if len(hits) == 1 else ""


def prompt_error(data: dict) -> str:
    """把 /prompt 的失败响应整理成一句能看懂的话。

    ComfyUI 在「节点没装」时返回的 ``error`` 是**对象**而不是字符串
    （type=missing_node_type，具体原因在 message 里），直接丢给前端会变成
    「[object Object]」；输入校验失败时原因在 ``node_errors`` 里，也要展开。
    """
    error = data.get("error")
    extra = {}
    kind = ""
    if isinstance(error, dict):
        text = str(error.get("message") or "").strip()
        extra = error.get("extra_info") or {}
        kind = str(error.get("type") or "")
    else:
        text = str(error or "").strip()

    parts = []
    if text:
        parts.append(text)
    if kind == "missing_node_type":
        node = str(extra.get("class_type") or "")
        if node:
            parts.append("本机没装这个节点对应的插件：%s" % node)
    if kind == "prompt_no_outputs":
        parts.append("这条链里没有输出节点（Video Combine 是否被旁路了？）")

    for node_id, info in (data.get("node_errors") or {}).items():
        if not isinstance(info, dict):
            continue
        for item in info.get("errors") or []:
            message = item.get("message") if isinstance(item, dict) else item
            message = str(message or "").strip()
            if message:
                parts.append("节点 %s：%s" % (node_id, message))
                break

    return "；".join(parts) or "提交被拒绝"


# ---------------------------------------------------------------- 文件


def _safe_input_path(name: str) -> str:
    """原片必须已经躺在 input 目录里（面板上传走的就是那儿）。"""
    root = os.path.realpath(folder_paths.get_input_directory())
    path = os.path.realpath(os.path.join(root, str(name or "").replace("\\", "/")))
    # Windows 上 realpath 的大小写可能和盘符写法不一致，比 normcase 才稳
    if not os.path.normcase(path).startswith(os.path.normcase(root + os.sep)):
        raise ValueError("路径不在 input 目录里")
    if not os.path.isfile(path):
        raise FileNotFoundError("input 目录里没有 %s" % name)
    return path


def _ref_of(payload) -> dict:
    if isinstance(payload, dict):
        name = str(payload.get("name") or "")
        sub = str(payload.get("subfolder") or "")
        return {"name": name, "subfolder": sub, "type": str(payload.get("type") or "input")}
    return {"name": str(payload or ""), "subfolder": "", "type": "input"}


def _restore_assets(project: str, ref: dict) -> None:
    """换机器 / input 被清空之后：先把这份素材从项目 assets/ 搬回 input。

    深度、遮罩都是「拿 input 里的原片再跑一遍」，input 里没有就连提交都过不去。
    """
    if not project:
        return
    try:
        try:
            from . import project as project_mod
        except ImportError:
            import project as project_mod
        for line in project_mod.restore_project(project, [ref]):
            print("[H3俭朴2] %s" % line)
    except Exception as error:
        print("[H3俭朴2] 素材回填失败：%s" % error)


def _depth_files(entry: dict) -> list:
    """history 里这个保存节点产出的文件列表（保存节点按契约绑定认）。"""
    outputs = _save_outputs(entry)
    return outputs.get("gifs") or outputs.get("videos") or outputs.get("images") or []


def _latest_input_copy(stem: str) -> str | None:
    """output 里的源文件被清理后，input 里可能还留着上次搬过来的副本。

    副本命名是 ``<stem>_<MMDD-HHMMSS>``，取最新的那一个。
    """
    root = folder_paths.get_input_directory()
    try:
        names = os.listdir(root)
    except OSError:
        return None
    prefix = stem + "_"
    best = None
    best_time = -1.0
    for name in names:
        if not name.startswith(prefix):
            continue
        path = os.path.join(root, name)
        if not os.path.isfile(path):
            continue
        try:
            stamp = os.path.getmtime(path)
        except OSError:
            continue
        if stamp > best_time:
            best, best_time = name, stamp
    return best


def _save_outputs(entry: dict) -> dict:
    """history 条目里输出节点（契约绑定的「输出-深度视频」）的 outputs。"""
    save_id = _bound_id(_entry_prompt(entry), "outputs", "depth")
    return (entry.get("outputs") or {}).get(save_id) or {}


def _batch_pending(entry: dict) -> bool:
    """Video Combine 挂了 Meta Batch Manager 时，一次提交只跑一批，
    输出停在 ``unfinished_batch``，要前端反复提交才会合并出片。一键跑只提交一次。"""
    return bool(_save_outputs(entry).get("unfinished_batch"))


#: prompt_id -> 这次提交出去的图。只为了报错时能指出「谁接了批处理」，跑完即弃。
_SUBMITTED: dict[str, dict] = {}
_SUBMITTED_KEEP = 12


def _remember_prompt(prompt_id: str, prompt: dict) -> None:
    _SUBMITTED[str(prompt_id)] = prompt
    while len(_SUBMITTED) > _SUBMITTED_KEEP:
        _SUBMITTED.pop(next(iter(_SUBMITTED)), None)


def _meta_batch_nodes(prompt: dict | None) -> list[str]:
    """这次提交的图里，哪些节点吃了 meta_batch 连线。

    用户报错时最想知道的是「到底哪个节点挂在批处理上」，光说一句
    「接了 Meta Batch Manager」等于让他自己在一百多个节点里找。
    """
    lines: list[str] = []
    for node_id, node in (prompt or {}).items():
        inputs = (node or {}).get("inputs") or {}
        if "meta_batch" not in inputs:
            continue
        title = ((node.get("_meta") or {}).get("title") or "").strip()
        cls = str(node.get("class_type") or "")
        link = inputs.get("meta_batch")
        src = ""
        if isinstance(link, (list, tuple)) and link:
            src = " ← #%s" % link[0]
        lines.append("#%s %s%s%s" % (node_id, cls, ("「%s」" % title) if title else "", src))
    return lines


# ---------------------------------------------------------------- 批处理续跑
#
# VHS 的 Meta Batch Manager 不是「一次跑一批让用户手动再点」。它自己在
# `requeue_workflow()` 里把同一个图重新塞回队列（换一个新 prompt_id，并把
# BatchManager 的 `requeue` 输入 +1），一口气跑到所有批次读完；文件由第一批
# 打开、最后一批 close 后才完整。
#
# 所以 `unfinished_batch` 只是中间态。按 prompt_id 查历史，只能看到第一批那条，
# 后面几批各自是新的 prompt_id —— 这就是之前把「跑完一半」误判成失败的原因。
#
# 追踪方式：BatchManager 的节点 id 在每次 requeue 后不变，只变 requeue 计数。
# 拿这个 id 去 history / queue 里找同一条链的所有批次，取 requeue 最大的那条：
# 它出了文件就是最终结果，它还没出就是「还在跑」。

#: 提交时的 prompt_id -> {"batch_ids": [...], "quiet": 连续空转次数}
_BATCH_TRACK: dict[str, dict] = {}
_BATCH_KEEP = 12
_BATCH_QUIET_LIMIT = 4      # 约 6 秒都没有下一批入队，才算真断了


def _batch_ids(prompt: dict | None) -> list[str]:
    """图里所有 VHS_BatchManager 的节点 id（没有就是普通图）。"""
    return [str(key) for key, node in (prompt or {}).items()
            if str((node or {}).get("class_type") or "") == "VHS_BatchManager"]


def _entry_prompt(entry: dict) -> dict:
    """history 条目里存的那份 prompt。

    ComfyUI 存成 [number, prompt_id, prompt, extra_data, outputs_to_execute]。
    """
    raw = (entry or {}).get("prompt")
    if isinstance(raw, (list, tuple)) and len(raw) >= 3 and isinstance(raw[2], dict):
        return raw[2]
    return {} if not isinstance(raw, dict) else raw


def _batch_requeue_of(prompt: dict, batch_ids: list[str]) -> int | None:
    """这份 prompt 属于本链的话，返回它的 requeue 计数；不是本链返回 None。"""
    hits = []
    for node_id in batch_ids:
        node = (prompt or {}).get(node_id)
        if isinstance(node, dict) and str(node.get("class_type")) == "VHS_BatchManager":
            hits.append(int((node.get("inputs") or {}).get("requeue") or 0))
    return max(hits) if hits else None


def _prompt_source(prompt: dict | None) -> str:
    """图里加载器读的那个文件。加载器按契约绑定认（输入-原视频），不认 id。

    每次提交都用专属的中转名（`jp2src_<时间>_<随机>_<原名>`），所以它就是
    「这一次跑」的身份。光凭 batch 节点 id 认链是不够的：同一个工作流跑过一遍，
    上一次的记录还留在 history 里，节点 id 一模一样 —— 那会把旧成片当成本次结果。
    """
    node = (prompt or {}).get(_bound_id(prompt, "inputs", "source")) or {}
    value = (node.get("inputs") or {}).get("video")
    return value.strip() if isinstance(value, str) else ""


def _track_batch(prompt_id: str, prompt: dict) -> None:
    ids = _batch_ids(prompt)
    if not ids:
        return
    _BATCH_TRACK[str(prompt_id)] = {"batch_ids": ids, "quiet": 0,
                                    "source": _prompt_source(prompt)}
    while len(_BATCH_TRACK) > _BATCH_KEEP:
        _BATCH_TRACK.pop(next(iter(_BATCH_TRACK)), None)


def _queue_batch_requeue(batch_ids: list[str], source: str = "") -> int | None:
    """队列里还有本链的批次吗（running + pending），返回最大的 requeue。

    ``source`` 给了就只认同一个原片 —— 两段视频同时在跑时，不能把别人的批次
    算成自己还在动。
    """
    try:
        running, pending = PromptServer.instance.prompt_queue.get_current_queue()
    except Exception:
        return 0        # 问不到就当作还有活：多等一轮，别误报失败
    best = None
    for group in (running, pending):
        for item in group:
            if not (isinstance(item, (list, tuple)) and len(item) > 2):
                continue
            prompt = item[2] if isinstance(item[2], dict) else {}
            if source and _prompt_source(prompt) != source:
                continue
            requeue = _batch_requeue_of(prompt, batch_ids)
            if requeue is None:
                continue
            best = requeue if best is None else max(best, requeue)
    return best


def _source_stem(name: str) -> str:
    """从原片名里取出不含扩展名的基础名。

    原片在提交前会被改成中转名（`jp2src_<时间>_<随机>_<原名>`），这里要的是
    用户原本看到的那个名字：`1.mp4` 和中转名里的 `1.mp4` 都给出 `1`。
    """
    base = os.path.basename(str(name or ""))
    if base.startswith(SRC_PREFIX):
        parts = base.split("_", 3)      # jp2src / 时间 / 随机 / 原名
        if len(parts) == 4:
            base = parts[3]
    return os.path.splitext(base)[0]


def _depth_ref(entry: dict) -> dict | None:
    """把生成结果搬进 input 目录，返回面板能直接用的 ref。

    只负责「找到那个文件」：图里 save_output 开没开、文件落在 output 还是 temp，
    都按 ComfyUI 记录的 type 去取，不去改图迁就自己。

    落进 input 时按原片起名：原片 `1.mp4` → 深度 `1-depth.mp4`。固定同名、直接覆盖，
    input 里不会越积越多；覆盖会改 mtime，VHS 的缓存键（路径 + mtime）跟着变，
    重跑不会拿到上一版。
    """
    if not entry:
        return None
    files = _depth_files(entry)
    if not files:
        return None
    item = files[0]
    filename = os.path.basename(str(item.get("filename") or ""))
    subfolder = str(item.get("subfolder") or "")
    # VHS 会把绝对路径一起报上来（fullpath），直接用；其它保存节点没给就按 type 拼：
    # type=temp 说明图里没开 save_output，文件在 temp 目录，别去 output 里找。
    src = str(item.get("fullpath") or "")
    if not src or not os.path.isfile(src):
        kind = str(item.get("type") or "output")
        root = (folder_paths.get_temp_directory() if kind == "temp"
                else folder_paths.get_output_directory())
        src = os.path.join(root, subfolder, filename)
    # 名字按原片算：加载器里读的是中转名，剥掉前缀才是用户认得的那个
    stem = _source_stem(_prompt_source(_entry_prompt(entry))) or os.path.splitext(filename)[0]
    keep = os.path.splitext(filename)[1] or ".mp4"
    target = "%s-depth%s" % (stem, keep)
    dst = os.path.join(folder_paths.get_input_directory(), target)

    if os.path.isfile(src):
        if os.path.realpath(src) != os.path.realpath(dst):
            tmp = dst + ".part"
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)        # 原子覆盖，读的人不会拿到半个文件
        return {"name": target, "subfolder": "", "type": "input"}

    # 源文件被清掉了（手动清理 / 桌面版整理 output）。缓存还在，重跑不会重写文件，
    # 但 input 里往往已经有上次搬过来的副本，直接复用，别让用户白等一轮。
    if os.path.isfile(dst):
        return {"name": target, "subfolder": "", "type": "input"}
    # 旧命名（<深度输出名>_<MMDD-HHMMSS>）留下的副本，兼容一下
    copy = _latest_input_copy(os.path.splitext(filename)[0])
    if copy:
        return {"name": copy, "subfolder": "", "type": "input"}
    return None


def _queue_state(prompt_id: str) -> str:
    """running / pending / missing。历史里没有就跑这两个队列里找。"""
    try:
        running, pending = PromptServer.instance.prompt_queue.get_current_queue()
    except Exception:
        return "missing"
    for group, state in ((running, "running"), (pending, "pending")):
        for item in group:
            if len(item) > 1 and str(item[1]) == str(prompt_id):
                return state
    return "missing"


def _history_error(entry: dict) -> str:
    """状态栏用的一句短话（只取第一行）。完整版见 `_history_error_full`。"""
    status = entry.get("status") or {}
    if str(status.get("status_str") or "") != "error":
        return ""
    for message in status.get("messages") or []:
        if isinstance(message, (list, tuple)) and len(message) > 1:
            detail = message[1] or {}
            text = detail.get("exception_message") or detail.get("message")
            if text:
                return str(text).strip().splitlines()[0][:300]
    return "深度工作流执行失败，看 ComfyUI 控制台"


def _history_error_full(entry: dict) -> str:
    """ComfyUI 的失败详情整段拼出来：节点、异常类型、完整 message、traceback。

    状态栏只放得下一行，用户想在 issue 里贴日志就得有完整的一份；所以后端把
    原始 messages 里有用的事件原样展开，前端再往 console 打一遍。
    """
    status = entry.get("status") or {}
    lines: list[str] = []
    for message in status.get("messages") or []:
        if not (isinstance(message, (list, tuple)) and len(message) > 1):
            continue
        kind = str(message[0])
        detail = message[1] or {}
        if kind == "execution_error":
            for key in ("node_id", "node_type", "exception_type", "exception_message"):
                if detail.get(key):
                    lines.append("%-16s %s" % (key + ":", detail[key]))
            traceback = detail.get("traceback")
            if traceback:
                text = "".join(traceback) if isinstance(traceback, list) else str(traceback)
                lines.append("traceback:\n" + text.strip())
        elif kind == "execution_interrupted":
            lines.append("execution_interrupted: 这一单被中断（有人在界面上点了取消，或后端重启）")
        elif kind == "execution_status" and detail.get("status_str") == "error":
            lines.append("execution_status: error")

    if not lines:
        lines.append("status_str: %s" % (status.get("status_str") or "?"))
        messages = status.get("messages")
        if messages:
            lines.append("messages: " + json.dumps(messages, ensure_ascii=False, default=str))
    return "\n".join(lines)


# ---------------------------------------------------------------- 路由


#: 中转文件的统一前缀。VHS 的枚举只看 input 根目录，所以原片在子目录时要拍平到这里。
SRC_PREFIX = "jp2src_"
#: 中转文件留多久。跑一次深度要几分钟，期间那份必须还在；之后再清。
SRC_KEEP_SECONDS = 3600


def _source_stamp(name: str) -> float:
    """从 `jp2src_<时间戳>_<随机>_<原名>` 里取建它的时间；认不出返回 0。"""
    parts = name.split("_", 2)
    if len(parts) < 3:
        return 0.0
    try:
        return float(parts[1])
    except ValueError:
        return 0.0


def _sweep_sources(keep: str = "") -> None:
    """清掉以前留下的中转文件（只动自己造的那些）。

    时间从文件名里读，不看 stat：硬链跟原片共用一个 inode，mtime 是原片的旧时间，
    按 mtime 判会把刚开始跑的那份当成过期删掉。
    """
    root = folder_paths.get_input_directory()
    cutoff = time.time() - SRC_KEEP_SECONDS
    try:
        entries = list(os.scandir(root))
    except OSError:
        return
    for entry in entries:
        if not entry.name.startswith(SRC_PREFIX) or entry.path == keep:
            continue
        stamp = _source_stamp(entry.name)
        if stamp > cutoff:
            continue          # 一小时内建的：可能还在跑
        # 认不出时间的（旧版本留下的 jp2src_xxxxxx_ 名字）一并清掉
        try:
            os.remove(entry.path)
        except OSError:
            pass          # 正被 ffmpeg 读着，删不掉就下次再说


def _stage_source(src_path: str, source: str) -> str:
    """给这次跑单独起一个文件名字，返回相对 input 的路径。

    为什么必须换名字：VHS 加载器的缓存键是 `sha256(绝对路径 + mtime)`。用户点了
    「⚡ 重新生成」就是要求重算，可只要路径和 mtime 没变，ComfyUI 就把上一版的
    结果原样交回来 —— 改过工作流也看不出来。推 mtime 是绕路（只读 / 被占用的文件
    根本推不动，退了缓存还看不出来）；换个新名字是确定的：键必然不同，跟时间戳无关。

    优先硬链（同盘瞬间完成、不占第二份空间），跨盘或文件系统不支持才真复制。
    名字里带创建时间，清理时按名字判，不受硬链共享 mtime 的影响。
    """
    root = folder_paths.get_input_directory()
    name = "%s%d_%s_%s" % (SRC_PREFIX, int(time.time()), uuid.uuid4().hex[:6],
                           os.path.basename(source))
    dst = os.path.join(root, name)
    try:
        os.link(src_path, dst)
    except OSError:
        shutil.copy2(src_path, dst)
    _sweep_sources(keep=dst)
    return name


async def handle_depth(request: web.Request) -> web.Response:
    """提交一次深度生成。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    ref = _ref_of(payload.get("file"))
    if not ref["name"]:
        return web.json_response({"ok": False, "error": "没有原片"}, status=400)

    _restore_assets(str(payload.get("project") or ""), ref)
    source = "/".join(bit for bit in (ref["subfolder"], ref["name"]) if bit)
    try:
        src_path = _safe_input_path(source)
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    # 换成这次专属的文件名：用户点了就一定要重算，不能指望「路径没变但时间戳变了」
    # 那种绕路（只读 / 被占用的文件根本推不动，退了缓存还看不出来）。
    # 顺带把子目录里的原片拍平到 input 根目录 —— VHS 的文件枚举只看根目录。
    try:
        source = _stage_source(src_path, source)
    except OSError as error:
        return web.json_response({
            "ok": False, "error": "没法把原片挂到 input 目录：%s" % error,
        }, status=400)

    stem = os.path.splitext(os.path.basename(ref["name"]))[0][:40]
    # 不写子目录：VHS 会照着前缀建目录，这里只是中转，落 input 时会重命名
    prefix = str(payload.get("prefix") or ("jp2depth_" + stem))

    # 模板、落点全按契约来：模板取设置页「使用中」那栏的 API，落点按 class+标题 找。
    # 选错、没配、标题对不上、文件坏了都会把具体原因说清楚，不偷偷换一份跑。
    try:
        prompt, save_id = build_prompt(source, prefix)
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    try:
        from . import runner as jp2_runner
    except ImportError:      # 直接 `python depth_runner.py` 或测试里单文件加载
        import runner as jp2_runner

    client_id = "h3jp2-depth-" + uuid.uuid4().hex[:12]
    # 深度跑在后台，不需要采样预览，preview_method 给 none 免得多解码一遍
    status, data = await jp2_runner._post_prompt(request, prompt, client_id, "none")
    if status != 200 or not data.get("prompt_id"):
        return web.json_response({
            "ok": False,
            "error": data.get("error") or "提交被拒绝",
            "node_errors": data.get("node_errors") or {},
        }, status=400)

    _remember_prompt(data.get("prompt_id"), prompt)
    # 图里有批处理管理器就开一个追踪：它会被 VHS 自己续跑成好几个 prompt_id
    _track_batch(data.get("prompt_id"), prompt)
    print("[H3俭朴2] 深度生成已提交 %s：%s -> %s"
          % (data.get("prompt_id"), source, prefix))
    return web.json_response({
        "ok": True, "prompt_id": data.get("prompt_id"),
        "save_id": save_id, "source": source, "prefix": prefix,
    })


def _error_payload(prompt_id: str, entry: dict) -> dict:
    """失败响应：状态栏一句 + 完整 detail，同时把全文打到后端控制台。"""
    detail = "prompt_id: %s\n%s" % (prompt_id, _history_error_full(entry))
    short = _history_error(entry) or detail.splitlines()[0]
    print("[H3俭朴2] 深度失败 %s\n%s\n" % (prompt_id, detail))
    return {"ok": True, "state": "error", "error": short, "detail": detail,
            "prompt_id": prompt_id}


async def _fetch_history(origin: str, max_items: int = 96) -> dict:
    """最近若干条历史。批处理的每一批都是一个独立 prompt_id，得看全一点。"""
    async with aiohttp.ClientSession() as session:
        async with session.get("%s/history?max_items=%d" % (origin, max_items)) as resp:
            data = await resp.json()
    return data if isinstance(data, dict) else {}


async def _batch_progress(origin: str, prompt_id: str, track: dict) -> dict:
    """批处理链的进度：谁真的写出了文件，谁就是整片成品。

    不能按 requeue 大小取「最后一条」—— VHS 的 requeue 计数会被全局 guard
    重置/重复（实测出现过两条 requeue=4，先跑的那条有文件、后跑的那条反而是
    unfinished_batch）。唯一可靠的判据是 outputs 里有没有落盘文件。

    但「有文件」必须限定在**本次提交**里找：同一个工作流上一次跑完的记录还留在
    history 里，节点 id 一模一样，不区分就会在刚点下按钮 1 秒内把上一版的成片
    当成本次结果交回去（用户看到的是「日志还在生成，界面已经说好了」）。
    区分靠加载器的原片名 —— 每次提交都是新名字。
    """
    batch_ids = list(track.get("batch_ids") or [])
    source = str(track.get("source") or "")
    try:
        history = await _fetch_history(origin)
    except Exception:
        return {"ok": True, "state": "retry"}

    chain = []
    for pid, entry in history.items():
        prompt = _entry_prompt(entry)
        requeue = _batch_requeue_of(prompt, batch_ids)
        if requeue is None:
            continue
        if source and _prompt_source(prompt) != source:
            continue        # 上一次（或别的段）跑的同一张图，不是这一单
        chain.append((requeue, str(pid), entry))
    # 只用来排「最靠后的那条」做兜底判断，不拿它当选成品的依据
    chain.sort(key=lambda item: (item[0], item[1]))
    latest = chain[-1][2] if chain else None
    latest_id = chain[-1][1] if chain else prompt_id
    done = {"batches": len(chain)}

    # 1) 有任何一批写出了文件：整片就在那一条里（中间的批次只交 unfinished_batch）
    for _, pid, entry in reversed(chain):
        if not _depth_files(entry):
            continue
        ref = _depth_ref(entry)
        if ref is not None:
            track["quiet"] = 0
            return dict(done, ok=True, state="done", ref=ref, prompt_id=pid)

    # 2) 没有文件但某批真的报错了 —— 这才是失败
    for _, pid, entry in reversed(chain):
        status = entry.get("status") or {}
        if status.get("completed") is False or str(status.get("status_str") or "") == "error":
            return _error_payload(pid, entry)

    # 3) 队列里还有本链的活（正在跑 / 刚被续跑塞进来）就算「还在等」
    if _queue_batch_requeue(batch_ids, source) is not None:
        track["quiet"] = 0
        return dict(done, ok=True, state="pending", prompt_id=latest_id)

    # 4) 批次间隙队列可能瞬时为空，连续几轮都没动静才算真断
    track["quiet"] = int(track.get("quiet") or 0) + 1
    if track["quiet"] < _BATCH_QUIET_LIMIT:
        return dict(done, ok=True, state="pending", prompt_id=latest_id)

    if latest is not None and _batch_pending(latest):
        error = ("批处理停在中途：已完成 %d 段，队列里没有下一段，也没写出文件。"
                 "多半是 VHS 的续跑被打断（后端重启过 / 在界面上点了取消），重跑一次就行"
                 % len(chain))
        detail = ("chain: %s\nqueue: 空\nlast_outputs: %s"
                  % ("、".join("requeue=%d/%s" % (requeue, pid) for requeue, pid, _ in chain),
                     json.dumps(_save_outputs(latest), ensure_ascii=False, default=str)[:600]))
    else:
        error = "深度跑完了却没产出文件，点「⚡ 重新生成」再试一次"
        detail = "chain: %s\nlast_outputs: %s" % (
            len(chain), json.dumps(_save_outputs(latest or {}), ensure_ascii=False, default=str)[:600])
    print("[H3俭朴2] 深度没出片 %s：%s\n%s\n" % (latest_id, error, detail))
    return dict(done, ok=True, state="error", error=error, detail=detail, prompt_id=latest_id)


async def handle_depth_status(request: web.Request) -> web.Response:
    """问一次「好了没」。好了就把文件搬进 input 并返回 ref。"""
    prompt_id = str(request.query.get("prompt_id") or "").strip()
    if not prompt_id:
        return web.json_response({"ok": False, "error": "缺少 prompt_id"}, status=400)

    # 和提交那条一样走本机回环：云上 request.url.origin() 是外网 https 域名，
    # 容器内部按它查 /history 不通，轮询会一直失败。
    port = getattr(PromptServer.instance, "port", None) or 8188
    origin = "http://127.0.0.1:%s" % port

    # 图里挂了 Meta Batch Manager：交给批处理追踪，不能按单条 prompt_id 判失败
    track = _BATCH_TRACK.get(prompt_id)
    if track:
        return web.json_response(await _batch_progress(origin, prompt_id, track))

    entry = None
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get("%s/history/%s" % (origin, prompt_id)) as resp:
                history = await resp.json()
        entry = history.get(prompt_id) if isinstance(history, dict) else None
    except Exception as error:
        return web.json_response({"ok": False, "error": "查历史失败：%s" % error}, status=502)

    if not entry:
        state = _queue_state(prompt_id)
        return web.json_response({"ok": True, "state": state})

    status = entry.get("status") or {}
    if status.get("completed") is False or str(status.get("status_str") or "") == "error":
        # 后端控制台留一份完整的：前端状态栏会截断，用户要贴日志时这里能直接抄
        return web.json_response(_error_payload(prompt_id, entry))

    ref = _depth_ref(entry)
    if ref is None:
        detail = ""
        if _batch_pending(entry):
            nodes = _meta_batch_nodes(_SUBMITTED.get(prompt_id))
            where = ("；接了批处理的是 " + "、".join(nodes)) if nodes else ""
            error = ("这是批处理的第一批（unfinished_batch），后面几批由 VHS 自己往队列里续跑。"
                     "后端在续跑途中重启过，追踪记录丢了，所以这里只看到第一批；"
                     "等队列跑空后点一次「⚡ 重新生成」就能拿到整片%s" % where)
            detail = ("unfinished_batch: %s\n%s"
                      % (json.dumps(_save_outputs(entry), ensure_ascii=False, default=str)[:800],
                         ("\n".join(nodes) if nodes else "(这次提交的图里没找到 meta_batch 输入)")))
        elif not _depth_files(entry):
            error = "跑完了但 Video Combine 没产出文件（是不是被旁路了，或者 save_output 关了？）"
            detail = "outputs[#%s]: %s" % (
                _bound_id(_entry_prompt(entry), "outputs", "depth") or "?",
                json.dumps(_save_outputs(entry), ensure_ascii=False, default=str)[:800])
        else:
            error = ("视频生成过，但 output 里的源文件和 input 里的副本都不在了；"
                     "点「⚡ 重新生成」再跑一遍就行")
            detail = "output 记录里有文件但磁盘上找不到：%s" % json.dumps(
                _depth_files(entry), ensure_ascii=False, default=str)[:800]
        print("[H3俭朴2] 深度没出片 %s：%s\n%s\n" % (prompt_id, error, detail))
        return web.json_response({"ok": True, "state": "error", "error": error,
                                  "detail": detail, "prompt_id": prompt_id})
    return web.json_response({"ok": True, "state": "done", "ref": ref})


def register_routes() -> None:
    routes = PromptServer.instance.routes
    table = (
        ("post", "/h3jianpu2/depth", handle_depth),
        ("get", "/h3jianpu2/depth", handle_depth_status),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:   # 热重载时重复注册，跳过即可
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
