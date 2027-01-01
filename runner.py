# -*- coding: utf-8 -*-
"""把俭朴2 面板上的素材与参数，注入到导出的 API 工作流并提交执行。

设计要点：
    * 一采 / 二采是两个独立工作流，各有各的契约：
      contracts/动作迁移_一采.json、contracts/动作迁移_二采.json；
      runner 按提交的 stage 加载对应那份，提交的就是导出 API 的原样（不做任何剪枝）；
    * 寻址只有两种：class+标题（一字不差）、class+关键输入现值（同 class 多实例）；
      代码里不写死任何节点 id —— 重建工作流 / 换采样器都不影响；
    * 只改「素材 / 提示词 / 分辨率 / 帧数」这几类落点，工作流内部结构一根线都不动；
    * 参考图按 `ref_images.ref_image_N` 动态注入 LoadImage，注入目标按结构找
      （输出上游里带 ref_images.* 输入的节点），画布上不需要参考图槽；
    * 提交走 HTTP /prompt（而不是在 execute() 里递归排队），避免执行器自锁。
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from urllib.parse import urlsplit

import aiohttp
import folder_paths
from aiohttp import web
from server import PromptServer

try:
    from . import workspace
except ImportError:          # 离线跑测试时没有包上下文
    import workspace

try:
    from . import jlog
except ImportError:
    import jlog

PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))

#: 玩法 -> 阶段 -> 契约文件。两套玩法各有自己的一采/二采契约，互不串用。
#: mode: motion=动作迁移，replace=人物替换；stage 仍是 first/second。
CONTRACT_PATHS = {
    "motion": {
        "first": os.path.join(PACKAGE_DIR, "contracts", "动作迁移_一采.json"),
        "second": os.path.join(PACKAGE_DIR, "contracts", "动作迁移_二采.json"),
    },
    "replace": {
        "first": os.path.join(PACKAGE_DIR, "contracts", "人物替换_一采.json"),
        "second": os.path.join(PACKAGE_DIR, "contracts", "人物替换_二采.json"),
    },
}
DEFAULT_MODE = "motion"


def normalize_mode(value) -> str:
    """把前端传来的玩法名归一化；认识的就认，不认识/没传就回退到动作迁移。

    前端下拉存的是中文（动作迁移 / 人物替换），也接受英文键，方便 API 直接调。
    """
    text = str(value or "").strip().lower()
    if text in ("replace", "人物替换", "人物替换·一采", "人物替换·二采"):
        return "replace"
    return DEFAULT_MODE

#: 参考图节点 id 前缀，避免和模板里的节点撞号
REF_NODE_PREFIX = "jp2_ref_"
#: 第 3 路参考视频运行时克隆出来的节点 id 前缀（加载 / 取末帧 / 补帧数量 / 复制 / 拼接）
EXTRA_NODE_PREFIX = "jp2_extra_"

#: 路由层改版号：面板上「×删文件」「重采替换靠基线」都依赖新路由，
#: GET /h3jianpu2/contract 能读到它，用来确认跑的是不是重启后的代码
#: 12：一采/二采分辨率上限统一夹到 2.0MP（老工作流里的 4/8MP 也拉回来）
#: 13：新增 /h3jianpu2/depth，深度视频一键生成（见 depth_runner.py）
#: 15：产物改成「一张原片一个工作目录」output/jianpu2/<uid>/{一采结果,二采结果,合并结果,cache}
#: 16：契约统一到 contracts/动作迁移.json（v4），寻址 id → class+标题/现值，根目录 contract.json 退役
#: 17：一采/二采拆成两个工作流，各自契约各自模板；剪枝逻辑整个删除，提交 API 原样
#: 18：新增 /h3jianpu2/clip-remove（删片段时连它的工作目录一起清），
#:     合并片命名固定 6 位编号 000001_ms_<片名>.mp4
#: 19：原片段目录也统一 6 位 000001_<片名>_<指纹>，删片段改双点确认（纯前端）
#: 20：打开工作流时按 project.json 校正面板编号（前端 reconcile），
#:     保存时 dir/seq 以磁盘目录为准（project._fix_dir 认回上一次落盘的目录）
#: 21：段目录只给新加的卡建（老卡手动删了不复活）
#: 22：提交前把 assets/ 里的素材补回 input（项目搬到别的机器后 input 是空的）
#: 23：两套玩法（动作迁移/人物替换）各有自己的一采/二采契约与工作流栏，面板下拉切换 mode
#: 24：新增对比视图 24fps 代理（27 起由上传即转统一取代）
#: 25：合并成片时把片段各自 AAC 音轨换成原片一条连续原声（起点按最小段号，长度跟随画面）
#: 26：高级设置「末端不加噪声」（默认开）：分段跑最后一段把 ifElse 的 on_false 指向 on_true，旁路加噪节点
#: 27：上传即转 24fps 源片（/h3jianpu2/source-24fps），ComfyUI / Tela / 比较 / 帧数全用同一份
#: 28：新增 /h3jianpu2/save-result（成片另存到 <原片目录>/保存文件/）
#: 29：步预览改用 TAEHV int8 解精确帧数，每步落盘到 <本段>/cache/步预览/step_XX.mp4
#: 30：步预览落盘改为单文件 latest.mp4 滚动覆盖（与实时预览同口径，不认段号、不堆步号）
RUNNER_VERSION = 30


# ---------------------------------------------------------------- 契约


def load_contract(stage: str = "first", mode: str = DEFAULT_MODE) -> dict:
    """按玩法 + 阶段加载契约。delete/rename/open 这类只用扩展名等公共段的接口
    传 motion/first 即可 —— 四份契约的 output_files 必须一致（自检会查）。

    老调用不带 mode，默认还是动作迁移，行为与拆分前完全一致。
    """
    mode = normalize_mode(mode)
    paths = CONTRACT_PATHS.get(mode) or {}
    path = paths.get(stage)
    if not path:
        raise ValueError("未知阶段 %s（玩法 %s 可选：%s）"
                         % (stage, mode, "、".join(paths) or "无"))
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def contract_mode(contract: dict) -> str:
    """这份契约属于哪个玩法（老契约没有 kind 字段时按动作迁移算）。"""
    kind = str((contract or {}).get("kind") or "motion").strip().lower()
    return normalize_mode(kind)


def resolve_template(contract: dict) -> str:
    """模板 = 这一栏「使用中」工作流的 API 文件（设置页可切换，导入后自动顶上）。

    契约只管接口和落点；具体跑哪套画布由工作流仓库的「使用中」决定 ——
    和深度视频那条线（depth_runner）同一个模式。契约里的 stage 决定看哪一栏。
    """
    try:
        from . import workflow_store
    except ImportError:          # 离线跑测试时没有包上下文
        import workflow_store
    kind = contract_mode(contract) + "_" + contract_stage(contract)  # motion_first / replace_second
    name = workflow_store.active_name(kind)
    if not name:
        raise FileNotFoundError(
            "「%s」这一栏还没有使用中的工作流：请把画布在设置页导入（或保存）一次"
            % workflow_store.KIND_LABELS.get(kind, kind))
    path = workflow_store.find_api(name)
    if not path:
        raise FileNotFoundError("工作流「%s」还没有 API 版本：请在设置页重新保存一次" % name)
    return path


def load_template(contract: dict) -> dict:
    path = resolve_template(contract)
    if not os.path.isfile(path):
        raise FileNotFoundError("找不到 API 工作流模板：%s" % path)
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict) or not data:
        raise ValueError("模板不是 API 格式（应为 {节点id: {class_type, inputs}}）")
    return data


# ---------------------------------------------------------------- 寻址
#
# 契约里的所有落点都靠同一把尺子找，模板里不存任何 id：
#   spec = {class, title}  → class + 标题一字不差，必须唯一命中


def _node_title(node: dict) -> str:
    return str(((node.get("_meta") or {}).get("title") or node.get("class_type") or "")).strip()


def find_nodes(prompt: dict, spec: dict) -> list[str]:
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


def find_one(prompt: dict, spec: dict, what: str) -> str:
    """按 class+标题找一个节点；找不到 / 命中多个都报错，绝不猜。"""
    hits = find_nodes(prompt, spec)
    label = "%s（%s「%s」）" % (what, spec.get("class") or "?", spec.get("title") or "?")
    if not hits:
        raise ValueError("工作流里找不到%s —— 标题要一字不差" % label)
    if len(hits) > 1:
        raise ValueError("%s 命中 %d 个（#%s），标题必须唯一"
                         % (label, len(hits), "、#".join(hits)))
    return hits[0]


def output_spec(contract: dict, role: str) -> dict | None:
    """outputs 里按 role 取一份 spec（pass1 / pass2）。"""
    return next((spec for spec in (contract.get("outputs") or [])
                 if spec.get("role") == role), None)


def param_spec(contract: dict, role: str) -> dict | None:
    """params 里按 role 取一份 spec。"""
    return next((spec for spec in (contract.get("params") or [])
                 if spec.get("role") == role), None)


def input_spec(contract: dict, role: str) -> dict | None:
    """inputs 里按 role 取一份 spec。"""
    return next((spec for spec in (contract.get("inputs") or [])
                 if spec.get("role") == role), None)


def _cache_dir(contract: dict, stage: str) -> str:
    """阶段的缓存目录名（motion_transfer / motion_transfer_2），从契约的 save.path 推。"""
    cache = ((contract.get("runtime") or {}).get("cache") or {})
    for spec in cache.get("save") or []:
        if spec.get("stage") == stage:
            return str(spec.get("path") or "").strip("/").split("/")[0] or stage
    return stage


def _keys_of(spec: dict) -> list[str]:
    keys = []
    if spec.get("key"):
        keys.append(spec["key"])
    raw = spec.get("keys")
    if isinstance(raw, dict):
        keys.extend(raw.values())
    elif isinstance(raw, list):
        keys.extend(raw)
    return keys


def validate(contract: dict, prompt: dict) -> list[str]:
    """按契约扫一遍模板：运行时要绑的每个节点都必须能唯一命中。

    只查「runner 真要写值/真要找」的节点（inputs / outputs / params / runtime）。
    采样器等内部节点不约束 —— 换采样器照样能跑。
    """
    problems: list[str] = []

    for label, specs, required in (
            ("输入", contract.get("inputs") or [], False),
            ("输出", contract.get("outputs") or [], True),
            ("参数", contract.get("params") or [], True)):
        for spec in specs:
            if not isinstance(spec, dict) or not spec.get("title"):
                continue
            if label == "输入" and not spec.get("required"):
                continue          # 可选输入（深度/段长参考）缺了就沿用画布，不算问题
            if spec.get("optional"):
                continue          # 可选参数（接续帧数/参考视频分辨率）：没有就跳过，不拦
            hits = find_nodes(prompt, spec)
            what = "%s「%s」%s" % (label, spec.get("title"),
                                  "（%s）" % spec.get("class") if spec.get("class") else "")
            if not hits:
                if required:
                    problems.append("找不到%s —— 标题要一字不差" % what)
                continue
            if len(hits) > 1:
                problems.append("%s 命中 %d 个（#%s），标题必须唯一"
                                % (what, len(hits), "、#".join(hits)))
                continue
            node = prompt[hits[0]]
            for key in _keys_of(spec):
                if key not in (node.get("inputs") or {}):
                    problems.append("#%s 缺少输入 %s（%s）" % (hits[0], key, spec.get("role") or label))

    runtime = contract.get("runtime") or {}

    loop = runtime.get("loop") or {}
    for side in ("start", "end"):
        spec = loop.get(side)
        if isinstance(spec, dict) and spec.get("class"):
            hits = find_nodes(prompt, spec)
            if len(hits) != 1:
                problems.append("循环%s（%s）应命中 1 个节点，实际 %d 个"
                                % (side, spec.get("class"), len(hits)))

    fmt = runtime.get("condition_format") or {}
    if isinstance(fmt, dict) and fmt.get("class"):
        # 保存 / 读取各一个 StringFormat；哪个不在就跳过（一采可以没读取，
        # 二采可以没保存），出现多个才报错。
        for slot in ("save", "load"):
            part = fmt.get(slot) or {}
            title = str(part.get("title") or "")
            if not title:
                continue
            hits = find_nodes(prompt, {"class": fmt.get("class"), "title": title})
            if len(hits) > 1:
                problems.append("条件格式节点（%s「%s」）命中 %d 个，标题必须唯一"
                                % (fmt.get("class"), title, len(hits)))

    cache = (runtime.get("cache") or {})
    for group in ("save", "load"):
        for spec in cache.get(group) or []:
            if not isinstance(spec, dict) or not spec.get("class"):
                continue
            hits = find_nodes(prompt, spec)
            if not hits:
                problems.append("缓存%s节点（%s「%s」）没找到 —— 标题要一字不差"
                                % (group, spec.get("class"), spec.get("title")))
            elif len(hits) > 1:
                problems.append("缓存%s节点（%s「%s」）命中 %d 个，标题必须唯一"
                                % (group, spec.get("class"), spec.get("title"), len(hits)))
    cond = cache.get("condition_cache") or {}
    if isinstance(cond, dict) and cond.get("class"):
        if not find_nodes(prompt, cond):
            problems.append("条件缓存节点（%s「%s」）没找到"
                            % (cond.get("class"), cond.get("title")))

    ref = contract.get("ref_images") or {}
    if ref:
        prefix = str(ref.get("input_pattern") or "ref_images.ref_image_%d").split("%")[0]
        if not any(str(key).startswith(prefix)
                   for node in prompt.values()
                   for key in (node.get("inputs") or {})):
            problems.append("没有任何节点带 %s* 输入 —— 参考图没有落点" % prefix)

    return problems


# ---------------------------------------------------------------- 注入


def _ref_name(ref) -> str:
    if isinstance(ref, str):
        return ref.strip()
    if isinstance(ref, dict):
        return str(ref.get("name") or "").strip()
    return ""


def _ref_value(ref) -> str:
    """素材引用 -> 节点输入值：带子目录的相对路径（subfolder/name）。

    VHS_LoadVideo / LoadImage 的校验走 folder_paths.exists_annotated_filepath，
    传纯文件名只会在 input 根目录找。上传即转 24fps 后源片放在
    input/jianpu2_24fps/ 下，不带 subfolder 会被判成 Invalid video file。
    """
    if isinstance(ref, str):
        return ref.strip()
    if isinstance(ref, dict):
        name = str(ref.get("name") or "").strip().replace("\\", "/")
        sub = str(ref.get("subfolder") or "").strip().replace("\\", "/").strip("/")
        if not name:
            return ""
        return "%s/%s" % (sub, name) if sub else name
    return ""


def _parse_ratio(text: str) -> float | None:
    """把 "9:16 (Portrait Widescreen)" / "2.39:1" 读成比值；读不出来返回 None。

    和 `_ratio_value` 的区别：这里不兜底成 1.0。以前兜底成 1.0，
    传进来一个认不出的字符串就会被就近匹配到 1:1，把竖屏悄悄改成方形。
    """
    head = str(text or "").split("(", 1)[0].strip().replace("/", ":")
    try:
        if ":" in head:
            a, b = head.split(":", 1)
            value = float(a) / float(b)
        else:
            value = float(head)
    except (ValueError, ZeroDivisionError):
        return None
    return value if value > 0 else None


def _ratio_value(text: str) -> float:
    value = _parse_ratio(text)
    return 1.0 if value is None else value


def _opt_number(value) -> float | None:
    """面板传上来的数：缺项 / 空串 / 不是数 → None，由调用方沿用画布原值。

    以前这里是 `float(params.get(x) or 默认值)`，参数没传就悄悄换成一个默认值。
    画幅那项最要命：缺参数时 `_ratio_value("")` 返回 1.0，正好匹配到 1:1，
    竖屏素材会被静默改成方形。宁可什么都不改，也不要替用户猜。
    """
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _write_join_targets(targets: list, prompt: dict, value: int, report: list[str]) -> None:
    """接续帧数的连带落点（契约 join_frames.targets）：同样按 class+标题寻址。

    Motion Context 的 context_length 才是模型真正 trim 的帧数，Context Taper Noise
    的 tail_frames 必须与它相同；两者都是下拉框，写入时要转成字符串档位。
    工作流没有这个节点（如二采无噪声节点）或多个命中就跳过并写进 report，不静默。
    """
    for target in targets:
        if not isinstance(target, dict):
            continue
        label = "%s「%s」" % (target.get("class") or "?", target.get("title") or "?")
        key = str(target.get("key") or (target.get("keys") or [""])[0])
        hits = find_nodes(prompt, target)
        if len(hits) != 1:
            report.append("接续帧数：%s 命中 %d 个，跳过 %s" % (label, len(hits), key))
            continue
        node = prompt[hits[0]]
        if key not in (node.get("inputs") or {}):
            report.append("接续帧数：#%s 缺少输入 %s，跳过" % (hits[0], key))
            continue
        val = str(int(value)) if str(target.get("as") or "") == "str" else int(value)
        node["inputs"][key] = val
        report.append("接续帧数 -> #%s %s=%s" % (hits[0], key, val))


def _aspect_option(contract: dict, ratio: str) -> tuple[str, bool]:
    """面板画幅 -> ResolutionSelector 的选项字符串。返回 (选项, 是否做了就近替换)。

    认不出来的画幅返回 ("", True)，调用方应当保留画布原值 —— 宁可不动，也不要
    硬套一个 1:1 上去。
    """
    table = {k: v for k, v in (contract.get("aspect_options") or {}).items()
             if k != "note"}
    ratio = str(ratio or "").strip()
    want = _parse_ratio(ratio)
    if want is None:
        return "", True

    if ratio in table:
        option = table[ratio]
        return option, abs(_ratio_value(option) - want) > 0.02

    options = sorted(set(table.values()))
    if not options:
        return ratio, True
    best = min(options, key=lambda text: abs(_ratio_value(text) - want))
    return best, True


def scope_of(payload: dict) -> tuple[str, str]:
    """请求 -> (项目目录名, 原片目录名)。

    前端把两个都带上来（project / clip_dir），都已经落过盘，直接用；
    缺了才按老规则算 —— 加项目层之前的老画布没有这两个字段，算出来的
    正是它原来那个 `01_原片名_指纹` 目录，所以老画布照旧读写原位。

    项目名做一次 slug：用户在面板里输入的名字什么字符都可能有，
    落到磁盘前必须变成合法目录名，而且前后端各算一次也必须得到同一个结果。
    """
    project = workspace.project_slug(payload.get("project") or "")
    clip = payload.get("clip") or {}
    dirname = str(payload.get("clip_dir") or "").strip().strip("/")
    if not dirname:
        # 目录序号跟卡片编号走（6 位定宽）：老画布没传 seq 才退回位置 +1
        if not (clip or {}).get("seq"):
            clip = dict(clip or {}, seq=payload.get("clip_seq") or 0)
        dirname = workspace.clip_dir(int(payload.get("clip_index") or 0), clip,
                                     str(payload.get("clip_id") or ""))
    return project, dirname


def build_prompt(contract: dict, payload: dict, clip_id: str = "") -> tuple[dict, list[str]]:
    """返回 (可直接提交的 prompt, 变更报告)。不改动传入的模板。

    所有落点按契约寻址（class+标题 / class+现值），模板里没有就报错 ——
    宁可拒跑也不静默沿用旧值跑错。
    """
    template = load_template(contract)
    prompt = copy.deepcopy(template)
    report: list[str] = []

    clip = payload.get("clip") or {}
    params = payload.get("params") or {}
    clip_id = str(clip_id or payload.get("clip_id") or "")
    project, dirname = scope_of(payload)

    # 1) 视频输入：原片 / 深度参考。段长参考恒定和原片同一个文件，
    #    否则总段数会按别的片子算（契约 note 里写了这条）
    #
    #    「深度参考」这一路装的不一定是深度视频：面板上第 2 格是谁，这一路就是谁。
    #    删掉深度后遮罩会自动顶上来（顺序 depth -> black），所以按非空取第一个。
    #    绿色的叠加预览只给人看，永远不喂 H3。
    second = next((item for item in (clip.get("depthVideo"), clip.get("maskBlack"))
                   if _ref_name(item)), None)
    for role, ref in (("source", clip.get("file")),
                      ("depth", second),
                      ("length", clip.get("file"))):
        spec = input_spec(contract, role)
        if not spec:
            continue
        name = _ref_value(ref)
        try:
            nid = find_one(prompt, spec, "%s输入" % (spec.get("label") or role))
        except ValueError as error:
            if role == "depth":
                continue          # 深度参考可选：画布上没这个节点就直接不用
            raise
        if name:
            prompt[nid]["inputs"][spec.get("key") or "video"] = name
            report.append("%s -> #%s %s" % (role, nid, name))
        else:
            report.append("%s 未设置，沿用模板里的 %s" % (role, prompt[nid]["inputs"].get(spec.get("key") or "video")))

    # 2) 提示词：只有一采的。二采是纯精修链，工作流里没有提示词节点了
    text = str(clip.get("prompt") or "").strip()
    spec = param_spec(contract, "prompt_first")
    if spec:
        nid = find_one(prompt, spec, "一采提示词")
        if text:
            prompt[nid]["inputs"][spec["keys"][0]] = text
            report.append("提示词 -> #%s（%d 字）" % (nid, len(text)))
        else:
            report.append("提示词为空，沿用模板里的内容")

    # 3) 分辨率 / 画幅。只改面板真给了的项，没传就沿用画布上的值
    spec = param_spec(contract, "resolution_first")
    if spec:
        node = prompt[find_one(prompt, spec, "一采分辨率")]
        keys = spec.get("keys") or {}
        mp_key = keys.get("megapixels", "megapixels")
        ratio_key = keys.get("aspect_ratio", "aspect_ratio")
        mp = _opt_number(params.get("first_megapixels"))
        if mp is None:
            mp = float(node["inputs"].get(mp_key) or 0.4)
            mp_note = "（沿用画布）"
        else:
            mp = max(0.05, min(2.0, mp))
            node["inputs"][mp_key] = mp
            mp_note = ""
        ratio = str(params.get("aspect_ratio") or "").strip()
        option, swapped = _aspect_option(contract, ratio) if ratio else ("", True)
        if option:
            node["inputs"][ratio_key] = option
            ratio_note = "（已就近取整）" if swapped else ""
        else:
            # 没给 / 认不出来：保留画布上选的那个，绝不能替换成 1:1
            option = str(node["inputs"].get(ratio_key) or "")
            ratio_note = "（沿用画布）"
        report.append("一采 %.2fMP%s / %s%s" % (mp, mp_note, option, ratio_note))

    spec = param_spec(contract, "resolution_second")
    if spec:
        node = prompt[find_one(prompt, spec, "二采分辨率")]
        mp2 = _opt_number(params.get("second_megapixels"))
        if mp2 is None:
            mp2 = float(node["inputs"].get(spec["keys"][0]) or 1.0)
            report.append("二采 %.2fMP（沿用画布）" % mp2)
        else:
            # 二采与一采同一个天花板：2.0MP，模板里剩下的一律夹回来
            mp2 = max(0.05, min(2.0, mp2))
            node["inputs"][spec["keys"][0]] = mp2
            report.append("二采 %.2fMP" % mp2)

    # 4) 单段帧数 / 跑哪几段
    spec = param_spec(contract, "segment_frames")
    given = _opt_number(params.get("segment_frames"))
    frames = int(given) if given else 0
    if spec:
        node = prompt[find_one(prompt, spec, "单次替换长度")]
        if frames:
            node["inputs"][spec["keys"][0]] = frames
        else:
            frames = int(node["inputs"].get(spec["keys"][0]) or 90)
        report.append("单段 %d 帧" % frames)
    if not frames:
        frames = 90        # 画布里没有这一项时的兜底，只用于算跳过帧

    # 段号来源（模板里「重抽分段 ifElse」= 重抽 ? 重抽分段 : 循环序号 + 1）：
    #   scope=all → 关重抽，段号交给循环，提交一次就按顺序跑完全部段；
    #   scope=one → 开重抽并把段号钉死，循环只转 1 次，只跑这一段（重采，替换卡片）。
    #   scope=segment → 同样开重抽、钉死段号、只跑这一段，但输出用 clip_0000N 正常命名、
    #     不删别人的段、不替换卡片 —— 导演台「分段跑」按段依次提交用的就是这个。
    #     每一段读取「当前分段-1」的 latent，所以必须按顺序提交，且中间不清缓存。
    #   scope=from → 关重抽，模板里「跳过分段」负责偏移：
    #     真段号 = 循环序号 + 跳过分段（→ SaveLatent/LoadLatent/条件缓存全按真段号接力），
    #     循环圈数 = 总段数 - 跳过分段，跳帧公式 (单段-5)*(真段号-1)+初始跳过帧 依旧成立。
    #     目录不清空，VHS 计数接着已有文件往下排（clip_00003_…），段与段无缝续上。
    # 段号优先用 payload.segment：结果卡片上的「重采」跑的是那张卡片的段，
    # 不一定是编辑器里当前选中的那一段（clip.segment），否则会换错格。
    raw_segment = payload.get("segment")
    if raw_segment in (None, ""):
        raw_segment = clip.get("segment")
    segment = max(1, int(raw_segment or 1))
    scope = str(payload.get("scope") or "all").strip().lower()
    redraw = scope in ("one", "segment")   # 分段跑和重采一样：钉死段号、只跑一段
    base = int(clip.get("startFrame") or 0)

    spec = param_spec(contract, "segment_redraw")
    if spec:
        prompt[find_one(prompt, spec, "重抽开关")]["inputs"][spec["keys"][0]] = redraw
    if redraw:
        spec = param_spec(contract, "segment_index")
        if spec:
            prompt[find_one(prompt, spec, "重抽分段")]["inputs"][spec["keys"][0]] = segment

    if scope == "from":
        spec = param_spec(contract, "skip_segments")
        if spec is None:
            raise ValueError("契约里没有「跳过分段」参数，接续跑没法偏移段号")
        nid = find_one(prompt, spec, "跳过分段")
        prompt[nid]["inputs"][spec["keys"][0]] = segment - 1

    # 跳过帧由模板里「计算跳过帧」的数学表达式自己算：(单段-5)*(段号-1) + 初始跳过帧。
    # 这里只给「初始跳过帧」，绝对不能再叠一次段偏移，否则会翻倍。
    spec = param_spec(contract, "start_offset")
    if spec:
        prompt[find_one(prompt, spec, "初始跳过帧")]["inputs"][spec["keys"][0]] = base

    if redraw:
        report.append("只跑第 %d 段（跳过前 %d 帧）"
                      % (segment, base + (frames - 5) * (segment - 1)))
    elif scope == "from":
        report.append("从第 %d 段接续跑到原片末尾（跳过分段 %d，保留已有成片）"
                      % (segment, segment - 1))
    else:
        report.append("跑全部段：从第 1 段起按 %d 帧接续到原片末尾" % frames)

    # 5) 参考图：按顺序挂到 ref_images.ref_image_N（被忽略的那几张跳过，后面的顶上）
    _bind_ref_images(contract, prompt, clip.get("refImages") or [], report,
                     clip.get("refImageIgnore") or [])

    # 5.5) 参考视频：模板接了哪几路就沿用哪几路，只把「标了忽略」的那一路断开
    _bind_ref_videos(contract, prompt, clip, report)

    # 5.5b) 第 3 路参考视频（人物替换）：模板原本没接这一路，按原片那一路的
    #       加载 + 末帧补帧链克隆一套，挂到 H3 的 ref_videos.ref_video_1
    _bind_extra_ref_video(contract, prompt, clip, report)

    # 5.6) 高级参数（接续帧数 / 参考视频分辨率+画幅）：契约里标了 optional。
    #      工作流里有这个节点才写，没有或多个就跳过、照常跑 —— 默认那套一采
    #      没有这两项，不能因为加了面板参数就把老工作流拦下。
    spec = param_spec(contract, "join_frames")
    if spec:
        hits = find_nodes(prompt, spec)
        value = _opt_number(params.get("join_frames"))
        if len(hits) == 1 and value is not None:
            node = prompt[hits[0]]
            join = int(value)
            node["inputs"][spec["keys"][0]] = join
            report.append("接续帧数 -> #%s %d" % (hits[0], join))
            # 真正决定模型 trim / 接续噪声窗口的另两个落点：context_length 与
            # tail_frames 都是下拉字符串（"22"/"5"/"39"/"56"），必须和接续帧数
            # 一起写，否则公式按新值跳帧、模型还按旧值 trim。
            _write_join_targets(spec.get("targets") or [], prompt, join, report)

    spec = param_spec(contract, "ref_video_resolution")
    if spec:
        hits = find_nodes(prompt, spec)
        keys = spec.get("keys") or {}
        mp_key = keys.get("megapixels", "megapixels")
        ratio_key = keys.get("aspect_ratio", "aspect_ratio")
        if len(hits) == 1:
            node = prompt[hits[0]]
            mp = _opt_number(params.get("ref_video_mp"))
            if mp is not None:
                mp = max(0.05, min(2.0, mp))
                node["inputs"][mp_key] = mp
            ratio = str(params.get("ref_video_ratio") or "").strip()
            option, _swapped = _aspect_option(contract, ratio) if ratio else ("", True)
            if option:
                node["inputs"][ratio_key] = option
            report.append("参考视频分辨率 -> #%s %s / %s"
                          % (hits[0],
                             ("%.2fMP" % mp) if mp is not None else str(node["inputs"].get(mp_key, "")),
                             option or str(node["inputs"].get(ratio_key, ""))))

    # 5.7) 末端不加噪声（高级设置开关，默认开）：只在「分段跑」的最后一段生效。
    #      ComfyUI 的 API 执行器不认画布的 mode=4 bypass，所以等效做法是把 ifElse 的
    #      on_false 从「加噪节点」改指向 on_true（原始 latent），让加噪输出不再被下游使用。
    #      前面所有段 on_false 保持原样（照常加噪）。整批/重采/接续不走这里。
    #      落点按契约 class+标题 寻址；找不到、不唯一、没有对应输入就跳过并提示，不静默。
    tail_no_noise = params.get("tail_no_noise")
    tail_no_noise = True if tail_no_noise is None else bool(tail_no_noise)
    total_segments = _opt_number(params.get("total_segments"))
    if (scope == "segment" and tail_no_noise and total_segments is not None
            and segment == int(total_segments)):
        tail_spec = (contract.get("runtime") or {}).get("tail_noise")
        if tail_spec:
            hits = find_nodes(prompt, tail_spec)
            from_key = str(tail_spec.get("from") or "on_false")
            to_key = str(tail_spec.get("to") or "on_true")
            if len(hits) == 1:
                node = prompt[hits[0]]
                if from_key in node.get("inputs", {}) and to_key in node.get("inputs", {}):
                    node["inputs"][from_key] = copy.deepcopy(node["inputs"][to_key])
                    report.append("末段不加噪 -> #%s %s 指向 %s（原始 latent，旁路加噪）"
                                  % (hits[0], from_key, to_key))
                else:
                    report.append("末段不加噪：#%s 没有 %s/%s 输入，跳过"
                                  % (hits[0], from_key, to_key))
            elif hits:
                report.append("末段不加噪：ifElse「%s」命中 %d 个，跳过（不猜）"
                              % (tail_spec.get("title"), len(hits)))
            else:
                report.append("末段不加噪：工作流没有 ifElse「%s」，跳过"
                              % tail_spec.get("title"))

    # 6) 输出前缀：落在这一张原片自己的工作目录（output/jianpu2/<项目>/<uid>/一采结果/），
    #    同阶段重跑先清空这个目录，所以文件名从头编号，段号 = 目录里的第几个
    # 重采（one）用 seg_00N 便于改名替换；分段跑（segment）必须沿用整批的 clip_0000N，
    # 段号由 VHS 按目录里已有文件接着排，所以这里传 0（和整批一样）。
    prefixes = output_prefixes(contract, project, dirname,
                               segment if scope == "one" else 0)
    for stage_key, prefix in prefixes.items():
        out = output_spec(contract, ((contract.get("stages") or {}).get(stage_key) or {}).get("entry") or "")
        if not out:
            continue
        nid = find_one(prompt, out, "%s输出" % (out.get("label") or stage_key))
        prompt[nid]["inputs"][out.get("key") or "filename_prefix"] = prefix
        report.append("%s 前缀 %s" % (stage_key, prefix))

    # 7) 缓存也收进这张原片的 cache/：latent 各走各的，二采不会再读到别的片子的缓存
    for line in workspace.bind_cache(contract, prompt, project, dirname):
        report.append("缓存 %s" % line)

    # 8) 种子：按画布的 fixed / randomize 决定这次要不要换（模板里只有死数字）
    _apply_seed_controls(prompt, contract, report)

    return prompt, report


def output_prefixes(contract: dict, project: str, dirname: str,
                    segment: int = 0) -> dict:
    """阶段 -> 保存前缀。

    前缀落在这一张原片自己的工作目录里（output/jianpu2/<项目>/<uid>/一采结果/clip），
    所以同阶段重跑只要清空目录就行，不用再靠 mtime 猜「哪几个文件是这一轮的」。
    单段重采的 stem 带段号（seg_003），文件自己就说清是哪一段。
    """
    stem = workspace.segment_stem(segment)
    prefixes = {}
    for stage_key in (contract.get("stages") or {}):
        prefixes[stage_key] = "%s/%s" % (workspace.rel_stage(project, dirname, stage_key), stem)
    return prefixes


def _ref_targets(contract: dict, prompt: dict) -> list[str]:
    """参考图注入目标：契约按 class+标题 绑定（与其余落点同一套寻址）。

    以前是按结构扫「谁带 ref_images.* 输入」——太隐晦，画布上一看根本
    不知道图会挂到哪；现在契约里写明落点节点，找法和别的节点一样。
    """
    spec = contract.get("ref_images") or {}
    if not spec:
        return []           # 契约没写落点（如二采精修链）：空的 find_nodes 会命中所有节点
    return find_nodes(prompt, spec)


def _bind_ref_images(contract: dict, prompt: dict, refs: list, report: list[str],
                     ignore: list | None = None) -> None:
    spec = contract.get("ref_images") or {}
    # 契约没有 ref_images（人物替换·二采是纯精修链）就整段跳过：
    # 否则空 spec 会让 _ref_targets 命中所有节点，把 ref_images.* 注入到
    # LoadImage / INTConstant / LoadLatent 上，执行时报 unexpected keyword。
    if not spec:
        return
    limit = int(spec.get("max") or 9)
    ignored = list(ignore or [])
    # 忽略了哪张就不注入哪张：剩下的按原顺序依次顶到 ref_image_0..N，中间不留空槽
    # （H3 的 ref_images 是按前缀逐槽读的，留空洞等于后面的图全丢）
    pairs = [(index, _ref_value(ref)) for index, ref in enumerate(refs)]
    names = [name for index, name in pairs
             if name and not (index < len(ignored) and ignored[index])][:limit]
    dropped = sum(1 for index, name in pairs
                  if name and index < len(ignored) and ignored[index])
    targets = _ref_targets(contract, prompt)
    pattern = spec.get("input_pattern") or "ref_images.ref_image_%d"
    if not targets:
        if not names:
            return              # 没图、也没落点：没什么可做的
        raise ValueError("参考图没有落点：工作流里找不到 %s「%s」—— 标题要一字不差"
                         % (spec.get("class") or "?", spec.get("title") or "?"))

    # 先清空所有目标节点的参考图槽，避免模板里的旧图串进来。
    # 0 张图也必须清：模板自带的「输入-参考图N」不摘掉，就会在一张图都没选（或
    # 全被忽略）时悄悄当条件喂给 H3 —— 而只要选了图反而会被清，于是只有"没图"
    # 这一路才串味。
    for target in targets:
        node = prompt.get(target)
        if node is None:
            continue
        for key in [k for k in node.get("inputs", {}) if k.startswith(pattern.split("%")[0])]:
            node["inputs"].pop(key, None)

    for index, name in enumerate(names):
        node_id = "%s%d" % (REF_NODE_PREFIX, index)
        prompt[node_id] = {
            "class_type": spec.get("loader_class") or "LoadImage",
            "inputs": {spec.get("loader_input") or "image": name},
            "_meta": {"title": "俭朴·参考图%d" % (index + 1)},
        }
        key = pattern % index
        for target in targets:
            prompt[target]["inputs"][key] = [node_id, 0]
    if names:
        report.append("参考图 %d 张：%s" % (len(names), "、".join(names)))
    else:
        report.append("参考图 0 张：模板遗留参考图已摘除，不喂给 H3")
    if dropped:
        report.append("参考图忽略 %d 张：这次不喂给 H3" % dropped)

    # 画布上遗留的「输入-参考图N」槽：已经没人引用了就删掉（否则缺文件会报错）。
    # 按「LoadImage + 标题前缀」认，不存 id —— 用户删了槽也不影响。
    used = {
        str(value[0])
        for node in prompt.values()
        for value in (node.get("inputs") or {}).values()
        if isinstance(value, list) and len(value) == 2
    }
    for old_id in list(prompt.keys()):
        node = prompt[old_id]
        if (node.get("class_type") == "LoadImage"
                and _node_title(node).startswith("输入-参考图")
                and old_id not in used):
            prompt.pop(old_id, None)


def _bind_ref_videos(contract: dict, prompt: dict, clip: dict, report: list[str]) -> None:
    """参考视频：模板接了哪几路就沿用哪几路，只把「标了忽略」的那一路断开。

    不重建连线 —— 一采里 ref_video_0 是原片、ref_video_1 是深度，中间那层
    「首帧补齐」也照旧。插件只在提交这一刻决定：这一路要不要真的喂给 H3。

    断开的写法是删掉 H3 上对应的 ``ref_videos.ref_video_N`` 键。那个输入不接，
    H3 就不读它；下游那串拼接节点跟着没人引用，也就不会被执行。
    ``clip.refIgnore`` 是数组，下标即槽位（0=原片、1=深度…），true 表示忽略。
    """
    spec = contract.get("ref_videos") or {}
    if not spec:
        return
    targets = find_nodes(prompt, spec)
    if not targets:
        return
    prefix = str(spec.get("input_pattern") or "ref_videos.ref_video_%d").split("%")[0]
    ignore = clip.get("refIgnore") or []
    for target in targets:
        node = prompt.get(target)
        if node is None:
            continue
        for key in [k for k in node.get("inputs", {}) if k.startswith(prefix)]:
            try:
                index = int(key[len(prefix):] or 0)
            except ValueError:
                continue
            if not (len(ignore) > index and ignore[index]):
                continue
            node["inputs"].pop(key, None)
            report.append("参考视频%d 已忽略：不喂给 H3" % (index + 1))


def _bind_extra_ref_video(contract: dict, prompt: dict, clip: dict, report: list[str]) -> None:
    """人物替换：把面板第 3 路参考视频（clip.extraVideo）接到 H3 的 ref_video_1。

    人物替换模板里 H3 只接了 ref_video_0（原片 + 末帧补帧），没有第 2 路参考视频
    的加载节点。这里按原片那一路的链路克隆一套：加载参数（分辨率、单次替换长度、
    跳过帧）照抄原片节点，末帧补帧链（取末帧 → 复制 → 和原片拼接）也照抄，只把
    加载的视频换成第 3 路，再挂到 H3 的 ``ref_videos.ref_video_1``（运行时改 api，
    不改工作流模板）。

    契约里没有 ``extra_ref_video``（动作迁移 / 二采）就整段跳过。
    没填第 3 路或标了忽略就什么都不加，H3 保持只有原片这一路参考视频。
    """
    spec = contract.get("extra_ref_video") or {}
    if not spec:
        return
    name = _ref_value(clip.get("extraVideo"))
    if not name:
        return
    if clip.get("extraIgnore"):
        report.append("第 3 路参考视频已忽略：不喂给 H3")
        return

    h3_id = find_one(prompt, spec, "H3参考转视频条件")
    h3 = prompt[h3_id]
    key = str(spec.get("input") or "ref_videos.ref_video_1")

    src_spec = input_spec(contract, "source")
    if not src_spec:
        raise ValueError("契约没有原片输入，无法克隆第 3 路参考视频")
    src_id = find_one(prompt, src_spec, "原片输入")
    src = prompt[src_id]
    if src.get("class_type") != "VHS_LoadVideo":
        raise ValueError("原片输入不是 VHS_LoadVideo，无法克隆第 3 路参考视频")

    # 原片那一路的补帧链：Image Batch(原片, RepeatImageBatch(末帧, 补帧数量))
    batch_id = next(
        (nid for nid, node in prompt.items()
         if node.get("class_type") == "Image Batch"
         and isinstance((node.get("inputs") or {}).get("images_a"), list)
         and str(node["inputs"]["images_a"][0]) == str(src_id)),
        None)
    batch = prompt.get(batch_id) if batch_id else None
    if not batch:
        raise ValueError("原片上游没有 Image Batch 补帧链，无法克隆第 3 路参考视频")
    repeat = prompt.get(str((batch.get("inputs") or {}).get("images_b", [""])[0])) or {}
    from_batch = prompt.get(str((repeat.get("inputs") or {}).get("image", [""])[0])) or {}
    amount = prompt.get(str((repeat.get("inputs") or {}).get("amount", [""])[0])) or {}
    if (repeat.get("class_type") != "RepeatImageBatch"
            or from_batch.get("class_type") != "ImageFromBatch"
            or amount.get("class_type") != "ComfyMathExpression"
            or "values.a" not in (amount.get("inputs") or {})):
        raise ValueError("原片补帧链结构不符（RepeatImageBatch/ImageFromBatch/"
                         "ComfyMathExpression），无法克隆第 3 路参考视频")

    load_id = EXTRA_NODE_PREFIX + "load"
    from_id = EXTRA_NODE_PREFIX + "from"
    amount_id = EXTRA_NODE_PREFIX + "amount"
    repeat_id = EXTRA_NODE_PREFIX + "repeat"
    batch_new_id = EXTRA_NODE_PREFIX + "batch"

    load_node = copy.deepcopy(src)
    load_node.setdefault("inputs", {})["video"] = name
    load_node.setdefault("_meta", {})["title"] = "输入-参考视频3"

    from_node = copy.deepcopy(from_batch)
    from_node.setdefault("inputs", {})["image"] = [load_id, 0]

    # 补帧数量 = 生成长度 - 这一路自己的帧数：values.b 沿用原节点（生成长度）
    amount_node = copy.deepcopy(amount)
    amount_node.setdefault("inputs", {})["values.a"] = [load_id, 1]

    repeat_node = copy.deepcopy(repeat)
    repeat_node.setdefault("inputs", {})["image"] = [from_id, 0]
    repeat_node["inputs"]["amount"] = [amount_id, 1]

    batch_node = copy.deepcopy(batch)
    batch_node.setdefault("inputs", {})["images_a"] = [load_id, 0]
    batch_node["inputs"]["images_b"] = [repeat_id, 0]

    prompt[load_id] = load_node
    prompt[from_id] = from_node
    prompt[amount_id] = amount_node
    prompt[repeat_id] = repeat_node
    prompt[batch_new_id] = batch_node
    h3.setdefault("inputs", {})[key] = [batch_new_id, 0]
    report.append("第 3 路参考视频 -> #%s %s（%s）" % (h3_id, key, name))


def _seed_controls(contract: dict) -> dict[str, str]:
    """从「使用中」工作流画布读每颗种子的 control_after_generate。

    种子要不要变，本来就该由画布上的那个下拉框说了算（fixed / randomize / increment /
    decrement）。但导成 API 时这个 widget 会丢，模板里只剩一个死数字 —— 于是面板重跑
    永远命中同一套噪声。这里回画布把它读回来，按节点 id 对上 API 里的那颗种子。

    API 里子图内的节点 id 是 `实例id:内部id`（例如 851:847），画布上是分开的两层，
    所以下面按层级把 id 拼回去。读不到画布（没保存 UI / 换机器）就返回空，调用方
    沿用模板里的值，不改变原有行为。
    """
    try:
        from . import workflow_store
    except ImportError:
        import workflow_store
    kind = contract_mode(contract) + "_" + contract_stage(contract)
    name = workflow_store.active_name(kind)
    if not name:
        return {}
    path = workflow_store.find_ui(name)
    if not path or not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            ui = json.load(handle)
    except (OSError, ValueError):
        return {}

    controls: dict[str, str] = {}
    subgraphs = {item.get("id"): item
                 for item in ((ui.get("definitions") or {}).get("subgraphs") or [])}

    def walk(nodes, prefix=""):
        for node in nodes or []:
            values = node.get("widgets_values")
            # 带 control_after_generate 的节点，第二个 widget 就是那个开关的名字
            if (isinstance(values, list) and len(values) >= 2
                    and isinstance(values[1], str)
                    and values[1] in ("fixed", "randomize", "increment", "decrement")):
                controls[prefix + str(node.get("id"))] = values[1]
            inner = subgraphs.get(node.get("type"))
            if inner:
                walk(inner.get("nodes"), "%s%s:" % (prefix, node.get("id")))

    walk(ui.get("nodes"))
    return controls


def _apply_seed_controls(prompt: dict, contract: dict, report: list[str]) -> None:
    """按画布设置决定每一路种子：randomize 换新数，fixed 保留模板里的值。

    只动模板里本来就有的 ``seed`` / ``noise_seed`` —— 不新增输入、不改节点结构。
    """
    controls = _seed_controls(contract)
    if not controls:
        return
    notes = []
    for node_id, control in controls.items():
        node = prompt.get(node_id)
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") or {}
        for key in ("noise_seed", "seed"):
            if key not in inputs:
                continue
            current = inputs[key]
            if not isinstance(current, int) or isinstance(current, bool):
                continue
            if control == "randomize":
                # 和 ComfyUI 自己的一致：随机到 2^64-1 以内
                inputs[key] = random.randint(0, 0xFFFFFFFFFFFFFFFF)
                notes.append("#%s 种子=%d" % (node_id, inputs[key]))
            elif control == "increment":
                inputs[key] = current + 1
                notes.append("#%s 种子+1" % node_id)
            elif control == "decrement":
                inputs[key] = max(0, current - 1)
                notes.append("#%s 种子-1" % node_id)
            else:                       # fixed：原样不动
                notes.append("#%s 种子固定=%d" % (node_id, current))
    if notes:
        report.append("种子 %s" % "，".join(notes))


# ---------------------------------------------------------------- 提交稿检查
#
# 一采 / 二采已经拆成两个工作流：runner 提交的就是导出 API 的原样，
# 只写值、不剪枝。这里只保留两样：
#   * _dangling：模板自己有悬空引用（画布上有节点连到已删除的东西）就报出来；
#   * _first_pass_cache：二采要读一采写下的 latent，缺了先提醒一句。


def _dangling(prompt: dict) -> list[str]:
    """模板不该有悬空引用；有就是画布上有节点连到了已删除的东西，宁可报错也别乱跑。"""
    problems = []
    for node_id, node in prompt.items():
        for key, value in (node.get("inputs") or {}).items():
            if isinstance(value, list) and len(value) == 2 and str(value[0]) not in prompt:
                problems.append("#%s 的 %s 指向已删除的 #%s" % (node_id, key, value[0]))
    return problems


def _first_pass_cache(cache_rel: str, segment: int = 0) -> str | None:
    """二采要读一采写下的 latent（就在这张原片的 cache/motion_transfer 里），缺了就提醒一句。"""
    try:
        folder = workspace.abs_output(cache_rel)
    except Exception:
        return None
    if not os.path.isdir(folder):
        return "这张原片还没有一采缓存（%s/），请先跑一次一采" % cache_rel
    names = [name for name in os.listdir(folder) if name.endswith(".safetensors")]
    if not names:
        return "一采缓存目录是空的（%s/），请先跑一次一采" % cache_rel
    if segment >= 1 and ("clip_%05d.safetensors" % segment) not in names:
        return "第 %d 段没有一采缓存（只有 %s），请先对第 %d 段跑一次一采" % (
            segment, "、".join(sorted(names)[:4]), segment)
    return None


def output_targets(contract: dict) -> dict:
    """阶段 -> 保存节点 id，前端拿它去 /history 里挑结果。每次从模板现查。"""
    template = load_template(contract)
    outs = {}
    for stage, spec in (contract.get("stages") or {}).items():
        out = output_spec(contract, spec.get("entry") or "")
        if not out:
            continue
        hits = find_nodes(template, out)
        if len(hits) == 1:
            outs[stage] = hits[0]
    return outs


def contract_stage(contract: dict) -> str:
    """这份契约管的阶段（一采/二采拆分后每份契约只有一个 stage）。"""
    stages = contract.get("stages") or {}
    if len(stages) != 1:
        raise ValueError("契约 %s 应该只声明一个 stage，实际有 %d 个"
                         % (contract.get("name") or "?", len(stages)))
    return next(iter(stages))


def prepare_submission(contract: dict, payload: dict) -> dict:
    """打补丁 -> 校验。提交的就是导出 API 原样，只写值、不剪枝。"""
    # 上游 H3SaveConditioning 写死公共目录；这里确保它已经被改成认 cache_dir，
    # 否则条件 .pt 会留在 output/h3_cond_cache，和原片目录分家。
    try:
        try:
            from . import cond_cache_path
        except ImportError:
            import cond_cache_path
        cond_cache_path.install()
    except Exception as error:
        print("[H3俭朴2] 条件缓存目录接管失败（沿用上游默认目录）：%s" % error)
    clip = payload.get("clip") or {}
    clip_id = str(payload.get("clip_id") or "")
    project, dirname = scope_of(payload)
    # 和 build_prompt 同一套口径：整批跑 segment=0（文件名 clip_000NN），
    # 单段重采 segment=n（文件名 seg_00n），接续跑 segment=起点段号但落盘照用 clip stem
    # （目录不清空，VHS 计数接着已有文件往下排，文件名本身就是真段号）
    scope = str(payload.get("scope") or "").strip().lower()
    if scope not in ("one", "from", "segment"):
        scope = "all"
    raw_segment = payload.get("segment")
    if raw_segment in (None, ""):
        raw_segment = clip.get("segment")
    segment = max(1, int(raw_segment or 0)) if scope != "all" else 0
    prompt, report = build_prompt(contract, payload, clip_id)
    # 校验永远对着**原始模板**做：build_prompt 已经把缓存现值改写成
    # <uid>/cache/...，再按现值匹配就永远落空了
    problems = validate(contract, load_template(contract))

    stage = contract_stage(contract)
    wanted = str(payload.get("stage") or "").strip().lower()
    if wanted and wanted != stage:
        raise ValueError("stage=%s 应该走 %s 的契约，实际加载的是 %s"
                         % (wanted, stage, contract.get("name") or "?"))
    mode = contract_mode(contract)
    wanted_mode = normalize_mode(payload.get("mode"))
    if wanted_mode != mode:
        raise ValueError("mode=%s 应该走 %s 的契约，实际加载的是 %s"
                         % (wanted_mode, mode, contract.get("name") or "?"))
    warnings: list[str] = []
    if stage == "second":
        message = _first_pass_cache(
            workspace.rel_cache(project, dirname, _cache_dir(contract, "first")), segment)
        if message:
            warnings.append(message)
    problems.extend(_dangling(prompt))

    return {
        "prompt": prompt, "report": report, "problems": problems,
        "warnings": warnings, "stage": stage, "mode": mode, "outs": output_targets(contract),
        "prefixes": output_prefixes(contract, project, dirname,
                                    segment if scope == "one" else 0),  # 分段跑沿用 clip_0000N
        "workspace": workspace.rel_root(project, dirname),
        "loop": _loop_ids(contract),
    }


def _loop_ids(contract: dict) -> dict:
    """循环骨架两个节点的 id（调试用；前端不依赖）。"""
    try:
        template = load_template(contract)
    except (OSError, ValueError):
        return {}
    loop = (contract.get("runtime") or {}).get("loop") or {}
    out = {}
    for side in ("start", "end"):
        hits = find_nodes(template, loop.get(side) or {})
        out[side] = hits[0] if len(hits) == 1 else ""
    return out


# ---------------------------------------------------------------- 成片清点


def _output_extensions(contract: dict) -> tuple[str, ...]:
    return tuple(e.lower() for e in ((contract.get("output_files") or {}).get("extensions")
                                     or (contract.get("outputs") or {}).get("extensions")
                                     or [".mp4"]))


def list_outputs(contract: dict, prefix: str, since: float = 0.0, force: bool = False) -> list[dict]:
    """按 filename_prefix 把成片找出来。

    循环里每段都用同一个前缀存，ComfyUI 会自动追加 _00001_ 这样的计数，
    而 /history 只会留下最后一次的 ui 结果，所以成片得回到磁盘上点名。
    force=True 用于跑批结束后的最终点名：prompt 已经结束，文件必定写完了，
    可以放心绕过「落盘不足 2 秒」的守卫，把最后一段捞回来（否则会撞上
    「末段落盘 <2s 被跳过 + history 已出现 → 轮询终止」的缝隙，丢最后一段）。
    """
    clean = str(prefix or "").strip().replace("\\", "/").lstrip("/")
    if not clean or ".." in clean.split("/"):
        return []
    folder = os.path.dirname(clean)
    stem = os.path.basename(clean)
    root = os.path.abspath(folder_paths.get_output_directory())
    target = os.path.abspath(os.path.join(root, folder))
    if not target.startswith(root) or not os.path.isdir(target):
        return []

    exts = _output_extensions(contract)
    found = []
    for name in os.listdir(target):
        if not name.startswith(stem) or not name.lower().endswith(exts):
            continue
        path = os.path.join(target, name)
        try:
            stamp = os.path.getmtime(path)
        except OSError:
            stamp = 0.0
        if since and stamp < since - 1.0:
            continue  # 只看这一轮跑出来的，之前的旧成片不算
        if not force and since and time.time() - stamp < 2.0:
            # 刚落盘的多半还在写：mp4 的 moov（索引）在文件尾部，写完才解得动。
            # 提前认领会出现一张永远黑屏的卡（同名记录不会刷新，黑到下一段落盘）。
            # 跳过它，等下一轮点名（2.5s 后）文件就写完了——每段生成完即可直接查看。
            # 跑批结束后的最终点名（force）不受此限：prompt 都结束了，不存在还在写的文件。
            continue
        found.append({"name": name, "subfolder": folder, "type": "output", "mtime": stamp})
    found.sort(key=lambda item: (item["mtime"], item["name"]))
    return found


#: 本次提交的计时：prefix -> {"t1": 启动时刻, "baseline": 提交前已有成片名, "done": 已报过的成片名}
_RUN_CLOCK: dict[str, dict] = {}
#: 上一次「成片点名」看到的文件列表：只有变化了才打日志，避免每 2.5 秒轮询刷一行
_LAST_OUTPUT_SIG: dict[tuple, tuple] = {}


def _log_saved(clock: dict, name: str, t2: float) -> None:
    """一段成片落盘：单段耗时 = 从上一段落盘到现在（首段即总耗时），总耗时 = t2 - t1。"""
    if name in clock["done"]:
        return
    clock["done"].add(name)
    last = float(clock.get("last_t2") or clock["t1"])
    clock["last_t2"] = t2
    jlog.log("成片落盘 %s：单段耗时 %.2fs，生成总耗时 %.2fs"
             % (name, t2 - last, t2 - clock["t1"]))


def _note_run_outputs(prefixes: dict, files: dict) -> None:
    """成片落盘后打印本段总用时：t2 取文件落盘时间（mtime），总时间 = t2 - t1，单位秒。"""
    for stage, prefix in (prefixes or {}).items():
        clock = _RUN_CLOCK.get(prefix)
        if not clock:
            continue
        for item in (files.get(stage) or []):
            name = str(item.get("name") or "")
            if not name or name in clock["done"]:
                continue
            mtime = float(item.get("mtime") or 0.0)
            if name in clock["baseline"] and mtime < clock["t1"]:
                continue  # 提交前就有的旧成片（重跑没清目录）
            _log_saved(clock, name, mtime or time.time())


#: 成片落盘看门线程：每 0.5 秒扫一遍进行中 prefix 的输出目录，新文件写完就记耗时。
#: 不依赖前端轮询 /outputs（页面忙/轮询卡住时日志会滞后几分钟），也不改 ComfyUI 节点。
_WATCH_INTERVAL = 0.5
_WATCH_EXTS = (".mp4", ".webm", ".mov", ".mkv")
_WATCHER: dict = {}


def _scan_run_outputs() -> None:
    """扫一遍进行中的提交：输出目录里新出现的成片（大小稳定）立刻记耗时。"""
    for prefix, clock in list(_RUN_CLOCK.items()):
        if clock.get("closed"):
            continue
        clean = str(prefix or "").replace("\\", "/").strip("/")
        folder, _, stem = clean.rpartition("/")
        root = os.path.abspath(folder_paths.get_output_directory())
        target = os.path.abspath(os.path.join(root, folder))
        try:
            names = os.listdir(target)
        except OSError:
            continue
        sizes = clock.setdefault("sizes", {})
        for name in sorted(names):
            if not name.startswith(stem) or not name.lower().endswith(_WATCH_EXTS):
                continue
            if name in clock["done"]:
                continue
            try:
                st = os.stat(os.path.join(target, name))
            except OSError:
                continue
            if name in clock["baseline"] and st.st_mtime < clock["t1"]:
                continue  # 提交前就有的旧成片（重跑没清目录）
            if sizes.get(name) != st.st_size:
                sizes[name] = st.st_size   # 第一次见或还在写：等下一轮大小不变才算落盘
                continue
            sizes.pop(name, None)
            _log_saved(clock, name, st.st_mtime or time.time())


def _watch_loop() -> None:
    while True:
        try:
            _scan_run_outputs()
        except Exception as error:
            print("[H3俭朴2] 成片落盘看门线程异常：%s" % error, flush=True)
        time.sleep(_WATCH_INTERVAL)


def _start_run_watcher() -> None:
    thread = _WATCHER.get("thread")
    if thread is not None and thread.is_alive():
        return
    thread = threading.Thread(target=_watch_loop, name="h3-jianpu-clock", daemon=True)
    thread.start()
    _WATCHER["thread"] = thread


async def handle_outputs(request: web.Request) -> web.Response:
    """前端跑完后用保存前缀换回成片列表（一个提交可能出好几段）。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    contract = None
    since = float(payload.get("since") or 0.0)
    force = bool(payload.get("force"))
    prefixes = payload.get("prefixes")
    if not isinstance(prefixes, dict):
        prefix = str(payload.get("prefix") or "")
        prefixes = {"all": prefix} if prefix else {}
    files = {}
    mode = normalize_mode(payload.get("mode"))
    for stage, prefix in prefixes.items():
        # prefix 的 key 可能是阶段名，也可能是兼容旧前端的 "all" —— 都只是用来取扩展名
        key = stage if stage in ("first", "second") else "first"
        try:
            contract = load_contract(key, mode)
        except (OSError, ValueError) as error:
            return web.json_response({"ok": False, "error": str(error)}, status=400)
        files[stage] = list_outputs(contract, str(prefix), since, force=force)
    _note_run_outputs(prefixes, files)
    if force:   # 跑完最后一枪：看门线程不用再扫这个前缀了
        for prefix in prefixes.values():
            clock = _RUN_CLOCK.get(str(prefix))
            if clock:
                clock["closed"] = True
    sig = tuple((str(stage), tuple(str(item.get("name") or "") for item in (files.get(stage) or [])))
                for stage in sorted(files))
    key = tuple(sorted((str(stage), str(prefix)) for stage, prefix in prefixes.items()))
    changed = any(names for _, names in sig) and _LAST_OUTPUT_SIG.get(key) != sig
    _LAST_OUTPUT_SIG[key] = sig
    if force or changed:
        jlog.log("成片点名 force=%s since=%.1f：%s"
                 % (force, since, " | ".join("%s=%s" % (k, [item["name"] for item in v])
                                             for k, v in files.items()) or "空"))
    return web.json_response({"ok": True, "files": files})



