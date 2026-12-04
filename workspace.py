# -*- coding: utf-8 -*-
"""每张原片一个工作目录：output/jianpu2/<uid>/。

为什么改成这样：以前所有成片的保存前缀都是 `video/jp2_01_1cai_原片名`，
所有 latent 缓存都塞在 `output/motion_transfer`。想认「这个文件是第几段」只能靠
mtime 窗口猜，一旦有单子排队、跑挂、重采，别人的文件就会被算成自己的 ——
轨道上就冒出「明明 4 段，却有 8 张」。

现在一张原片一个目录，结构和内容都是固定的：

    output/jianpu2/01_原片名_ab12cd/
        一采结果/          clip_00001_.mp4、clip_00002_.mp4 …
        二采结果/
        合并结果/          一采/二采各一条拼接片
        cache/
            motion_transfer/     一采写、二采读的一采 latent（按段固定槽位）
            motion_transfer_2/   二采链自己的续接 latent

清场规则（用户要的「重新生成就清空」）：
    * 整批重跑某阶段 → 先清空该阶段目录，旧的成片一张不留；
    * 单段重采 → 只删这一段那一张，别的段不动；
    * 一采整批重跑顺带清掉它的 latent 缓存，免得上一次的分段串到这一次。

h3_cond_cache 是缓存插件写死 `output/h3_cond_cache` 的，改不了目录；
只能让文件名带上 uid（condition_<uid>_<段>），效果一样是各片互不干扰。
"""

from __future__ import annotations

import hashlib
import os
import re

import folder_paths

#: output 下的根目录，所有俭朴2 产物都收在这里
ROOT = "jianpu2"

#: 阶段 -> 子目录名
STAGE_DIRS = {"first": "一采结果", "second": "二采结果"}

#: 合并片的目录（和阶段目录同级）
MERGED_DIR = "合并结果"

#: 缓存目录（motion_transfer / motion_transfer_2 都挂在它下面）
CACHE_DIR = "cache"

#: 只清这些扩展名的文件，别的一概不碰
OUTPUT_EXTS = (".mp4", ".webm", ".gif")

#: 缓存的扩展名
CACHE_EXTS = (".safetensors", ".pt")

#: 条件缓存的公共目录（缓存插件写死在 output/h3_cond_cache，见文件头注释）
COND_DIR = "h3_cond_cache"


def safe_stem(text: str, limit: int = 32) -> str:
    """把原片名压成能用做目录名的一小段。"""
    stem = os.path.splitext(os.path.basename(str(text or "")))[0]
    stem = re.sub(r"[^\w\u4e00-\u9fff.-]+", "_", stem).strip("._")
    return stem[:limit] or "clip"


def segment_stem(segment: int) -> str:
    """这次存盘的 stem。

    整批跑用 `clip`：文件名是 clip_00001_、clip_00002_…（循环里存第几个就是第几段）；
    单段重采用 `seg_003`：文件名直接写着段号，重采十次也不会和别的段混。
    """
    seg = int(segment or 0)
    return ("seg_%03d" % seg) if seg >= 1 else "clip"


def segment_of(name: str, fallback: int = 0) -> int:
    """文件名 -> 段号（认不出来就退回 fallback）。

    只认我们自己的工作目录里的两种命名：seg_003_00001_.mp4（重采）和
    clip_00037_.mp4（整批跑的第 37 个）。老的 video/jp2_01_… 名字不参与。
    """
    base = os.path.basename(str(name or ""))
    hit = re.match(r"^seg_(\d{1,3})(?:_|\.)", base)
    if hit:
        return int(hit.group(1))
    hit = re.match(r"^clip_(\d{5})_?\.", base)
    if hit:
        return int(hit.group(1))
    return int(fallback or 0)


