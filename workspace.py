# -*- coding: utf-8 -*-
"""一个项目一个目录，项目里一张原片一个子目录：

    output/jianpu2/<项目名>/
        project.json       提示词、参数、卡片、结果索引（见 project.py）
        assets/            原片 / 深度视频 / 参考图的副本
        01_原片名_ab12cd/   第 1 张原片
            一采结果/          clip_00001_.mp4、clip_00002_.mp4 …
            二采结果/
            合并结果/          一采/二采各一条拼接片
            cache/
                motion_transfer/     一采写、二采读的一采 latent（按段固定槽位）
                motion_transfer_2/   二采链自己的续接 latent
                h3_cond_cache/       条件缓存 .pt（一采保存、二采读取）
        02_另一部_ef34gh/

为什么是两层：项目要能整包拷走（换机器继续做），又要能同时放多部片子。
一层只能二选一 —— 平铺的话多个项目混在一个 output 里，逐个拷不干净；
一张片一个顶层目录的话，一个项目里放不下第二部片子。

兼容：project 与 clip_dir 都为空时落回 `output/jianpu2/<uid>/`，这是加项目层
之前的老目录，老画布（属性里没有 project 字段）照旧读写原位，不会因为升级丢片子。

清场规则（用户要的「重新生成就清空」）：
    * 整批重跑某阶段 → 先清空该阶段目录，旧的成片一张不留；
    * 单段重采 → 只删这一段那一张，别的段不动；
    * 一采整批重跑顺带清掉它的 latent 缓存，免得上一次的分段串到这一次。

条件缓存（H3SaveConditioning / H3LoadConditioning）通过 cond_cache_path 接管，
保存和读取都落在 `<原片目录>/cache/h3_cond_cache/` 下；文件名统一用
`condition_<段>`，不再靠 uid 区分不同项目（目录本身已经分开）。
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


def project_slug(name: str, limit: int = 48) -> str:
    """项目名 -> 目录名。

    保留中文（用户就是拿中文命名的），只把绝对不能在 Windows 目录名里出现的
    字符换掉：反斜杠、斜杠、冒号、星号、问号、引号、尖括号、竖线以及空白。
    首尾的点去掉（`..` 这种要挡掉，abs_output 也会再校验一次越界）。
    """
    text = str(name or "").strip()
    if text.lower().endswith((".json", ".tmp")):
        text = text[:-5]
    text = re.sub(r'[\\/:*?"<>|\s]+', "_", text)
    text = text.strip("._")
    if text in ("", "..", ROOT):
        return ""
    return text[:limit]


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


def clip_dir(index: int, clip: dict, clip_id: str = "") -> str:
    """原片 -> 项目里的子目录名：6 位序号 + 文件名 + 指纹（000001_片名_ab12cd）。

    指纹取 clip_id（面板给这张卡的固定 id）和文件名，同一张卡每次都用同一个目录，
    换了卡 / 重新加了同一部片子才会分开，不会把两段素材混进一个目录。

    第一次算出来之后会写进 project.json 的 clip.dir，之后一律用存下来的那个 ——
    卡片顺序一变（删掉前面一张）序号就会漂，光靠重算会把目录换掉、成片全失踪。

    序号优先用卡片自己的稳定编号（clip.seq，和合并片 `000001_ms_片名`、卡片左下角
    同一个号），没有才退回位置 +1。6 位定宽，和合并片同一个口径；老项目已落盘的
    `29_xxx` 目录照旧读写 —— dir 存过就不会重算，不会把成片留在改名前的目录里。
    """
    ref = (clip or {}).get("file") or {}
    name = str(ref.get("name") or (clip or {}).get("name") or "clip")
    seed = "|".join([str(clip_id or ""), str(ref.get("subfolder") or ""), name])
    digest = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:6]
    try:
        seq = int((clip or {}).get("seq") or 0)
    except (TypeError, ValueError):
        seq = 0
    if seq <= 0:
        seq = max(1, int(index) + 1)
    seq = min(seq, 999999)          # 和合并片一样封顶，超界不再加宽
    return "%06d_%s_%s" % (seq, safe_stem(name), digest)


def rel_root(project: str = "", clip_dir_name: str = "") -> str:
    """原片工作目录（相对 output，正斜杠）。

    project + clip_dir 都有 → `jianpu2/<项目>/<原片>/`；
    都没有 → `jianpu2`（不该出现，调用方会先算 clip_dir）；
    project 空、只给 clip_dir → 老结构 `jianpu2/<uid>/`，加项目层之前的老画布走这条。
    """
    parts = [ROOT]
    if project:
        parts.append(str(project).strip("/"))
    if clip_dir_name:
        parts.append(str(clip_dir_name).strip("/"))
    return "/".join(parts)


def stage_name(stage: str) -> str:
    return STAGE_DIRS.get(str(stage or ""), str(stage or "阶段"))


def rel_stage(project: str, clip_dir_name: str, stage: str) -> str:
    return "%s/%s" % (rel_root(project, clip_dir_name), stage_name(stage))


def rel_merged(project: str, clip_dir_name: str) -> str:
    return "%s/%s" % (rel_root(project, clip_dir_name), MERGED_DIR)


def rel_merged_project(project: str) -> str:
    """二采合并片的统一落点：项目根目录下的「合并结果」。

    一采合并片仍按原片分目录（rel_merged）；二采的所有原片合并片集中到
    <项目>/合并结果/，文件名 000001_ms_<片名>.mp4 互相区分、同名覆盖。
    project 为空时退回 ROOT（老画布兼容路径）。
    """
    parts = [ROOT]
    if project:
        parts.append(str(project).strip("/"))
    parts.append(MERGED_DIR)
    return "/".join(parts)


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


def rel_cache(project: str, clip_dir_name: str, sub: str = "") -> str:
    base = "%s/%s" % (rel_root(project, clip_dir_name), CACHE_DIR)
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


def clear(rel: str, exts: tuple[str, ...] = OUTPUT_EXTS,
          blocked: list | None = None) -> int:
    """清空我们自己的某个目录（只删指定扩展名的普通文件），返回删了几个。

    blocked 传入列表时，删不掉的文件名会追加进去，调用方可据此中止提交。
    """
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
            if blocked is not None:
                blocked.append(name)
    return removed


def trash_file(path: str) -> None:
    """把文件移进系统回收站，替代 os.remove（只用于「用户手动删除」）。

    跨平台靠 send2trash：Windows 走回收站 Shell API，macOS 走 Finder 废纸篓，
    Linux 走 freedesktop trash 规范（优先 gio，没有就在 ~/.local/share/Trash
    建 files/ + info/，无桌面环境也能用）。失败一律抛异常，绝不静默回退成
    os.remove —— 否则用户以为还能从回收站捞回来，其实被真删了。
    """
    try:
        from send2trash import send2trash
    except ImportError as error:
        raise RuntimeError("缺少 send2trash，无法移入回收站（请先安装）：%s" % error)
    send2trash(path)


def _walk_remove(path: str, exts: tuple[str, ...], to_trash: bool = False) -> int:
    """递归删掉 path 树里指定扩展名的普通文件，返回删了几个。

    to_trash=True 时走进回收站（删原片卡片用），失败直接抛；默认 False 仍是
    os.remove（自动清场用，行为不变）。
    """
    removed = 0
    for root, _dirs, names in os.walk(path):
        for name in names:
            if exts and not name.lower().endswith(exts):
                continue
            full = os.path.join(root, name)
            try:
                if to_trash:
                    trash_file(full)
                else:
                    os.remove(full)
                removed += 1
            except Exception as error:
                if to_trash:
                    raise     # 手动删除：进回收站失败必须让用户知道，文件留在原位
                print("[H3俭朴2] 清场时删不掉 %s：%s" % (full, error))
    return removed


#: 删原片目录时认的扩展名：成片 + 缓存 + 中转产物。别的文件（比如用户自己丢进去的
#: 素材）一概不碰 —— 只删我们自己生成的这些东西。
CLIP_CLEAN_EXTS = OUTPUT_EXTS + CACHE_EXTS + (".latent", ".part", ".json", ".txt")


def remove_clip_dir(project: str, clip_dir_name: str, to_trash: bool = False) -> dict:
    """把一个原片的工作目录整棵删掉（删片段时用）。

    只删 CLIP_CLEAN_EXTS 里的文件，删完把空目录也从里往外收掉；目录里还有别的
    东西就留着（返回 leftover 数量，让上层能如实报告「没删干净」）。
    原片上传件在 input/、素材副本在项目 assets/，都不在这里，不会动。

    to_trash=True 时产物移进系统回收站（用户手动删卡片），失败直接抛；
    默认 False 保持原样。
    """
    name = str(clip_dir_name or "").strip().strip("/\\")
    if not name or "/" in name or "\\" in name or name.startswith(".") or ".." in name:
        raise ValueError("原片目录名不合法：%s" % clip_dir_name)
    rel = rel_root(project, name)
    path = abs_output(rel)
    if not os.path.isdir(path):
        # 迁移前的面板/旧画布还拿着两位前缀的老名（`28_1-36-1_dd5128`），磁盘上
        # 已经改叫 `000028_...`。按老名找不到就升成 6 位再试一次 —— 否则会出现
        # 「卡片删了、目录还在」，用户以为删了其实啥都没删。
        match = re.match(r"^(\d{1,5})_", name)
        if match:
            alt = "%06d_%s" % (int(match.group(1)), name[len(match.group(0)):])
            alt_rel = rel_root(project, alt)
            alt_path = abs_output(alt_rel)
            if os.path.isdir(alt_path):
                name, rel, path = alt, alt_rel, alt_path
    if not os.path.isdir(path):
        return {"rel": rel, "files": 0, "dirs": 0, "leftover": 0, "removed": False}

    files = _walk_remove(path, CLIP_CLEAN_EXTS, to_trash=to_trash)
    dirs = 0
    leftover = 0
    for root, _subdirs, names in os.walk(path, topdown=False):
        leftover += len(names)
        if root == path:
            continue          # 原片目录本身最后再判断
        try:
            os.rmdir(root)    # 非空会抛 OSError，正好说明里面还有别的东西
            dirs += 1
        except OSError:
            pass
    removed = False
    try:
        os.rmdir(path)
        removed = True
    except OSError:
        pass
    return {"rel": rel, "files": files, "dirs": dirs, "leftover": leftover,
            "removed": removed}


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


def cond_uid(project: str, clip_dir_name: str) -> str:
    """旧版条件缓存的全局标识（只用来清理升级前留在公共目录里的文件）。

    新版条件缓存已经按原片目录分开放（cache/h3_cond_cache），不再需要前缀区分；
    这里保留哈希，是为了还能认出旧版 `condition_<uid>_...` 那批文件。
    """
    seed = "%s|%s" % (str(project or ""), str(clip_dir_name or ""))
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:10]


def count_condition_cache(uid: str) -> int:
    """数旧版公共目录 output/h3_cond_cache 里这张原片的条件缓存。

    新版条件缓存已经落到 <原片目录>/cache/h3_cond_cache，由 count_cache 统计；
    这里只负责把升级前留在公共目录里的那批文件也算进清场数量。
    """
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
    """按 uid 前缀删掉旧版公共目录 h3_cond_cache 里的条件缓存。

    新版文件已经随 cache/ 整棵树一起清（见 clear_cache_tree）。
    """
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


def _condition_cache_ready() -> bool:
    """确认上游 H3SaveConditioning 已经能被 cache_dir 接管。"""
    try:
        try:
            from . import cond_cache_path
        except ImportError:
            import cond_cache_path
        return cond_cache_path.install()
    except Exception as error:
        print("[H3俭朴2] 条件缓存目录接管失败：%s" % error)
        return False


def bind_cache(contract: dict, prompt: dict, project: str, clip_dir_name: str) -> list[str]:
    """把工作流里写死的缓存路径改到这张原片的 cache/ 下面。

    落点写在契约 `runtime.cache` 里，按 class+标题找节点、不认 id：
    save/load 各是 [{class, title, key, path, stage}]，path 是相对
    <工作目录>/cache 的子路径。

    条件缓存（H3SaveConditioning / H3LoadConditioning）单独走 `condition_save`
    和 `condition_load`：两者的 cache_dir 都写成绝对路径
    `<原片目录>/cache/h3_cond_cache`，保存和读取永远在同一个目录里。
    `condition_format` 里的 StringFormat 也一并改名，保证写入的文件名和
    读取的文件名一致。
    """
    runtime = (contract.get("runtime") or {})
    spec = (runtime.get("cache") or {})
    root = rel_root(project, clip_dir_name)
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

    cond = spec.get("condition_cache") or {}
    if not _condition_cache_ready():
        return applied

    cond_dir = str(cond.get("dir") or COND_DIR).strip("/") or COND_DIR
    cond_path = abs_output(rel_cache(project, clip_dir_name, cond_dir))
    try:
        os.makedirs(cond_path, exist_ok=True)
    except OSError as error:
        print("[H3俭朴2] 建条件缓存目录失败（%s）：%s" % (cond_path, error))

    # 新写法：condition_save / condition_load 各一份。老契约的扁平
    # condition_cache 当成保存落点继续兼容。
    targets = []
    for group in ("condition_save", "condition_load"):
        item = spec.get(group) or {}
        if isinstance(item, dict) and item.get("class"):
            targets.append(item)
    if cond.get("class") and not spec.get("condition_save"):
        targets.append(cond)
    for item in targets:
        key = str(item.get("key") or "cache_dir")
        for nid in _match_ids(item):
            prompt[nid].setdefault("inputs", {})[key] = cond_path
            applied.append("#%s.%s = %s" % (nid, key, cond_path))

    fmt = (runtime.get("condition_format") or {})
    fmt_key = str(fmt.get("key") or "")
    if fmt_key and fmt.get("class"):
        slots = []
        if fmt.get("title"):
            # 老写法：只有保存那个 StringFormat
            slots.append({"title": fmt.get("title"), "value": "condition_{a}"})
            if fmt.get("load_title"):
                slots.append({"title": fmt.get("load_title"),
                              "value": fmt.get("load_value") or "condition_{a}.pt"})
        else:
            for slot in ("save", "load"):
                part = fmt.get(slot) or {}
                if part.get("title") and part.get("value"):
                    slots.append(part)
        for part in slots:
            title = str(part.get("title") or "")
            value = str(part.get("value") or "")
            for nid in _match_ids({"class": fmt.get("class"), "title": title}):
                prompt[nid].setdefault("inputs", {})[fmt_key] = value
                applied.append("#%s.%s = %s" % (nid, fmt_key, value))
    return applied