# ---------------------------------------------------------------- 路由


#: 允许的采样预览方式。默认 auto（= latent2rgb），换算便宜、不会拖慢采样
PREVIEW_METHODS = ("auto", "latent2rgb", "taesd", "none")


async def _post_prompt(request: web.Request, prompt: dict, client_id: str,
                       preview_method: str = "auto") -> tuple[int, dict]:
    """提交 prompt。

    extra_data.preview_method 必须显式给：ComfyUI 每次执行会先
    `set_preview_method(extra_data.get("preview_method"))`，拿不到就回落到启动参数，
    而启动参数默认是 none —— 那样采样期间一张预览都不会推给前端，
    面板上的「实时预览」格子永远是空的。
    """
    # 提交到本机回环，不能用 request.url.origin()：云上浏览器地址常是 https 域名
    # 或带端口映射的反代，容器内部按那个地址连自己往往不通（DNS、证书、映射都要过），
    # 异常会冒成 aiohttp 的裸 500，日志里只剩一句「Error handling request」。
    port = getattr(PromptServer.instance, "port", None) or 8188
    origin = "http://127.0.0.1:%s" % port
    body = {
        "prompt": prompt,
        "client_id": client_id,
        "extra_data": {"preview_method": preview_method, "client_id": client_id},
    }
    try:
        async with aiohttp.ClientSession() as session:
            async with session.post("%s/prompt" % origin, json=body) as resp:
                try:
                    data = await resp.json()
                except Exception:  # 服务端返回了非 JSON（极少见）
                    text = await resp.text()
                    data = {"error": text[:400]}
                return resp.status, data
    except Exception as error:
        # ComfyUI 的日志 formatter 只留 message，aiohttp 的 traceback 到不了眼前；
        # 自己打一份，同时把它变成业务错误返回，别让前端只看到一个裸 500。
        jlog.log("提交 /prompt 失败（%s）：%s\n%s"
                 % (origin, error, traceback.format_exc()))
        return 0, {"error": "连不上本机 ComfyUI（%s）：%s" % (origin, error)}