def clip_uid(index: int, clip: dict, clip_id: str = "") -> str:
    """原片 -> 目录名：序号 + 文件名 + 指纹。

    指纹取 clip_id（面板给这张卡的固定 id）和文件名，同一张卡每次都用同一个目录，
    换了卡 / 重新加了同一部片子才会分开，不会把两段素材混进一个目录。
    """
    ref = (clip or {}).get("file") or {}
    name = str(ref.get("name") or (clip or {}).get("name") or "clip")
    seed = "|".join([str(clip_id or ""), str(ref.get("subfolder") or ""), name])
    digest = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:6]
    return "%02d_%s_%s" % (int(index) + 1, safe_stem(name), digest)


def rel_root(index: int, clip: dict, clip_id: str = "") -> str:
    """原片工作目录（相对 output，正斜杠）。"""
    return "%s/%s" % (ROOT, clip_uid(index, clip, clip_id))


def stage_name(stage: str) -> str:
    return STAGE_DIRS.get(str(stage or ""), str(stage or "阶段"))


def rel_stage(index: int, clip: dict, clip_id: str, stage: str) -> str:
    return "%s/%s" % (rel_root(index, clip, clip_id), stage_name(stage))


def rel_merged(index: int, clip: dict, clip_id: str) -> str:
    return "%s/%s" % (rel_root(index, clip, clip_id), MERGED_DIR)


def merged_subdir(subfolder: str) -> str:
    """成片所在的子目录 -> 合并片该放的子目录（<工作目录>/合并结果）。

    合并片不跟成片挤在一个目录里：一采结果/ 只放那一段一张的片段，
    合并出来那条整片放在平级的 合并结果/，一眼分得清。
    """
    sub = str(subfolder or "").strip("/")
    head, _, tail = sub.rpartition("/")
    if tail in STAGE_DIRS.values():
        return "%s/%s" % (head, MERGED_DIR) if head else MERGED_DIR
    return sub


def rel_cache(index: int, clip: dict, clip_id: str, sub: str = "") -> str:
    base = "%s/%s" % (rel_root(index, clip, clip_id), CACHE_DIR)
    sub = str(sub or "").strip("/")
    return "%s/%s" % (base, sub) if sub else base


def abs_output(rel: str) -> str:
    """相对 output 的路径 -> 绝对路径；越界直接抛错。"""
    root = os.path.abspath(folder_paths.get_output_directory())
    path = os.path.abspath(os.path.join(root, str(rel or "").replace("/", os.sep)))
    if os.path.commonpath([root, path]) != root:
        raise ValueError("路径越界：%s" % rel)
    return path


def ensure(rel: str) -> str:
    path = abs_output(rel)
    os.makedirs(path, exist_ok=True)
    return path


def clear(rel: str, exts: tuple[str, ...] = OUTPUT_EXTS) -> int:
    """清空我们自己的某个目录（只删指定扩展名的普通文件），返回删了几个。"""
    path = abs_output(rel)
    if not os.path.isdir(path):
        return 0
    removed = 0
    for name in os.listdir(path):
        full = os.path.join(path, name)
        if not os.path.isfile(full):
            continue
        if exts and not name.lower().endswith(exts):
            continue
        try:
            os.remove(full)
            removed += 1
        except OSError as error:
            print("[H3俭朴2] 清场时删不掉 %s：%s" % (full, error))
    return removed


def _walk_remove(path: str, exts: tuple[str, ...]) -> int:
    """递归删掉 path 树里指定扩展名的普通文件，返回删了几个。"""
    removed = 0
    for root, _dirs, names in os.walk(path):
        for name in names:
            if exts and not name.lower().endswith(exts):
                continue
            full = os.path.join(root, name)
            try:
                os.remove(full)
                removed += 1
            except OSError as error:
                print("[H3俭朴2] 清场时删不掉 %s：%s" % (full, error))
    return removed


def count_cache(rel: str, exts: tuple[str, ...] = CACHE_EXTS) -> int:
    """递归数某个目录里的缓存文件（含子目录里的）。"""
    path = abs_output(rel)
    if not os.path.isdir(path):
        return 0
    total = 0
    for root, _dirs, names in os.walk(path):
        total += sum(1 for name in names if not exts or name.lower().endswith(exts))
    return total


def clear_cache_tree(rel: str, exts: tuple[str, ...] = CACHE_EXTS) -> int:
    """递归清空某个目录里的缓存文件（cache/ 下还有按阶段分的子目录），返回删了几个。"""
    path = abs_output(rel)
    if not os.path.isdir(path):
        return 0
    return _walk_remove(path, exts)


def count_condition_cache(uid: str) -> int:
    """数 h3_cond_cache 里这张原片的条件缓存（condition_<uid>_ 开头的文件）。"""
    try:
        path = abs_output(COND_DIR)
    except ValueError:
        return 0
    if not os.path.isdir(path):
        return 0
    prefix = "condition_%s_" % uid
    return sum(1 for name in os.listdir(path)
               if name.startswith(prefix) and os.path.isfile(os.path.join(path, name)))


def clear_condition_cache(uid: str) -> int:
    """按 uid 前缀删掉这张原片在 h3_cond_cache 里的条件缓存。"""
    try:
        path = abs_output(COND_DIR)
    except ValueError:
        return 0
    if not os.path.isdir(path):
        return 0
    prefix = "condition_%s_" % uid
    removed = 0
    for name in os.listdir(path):
        if not name.startswith(prefix):
            continue
        full = os.path.join(path, name)
        if not os.path.isfile(full):
            continue
        try:
            os.remove(full)
            removed += 1
        except OSError as error:
            print("[H3俭朴2] 清场时删不掉 %s：%s" % (full, error))
    return removed


def bind_cache(contract: dict, prompt: dict, index: int, clip: dict, clip_id: str) -> list[str]:
    """把工作流里写死的缓存路径改到这张原片的 cache/ 下面。

    落点写在契约 `runtime.cache` 里，按 class+标题找节点、不认 id：
    save/load 各是 [{class, title, key, path, stage}]，path 是相对
    <工作目录>/cache 的子路径。条件缓存额外支持 `condition_format`：
    把那个 StringFormat 的 f_string 改成 `condition_<uid>_{a}`，
    同一个 h3_cond_cache 目录里也不会串片。
    """
    runtime = (contract.get("runtime") or {})
    spec = (runtime.get("cache") or {})
    root = rel_root(index, clip, clip_id)
    applied: list[str] = []

    def _match_ids(item: dict) -> list[str]:
        cls = str(item.get("class") or "")
        title = str(item.get("title") or "")
        hits = []
        for nid, node in prompt.items():
            if not isinstance(node, dict) or node.get("class_type") != cls:
                continue
            if title and str(((node.get("_meta") or {}).get("title") or "")).strip() != title:
                continue
            hits.append(str(nid))
        return hits

    for group in ("save", "load"):
        for item in spec.get(group) or []:
            key = str(item.get("key") or "")
            if not key:
                continue
            value = "%s/%s/%s" % (root, CACHE_DIR, str(item.get("path") or "").strip("/"))
            value = value.rstrip("/")
            for nid in _match_ids(item):
                prompt[nid].setdefault("inputs", {})[key] = value
                applied.append("#%s.%s = %s" % (nid, key, value))

    fmt = (runtime.get("condition_format") or {})
    fmt_key = str(fmt.get("key") or "")
    if fmt_key and fmt.get("class"):
        for nid, node in prompt.items():
            if not isinstance(node, dict) or node.get("class_type") != fmt.get("class"):
                continue
            title = str(((node.get("_meta") or {}).get("title") or "")).strip()
            if title != str(fmt.get("title") or ""):
                continue
            # {a} 是 StringFormat 自己的占位符，uid 里不会有花括号
            node.setdefault("inputs", {})[fmt_key] = "condition_%s_{a}" % clip_uid(index, clip, clip_id)
            applied.append("#%s.%s = condition_%s_{a}" % (nid, fmt_key, clip_uid(index, clip, clip_id)))
    return applied