async def handle_contract(request: web.Request) -> web.Response:
    """自检：两份契约各扫各的「使用中」模板，问题分开报。"""
    try:
        from . import workflow_store
    except ImportError:
        import workflow_store
    reports = {}
    try:
        for mode, stages in CONTRACT_PATHS.items():
            for stage in stages:
                contract = load_contract(stage, mode)
                kind = mode + "_" + stage
                active = workflow_store.active_name(kind)
                reports["%s:%s" % (mode, stage)] = {
                    "name": contract.get("name"),
                    "workflow": active,
                    "problems": validate(contract, load_template(contract)) if active else
                                ["「%s」栏还没有使用中的工作流" % workflow_store.KIND_LABELS.get(kind, kind)],
                }
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    # 公共段一致性：成片扩展名四份必须一样，否则 delete/rename/open 的口径就分裂了
    exts = {"%s:%s" % (mode, stage): sorted(_output_extensions(load_contract(stage, mode)))
            for mode, stages in CONTRACT_PATHS.items() for stage in stages}
    problems = []
    if len(set(map(tuple, exts.values()))) > 1:
        problems.append("四份契约的 output_files.extensions 不一致：%s" % exts)
    depth_version = 0
    try:                      # 深度生成是独立模块，读不到也不该让自检整体失败
        try:
            from . import depth_runner
        except ImportError:
            import depth_runner
        depth_version = depth_runner.DEPTH_VERSION
    except Exception:
        depth_version = 0
    wf_version = 0
    try:
        try:
            from . import workflow_store
        except ImportError:
            import workflow_store
        wf_version = workflow_store.WFS_VERSION
    except Exception:
        wf_version = 0
    mask_version = 0
    try:                      # 遮罩生成同样是独立模块
        try:
            from . import mask_runner
        except ImportError:
            import mask_runner
        mask_version = mask_runner.MASK_VERSION
    except Exception:
        mask_version = 0
    return web.json_response({
        "ok": True,
        "runner": RUNNER_VERSION,
        "depth": depth_version,
        "mask": mask_version,
        "wf": wf_version,
        "stages": reports,
        "problems": problems,
    })


async def handle_delete(request: web.Request) -> web.Response:
    """删掉结果轨道上的一张成片（卡片右上角的「×」）。

    删的是面板自己生成的 output 文件，但路径照样卡死：只接受纯文件名 + 子目录，
    解析后必须落在 output 根目录里，扩展名也只认契约里那几种，避免误删别的东西。
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    name = str(payload.get("name") or "").strip().replace("\\", "/")
    subfolder = str(payload.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    if not name or "/" in name or name.startswith(".") or ".." in name:
        return web.json_response({"ok": False, "error": "文件名不合法"}, status=400)
    if subfolder and (".." in subfolder.split("/") or subfolder.startswith(".")):
        return web.json_response({"ok": False, "error": "子目录不合法"}, status=400)

    try:
        contract = load_contract("first")   # 只用扩展名这类公共段，两份契约一致
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    if not name.lower().endswith(_output_extensions(contract)):
        return web.json_response({"ok": False, "error": "只删成片文件"}, status=400)

    root = os.path.abspath(folder_paths.get_output_directory())
    path = os.path.abspath(os.path.join(root, subfolder, name))
    if os.path.commonpath([root, path]) != root:
        return web.json_response({"ok": False, "error": "路径越界"}, status=400)
    if not os.path.isfile(path):
        # 文件已经被手动挪走 / 清掉：记录该删还是删，别当失败
        return web.json_response({"ok": True, "removed": False, "name": name})
    try:
        workspace.trash_file(path)     # 手动删成片/合并片 → 回收站，可找回
    except Exception as error:
        return web.json_response({"ok": False,
                                  "error": "移入回收站失败（文件未动）：%s: %s" % (type(error).__name__, error)},
                                 status=500)
    print("[H3俭朴2] 已成片移入回收站：%s" % os.path.join(subfolder, name))
    return web.json_response({"ok": True, "removed": True, "name": name})


async def handle_clip_remove(request: web.Request) -> web.Response:
    """删掉一张原片的工作目录（卡片上的「×」）。

    严格卡在 output/jianpu2/<项目>/<原片目录>/ 这一层：只删成片、缓存和中转文件
    （见 workspace.CLIP_CLEAN_EXTS），删完收掉空目录。原片上传件在 input/、
    素材副本在项目 assets/，都不在这儿，一个 byte 不动。
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    project, dirname = scope_of(payload)
    if not dirname:
        return web.json_response({"ok": False, "error": "缺少原片目录名"}, status=400)
    try:
        info = workspace.remove_clip_dir(project, dirname, to_trash=True)
    except Exception as error:
        # 移入回收站失败会抛到这里：如实报错，文件留在原位，不做静默兜底。
        return web.json_response({"ok": False,
                                  "error": "移入回收站失败（文件未动）：%s: %s" % (type(error).__name__, error)},
                                 status=500)
    condition = 0
    try:
        condition = workspace.clear_condition_cache(workspace.cond_uid(project, dirname))
    except (OSError, ValueError):
        pass
    print("[H3俭朴2] 删原片目录：%s（文件 %d 个、目录 %d 个%s）" % (
        info["rel"], info["files"], info["dirs"],
        "，目录已移除" if info["removed"] else "，目录里还有别的东西留着"))
    return web.json_response({"ok": True, "condition": condition, **info})


async def handle_cache_clear(request: web.Request) -> web.Response:
    """「清空」按钮的缓存部分：删这张原片的 cache/ 整棵树（含接力 latent
    和新版 cache/h3_cond_cache 条件缓存），外加旧版公共目录里带它 uid 的那批。

    dry=true 只报数量不删——前端拿去拼确认框，让「删前会问一句」把缓存也算上。
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    project, dirname = scope_of(payload)
    uid = workspace.cond_uid(project, dirname)
    latent = workspace.count_cache(workspace.rel_cache(project, dirname))
    condition = workspace.count_condition_cache(uid)
    if payload.get("dry"):
        return web.json_response({"ok": True, "latent": latent, "condition": condition})
    removed = workspace.clear_cache_tree(workspace.rel_cache(project, dirname))
    cond = workspace.clear_condition_cache(uid)
    print("[H3俭朴2] 清空缓存：%s latent %d 个、条件缓存 %d 个" % (dirname, removed, cond))
    return web.json_response({"ok": True, "removed": removed, "condition": cond})


async def handle_rename(request: web.Request) -> web.Response:
    """重采跑完后把 seg_00N_xxxxx 改名回 clip_0000N_。

    重采为了不撞名走 seg_ 前缀，但代价是目录里 clip_ 序号断档——VHS 按
    clip_ 计数接着排，后面的接续跑文件名就会比真段号小。这里在前端确认
    重采完成后把名字改回去（旧片在重采提交前已经删了，改名不会撞），
    让「文件名 = 段号」永远成立，记录层不用任何兜底。
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    name = str(payload.get("name") or "").strip().replace("\\", "/")
    subfolder = str(payload.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    segment = payload.get("segment")
    if not name or "/" in name or name.startswith(".") or ".." in name:
        jlog.log("重采改名被拒：文件名不合法 name=%r subfolder=%r segment=%r" % (name, subfolder, segment))
        return web.json_response({"ok": False, "error": "文件名不合法"}, status=400)
    if subfolder and (".." in subfolder.split("/") or subfolder.startswith(".")):
        jlog.log("重采改名被拒：子目录不合法 subfolder=%r" % subfolder)
        return web.json_response({"ok": False, "error": "子目录不合法"}, status=400)
    try:
        segment = max(1, int(segment or 0))
    except (TypeError, ValueError):
        jlog.log("重采改名被拒：段号不合法 name=%s segment=%r" % (name, segment))
        return web.json_response({"ok": False, "error": "段号不合法"}, status=400)

    try:
        contract = load_contract("first")   # 只用扩展名这类公共段，两份契约一致
    except (OSError, ValueError) as error:
        jlog.log("重采改名被拒：契约读取失败 %s" % error)
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    if not name.lower().endswith(_output_extensions(contract)):
        jlog.log("重采改名被拒：不是成片文件 name=%s" % name)
        return web.json_response({"ok": False, "error": "只改成片文件"}, status=400)

    root = os.path.abspath(folder_paths.get_output_directory())
    src = os.path.abspath(os.path.join(root, subfolder, name))
    if os.path.commonpath([root, src]) != root:
        jlog.log("重采改名被拒：路径越界 name=%s subfolder=%s" % (name, subfolder))
        return web.json_response({"ok": False, "error": "路径越界"}, status=400)
    if not os.path.isfile(src):
        jlog.log("重采改名失败：文件不在 %s" % src)
        return web.json_response({"ok": False, "error": "文件不在：%s" % name}, status=404)

    dst_name = "clip_%05d_.%s" % (segment, name.rsplit(".", 1)[-1])
    dst = os.path.abspath(os.path.join(root, subfolder, dst_name))
    if os.path.exists(dst):
        # 同名目标已在：说明这一段已经有片子了，宁可不改也别静默覆盖
        jlog.log("重采改名失败：目标已存在 %s（源 %s）" % (dst_name, name))
        return web.json_response({"ok": False, "error": "目标已存在：%s" % dst_name}, status=409)
    try:
        os.rename(src, dst)
    except OSError as error:
        jlog.log("重采改名失败：%s: %s（%s -> %s）" % (type(error).__name__, error, name, dst_name))
        return web.json_response({"ok": False, "error": "%s: %s" % (type(error).__name__, error)},
                                 status=500)
    jlog.log("重采改名：%s -> %s" % (name, dst_name))
    return web.json_response({
        "ok": True, "name": dst_name, "subfolder": subfolder, "type": "output",
        "mtime": os.path.getmtime(dst),
    })


#: 成片卡片「保存」的落盘子目录（相对 output/jianpu2/<项目>/<原片目录>/）
SAVE_RESULT_DIR = "保存文件"


async def handle_save_result(request: web.Request) -> web.Response:
    """把成片轨道上的一张片子另存到 output/jianpu2/<项目>/<原片目录>/保存文件/。

    只复制，不动原成片；目标已存在直接 409，不覆盖用户文件。
    filename 是用户填的名字，不带扩展名时自动补源成片的扩展名；带了扩展名
    就必须和源成片一致，避免「abc.mp4.mp4」这种意外。
    """
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    project, dirname = scope_of(payload)
    if not project or not dirname:
        return web.json_response({"ok": False, "error": "缺少项目或原片目录"}, status=400)
    if "/" in dirname or "\\" in dirname or dirname.startswith(".") or ".." in dirname:
        return web.json_response({"ok": False, "error": "原片目录不合法"}, status=400)

    name = str(payload.get("name") or "").strip().replace("\\", "/")
    subfolder = str(payload.get("subfolder") or "").strip().replace("\\", "/").strip("/")
    if not name or "/" in name or name.startswith(".") or ".." in name:
        return web.json_response({"ok": False, "error": "文件名不合法"}, status=400)
    if subfolder and (".." in subfolder.split("/") or subfolder.startswith(".")):
        return web.json_response({"ok": False, "error": "子目录不合法"}, status=400)
    try:
        contract = load_contract("first")   # 只用扩展名这类公共段，两份契约一致
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    ext = os.path.splitext(name)[1].lower()
    if ext not in _output_extensions(contract):
        return web.json_response({"ok": False, "error": "只保存成片文件"}, status=400)

    root = os.path.abspath(folder_paths.get_output_directory())
    src = os.path.abspath(os.path.join(root, subfolder, name))
    if os.path.commonpath([root, src]) != root:
        return web.json_response({"ok": False, "error": "路径越界"}, status=400)
    if not os.path.isfile(src):
        return web.json_response({"ok": False, "error": "文件不在：%s" % name}, status=404)

    wanted = str(payload.get("filename") or "").strip()
    if not wanted or "/" in wanted or "\\" in wanted or "\x00" in wanted or wanted.startswith(".") \
            or any(ch in wanted for ch in ':*?"<>|'):
        return web.json_response({"ok": False, "error": "文件名不合法（不能含 \\/:*?\"<>| 或以 . 开头）"},
                                 status=400)
    stem, given_ext = os.path.splitext(wanted)
    if given_ext and given_ext.lower() != ext:
        return web.json_response({"ok": False, "error": "扩展名须与源成片一致：%s" % ext}, status=400)
    stem = stem.strip(" .")
    if not stem or len(stem) > 80:
        return web.json_response({"ok": False, "error": "文件名长度需在 1~80 个字符之间"}, status=400)
    dst_name = stem + ext

    rel_dir = "/".join((workspace.ROOT, project, dirname, SAVE_RESULT_DIR))
    dst_dir = workspace.ensure(rel_dir)
    dst = os.path.abspath(os.path.join(dst_dir, dst_name))
    if os.path.exists(dst):
        jlog.log("另存成片失败：目标已存在 %s/%s（源 %s）" % (rel_dir, dst_name, name))
        return web.json_response({"ok": False, "error": "已存在同名文件：%s" % dst_name}, status=409)
    try:
        shutil.copy2(src, dst)
    except OSError as error:
        jlog.log("另存成片失败：%s: %s（%s -> %s/%s）"
                 % (type(error).__name__, error, name, rel_dir, dst_name))
        return web.json_response({"ok": False,
                                  "error": "%s: %s" % (type(error).__name__, error)}, status=500)
    jlog.log("另存成片：%s -> %s/%s" % (name, rel_dir, dst_name))
    return web.json_response({
        "ok": True, "name": dst_name, "subfolder": rel_dir, "type": "output",
        "mtime": os.path.getmtime(dst),
    })


# ---------------------------------------------------------------- 打开工作目录
#
# 面板轨道右上角的「📁」：在本机文件管理器里打开这张原片的工作目录。
# 浏览器里给不了「定位到磁盘文件夹」的能力（点链接只会下载），只能后端动手。
# 开哪个目录由后端算（uid 的规则在 workspace.py 里，前端复刻一份迟早会走偏），
# 而且只认 output 底下的目录 —— 传什么进来都越不出 output。

def _visible_explorer_windows() -> set:
    """当前所有可见的资源管理器窗口句柄（文件夹窗口，不含别的应用）。"""
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def snapshot():
        found = set()

        def on_window(hwnd, _lparam):
            if user32.IsWindowVisible(hwnd):
                buf = ctypes.create_unicode_buffer(64)
                user32.GetClassNameW(hwnd, buf, 64)
                if buf.value in ("CabinetWClass", "ExploreWClass"):
                    found.add(hwnd)
            return True

        user32.EnumWindows(WNDENUMPROC(on_window), 0)
        return found

    return snapshot()


def _center_new_explorer_window(before: set, timeout: float = 3.0) -> None:
    """把刚弹出的资源管理器窗口带到前台并挪到屏幕正中。

    只挪位置不改大小（SWP_NOSIZE）：窗口保持资源管理器的默认尺寸。
    带前台要绕 Windows 的前台锁 —— ComfyUI 是后台进程，后台进程开的窗口
    默认只许在任务栏亮个相，不许抢焦点（用户看到的「打开了但没弹出来」）。
    找不到（explorer 复用了已开着的窗口）就算了——反正目录已经打开了，
    挪不了位置总比什么都不发生强。
    """
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.15)
        fresh = _visible_explorer_windows() - before
        if not fresh:
            continue
        hwnd = next(iter(fresh))
        if user32.IsIconic(hwnd):                 # 最小化弹出来的先还原
            user32.ShowWindow(hwnd, 9)            # SW_RESTORE
        rect = wintypes.RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return
        w, h = rect.right - rect.left, rect.bottom - rect.top
        screen_w, screen_h = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)  # SM_CX/CYSCREEN
        x, y = max(0, (screen_w - w) // 2), max(0, (screen_h - h) // 2)
        user32.SetWindowPos(hwnd, 0, x, y, 0, 0, 0x0041)  # SWP_NOSIZE | SWP_NOZORDER | SWP_SHOWWINDOW
        # 绕前台锁：把自己的输入线程临时挂到当前前台窗口的线程上，借它的抢前台资格
        fg = user32.GetForegroundWindow()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        cur_tid = kernel32.GetCurrentThreadId()
        attached = False
        if fg_tid and fg_tid != cur_tid:
            attached = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
        if attached:
            user32.AttachThreadInput(cur_tid, fg_tid, False)
        return


_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _is_loopback(host: str) -> bool:
    host = (host or "").strip().lower().strip("[]")
    return host in _LOCAL_HOSTS or host.startswith("127.")


def _host_name(host_header: str) -> str:
    host = (host_header or "").strip().lower()
    if host.startswith("["):
        return host[1:].split("]", 1)[0]
    return host.split(":", 1)[0]


def _is_local_request(request: web.Request) -> bool:
    """浏览器和 ComfyUI 在同一台机器上（本机访问）才允许操作服务器本机的东西
    （弹系统文件选择框、打开资源管理器窗口）。

    除 Host / 对端地址外，还要看浏览器自带的 Origin / Referer 和反代转发头：
    云端网关常把 Host 改写成 127.0.0.1，单看 Host 会误判成本机。
    """
    if not _is_loopback(_host_name(request.host or "")):
        return False
    remote = (request.remote or "").strip()
    if remote and not _is_loopback(remote):
        return False
    headers = request.headers or {}
    for name in ("Origin", "Referer"):
        raw = (headers.get(name) or "").strip()
        if not raw or raw == "null":
            continue
        host = urlsplit(raw).hostname or ""
        if host and not _is_loopback(host):
            return False
    for name in ("X-Forwarded-For", "X-Real-IP"):
        val = (headers.get(name) or "").split(",")[0].strip()
        if val and not _is_loopback(val):
            return False
    fwd_host = (headers.get("X-Forwarded-Host") or "").split(",")[0].strip()
    if fwd_host and not _is_loopback(_host_name(fwd_host)):
        return False
    return True


def _open_in_file_manager(path: str) -> None:
    """用系统自带的文件管理器打开一个目录。"""
    if os.name == "nt":
        # 先记下现有的文件夹窗口，再打开：打开后多出来的那个就是刚弹出的，
        # 丢给后台线程去找并挪到屏幕正中（os.startfile 本身控制不了窗口位置）。
        try:
            before = _visible_explorer_windows()
        except Exception:
            before = set()
        os.startfile(path)          # 和双击文件夹一个效果，不弹控制台
        threading.Thread(target=_center_new_explorer_window, args=(before,), daemon=True).start()
        return
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    subprocess.Popen([opener, path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _resolve_open_path(payload: dict) -> tuple[str, bool]:
    """要打开的目录：原片自己的工作目录 → 这个项目目录 → output/jianpu2 → output。

    返回 (路径, 是不是这张原片自己的目录)。没跑过的时候工作目录还不存在，
    退到上一级总比什么都不发生强，前端会按 exact=False 换一句提示。
    """
    root = os.path.abspath(folder_paths.get_output_directory())
    # 带原片信息就是开这一格的目录；只带 project 就是开整个项目目录
    if payload.get("clip") or payload.get("clip_dir"):
        project, dirname = scope_of(payload)
    else:
        project, dirname = workspace.project_slug(payload.get("project") or ""), ""
    for rel in ((workspace.rel_root(project, dirname) if dirname else ""),
                (workspace.rel_root(project) if project else "")):
        if not rel:
            continue
        try:
            mine = workspace.abs_output(rel)
        except (ValueError, OSError):
            continue
        if os.path.isdir(mine):
            return mine, bool(dirname) and rel.endswith(dirname)
    for path in (os.path.join(root, workspace.ROOT), root):
        if os.path.isdir(path):
            return path, False
    return "", False


async def handle_open(request: web.Request) -> web.Response:
    if not _is_local_request(request):
        jlog.log("打开目录被拒：非本机访问")
        return web.json_response(
            {"ok": False, "error": "当前是云端 / 远程访问，打不开服务器上的文件夹"},
            status=400,
        )
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    target, exact = _resolve_open_path(payload)
    if not target:
        return web.json_response({"ok": False, "error": "output 下还没有俭朴2 的产物"}, status=400)
    try:
        _open_in_file_manager(target)
    except Exception as error:
        return web.json_response({
            "ok": False, "error": "打不开文件管理器：%s: %s" % (type(error).__name__, error),
            "path": target,
        }, status=500)
    root = os.path.abspath(folder_paths.get_output_directory())
    shown = os.path.relpath(target, root).replace(os.sep, "/")
    print("[H3俭朴2] 已打开目录：%s" % target)
    return web.json_response({"ok": True, "path": target, "dir": shown, "exact": exact})


# ---------------------------------------------------------------- 阶段目录现状
#
# 「重跑会把这一阶段的旧成片删掉」—— 提交前先问一句，别让用户点下去才发现
# 上一版没了。数的是磁盘上的文件，不是面板记录：换台机器 / 重新载入工作流之后
# 面板记录可能是空的，但目录里的片子还在。

async def handle_stage_info(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    stage = str(payload.get("stage") or "").strip()
    if stage not in workspace.STAGE_DIRS:
        return web.json_response({"ok": False, "error": "阶段不合法"}, status=400)
    project, dirname = scope_of(payload)
    rel = workspace.rel_stage(project, dirname, stage)
    try:
        path = workspace.abs_output(rel)
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    files: list[dict] = []
    if os.path.isdir(path):
        for name in sorted(os.listdir(path)):
            full = os.path.join(path, name)
            if not os.path.isfile(full) or not name.lower().endswith(workspace.OUTPUT_EXTS):
                continue
            try:
                size = os.path.getsize(full)
            except OSError:
                size = 0
            try:
                mtime = os.path.getmtime(full)
            except OSError:
                mtime = 0.0
            files.append({"name": name, "size": size, "mtime": mtime})
    # 合并片一并对账：一采 <工作目录>/合并结果/，二采统一在项目根「合并结果/」。
    _clip = payload.get("clip") or {}
    # 合并片序号优先用稳定编号 seq（删片不变）；老画布没传才退回数组位置。
    _seq = payload.get("clip_seq")
    if _seq is None:
        _idx = payload.get("clip_index")
        _seq = None if _idx is None else int(_idx) + 1
    out_name = _merge_out_name(
        stage, ((_clip.get("file") or {}).get("name") or _clip.get("name") or ""), _seq)
    if stage == "second":
        merged_rel = workspace.rel_merged_project(project)
    else:
        merged_rel = workspace.rel_merged(project, dirname)
    merged = None
    try:
        merged_dir = workspace.abs_output(merged_rel)
    except ValueError:
        merged_dir = None
    if merged_dir and os.path.isdir(merged_dir):
        merged_path = os.path.join(merged_dir, out_name)
        if os.path.isfile(merged_path):
            try:
                merged_stamp = os.path.getmtime(merged_path)
            except OSError:
                merged_stamp = 0.0
            merged = {"name": out_name, "dir": merged_rel, "mtime": merged_stamp}
    return web.json_response({
        "ok": True, "stage": stage, "name": workspace.stage_name(stage),
        "dir": rel, "count": len(files), "files": files, "merged": merged,
    })


# ---------------------------------------------------------------- 批量二采预检 / 报告


def _batch_stage_segments(project: str, dirname: str, stage: str) -> set[int]:
    """磁盘上某阶段实际落了哪几段（只认文件名，不读面板记录）。"""
    rel = workspace.rel_stage(project, dirname, stage)
    try:
        path = workspace.abs_output(rel)
    except ValueError:
        return set()
    if not os.path.isdir(path):
        return set()
    found = set()
    for name in os.listdir(path):
        if not name.lower().endswith(workspace.OUTPUT_EXTS):
            continue
        if not os.path.isfile(os.path.join(path, name)):
            continue
        segment = workspace.segment_of(name)
        if segment > 0:
            found.add(segment)
    return found


def _batch_latent_segments(project: str, dirname: str) -> set[int]:
    """一采接力 latent：cache/motion_transfer/clip_NNNNN.safetensors。"""
    rel = workspace.rel_cache(project, dirname, "motion_transfer")
    try:
        path = workspace.abs_output(rel)
    except ValueError:
        return set()
    if not os.path.isdir(path):
        return set()
    found = set()
    for name in os.listdir(path):
        if not name.lower().endswith(".safetensors"):
            continue
        if not os.path.isfile(os.path.join(path, name)):
            continue
        segment = workspace.segment_of(name)
        if segment > 0:
            found.add(segment)
    return found


def _batch_probe(project: str, clip: dict, index: int) -> dict:
    """一张原片能不能二采：成片 / latent / 提示词 / 参考图都按磁盘和落盘数据看。"""
    dirname = str(clip.get("dir") or "").strip().strip("/")
    item = {
        "index": index,
        "name": clip.get("name") or (clip.get("file") or {}).get("name") or "",
        "dir": dirname,
        "status": "error",
        "reasons": [],
        "first": [], "second": [], "latent": [],
        "next_segment": 0,
    }
    if not dirname:
        item["reasons"].append("没有工作目录（还没落盘）")
        return item

    first = _batch_stage_segments(project, dirname, "first")
    second = _batch_stage_segments(project, dirname, "second")
    latent = _batch_latent_segments(project, dirname)
    item["first"] = sorted(first)
    item["second"] = sorted(second)
    item["latent"] = sorted(latent)

    if not first:
        item["reasons"].append("没有一采成片")
    if not latent:
        item["reasons"].append("没有一采 latent")
    if not str(clip.get("prompt") or "").strip():
        item["reasons"].append("缺提示词")
    refs = clip.get("refImages") or []
    ignored = clip.get("refImageIgnore") or []
    if not [ref for i, ref in enumerate(refs)
            if ref and not (i < len(ignored) and ignored[i])]:
        item["reasons"].append("缺参考图")
    if item["reasons"]:
        return item

    # 一采的每一段都有对应二采才算整张做完；否则从已有二采的末尾接着跑
    if first <= second:
        item["status"] = "skip"
    else:
        item["status"] = "run"
        item["next_segment"] = max(second) + 1 if second else 1
    return item


async def handle_batch_check(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    project = workspace.project_slug(payload.get("project") or "")
    try:
        from . import project as project_mod
    except ImportError:
        import project as project_mod
    data = project_mod.load(project)
    if not data:
        return web.json_response({"ok": False, "error": "项目没找到或 project.json 读不动"}, status=404)
    items = [_batch_probe(project, clip, i)
             for i, clip in enumerate(data.get("clips") or [])]
    return web.json_response({"ok": True, "project": project, "items": items})


async def handle_batch_report(request: web.Request) -> web.Response:
    """把批量报告写进项目目录，关掉弹窗也能事后查。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    project = workspace.project_slug(payload.get("project") or "")
    if not project:
        return web.json_response({"ok": False, "error": "没给项目名"}, status=400)
    name = os.path.basename(str(payload.get("name") or "二采批量报告.txt")).strip()
    if not name or name in (".", ".."):
        name = "二采批量报告.txt"
    rel = "%s/%s" % (workspace.rel_root(project).rstrip("/"), name)
    try:
        path = workspace.abs_output(rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(str(payload.get("text") or ""))
    except (ValueError, OSError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=500)
    return web.json_response({"ok": True, "rel": rel})


# ---------------------------------------------------------------- 合并成片
#
# 一采/二采跑完是 N 个几秒的片段（相邻段还重叠 5 帧），「合并」就是把这一批按段号顺序
# 接成一条完整视频。片段都出自同一个模板（同分辨率、同帧率、同编码），所以视频先走
# concat 直拷：秒级、比特级无损、不碰画质；音频解码后重编码 aac（AAC 直拷的 priming
# 填充帧会让接缝声音发顿）；拷不动（中间某段被改过参数/重采过别的分辨率）再退回重编码，
# 重编码也只统一帧率/像素格式，不动分辨率，尽量少伤画质。

#: 模板 CreateVideo 节点写死 24fps（成片实测也是 24fps），重编码兜底时按这个对齐
MERGE_FPS = 24

#: 源头统一帧率。上传后立刻转成 24fps 源片，ComfyUI / Tela / 比较 / 帧数计算
#: 全用这一份，避免 30fps 原片按 24fps 帧号跳格、各模块各转各的。
SOURCE_FPS = 24


def _ffmpeg_candidates() -> list[str]:
    """可能可用的 ffmpeg，按「越贴 ComfyUI 越先」排。

    合并只用到 ffmpeg 的 concat / 转码，不需要用户自己装。ComfyUI 环境里
    imageio-ffmpeg 是必装件（VHS 也用它），它自带一个 ffmpeg 二进制 —— 所以
    「机器上没装 ffmpeg.exe」并不等于合并不了。这里把所有可能的来源都列上，
    包括 VHS 自己认的那个（用户在 VHS 里配过路径就跟着用同一个）。
    """
    seen: set[str] = set()
    out: list[str] = []

    def add(path) -> None:
        if not path or not isinstance(path, str):
            return
        try:
            full = os.path.abspath(path)
        except (OSError, ValueError):
            return
        if full in seen or not os.path.isfile(full):
            return
        seen.add(full)
        out.append(full)

    # 1) 明确指定的：VHS 的两个环境变量，配过就听它的
    for key in ("VHS_FORCE_FFMPEG_PATH", "FFMPEG_BINARY"):
        add(os.environ.get(key))
    # 2) VHS 自己解析出来的那个（它会在多个候选里挑一个合适的）
    try:
        from videohelpersuite.utils import ffmpeg_path as vhs_ffmpeg
        add(vhs_ffmpeg)
    except Exception:
        pass
    # 3) ComfyUI 必装的 imageio-ffmpeg：装完 ComfyUI 就自带一个
    try:
        import imageio_ffmpeg
        add(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        pass
    # 4) 系统 PATH
    add(shutil.which("ffmpeg"))
    # 5) 便携包 / 启动目录里随手放的
    for folder in (os.path.dirname(sys.executable or ""), os.getcwd(),
                   getattr(folder_paths, "base_path", "")):
        if not folder:
            continue
        for name in ("ffmpeg.exe", "ffmpeg"):
            add(os.path.join(folder, name))
            add(os.path.join(folder, "ffmpeg", "bin", name))
    return out


#: 探到的可用 ffmpeg（探一次要真跑一次 -version，别每次合并都试一遍）
_FFMPEG_CACHE: dict = {"exe": None}


def _ffmpeg_exe() -> str:
    """返回一个**真的能跑**的 ffmpeg；一个都跑不起来就返回空串。

    候选要逐个试 `-version`：文件在、但跑不起来（下错平台 / 被杀软截断 /
    只读目录里的占位文件）的情况真会碰到，光看 os.path.isfile 不算数。
    """
    if _FFMPEG_CACHE["exe"] is not None:
        return _FFMPEG_CACHE["exe"]
    for exe in _ffmpeg_candidates():
        try:
            done = subprocess.run([exe, "-version"], capture_output=True, timeout=15)
        except Exception:
            continue
        if done.returncode == 0:
            _FFMPEG_CACHE["exe"] = exe
            print("[H3俭朴2] 合并用 ffmpeg：%s" % exe)
            return exe
    _FFMPEG_CACHE["exe"] = ""
    return ""


def _run_ffmpeg(args: list[str], timeout: float = 600.0) -> tuple[int, str]:
    exe = _ffmpeg_exe()
    if not exe:
        return 127, ("找不到能用的 ffmpeg（合并靠它拼接）。ComfyUI 环境里 imageio-ffmpeg "
                     "自带一个，先 pip install imageio-ffmpeg；或把环境变量 "
                     "VHS_FORCE_FFMPEG_PATH 指向 ffmpeg 可执行文件")
    t0 = time.monotonic()
    print("[H3俭朴2][merge] ffmpeg 开始 exe=%s args=%s" % (exe, " ".join(args)))
    try:
        done = subprocess.run([exe] + args, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        print("[H3俭朴2][merge] ffmpeg 超时 耗时=%.2fs" % (time.monotonic() - t0))
        return 124, "ffmpeg 超时（%d 秒）" % int(timeout)
    except OSError as error:
        print("[H3俭朴2][merge] ffmpeg OSError 耗时=%.2fs: %s" % (time.monotonic() - t0, error))
        return 126, "%s: %s" % (type(error).__name__, error)
    err = (done.stderr or b"").decode("utf-8", "replace").strip()
    print("[H3俭朴2][merge] ffmpeg 结束 rc=%d 耗时=%.2fs out=%s err=%s"
          % (done.returncode, time.monotonic() - t0, args[-1], err[-200:]))
    return done.returncode, err


def _concat_list(paths: list[str], list_path: str) -> None:
    """写 concat 清单。用正斜杠 + 单引号转义：Windows 盘符在 ffmpeg 里这样才认。"""
    with open(list_path, "w", encoding="utf-8") as fh:
        fh.write("ffconcat version 1.0\n")
        for path in paths:
            clean = path.replace("\\", "/").replace("'", "'\\''")
            fh.write("file '%s'\n" % clean)


def concat_videos(paths: list[str], out_path: str, work_dir: str) -> str:
    """把 paths 按顺序接成 out_path，返回用到的模式（copy+aac / reencode）。

    视频一律直拷（-c:v copy，比特级无损、秒级）；音频解码后重编码 aac —— AAC
    每段开头都有编码器填充帧（priming），直拷不补偿，接缝处声音会顿一下；
    重编码后时间轴连续，接缝干净（VHS VideoCombine 合并无缝就是这个原理）。
    分段里的音频本来就是原片音频原样传过来的，重编码一遍无可感知损失。
    兜底：视频参数不一致直拷失败时，逐段重编码成同帧率同像素格式的临时文件
    再拷 —— 视频转码是画质损失，只有极端情况才会走到。
    """
    list_path = os.path.join(work_dir, "list.txt")
    _concat_list(paths, list_path)
    work_out = os.path.join(work_dir, "merged.mp4")

    code, err = _run_ffmpeg([
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", list_path,
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart", work_out,
    ])
    if code == 0 and os.path.isfile(work_out) and os.path.getsize(work_out) > 0:
        _publish(work_out, out_path)
        return "copy+aac"

    first_error = err[-400:] or "exit %d" % code

    # 兜底：统一帧率 / 像素格式后按同样参数重编码，再拼一次（音频跟着重编码，不丢声）
    fixed = []
    for i, path in enumerate(paths):
        temp = os.path.join(work_dir, "fix_%03d.mp4" % i)
        code2, err2 = _run_ffmpeg([
            "-y", "-hide_banner", "-loglevel", "error", "-i", path,
            "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=%d" % MERGE_FPS,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k",
            temp,
        ])
        if code2 != 0 or not os.path.isfile(temp):
            raise RuntimeError("第 %d 段转码失败：%s" % (i + 1, (err2[-300:] or "exit %d" % code2)))
        fixed.append(temp)

    fixed_list = os.path.join(work_dir, "list_fixed.txt")
    _concat_list(fixed, fixed_list)
    code3, err3 = _run_ffmpeg([
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", fixed_list,
        "-c", "copy", "-movflags", "+faststart", work_out,
    ])
    if code3 != 0 or not os.path.isfile(work_out) or os.path.getsize(work_out) == 0:
        raise RuntimeError("直拷失败（%s）；重编码后仍失败（%s）"
                           % (first_error, (err3[-300:] or "exit %d" % code3)))
    _publish(work_out, out_path)
    return "reencode"


def replace_with_source_audio(video_path: str, source_path: str, start_frame: int,
                              work_dir: str) -> None:
    """把合并片的拼接音轨换成原片一条连续原声，就地覆盖 video_path。

    画面走 -c:v copy，帧数、画质、时长一个都不动；音轨从原片 start_frame 帧
    （24fps 口径）开始取，用 -shortest 截到和画面等长。原片没有音轨就显式
    报错，不静默退回旧的拼接音轨（那正是卡顿的来源）。

    注意：这里不能用 -af apad。imageio-ffmpeg 自带的 ffmpeg 7.1 在
    「-c:v copy + 双输入 + apad」组合下会挂起不返回，导致合并请求超时、
    文件停在只有拼接音轨的中间态。本项目原片时长一般 >= 画面时长，用不上
    补静音；即便原片更短，-shortest 也能正常收尾（尾部无声），比卡死强。
    """
    start_sec = max(0, int(start_frame or 0)) / float(MERGE_FPS)
    tmp = os.path.join(work_dir, "source_audio.mp4")
    code, err = _run_ffmpeg([
        "-y", "-hide_banner", "-loglevel", "error",
        "-i", video_path,
        "-ss", "%.6f" % start_sec, "-i", source_path,
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
        "-shortest", "-movflags", "+faststart", tmp,
    ])
    if code != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) == 0:
        raise RuntimeError("原片没有音轨或音轨替换失败：%s" % (err[-300:] or "exit %d" % code))
    _publish(tmp, video_path)


def _publish(src: str, dst: str) -> None:
    """把合并结果挪到正式位置（同盘直接替换，跨盘就拷贝完再删）。"""
    try:
        os.replace(src, dst)
    except OSError:
        shutil.copyfile(src, dst)


def _merge_out_name(stage: str, clip_name: str, seq=None) -> str:
    """合并片文件名：<6 位稳定编号>_m<f|s>_<片名>.mp4，例 000001_ms_1-1_0.mp4。

    序号固定 6 位（000000~999999），不按数量自适应补零——位数永远一样，字典序
    就等于原片顺序，也不会因为删片后总数变少而换名字。
    seq = 原片的稳定编号（创建时定、删片不变）：删掉中间一张后后面的片位置前移，
    但 seq 不变，重合并还是同名覆盖，不会留下"旧序号"的孤儿文件（编号有空洞是
    预期的）。同一片重合并永远覆盖同一个文件，不做任何删除旧文件的动作——二采
    所有片共用项目根一个目录，按前缀删会误删别的片；内容新旧靠 mtime 区分。
    没传 seq（老调用）就用 000000 占位，保持函数总有确定输出。非法字符都换掉。
    """
    stem = os.path.splitext(os.path.basename(str(clip_name or "")))[0]
    stem = re.sub(r"[^\w\u4e00-\u9fff.-]+", "_", stem).strip("._")[:32] or "clip"
    # 一采 mf / 二采 ms：短、两个字母，且两个阶段名字不会撞
    code = "ms" if str(stage or "").lower() == "second" else "mf"
    try:
        n = int(seq)
    except (TypeError, ValueError):
        n = 0
    n = max(0, min(999999, n))
    return "%06d_%s_%s.mp4" % (n, code, stem)


async def handle_merge(request: web.Request) -> web.Response:
    """把轨道上这一阶段的片段按顺序接成一条完整视频。

    入参：{stage, clip_name, items: [{name, subfolder}]}
    和删除一样，只认 output 目录里、契约扩展名内的文件，逐个校验后交给 ffmpeg。
    """
    _t_merge_start = time.monotonic()
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    stage = str(payload.get("stage") or "").strip() or "stage"
    items = payload.get("items") or []
    jlog.log("[merge] === 合并请求开始 stage=%s 段数=%d ==="
             % (stage, len(items) if isinstance(items, list) else -1))
    if not isinstance(items, list) or len(items) < 1:
        return web.json_response({"ok": False, "error": "没有可合并的片段"}, status=400)

    # 原声替换：前端把原片 ref 和起点帧一起传来。缺省时保持旧行为（只拼画面），
    # 传了就必须解析成功；原片没有音轨时后面会显式报错，不静默退回拼接音轨。
    source_path = _compare_input_path(payload.get("source"))
    try:
        start_frame = max(0, int(payload.get("audio_start_frame") or 0))
    except (TypeError, ValueError):
        start_frame = 0
    print("[H3俭朴2][merge] 原声参数 source原始=%r 解析路径=%r start_frame=%d 换算秒=%.3f"
          % (payload.get("source"), source_path, start_frame, start_frame / float(MERGE_FPS)))

    try:
        contract = load_contract("first")   # 只用扩展名这类公共段，两份契约一致
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    exts = _output_extensions(contract)

    root = os.path.abspath(folder_paths.get_output_directory())
    paths, subfolders = [], []
    for index, item in enumerate(items):
        name = str((item or {}).get("name") or "").strip().replace("\\", "/")
        subfolder = str((item or {}).get("subfolder") or "").strip().replace("\\", "/").strip("/")
        if not name or "/" in name or name.startswith(".") or ".." in name:
            return web.json_response({"ok": False, "error": "第 %d 段文件名不合法" % (index + 1)},
                                     status=400)
        if subfolder and (".." in subfolder.split("/") or subfolder.startswith(".")):
            return web.json_response({"ok": False, "error": "第 %d 段子目录不合法" % (index + 1)},
                                     status=400)
        if not name.lower().endswith(exts):
            return web.json_response({"ok": False, "error": "第 %d 段不是成片文件" % (index + 1)},
                                     status=400)
        path = os.path.abspath(os.path.join(root, subfolder, name))
        if os.path.commonpath([root, path]) != root:
            return web.json_response({"ok": False, "error": "第 %d 段路径越界" % (index + 1)},
                                     status=400)
        if not os.path.isfile(path):
            return web.json_response(
                {"ok": False, "error": "第 %d 段文件不在了（%s），跑完或删掉的可能就是它"
                                       % (index + 1, name)}, status=400)
        paths.append(path)
        subfolders.append(subfolder)

    out_sub = subfolders[0]
    if any(s != out_sub for s in subfolders):
        out_sub = ""        # 混了不同子目录就落回 output 根，免得写进不存在的目录
    if stage == "second":
        # 二采合并片统一放项目根「合并结果/」：所有原片的二采合并片集中一处。
        # 文件名 000001_ms_<片名>.mp4（6 位稳定编号开头），同名新的覆盖旧的。
        project = workspace.project_slug(payload.get("project") or "")
        out_sub = workspace.rel_merged_project(project)
    else:
        # 一采不动：合并片放在阶段目录的平级 <工作目录>/合并结果/
        out_sub = workspace.merged_subdir(out_sub)
    out_dir = os.path.join(root, out_sub) if out_sub else root
    os.makedirs(out_dir, exist_ok=True)
    # 合并片序号优先用稳定编号 seq（删片不变）；老画布没传才退回数组位置+1。
    _seq = payload.get("clip_seq")
    if _seq is None:
        _idx = payload.get("clip_index")
        _seq = None if _idx is None else int(_idx) + 1
    out_name = _merge_out_name(stage, payload.get("clip_name") or "", _seq)
    out_path = os.path.join(out_dir, out_name)

    work_dir = tempfile.mkdtemp(prefix="jp2merge_")
    try:
        if len(paths) == 1:
            # 单段也能「合并」：拼不了也不用拼，就是把这一段拷到项目根合并目录、改名成
            # 000001_ms_<片名>.mp4。源片段留在二采目录不动（copy，不是 move）。
            # 二采当前没满一整条、或只想归档某一段时用得上。
            try:
                shutil.copy2(paths[0], out_path)
                mode = "copy"
            except OSError as error:
                jlog.log("单段合并（拷贝）失败：%s" % error)
                return web.json_response({"ok": False, "error": str(error)[:600]}, status=500)
        else:
            _t_concat = time.monotonic()
            try:
                mode = concat_videos(paths, out_path, work_dir)
            except RuntimeError as error:
                jlog.log("合并失败：%s" % error)
                return web.json_response({"ok": False, "error": str(error)[:600]}, status=500)
            print("[H3俭朴2][merge] 拼接完成 mode=%s 耗时=%.2fs" % (mode, time.monotonic() - _t_concat))

        # 原声替换：拼好画面后再把音轨换成原片一条连续原声。传了 source 就必须成功，
        # 失败宁可报错也不留一条会卡的拼接音轨；单段也走这一步，保证口径一致。
        if source_path:
            _t_audio = time.monotonic()
            try:
                replace_with_source_audio(out_path, source_path, start_frame, work_dir)
                mode += "+原声"
            except RuntimeError as error:
                jlog.log("原声替换失败：%s" % error)
                return web.json_response({"ok": False, "error": str(error)[:600]}, status=500)
            print("[H3俭朴2][merge] 原声替换完成 耗时=%.2fs" % (time.monotonic() - _t_audio))
        else:
            print("[H3俭朴2][merge] 跳过原声替换（source_path 为空 → 前端没传原片或路径解析失败）")
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    jlog.log("已合并 %d 段（%s）→ %s  总耗时=%.2fs"
             % (len(paths), mode, os.path.join(out_sub, out_name), time.monotonic() - _t_merge_start))

    # 固定命名 merge_<stage>_<片名>.mp4：重合并就是同名直接覆盖（concat/copy 都会
    # 覆盖 out_path），不做任何「清理旧文件」的动作——共用目录时那种按前缀删的逻辑
    # 会误删别的片的合并片。

    return web.json_response({
        "ok": True,
        "count": len(paths),
        "mode": mode,
        # mtime 当版本号：合并片名字固定，前端 /view 的 URL 靠它击穿浏览器缓存
        "video": {"name": out_name, "subfolder": out_sub, "type": "output",
                  "mtime": os.path.getmtime(out_path)},
    })


async def handle_nodes(request: web.Request) -> web.Response:
    """两份模板里每个节点的「标题 + 类型」，给前端把 executing 事件翻成人话用。

    面板提交的是模板里的节点 id，画布上没有这些节点，所以拿不到标题；
    这里一次性把 id → {class, title} 交给前端，状态栏才能写出「采样画面 / VAE 生成视频」。
    """
    nodes = {}
    for mode, stages in CONTRACT_PATHS.items():
        for stage in stages:
            # 某一栏还没设「使用中」工作流时不能连累其余几栏：状态栏少认几个节点
            # 总比整张节点表 400、永远停在「排队中」强。
            try:
                template = load_template(load_contract(stage, mode))
            except (OSError, ValueError, KeyError):
                continue
            for node_id, node in (template or {}).items():
                if not isinstance(node, dict):
                    continue
                nodes[str(node_id)] = {
                    "class": str(node.get("class_type") or ""),
                    "title": str((node.get("_meta") or {}).get("title") or ""),
                }
    return web.json_response({"ok": True, "nodes": nodes})


def _resolve_output_path(contract: dict, ref: dict) -> str | None:
    """成片 ref -> output 里的绝对路径（只认契约扩展名、不许越界）。"""
    name = str((ref or {}).get("name") or "").strip().replace("\\", "/")
    sub = str((ref or {}).get("subfolder") or "").strip().replace("\\", "/").strip("/")
    if not name or "/" in name or name.startswith(".") or ".." in name:
        return None
    if sub and (".." in sub.split("/") or sub.startswith(".")):
        return None
    if not name.lower().endswith(_output_extensions(contract)):
        return None
    root = os.path.abspath(folder_paths.get_output_directory())
    path = os.path.abspath(os.path.join(root, sub, name))
    if os.path.commonpath([root, path]) != root:
        return None
    return path


class WorkspaceBlocked(Exception):
    """清场时旧成片被占用删不掉：带着文件名中止提交，绝不顶着残片开跑。"""

    def __init__(self, names: list):
        self.names = list(names)
        super().__init__(
            "旧成片被占用，清场删不掉：%s。请关掉正在播放/预览这些视频的窗口"
            "（对比、播放器、文件夹预览），再重新提交。" % "、".join(self.names))


def _prepare_workspace(contract: dict, plan: dict, payload: dict) -> list[str]:
    """提交前清场。

    * 整批重跑某阶段 → 清空该阶段目录（连同它的续接缓存），旧的一律不留；
    * 分段跑第 1 段 → 同整批，先清干净，VHS 才从 clip_00001 起编号；
    * 分段跑第 2 段起 → 什么都不碰（要留前一段的成片 + 续接 latent）；
    * 单段重采 → 只删「要替换的那一张」，别的段一张都不动。
    只碰 output/jianpu2/<项目>/<uid>/ 里面，output 的其它地方一概不看。
    """
    project, dirname = scope_of(payload)
    notes: list[str] = []
    blocked: list[str] = []
    scope = str(payload.get("scope") or "").strip().lower()
    if scope == "from":
        # 接续跑依赖两样东西：已有成片（VHS 计数接着排）和上一段的续接缓存
        # （LoadLatent 读第 N-1 段存的 latent）。一动就断链，所以什么都不碰。
        notes.append("接续跑：保留已有成片和续接缓存，不清场")
        return notes
    # 和 build_prompt / prepare_submission 同一口径：前端 runPayload 把段号放在
    # clip.segment，顶层可能没有 segment；只看顶层会把第 2 段起误判成第 1 段清场。
    raw_segment = payload.get("segment")
    if raw_segment in (None, ""):
        raw_segment = (payload.get("clip") or {}).get("segment")
    if scope == "segment" and max(1, int(raw_segment or 1)) > 1:
        # 分段跑第 2 段起：前一段的成片和 latent 都是这一段的输入，一张都不能删。
        notes.append("分段跑第 %s 段：保留已有成片和续接缓存，不清场"
                     % raw_segment)
        return notes
    # segment 的第 1 段落到这里，和 all 一样整批清场（重编号从 00001 起）
    scope = "one" if scope == "one" else "all"
    stages = list((plan.get("prefixes") or {}).keys())
    stage = str(plan.get("stage") or "")
    if stage in stages:
        stages = [stage]

    for name in stages:
        if scope == "one":
            path = _resolve_output_path(contract, payload.get("replace") or {})
            if path and os.path.isfile(path):
                try:
                    os.remove(path)
                    notes.append("重采：删掉旧的第 %s 段 %s" % (
                        payload.get("segment") or "?", os.path.basename(path)))
                except OSError as error:
                    blocked.append(os.path.basename(path))
                    notes.append("重采：旧的成片没删掉（%s）" % error)
        else:
            removed = workspace.clear(workspace.rel_stage(project, dirname, name),
                                      blocked=blocked)
            if removed:
                notes.append("%s：清空旧结果 %d 个" % (workspace.stage_name(name), removed))

    # 旧片被占用一律中止，绝不顶着删不掉的残片开跑（否则 VHS 接着编号，段号全乱）
    if blocked:
        raise WorkspaceBlocked(blocked)

    # 整批重跑才清缓存：重采只动自己那一段，别把整链的续接 latent 都删了
    if scope == "all":
        for stage_key, label in (("first", "一采缓存"), ("second", "二采缓存")):
            if stage_key not in stages:
                continue
            removed = workspace.clear(workspace.rel_cache(project, dirname,
                                                          _cache_dir(contract, stage_key)),
                                      workspace.CACHE_EXTS)
            if removed:
                notes.append("%s：清空 %d 个旧 latent" % (label, removed))
    return notes


def _restore_assets(payload: dict) -> list[str]:
    """把项目 assets/ 里的素材补回 ComfyUI 的 input（缺了才拷）。

    项目的素材是双份的：input 是 ComfyUI 的公共上传区（工作流只认这里），
    assets/ 是跟着项目目录走的那一份。整个项目搬到另一台机器之后 input 是空的，
    光有 assets/ 就会报 "Invalid video file"。每次提交前补一遍，缺什么搬什么。
    """
    clip = payload.get("clip") or {}
    project = workspace.project_slug(payload.get("project") or "")
    if not project:
        return []
    try:
        try:
            from . import project as project_mod
        except ImportError:
            import project as project_mod
        return project_mod.restore_project(project, project_mod.clip_refs(clip))
    except Exception as error:
        print("[H3俭朴2] 素材回填失败：%s" % error)
        return []


def _request_trace(request: web.Request, client_id: str = "") -> str:
    """把一次请求的来源拼成一行可读文本，用于 jianpu.log 追查是谁点的运行/中断。"""
    headers = request.headers or {}
    origin = (headers.get("Origin") or "").strip()[:160]
    referer = (headers.get("Referer") or "").strip()[:160]
    fwd = (headers.get("X-Forwarded-For") or "").split(",")[0].strip()
    return ("client_id=%s remote=%s host=%s origin=%s referer=%s xff=%s"
            % (client_id or "-", (request.remote or "").strip() or "-",
               (request.host or "").strip() or "-", origin or "-",
               referer or "-", fwd or "-"))


def _install_interrupt_log() -> None:
    """给 ComfyUI 原生 POST /interrupt 挂一个响应前钩子，只记来源，不抢它的路由。"""
    app = getattr(PromptServer.instance, "app", None)
    if app is None:
        return
    for fn in app.on_response_prepare:
        if getattr(fn, "__name__", "") == "_jp2_interrupt_log_hook":
            return

    async def _jp2_interrupt_log_hook(request, response):
        # 前端 api.fetchApi("/interrupt") 实际打到 /api/interrupt，两种都记
        if request.method.upper() == "POST" and request.path.rstrip("/") in ("/interrupt", "/api/interrupt"):
            jlog.log("收到 /interrupt 请求（全局中断）%s" % _request_trace(request))

    app.on_response_prepare.append(_jp2_interrupt_log_hook)


async def handle_run(request: web.Request) -> web.Response:
    t1 = time.time()   # 本段计时起点：成片落盘后算 t2 - t1（秒）
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    jlog.log("收到 /run 请求 stage=%s scope=%s segment=%s %s"
             % (payload.get("stage") or "-", payload.get("scope") or "-",
                payload.get("segment") or "-",
                _request_trace(request, str(payload.get("client_id") or ""))))
    try:
        stage = str(payload.get("stage") or "").strip().lower()
        mode = normalize_mode(payload.get("mode"))
        contract = load_contract(stage, mode)
        plan = prepare_submission(contract, payload)
    except (OSError, ValueError, KeyError) as error:
        return web.json_response({"ok": False, "error": "%s: %s" % (type(error).__name__, error)},
                                 status=400)

    prompt, report = plan["prompt"], _restore_assets(payload) + plan["report"]
    problems = plan["problems"]
    if problems and not payload.get("force"):
        jlog.log("契约校验未通过 stage=%s problems=%s" % (plan["stage"], problems))
        return web.json_response({"ok": False, "error": "契约校验未通过", "problems": problems,
                                  "report": report}, status=409)

    client_id = str(payload.get("client_id") or uuid.uuid4())

    # 先清场再拍基线：清完之后目录里剩下的才算「这一轮之前就有的」
    # 旧片被占用删不掉 → 直接中止，带着文件名让前端弹窗告诉用户去关播放器
    try:
        prep_notes = _prepare_workspace(contract, plan, payload)
    except WorkspaceBlocked as error:
        jlog.log("清场被占用 stage=%s blocked=%s error=%s" % (plan["stage"], error.names, error))
        return web.json_response({
            "ok": False, "error": str(error), "blocked": error.names,
            "report": report,
        }, status=409)
    for line in prep_notes:
        jlog.log(line)

    # 提交前把「同一前缀下已经有的成片」拍个快照：前端拿它做差集，
    # 只把这一轮新落盘的文件认成本次结果。重采时最需要 —— 上一轮刚出的文件
    # 还在 mtime 的 1 秒宽容窗口里，只按时间过滤会把别的段认成这一段。
    baseline: dict[str, list[str]] = {}
    for stage_key, prefix in (plan.get("prefixes") or {}).items():
        try:
            baseline[stage_key] = [item["name"] for item in list_outputs(contract, prefix, 0.0)]
        except Exception as error:
            print("[H3俭朴2] 基线快照失败（%s）：%s" % (stage_key, error))
            baseline[stage_key] = []

    preview = str(payload.get("preview_method") or "auto").strip().lower()
    if preview not in PREVIEW_METHODS:
        preview = "auto"
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    step_preview = params.get("step_preview") if isinstance(params.get("step_preview"), dict) else None
    # 面板要实时预览：允许预览守卫在拿不到预览器时自愈（详见 preview_guard）
    try:
        try:
            from . import preview_guard
        except ImportError:      # 离线跑测试时没有包上下文
            import preview_guard
        if preview == "none":
            preview_guard.disarm()
        else:
            # 带上 client_id：批次声明只推给发起的那一页，别的标签页不受影响；
            # 再带上本段的 cache/步预览/ 绝对路径，供每一步滚动覆盖 latest.mp4；
            # step_preview 是高级设置里的步预览开关 / 分辨率（百万像素 MP，0.1~0.6）/ CPU-GPU 模式
            project, dirname = scope_of(payload)
            preview_dir = workspace.abs_output(
                workspace.rel_cache(project, dirname, "步预览"))
            preview_guard.arm(client_id=client_id, preview_dir=preview_dir,
                              step_preview=step_preview)
            jlog.log("步预览设置：%s" % json.dumps(preview_guard.stats().get("step_preview"),
                                                  ensure_ascii=False))
    except Exception as error:
        print("[H3俭朴2] 预览开关设置失败：%s" % error)
    status, data = await _post_prompt(request, prompt, client_id, preview)
    if status != 200 or data.get("node_errors"):
        jlog.log("提交被拒 status=%s stage=%s error=%s node_errors=%s"
                 % (status, plan["stage"], data.get("error"), data.get("node_errors")))
        return web.json_response({
            "ok": False, "status": status, "report": report,
            "error": data.get("error") or "提交被拒绝",
            "node_errors": data.get("node_errors") or {},
        }, status=400)

    # 拿到 prompt_id 再回填给预览守卫：声明批次里带它，前端只认自己这一单
    try:
        try:
            from . import preview_guard
        except ImportError:
            import preview_guard
        preview_guard.bind(data.get("prompt_id"), client_id)
    except Exception:
        pass

    # 提交成功后记下本段计时起点和基线：后面 /outputs 看到新成片就报 t2 - t1
    for stage_key, prefix in (plan.get("prefixes") or {}).items():
        if prefix:
            _RUN_CLOCK[prefix] = {"t1": t1, "baseline": set(baseline.get(stage_key) or []),
                                  "done": set()}
    _LAST_OUTPUT_SIG.pop(tuple(sorted((str(stage), str(prefix))
                                      for stage, prefix in (plan.get("prefixes") or {}).items() if prefix)), None)
    jlog.log("已提交 %s（%s scope=%s segment=%s prefixes=%s）：%s"
             % (data.get("prompt_id"), plan["stage"], payload.get("scope"),
                payload.get("segment"), plan.get("prefixes"), " | ".join(report[-4:])))
    return web.json_response({
        "ok": True, "prompt_id": data.get("prompt_id"), "stage": plan["stage"],
        "report": report, "warnings": plan["warnings"], "outs": plan["outs"],
        "prefixes": plan["prefixes"], "loop": plan["loop"], "preview": preview,
        "baseline": baseline, "workspace": plan.get("workspace") or "",
    })


async def handle_preview(request: web.Request) -> web.Response:
    """预览自检：解码了多少帧、当前 preview_method 是什么。

    面板的「实时预览」是 ComfyUI 生成 + websocket 推送两段接力，症状都是格子空着。
    看这个计数就能分清是「压根没生成」还是「生成了但没送到」。
    """
    try:
        try:
            from . import preview_guard
        except ImportError:
            import preview_guard
        stats = preview_guard.stats()
    except Exception as error:
        stats = {"error": str(error)}
    try:
        from comfy.cli_args import args
        method = getattr(getattr(args, "preview_method", None), "value", "unknown")
    except Exception:
        method = "unknown"
    return web.json_response({"ok": True, "method": method, "stats": stats})


def _compare_input_path(ref) -> str | None:
    """input 素材 ref -> input 下的绝对路径；越界或不存在返回 None。"""
    if isinstance(ref, str):
        ref = {"name": ref}
    if not isinstance(ref, dict):
        return None
    name = os.path.basename(str(ref.get("name") or "").strip())
    sub = str(ref.get("subfolder") or "").strip().strip("/\\")
    if not name or ".." in name or ".." in sub:
        return None
    try:
        root = os.path.abspath(folder_paths.get_input_directory())
    except Exception:
        return None
    path = os.path.abspath(os.path.join(root, sub.replace("/", os.sep), name))
    if os.path.commonpath([root, path]) != root or not os.path.isfile(path):
        return None
    return path


def _make_source_24fps(src: str, dst: str) -> None:
    """上传件 -> 24fps 源片（保留原音轨）。写临时文件再原子挪过去，失败直接抛。"""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = "%s.%s.tmp" % (dst, uuid.uuid4().hex[:8])
    code, err = _run_ffmpeg([
        "-y", "-hide_banner", "-loglevel", "error", "-i", src,
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", "fps=%d" % SOURCE_FPS,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart", "-f", "mp4", tmp,
    ], timeout=300)
    if code != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) == 0:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise RuntimeError("原片转 24fps 失败：%s" % (err[-300:] or "exit %d" % code))
    os.replace(tmp, dst)


def ensure_source_24fps(ref: dict) -> dict:
    """上传后的视频 -> 24fps 源片，返回可直接用的 input 素材引用。

    落在 input/jianpu2_24fps/，文件名带源文件 mtime+size 指纹；原始上传件不动、
    不覆盖，源片没换就一直复用，换了才重转。转码失败如实报错，不静默回退原始帧率。
    ComfyUI / Tela / 比较 / 帧数计算全用这一份，项目归档也跟着 clip.file 走。
    """
    src = _compare_input_path(ref)
    if not src:
        raise ValueError("上传的视频不在 input 里，没法转 24fps")
    sub = "jianpu2_24fps"
    cache_dir = os.path.join(os.path.abspath(folder_paths.get_input_directory()), sub)
    try:
        stat = os.stat(src)
    except OSError as error:
        raise OSError("读不到原片：%s" % error)
    seed = "%s|%s|%d|%d|%d" % (os.path.basename(src), str((ref or {}).get("subfolder") or ""),
                               int(stat.st_mtime), stat.st_size, SOURCE_FPS)
    proxy_name = "source_%s_%dfps.mp4" % (
        hashlib.sha1(seed.encode("utf-8")).hexdigest()[:12], SOURCE_FPS)
    proxy_path = os.path.join(cache_dir, proxy_name)
    if not (os.path.isfile(proxy_path) and os.path.getsize(proxy_path) > 0):
        _make_source_24fps(src, proxy_path)
    try:
        mtime = os.path.getmtime(proxy_path)
    except OSError:
        mtime = 0.0
    return {"name": proxy_name, "subfolder": sub, "type": "input", "mtime": mtime}


async def handle_source_24fps(request: web.Request) -> web.Response:
    """上传即转 24fps 源片：ComfyUI / Tela / 比较 / 帧数计算全用同一份。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    ref = payload.get("file")
    if not isinstance(ref, dict):
        ref = (payload.get("clip") or {}).get("file")
    try:
        source_ref = await asyncio.to_thread(ensure_source_24fps, ref)
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    except Exception as error:
        return web.json_response({"ok": False, "error": str(error)}, status=500)
    return web.json_response({"ok": True, "ref": source_ref})


def register_routes() -> None:
    routes = PromptServer.instance.routes
    table = (
        ("get", "/h3jianpu2/contract", handle_contract),
        ("get", "/h3jianpu2/nodes", handle_nodes),
        ("get", "/h3jianpu2/preview", handle_preview),
        ("post", "/h3jianpu2/outputs", handle_outputs),
        ("post", "/h3jianpu2/delete", handle_delete),
        ("post", "/h3jianpu2/clip-remove", handle_clip_remove),
        ("post", "/h3jianpu2/cache-clear", handle_cache_clear),
        ("post", "/h3jianpu2/rename", handle_rename),
        ("post", "/h3jianpu2/save-result", handle_save_result),
        ("post", "/h3jianpu2/open", handle_open),
        ("post", "/h3jianpu2/stage-info", handle_stage_info),
        ("post", "/h3jianpu2/source-24fps", handle_source_24fps),
        ("post", "/h3jianpu2/batch-check", handle_batch_check),
        ("post", "/h3jianpu2/batch-report", handle_batch_report),
        ("post", "/h3jianpu2/merge", handle_merge),
        ("post", "/h3jianpu2/run", handle_run),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:  # 热重载时重复注册，跳过即可
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
    try:
        _install_interrupt_log()
    except Exception as error:
        print("[H3俭朴2] /interrupt 来源日志安装失败：%s" % error)
    try:
        _start_run_watcher()
    except Exception as error:
        print("[H3俭朴2] 成片落盘看门线程启动失败：%s" % error, flush=True)
