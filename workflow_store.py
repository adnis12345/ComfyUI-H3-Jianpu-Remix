# -*- coding: utf-8 -*-
"""工作流仓库：管「画布工作流 → API → 契约」这三件套。

导演台不解析画布、不翻译节点，只做三件事：

    1. 存一份画布工作流（用户从 ComfyUI 导出的 .json，原样保存）
    2. 存一份 API 工作流（由浏览器调 ComfyUI 自己的 graphToPrompt 生成后传上来）
    3. 拿**程序目录里的接口定义**校验它：输入 / 输出对不上就不许入库

接口定义（contracts/<用途>.json）用 **class + title** 寻址，不存节点 id：

    {"inputs":  [{"title": "输入-原视频",   "class": "VHS_LoadVideo",    "key": "video", "required": true}],
     "outputs": [{"title": "输出-深度视频", "class": "VHS_VideoCombine", "key": "filename_prefix"}]}

每个用途（深度视频 / 动作迁移）只有一份定义，跟「用户存了几个同名工作流」无关 ——
换个画布重新导入，只要标题对得上就还是同一套接口。定义是程序自带的东西，
所以只放程序目录，用户目录里不再产生任何契约文件。

这样你在画布上删了重建、复制粘贴、合并工作流，只要标题没改，绑定就不会断；
真断了的报错也会把候选列出来（而不是一句「缺少节点 #989」）。

目录约定：

    custom_nodes/ComfyUI-H3-Jianpu-Remix/workflows/*.json              内置默认（随插件升级更新）
    custom_nodes/ComfyUI-H3-Jianpu-Remix/contracts/*.json              接口定义（每栏一份，导入时卡口）
    user/h3jianpu2/ui/<分栏>/<名字>.json                           用户导入的画布，按栏放文件夹
    user/h3jianpu2/api/<分栏>/<名字>.json                          自动生成的 API，同样按栏放文件夹
    user/h3jianpu2/settings.json                                  每栏当前用哪套

分栏文件夹：深度视频 / 动作迁移-一采 / 动作迁移-二采。
栏位归属由「文件在哪个文件夹里」决定，不再按名字猜、不再在 settings 里记。

内置默认放程序目录（要跟着版本更新），用户数据放 user 目录（升级不会丢）。
"""

from __future__ import annotations

import importlib
import json
import os
import re
import sys
import time

import folder_paths
from aiohttp import web
from server import PromptServer

try:
    from . import jlog
except ImportError:
    import jlog

#: 仓库层版本，/h3jianpu2/contract 会带上
#: 1：class+title 寻址、导入即生成契约、唯一性校验
#: 2：两栏（转深度视频 / 动作迁移）各自记使用中；多输入工作流可入库但不接入
#: 3：契约改成「程序目录里每个用途一份接口定义」，导入时按它校验，不再往用户目录写契约
#: 5：ui/api 按栏分文件夹（深度视频 / 动作迁移-一采 / 动作迁移-二采），栏位=文件夹
#: 6：新增人物替换·一采/二采两栏（replace_first/replace_second），契约 kind=replace
WFS_VERSION = 6

#: 认作「保存视频」的节点类名后缀
SAVE_SUFFIX = ("VideoCombine", "SaveVideo")

#: 输入口可能叫的名字，按优先级
FILE_KEYS = ("video", "file", "video_path")


# ---------------------------------------------------------------- 目录


def package_root() -> str:
    return os.path.dirname(os.path.abspath(__file__))


def builtin_dir() -> str:
    """插件自带的默认工作流（只读，随升级更新）。"""
    return os.path.join(package_root(), "workflows")


def data_root() -> str:
    """用户数据。放 user 目录，覆盖安装 / 重装都不会丢。"""
    return os.path.join(folder_paths.get_user_directory(), "h3jianpu2")


def ui_dir() -> str:
    return os.path.join(data_root(), "ui")


def api_dir() -> str:
    return os.path.join(data_root(), "api")


def contract_dir() -> str:
    """老版本往这里写过「每个工作流一份契约」；现在只用来清理遗留文件。"""
    return os.path.join(data_root(), "contracts")


def contracts_dir() -> str:
    """程序目录里的接口定义：每个用途一份，只读，随插件升级更新。"""
    return os.path.join(package_root(), "contracts")


def settings_path() -> str:
    return os.path.join(data_root(), "settings.json")


def _ensure(path: str) -> str:
    os.makedirs(path, exist_ok=True)
    return path


# ---------------------------------------------------------------- 读写


def _read_json(path: str):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def _write_json(path: str, data) -> None:
    """先写临时文件再替换，写一半断电也不会留下半个 json。"""
    _ensure(os.path.dirname(path))
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp, path)


def safe_name(raw) -> str:
    """只留文件名本身，挡掉 ../ 和路径分隔符；顺手去掉 _api 后缀。"""
    name = os.path.basename(str(raw or "").strip().replace("\\", "/"))
    if name.lower().endswith(".json"):
        name = name[:-5]
    if name.lower().endswith("_api"):
        name = name[:-4]
    name = name.strip()
    if not name or name in (".", ".."):
        raise ValueError("工作流名字不能为空")
    return name


# ---------------------------------------------------------------- 设置


#: 基础栏：depth/mask 是辅助（转深度、遮罩视频）；
#: motion_first/motion_second = 动作迁移一采/二采；replace_first/replace_second = 人物替换一采/二采。
#: 每栏各记一个「使用中」，互不干扰；runner 按面板选的玩法跑对应栏「使用中」那套 API。
KINDS = ("depth", "mask", "motion_first", "motion_second",
         "replace_first", "replace_second")
KIND_LABELS = {"depth": "转深度视频", "mask": "遮罩视频",
               "motion_first": "动作迁移·一采", "motion_second": "动作迁移·二采",
               "replace_first": "人物替换·一采", "replace_second": "人物替换·二采"}

#: ui/api 仓库里每栏一个子文件夹，文件在哪个文件夹里就归哪栏
KIND_FOLDERS = {"depth": "深度视频", "mask": "遮罩视频",
                "motion_first": "动作迁移-一采", "motion_second": "动作迁移-二采",
                "replace_first": "人物替换-一采", "replace_second": "人物替换-二采"}


def _kind_guess(name: str) -> str:
    """磁盘上还没这文件（内置默认、没导入过）时按名字猜。

    顺序要紧：先认玩法（人物替换），再认一采/二采，最后才是深度/遮罩，
    否则「人物替换-二采」会被当成动作迁移二采。
    """
    name = str(name or "")
    if "人物替换" in name or "replace" in name.lower():
        return "replace_second" if ("二采" in name or "second" in name.lower()) else "replace_first"
    if "深度" in name:
        return "depth"
    if "遮罩" in name:
        return "mask"
    if "二采" in name:
        return "motion_second"
    return "motion_first"


def load_settings() -> dict:
    try:
        data = _read_json(settings_path())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_settings(data: dict) -> None:
    _write_json(settings_path(), data)


# Tela 可选模式（设置页按这个列表出「使用」按钮；以后加模式在这里加一项，
# 并在 tela_runner.TELA_PRESETS 里补对应固定参数串）
TELA_MODES = ("tela-pika-放大",)


def get_engine() -> dict:
    """运行引擎，目前只对动作迁移生效；人物替换恒为 comfyui。"""
    raw = load_settings().get("engine")
    if isinstance(raw, dict):
        motion = raw.get("motion") or "comfyui"
        tela_mode = raw.get("tela_mode") or TELA_MODES[0]
    else:
        motion = raw or "comfyui"
        tela_mode = TELA_MODES[0]
    return {"motion": motion if motion in ("comfyui", "tela") else "comfyui",
            "tela_mode": tela_mode}


def set_engine(motion: str, tela_mode: str | None = None) -> dict:
    motion = str(motion or "").strip().lower()
    if motion not in ("comfyui", "tela"):
        raise ValueError("引擎只能是 comfyui 或 tela")
    data = load_settings()
    engine = {"motion": motion, "tela_mode": get_engine()["tela_mode"]}
    if tela_mode is not None:
        tela_mode = str(tela_mode).strip()
        if tela_mode not in TELA_MODES:
            raise ValueError("未知的 Tela 模式：%s" % tela_mode)
        engine["tela_mode"] = tela_mode
    data["engine"] = engine
    save_settings(data)
    return get_engine()


# Tela 模型与 LoRA 配置：设置页「Tela 模式」里可编辑并保存，按字段名拼进 tela 命令。
TELA_MODEL_KEYS = ("checkpoint", "text_encoder", "video_vae", "video_vae_decode",
                   "audio_vae", "upscaler")
TELA_LORA_MODES = ("fold", "branch", "ref")
# --preview 内置关键词；也可以填 .safetensors 的 VAE 模型路径（裸写 vae 容易搜不到）
TELA_PREVIEW_MODES = ("on", "off", "auto", "linear")
TELA_CONFIG_DEFAULT = {
    "models": {
        "checkpoint": "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
        "text_encoder": "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
        "video_vae": "minimax_h3_video_vae_fp16.safetensors",
        "video_vae_decode": "minimax_h3_video_vae_fp16.safetensors",
        "audio_vae": "minimax_h3_audio_vae_fp32.safetensors",
        "upscaler": "relayvsr_x2_lightx2v_int8_convrot.safetensors",
    },
    "loras": [
        {"file": "pika_h3_flex_ref2va_v1_bf16.safetensors", "weight": 1.0, "mode": "fold"},
        {"file": "inbt-anime-cel-style-h3_h3-v1.safetensors", "weight": 0.6, "mode": "branch"},
        {"file": "h3_character_swap_v1.5.safetensors", "weight": 1.0, "mode": "branch"},
    ],
    "seed": 8888,
    "vram_budget": "6gb",
    "preview": "on",
}


def default_tela_config() -> dict:
    """默认配置的深拷贝（接口透出 / 恢复默认用）。"""
    cfg = TELA_CONFIG_DEFAULT
    return {"models": dict(cfg["models"]),
            "loras": [dict(x) for x in cfg["loras"]],
            "seed": cfg["seed"],
            "vram_budget": cfg["vram_budget"],
            "preview": cfg["preview"]}


def get_tela_config() -> dict:
    """读 Tela 模型 / LoRA / 种子 / 显存预算；没保存过就用默认配置。"""
    cfg = TELA_CONFIG_DEFAULT
    raw = load_settings().get("tela_config")
    if not isinstance(raw, dict):
        return default_tela_config()
    models = raw.get("models") if isinstance(raw.get("models"), dict) else {}
    loras = raw.get("loras") if isinstance(raw.get("loras"), list) else cfg["loras"]
    preview = str(raw.get("preview", cfg["preview"]) or cfg["preview"]).strip()
    if preview.lower() == "vae":  # 旧版裸写 vae 已不支持，退回默认 on
        preview = cfg["preview"]
    return {
        "models": {key: str(models.get(key, cfg["models"][key]) or "") for key in TELA_MODEL_KEYS},
        "loras": [{"file": str(item.get("file") or ""),
                   "weight": item.get("weight", 1.0),
                   "mode": str(item.get("mode") or "branch")}
                  for item in loras if isinstance(item, dict)],
        "seed": raw.get("seed", cfg["seed"]),
        "vram_budget": str(raw.get("vram_budget", cfg["vram_budget"]) or cfg["vram_budget"]),
        "preview": preview,
    }


def set_tela_config(payload: dict) -> dict:
    """校验并保存 Tela 模型 / LoRA / 种子 / 显存预算配置。"""
    if not isinstance(payload, dict):
        raise ValueError("配置格式不对")
    raw_models = payload.get("models")
    if not isinstance(raw_models, dict):
        raise ValueError("模型配置格式不对")
    models = {key: str(raw_models.get(key, "") or "").strip() for key in TELA_MODEL_KEYS}
    raw_loras = payload.get("loras")
    if not isinstance(raw_loras, list):
        raise ValueError("LoRA 配置格式不对")
    loras = []
    for item in raw_loras:
        if not isinstance(item, dict):
            raise ValueError("LoRA 配置格式不对")
        name = str(item.get("file") or "").strip()
        if not name:
            raise ValueError("LoRA 文件名不能为空")
        try:
            weight = float(item.get("weight", 1.0))
        except (TypeError, ValueError):
            raise ValueError("LoRA 权重不是数字：%s" % item.get("weight"))
        if not 0.0 <= weight <= 2.0:
            raise ValueError("LoRA 权重要在 0~2 之间：%s" % weight)
        mode = str(item.get("mode") or "").strip()
        if mode not in TELA_LORA_MODES:
            raise ValueError("未知 LoRA 模式：%s" % mode)
        loras.append({"file": name, "weight": weight, "mode": mode})
    raw_seed = payload.get("seed")
    try:
        seed = int(str(raw_seed).strip())
    except (TypeError, ValueError):
        raise ValueError("种子必须是整数：%s" % raw_seed)
    if not (seed == -1 or 0 <= seed <= 2147483647):
        raise ValueError("种子只能是 -1（随机）或 0~2147483647：%s" % seed)
    vram_budget = str(payload.get("vram_budget") or "").strip().lower()
    if not re.match(r"^(auto|\d+(mb|gb))$", vram_budget):
        raise ValueError("显存预算只能填 auto、6gb、12gb、8192mb 这种格式：%s" % vram_budget)
    preview = str(payload.get("preview") or "on").strip()
    if preview.lower() in TELA_PREVIEW_MODES:
        preview = preview.lower()
    elif not preview.lower().endswith(".safetensors"):
        raise ValueError("预览只能是 %s，或选一个 .safetensors 的 VAE 模型路径：%s"
                         % (" / ".join(TELA_PREVIEW_MODES), preview))
    data = load_settings()
    data["tela_config"] = {"models": models, "loras": loras,
                          "seed": seed, "vram_budget": vram_budget,
                          "preview": preview}
    save_settings(data)
    return get_tela_config()


def active_map() -> dict:
    """每个用途当前用哪套。

    老版本 settings 里 active 是个字符串（那时只有深度一套），这里当成 depth，
    读的时候自动兼容，写的时候升级成 {depth, motion}。
    """
    raw = load_settings().get("active")
    if isinstance(raw, dict):
        return {kind: str(raw.get(kind) or "") for kind in KINDS}
    # 老格式只有一个字符串：按名字归到它该去的那一栏，别硬塞给深度
    name = str(raw or "")
    if not name:
        return {kind: "" for kind in KINDS}
    guess = _kind_guess(name)
    return {kind: (name if kind == guess else "") for kind in KINDS}


def active_name(kind: str = "depth") -> str:
    return active_map().get(kind if kind in KINDS else "depth", "")


def set_active(name: str, kind: str = "depth") -> None:
    kind = kind if kind in KINDS else "depth"
    data = load_settings()
    actives = active_map()
    actives[kind] = safe_name(name)
    data["active"] = actives
    save_settings(data)


def kind_of(name: str) -> str:
    """这套工作流归哪栏：ui/api 文件在哪个分栏文件夹里就归哪栏；
    磁盘上还没有（内置默认、没导入过）才按名字猜。"""
    try:
        key = safe_name(name) + ".json"
    except ValueError:
        return _kind_guess(name)
    for kind, folder in KIND_FOLDERS.items():
        if os.path.isfile(os.path.join(ui_dir(), folder, key)) \
                or os.path.isfile(os.path.join(api_dir(), folder, key)):
            return kind
    return _kind_guess(name)


def set_kind(name: str, kind: str | None = None) -> str:
    """栏位=文件夹：把这套工作流的 ui/api 挪到目标栏的文件夹里（已在就不动）。"""
    target = kind if kind in KINDS else kind_of(name)
    key = safe_name(name) + ".json"
    for root in (ui_dir(), api_dir()):
        src = _find_in(root, name)
        if src:
            dst = os.path.join(root, KIND_FOLDERS.get(target, KIND_FOLDERS["depth"]), key)
            if os.path.abspath(src) != os.path.abspath(dst):
                _ensure(os.path.dirname(dst))
                os.replace(src, dst)
    return target


# ---------------------------------------------------------------- 接口定义


def _definition_kind(name: str, data: dict) -> str:
    kind = str(data.get("kind") or "").strip().lower()
    # 两套玩法都拆成一采/二采两份契约，契约里写 stage（first/second）
    if kind in ("motion", "replace"):
        stage = str(data.get("stage") or "").strip().lower()
        if stage == "first":
            return kind + "_first"
        if stage == "second":
            return kind + "_second"
    if kind in KINDS:
        return kind
    return _kind_guess(data.get("name") or name)


def definitions() -> dict:
    """{kind: (路径, 定义)}。

    只扫程序目录 contracts/，一个用途取第一份（文件名排序）。
    一采 / 二采各自一份契约（契约里的 kind=motion + stage 区分），互不混用。
    用户目录里那份历史遗留的按名字生成的契约不再参与，也不再生成。
    """
    out: dict = {}
    folder = contracts_dir()
    try:
        names = sorted(os.listdir(folder))
    except OSError:
        names = []
    for item in names:
        if not item.lower().endswith(".json") or item.startswith((".", "_")):
            continue
        path = os.path.join(folder, item)
        try:
            data = _read_json(path)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        kind = _definition_kind(os.path.splitext(item)[0], data)
        if kind in KINDS:
            out.setdefault(kind, (path, data))
    return out


def definition_for(kind: str) -> tuple:
    """这个用途的接口定义：(路径, 定义)。没定义就是 (None, None)。"""
    return definitions().get(kind if kind in KINDS else "", (None, None))


def definition_specs(definition: dict) -> list:
    """摊平成 [(方向, spec, 必填)]。新写法 inputs/outputs 是列表，老写法是 bindings。"""
    specs: list = []
    inputs = definition.get("inputs")
    if isinstance(inputs, list):
        for spec in inputs:
            if isinstance(spec, dict) and spec.get("title"):
                specs.append(("输入", spec, bool(spec.get("required", True))))
    outputs = definition.get("outputs")
    if isinstance(outputs, list):
        for spec in outputs:
            if isinstance(spec, dict) and spec.get("title"):
                specs.append(("输出", spec, True))
    if not specs:
        bindings = definition.get("bindings") or {}
        for role, label in (("source_video", "输入"), ("save_video", "输出")):
            spec = bindings.get(role) or {}
            if isinstance(spec, dict) and spec.get("title"):
                specs.append((label, spec, True))
    return specs


def definition_bindings(definition: dict) -> dict:
    """老形状的 source_video / save_video，给依赖自检用。"""
    out: dict = {}
    for label, spec, _required in definition_specs(definition):
        if label == "输入" and "source_video" not in out:
            out["source_video"] = spec
        elif label == "输出" and "save_video" not in out:
            out["save_video"] = spec
    return out


def definition_io(definition: dict) -> dict:
    """拆成 {inputs: [...], outputs: [...]}，给前端显示。"""
    io = {"inputs": [], "outputs": []}
    for label, spec, required in definition_specs(definition):
        io["inputs" if label == "输入" else "outputs"].append({
            "title": str(spec.get("title") or ""),
            "class": str(spec.get("class") or ""),
            "key": str(spec.get("key") or ""),
            "required": required,
        })
    return io


def io_text(definition: dict) -> str:
    """一行话描述这套接口，设置页那行字用它。"""
    io = definition_io(definition)
    if not io["inputs"] and not io["outputs"]:
        return ""
    ins = " / ".join("%s%s" % (item["title"], "" if item["required"] else "(可选)")
                     for item in io["inputs"])
    outs = " / ".join(item["title"] for item in io["outputs"])
    return "接口：%s → %s" % (ins or "—", outs or "—")


def _spec_hits(api: dict, spec: dict) -> list:
    """class + 标题精确命中（标题空 = 只按 class，不看标题）。"""
    title = str(spec.get("title") or "")
    cls = str(spec.get("class") or "")
    hits = []
    for nid, node in api.items():
        if not isinstance(node, dict):
            continue
        if cls and str(node.get("class_type")) != cls:
            continue
        if title:
            actual = str(((node.get("_meta") or {}).get("title")) or "")
            if actual != title:
                continue
        hits.append((nid, node))
    return hits


def _spec_keys_problems(hits: list, spec: dict, what: str) -> list:
    """命中节点的 inputs 里必须真有契约列出的那些键。"""
    problems: list = []
    keys = [str(spec.get("key") or "")]
    raw = spec.get("keys")
    if isinstance(raw, dict):
        keys.extend(str(k) for k in raw.values())
    elif isinstance(raw, list):
        keys.extend(str(k) for k in raw)
    for key in keys:
        if not key:
            continue
        if key not in (hits[0][1].get("inputs") or {}):
            problems.append("#%s 缺少输入 %s（%s）" % (hits[0][0], key, what))
    return problems


def _sibling(name: str):
    """取同目录已加载的模块。ComfyUI 按包加载时模块名带前缀，不能直接 import 名字。"""
    root = os.path.abspath(package_root())
    for mod in list(sys.modules.values()):
        path = getattr(mod, "__file__", "") or ""
        try:
            if os.path.basename(path) == name + ".py" \
                    and os.path.dirname(os.path.abspath(path)) == root:
                return mod
        except (OSError, ValueError):
            continue
    try:
        if root not in sys.path:
            sys.path.insert(0, root)
        return importlib.import_module(name)
    except Exception:
        return None


def _node_options(cls: str, key: str) -> list | None:
    """节点某一个下拉输入的真实选项列表（class+key）。认不出返回 None。"""
    comfy = sys.modules.get("nodes")
    if comfy is None:
        try:
            import nodes as comfy
        except Exception:
            return None
    node_cls = (getattr(comfy, "NODE_CLASS_MAPPINGS", None) or {}).get(cls)
    if node_cls is None:
        return None
    # ComfyUI V3 节点：define_schema / GET_SCHEMA，输入对象带 options
    getter = getattr(node_cls, "GET_SCHEMA", None) or getattr(node_cls, "define_schema", None)
    if callable(getter):
        try:
            schema = getter()
            for item in getattr(schema, "inputs", None) or []:
                if str(getattr(item, "name", None) or getattr(item, "id", None)) != key:
                    continue
                opts = getattr(item, "options", None)
                if opts:
                    return [str(getattr(o, "value", o)) for o in opts]
                return None
        except Exception:
            pass
    # 老式节点：INPUT_TYPES()["required"|"optional"][key][0]
    try:
        spec = node_cls.INPUT_TYPES()
    except Exception:
        return None
    for group in ("required", "optional"):
        entry = (spec.get(group) or {}).get(key)
        if isinstance(entry, (list, tuple)) and entry \
                and isinstance(entry[0], (list, tuple)):
            return [str(v) for v in entry[0]]
    return None


def _extra_hard_problems(api: dict, definition: dict) -> list:
    """运行时必炸、但 validate 没覆盖到的硬约束。

    - 参考图落点节点（class+标题）找不到/不唯一：_bind_ref_images 会 raise；
    - ResolutionSelector 的现值/契约画幅表不在节点真实选项里：执行器报 Value not in list；
    - ref_video_N / ref_image_N 超出槽位上限：H3 只认声明的路数；
    - 悬空连线。
    """
    problems: list = []
    ref = definition.get("ref_images") or {}
    if ref and ref.get("class") and ref.get("title"):
        hits = _spec_hits(api, ref)
        if not hits:
            problems.append("参考图落点节点（%s「%s」）没找到 —— 标题要一字不差"
                            % (ref.get("class"), ref.get("title")))
        elif len(hits) > 1:
            problems.append("参考图落点节点（%s「%s」）命中 %d 个（#%s），标题必须唯一"
                            % (ref.get("class"), ref.get("title"), len(hits),
                               "、#".join(str(i) for i, _ in hits)))

    # 画幅：ResolutionSelector 的选项就是唯一真相（8 档一字不差）
    families = list(definition.get("inputs") or []) + list(definition.get("outputs") or []) \
        + list(definition.get("params") or [])
    for spec in families:
        if not isinstance(spec, dict) or str(spec.get("class") or "") != "ResolutionSelector":
            continue
        options = _node_options("ResolutionSelector", "aspect_ratio")
        if not options:
            continue
        hits = _spec_hits(api, spec)
        if len(hits) != 1:
            continue
        value = str((hits[0][1].get("inputs") or {}).get("aspect_ratio") or "")
        if value and value not in options:
            problems.append("「%s」#%s 的画幅「%s」不在 ResolutionSelector 的选项里"
                            "（真实 8 档：%s）"
                            % (spec.get("title"), hits[0][0], value, " / ".join(options)))
    table = definition.get("aspect_options") or {}
    if table:
        options = _node_options("ResolutionSelector", "aspect_ratio")
        if options:
            bad = [str(v) for k, v in table.items()
                   if not str(k).startswith("note") and str(v) not in options]
            for value in bad:
                problems.append("契约画幅表里的「%s」不是 ResolutionSelector 的选项"
                                "（真实 8 档：%s）" % (value, " / ".join(options)))

    # 槽位上限：ref_video_N / ref_image_N
    for field, default_max in (("ref_videos", 3), ("ref_images", 9)):
        spec = definition.get(field) or {}
        pattern = str(spec.get("input_pattern") or "")
        if not pattern or "%d" not in pattern:
            continue
        limit = int(spec.get("max") or default_max)
        rx = re.compile(re.escape(pattern.split("%d")[0]) + r"(\d+)$")
        for nid, node in api.items():
            for key in (node.get("inputs") or {}):
                m = rx.match(str(key))
                if m and int(m.group(1)) >= limit:
                    problems.append("#%s 的 %s 超出上限：%s 最多 %d 路（0~%d）"
                                    % (nid, key, field, limit, limit - 1))

    for item in _dangling_refs(api):
        problems.append("悬空连线 %s" % item)
    return problems


def check_definition(api: dict, definition: dict) -> list:
    """按契约核对这份 API：直接复用运行时那套（runner.validate）。

    prepare_submission 提交前跑的就是它 —— 体检报 error 的，运行同样会拒跑，
    不另写一份校验免得两边口径漂移。再补上 validate 没覆盖、但运行时必炸的硬约束
    （参考图落点、画幅选项、槽位上限、悬空连线）。
    runner 取不到（离线单测）才退回本地这份等价实现。
    """
    if not isinstance(definition, dict) or not definition:
        return ["没有可用的接口定义"]
    runner = _sibling("runner")
    validate = getattr(runner, "validate", None)
    if validate is None:
        return _check_definition_local(api, definition)
    problems = list(validate(definition, api))
    for item in _extra_hard_problems(api, definition):
        if item not in problems:
            problems.append(item)
    return problems


def _check_definition_local(api: dict, definition: dict) -> list:
    """runner 不在时的等价实现（离线单测用）。"""
    if not isinstance(definition, dict) or not definition:
        return ["没有可用的接口定义"]
    problems: list = []

    for label, spec, required in definition_specs(definition):
        title = str(spec.get("title") or "")
        cls = str(spec.get("class") or "")
        hits = _spec_hits(api, spec)
        if not hits:
            if required:
                problems.append("找不到%s「%s」%s —— 标题要一字不差"
                                % (label, title, "（%s）" % cls if cls else ""))
            continue
        if len(hits) > 1:
            problems.append("%s「%s」有 %d 个（#%s），class+标题认不唯一，"
                            "请把多余的删掉或改成不同标题"
                            % (label, title, len(hits), "、#".join(str(i) for i, _ in hits)))
            continue
        problems.extend(_spec_keys_problems(hits, spec, spec.get("role") or label))

    # params：面板要写值的节点，全部必须在且唯一；标了 optional 的例外
    #（接续帧数 / 参考视频分辨率这类新参数，老工作流没有就跳过、照常导入）
    for spec in definition.get("params") or []:
        if not isinstance(spec, dict) or not spec.get("title"):
            continue
        if spec.get("optional"):
            continue
        hits = _spec_hits(api, spec)
        what = "参数「%s」%s" % (spec.get("title"), "（%s）" % spec.get("class") if spec.get("class") else "")
        if not hits:
            problems.append("找不到%s —— 标题要一字不差" % what)
        elif len(hits) > 1:
            problems.append("%s 命中 %d 个（#%s），class+标题认不唯一"
                            % (what, len(hits), "、#".join(str(i) for i, _ in hits)))
        else:
            problems.extend(_spec_keys_problems(hits, spec, spec.get("role") or "参数"))

    # runtime：循环骨架 / 缓存落点 / 条件格式。缺了运行时照样会炸，保存时就拦下
    runtime = definition.get("runtime") or {}
    loop = runtime.get("loop") or {}
    for side in ("start", "end"):
        spec = loop.get(side)
        if isinstance(spec, dict) and spec.get("class"):
            hits = _spec_hits(api, spec)
            if len(hits) != 1:
                problems.append("循环%s（%s）应命中 1 个节点，实际 %d 个"
                                % (side, spec.get("class"), len(hits)))

    fmt = runtime.get("condition_format") or {}
    if isinstance(fmt, dict) and fmt.get("class"):
        # 保存 / 读取各一个 StringFormat；工作流里没有某一项不算错（一采可以
        # 没读取、二采可以没保存），但同名节点必须唯一。
        for slot in ("save", "load"):
            part = fmt.get(slot) or {}
            title = str(part.get("title") or "")
            if not title:
                continue
            hits = _spec_hits(api, {"class": fmt.get("class"), "title": title})
            if len(hits) > 1:
                problems.append("条件格式节点（%s「%s」）命中 %d 个，标题必须唯一"
                                % (fmt.get("class"), title, len(hits)))

    cache = (runtime.get("cache") or {})
    for group in ("save", "load"):
        for spec in cache.get(group) or []:
            if not isinstance(spec, dict) or not spec.get("class"):
                continue
            hits = _spec_hits(api, spec)
            if not hits:
                problems.append("缓存%s节点（%s「%s」）没找到 —— 标题要一字不差"
                                % (group, spec.get("class"), spec.get("title")))
            elif len(hits) > 1:
                problems.append("缓存%s节点（%s「%s」）命中 %d 个，标题必须唯一"
                                % (group, spec.get("class"), spec.get("title"), len(hits)))
    for group in ("condition_save", "condition_load"):
        cond = cache.get(group) or {}
        if not isinstance(cond, dict) or not cond.get("class"):
            continue
        hits = _spec_hits(api, cond)
        if len(hits) > 1:
            problems.append("条件缓存%s节点（%s「%s」）命中 %d 个，标题必须唯一"
                            % (group, cond.get("class"), cond.get("title"), len(hits)))
    cond = cache.get("condition_cache") or {}
    if isinstance(cond, dict) and cond.get("class"):
        if not _spec_hits(api, cond):
            problems.append("条件缓存节点（%s「%s」）没找到"
                            % (cond.get("class"), cond.get("title")))

    ref = definition.get("ref_images") or {}
    if ref:
        if ref.get("class") and not _spec_hits(api, ref):
            problems.append("参考图落点节点（%s「%s」）没找到 —— 标题要一字不差"
                            % (ref.get("class"), ref.get("title")))
        prefix = str(ref.get("input_pattern") or "ref_images.ref_image_%d").split("%")[0]
        if not any(str(key).startswith(prefix)
                   for node in api.values()
                   for key in (node.get("inputs") or {})):
            problems.append("没有任何节点带 %s* 输入 —— 参考图挂不上去" % prefix)

    return problems


# ---------------------------------------------------------------- 内置


def builtin_workflows() -> list:
    """插件自带的默认工作流。

    只扫 workflows/ 下的「正经」文件：`_` / `.` 开头的目录和文件一律跳过。
    这条不是洁癖 —— `workflows/_backup/` 里放的是改名前的老文件，
    以前递归扫进来会当成一个独立的内置工作流列在设置页里，
    还能被导入成 API 顶掉真正的默认项。
    """
    out = []
    root = builtin_dir()
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(("_", "."))]
        for item in files:
            if item.startswith(("_", ".")):
                continue
            if not item.lower().endswith(".json"):
                continue
            if item.lower().endswith("_api.json"):
                continue
            out.append({"name": os.path.splitext(item)[0], "path": os.path.join(dirpath, item)})
    return sorted(out, key=lambda item: item["name"])


def builtin_ui(name: str) -> dict | None:
    for item in builtin_workflows():
        if item["name"] == name:
            return _read_json(item["path"])
    return None


def default_workflows() -> list:
    """首次安装时要自动导入的默认工作流：workflows/default/ 下的随货套件。

    返回 [{name, kind}]，kind 按文件名认（深度→深度，二采→二采，其余一采）；
    动作迁移两套导入时后端还会按输出节点复核归属，认错也会被纠正。
    同栏有多套（普通版 / -PIKA 版）时 PIKA 排前 —— seed_defaults() 先补谁就把
    该栏的「使用中」设成谁，所以首次补齐默认用的是 PIKA 版。
    """
    root = os.path.join(builtin_dir(), "default")
    out = []
    for item in builtin_workflows():
        if os.path.dirname(os.path.abspath(item["path"])) == os.path.abspath(root):
            out.append({"name": item["name"], "kind": _kind_guess(item["name"])})
    out.sort(key=lambda item: (0 if item["name"].upper().endswith("-PIKA") else 1,
                               item["name"]))
    return out


def seeded_api_dir() -> str:
    """插件自带的默认 API：跟画布一起随插件发货。

    目录名带下划线是有意的 —— builtin_workflows() 跳过 `_` 开头的目录，
    这份成品不会被误当成第四套「内置工作流」。
    """
    return os.path.join(builtin_dir(), "default", "_api")


def seed_defaults() -> list:
    """把随插件的默认工作流补齐到用户仓库：缺哪套补哪套，已有的不碰。

    只做文件拷贝 —— 转好的 API 已经在 _api/ 里固化，不用再借浏览器画布
    转一遍（那条路碰子图就得整体替换用户的画布，会闪）。所以这一步在任何
    机器上都是毫秒级，可以放心放在插件加载时跑。

    返回补齐的名字。没有随货 API 的那套直接跳过，留给前端那条兜底老路。
    """
    done = []
    for item in default_workflows():
        name, kind = item["name"], item["kind"]
        if find_api(name):
            continue
        seeded = os.path.join(seeded_api_dir(), safe_name(name) + ".json")
        if not os.path.isfile(seeded):
            continue
        try:
            api = _read_json(seeded)
            workflow = builtin_ui(name)
        except (OSError, ValueError) as error:
            print("[H3俭朴2] 默认工作流「%s」的随货文件读不出来：%s" % (name, error))
            continue
        _write_json(api_path(name, kind), api)
        if isinstance(workflow, dict) and workflow:
            _write_json(ui_path(name, kind), workflow)
        set_kind(name, kind)
        # 这一栏还没有「使用中」就顶上，补完立刻能跑（跟手动导入同一个口径）
        if not active_name(kind):
            set_active(name, kind)
        done.append(name)
    return done


def ui_path(name: str, kind: str = "") -> str:
    """已知栏位的画布落点（写入用）；kind 空则按文件现处文件夹认。"""
    return os.path.join(ui_dir(), _kind_folder(name, kind), safe_name(name) + ".json")


def api_path(name: str, kind: str = "") -> str:
    return os.path.join(api_dir(), _kind_folder(name, kind), safe_name(name) + ".json")


def find_ui(name: str) -> str:
    """不知道栏位时找画布：三个分栏文件夹挨个看，找不到返回空串。"""
    return _find_in(ui_dir(), name)


def find_api(name: str) -> str:
    return _find_in(api_dir(), name)


def _kind_folder(name: str, kind: str) -> str:
    if kind in KIND_FOLDERS:
        return KIND_FOLDERS[kind]
    return KIND_FOLDERS.get(kind_of(name), KIND_FOLDERS["depth"])


def _find_in(root: str, name: str) -> str:
    key = safe_name(name) + ".json"
    for folder in KIND_FOLDERS.values():
        path = os.path.join(root, folder, key)
        if os.path.isfile(path):
            return path
    return ""


def contract_path(name: str) -> str:
    return os.path.join(contract_dir(), safe_name(name) + ".json")


# ---------------------------------------------------------------- 校验


def node_title(node: dict) -> str:
    """API 里的显示名。未命名节点导出后一般就是类名本身。"""
    meta = node.get("_meta") or {}
    return str(meta.get("title") or node.get("class_type") or "")


def executable_api(data) -> dict:
    """只留执行器认的条目：class_type 必须是非空字符串。

    ComfyUI 1.53 的 graphToPrompt 会把「子图实例」本身也写进 API，而子图实例的
    comfyClass 是 undefined —— 过一遍 JSON 之后 class_type 整个键都没了，条目里
    只剩 inputs / _meta。子图内的真节点已经按「<子图id>:<节点id>」展开并各自成条，
    这种壳子送进执行器只会报「缺 class_type」，所以原样丢掉。
    """
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, value in data.items():
        if not isinstance(value, dict):
            continue
        cls = value.get("class_type")
        if isinstance(cls, str) and cls.strip():
            out[key] = value
    return out


def looks_like_api(data) -> bool:
    """是不是 API：{节点id: {class_type, inputs}}。允许夹带子图壳子（没有 class_type）。"""
    if not isinstance(data, dict) or not data:
        return False
    for value in data.values():
        if not isinstance(value, dict):
            return False
    return bool(executable_api(data))


def shape_of(data) -> str:
    """给报错用的一句话形状描述，别再让用户对着「不是 API 格式」猜。"""
    if data is None:
        return "null"
    if isinstance(data, str):
        return "字符串（%d 字）" % len(data)
    if isinstance(data, list):
        return "数组（%d 项）" % len(data)
    if not isinstance(data, dict):
        return type(data).__name__
    if not data:
        return "空对象"
    head = []
    for key in list(data)[:3]:
        value = data[key]
        if isinstance(value, dict):
            head.append("%s: {%s}" % (key, "/".join(list(value)[:3])))
        elif isinstance(value, list):
            head.append("%s: 数组" % key)
        else:
            head.append("%s: %s" % (key, type(value).__name__))
    return "%d 个键 —— %s" % (len(data), "，".join(head))


def unwrap_api(data):
    """前端不同版本的 graphToPrompt 外壳不一样，{output}/{prompt} 包一层都拆掉。"""
    for key in ("output", "prompt"):
        inner = (data or {}).get(key) if isinstance(data, dict) else None
        if looks_like_api(inner):
            return inner
    return data


def _inputs(node: dict) -> dict:
    value = node.get("inputs")
    return value if isinstance(value, dict) else {}


def _is_loader(node: dict) -> bool:
    """有 video/file 键的载入类。光看类名不够，有些加载节点叫 Import Video。"""
    inputs = _inputs(node)
    if not any(key in inputs for key in FILE_KEYS):
        return False
    low = str(node.get("class_type") or "").lower()
    return "load" in low or "import" in low or "read" in low


def _is_saver(node: dict) -> bool:
    return str(node.get("class_type") or "").endswith(SAVE_SUFFIX)


def _describe(node_id: str, node: dict) -> str:
    return "#%s %s「%s」" % (node_id, node.get("class_type"), node_title(node))


def _one_of(api: dict, pred, role: str, problems: list) -> tuple | None:
    """挑出唯一的那个节点；0 个或多个都把候选写进 problems。"""
    hits = [(nid, node) for nid, node in api.items()
            if isinstance(node, dict) and pred(node)]
    if len(hits) == 1:
        return hits[0]
    if not hits:
        problems.append("找不到%s" % role)
        return None
    problems.append("%s有 %d 个，必须唯一：%s。请在工作流里把多余的那几个删掉或旁路掉"
                    % (role, len(hits), "、".join(_describe(nid, node) for nid, node in hits)))
    return None


def detect_bindings(api: dict) -> tuple[dict, list]:
    """从 API 里认出输入口 / 输出口，返回 (bindings, problems)。

    只用 class + title 寻址；同一个 class 同 title 出现两次也算不唯一
    （那样就没法定位到底是哪个）。
    """
    problems: list = []
    bindings: dict = {}

    load = _one_of(api, _is_loader, "输入节点（带 video 输入的载入类）", problems)
    if load:
        nid, node = load
        inputs = _inputs(node)
        key = next((name for name in FILE_KEYS if name in inputs), "")
        if not key:
            problems.append("%s 里没有 %s 之一" % (_describe(nid, node), "/".join(FILE_KEYS)))
        else:
            bindings["source_video"] = {
                "class": str(node.get("class_type")), "title": node_title(node), "key": key,
            }

    save = _one_of(api, _is_saver, "输出节点（Video Combine / Save Video）", problems)
    if save:
        nid, node = save
        inputs = _inputs(node)
        if "filename_prefix" not in inputs:
            problems.append("%s 没有 filename_prefix，跑完不知道该去哪找文件" % _describe(nid, node))
        else:
            bindings["save_video"] = {
                "class": str(node.get("class_type")), "title": node_title(node),
                "key": "filename_prefix",
            }

    # 同一 class + 同 title 出现两次：class+title 寻址就会撞车，提前拦下来
    seen: dict = {}
    for nid, node in api.items():
        if not isinstance(node, dict):
            continue
        mark = (str(node.get("class_type")), node_title(node))
        seen.setdefault(mark, []).append(str(nid))
    for (cls, title), ids in seen.items():
        if len(ids) > 1 and (cls.endswith(SAVE_SUFFIX) or any(
                key in _inputs(api[ids[0]]) for key in FILE_KEYS)):
            problems.append("%s「%s」出现了 %d 次（#%s），class+title 认不唯一，"
                            "请把其中几个的标题改成不同名字"
                            % (cls, title, len(ids), "、#".join(ids)))

    return bindings, problems


def find_node(api: dict, spec: dict) -> tuple | None:
    """按 class + title 定位；必须唯一命中。"""
    cls = str(spec.get("class") or "")
    title = str(spec.get("title") or "")
    hits = [(nid, node) for nid, node in api.items()
            if isinstance(node, dict) and str(node.get("class_type")) == cls and node_title(node) == title]
    return hits[0] if len(hits) == 1 else None


def candidates(api: dict, kind: str) -> list:
    """给「重新绑定」用：列出所有候选（id / class / title）。"""
    pred = _is_loader if kind == "input" else _is_saver
    return [{"id": str(nid), "class": node.get("class_type"), "title": node_title(node)}
            for nid, node in api.items() if isinstance(node, dict) and pred(node)]


def make_contract(name: str, bindings: dict) -> dict:
    return {
        "name": name,
        "version": WFS_VERSION,
        "bindings": bindings,
        "outputs": {"extensions": [".mp4", ".webm", ".mov", ".mkv"]},
        "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ---------------------------------------------------------------- 依赖自检


def _extra_chain_problem(api: dict, definition: dict) -> str:
    """按 runner._bind_extra_ref_video 的克隆前提核对；没问题返回空串。"""
    src_spec = next((s for s in (definition.get("inputs") or [])
                     if isinstance(s, dict) and s.get("role") == "source"), None)
    hits = _spec_hits(api, src_spec) if src_spec else []
    if len(hits) != 1:
        return "原片输入没找到或不唯一"
    src_id, src = str(hits[0][0]), hits[0][1] or {}
    if src.get("class_type") != "VHS_LoadVideo":
        return "原片输入不是 VHS_LoadVideo"
    batch_id = next(
        (nid for nid, node in api.items()
         if isinstance(node, dict) and node.get("class_type") == "Image Batch"
         and isinstance((node.get("inputs") or {}).get("images_a"), list)
         and (node["inputs"]["images_a"] or [None])[0] is not None
         and str(node["inputs"]["images_a"][0]) == src_id), None)
    batch = api.get(batch_id) if batch_id else None
    if not batch:
        return "原片上游没有 Image Batch 补帧链"
    b_in = batch.get("inputs") or {}
    repeat = api.get(str((b_in.get("images_b") or [""])[0])) or {}
    r_in = repeat.get("inputs") or {}
    from_batch = api.get(str((r_in.get("image") or [""])[0])) or {}
    amount = api.get(str((r_in.get("amount") or [""])[0])) or {}
    if (repeat.get("class_type") != "RepeatImageBatch"
            or from_batch.get("class_type") != "ImageFromBatch"
            or amount.get("class_type") != "ComfyMathExpression"
            or "values.a" not in (amount.get("inputs") or {})):
        return "原片补帧链结构不符（RepeatImageBatch/ImageFromBatch/ComfyMathExpression）"
    return ""


def check_constraints(api: dict, definition: dict) -> list:
    """高级配置的约束：只在「用到那项功能」时才出问题，体检一律报 warn。

    强约束（缺了运行时必炸）在 check_definition 里，和运行时同一套。
    """
    notes: list = []

    def warn(text: str) -> None:
        notes.append({"level": "warn", "text": text})

    # 1) 可选参数落点（接续帧数 / 参考视频分辨率）：没有节点就不生效
    for role, label in (("join_frames", "接续帧数"), ("ref_video_resolution", "参考视频分辨率")):
        spec = next((s for s in (definition.get("params") or [])
                     if isinstance(s, dict) and s.get("role") == role), None)
        if not spec:
            continue
        if not _spec_hits(api, spec):
            warn("工作流没有「%s」节点：面板的%s参数不生效，沿用画布默认"
                 % (spec.get("title") or label, label))

    # 2) 末段不加噪声（easy ifElse）：找不到/不唯一/缺输入 → 开关不生效
    tail = ((definition.get("runtime") or {}).get("tail_noise") or {})
    if isinstance(tail, dict) and tail.get("class"):
        hits = _spec_hits(api, tail)
        title = tail.get("title") or tail.get("class")
        if not hits:
            warn("工作流没有「%s」节点：末段不加噪声不生效" % title)
        elif len(hits) > 1:
            warn("「%s」命中 %d 个：末段不加噪声会跳过" % (title, len(hits)))
        else:
            inputs = hits[0][1].get("inputs") or {}
            from_key = str(tail.get("from") or "on_false")
            to_key = str(tail.get("to") or "on_true")
            if from_key not in inputs or to_key not in inputs:
                warn("「%s」缺 %s/%s 输入：末段不加噪声不生效" % (title, from_key, to_key))

    # 3) 第 3 路参考视频：运行时按原片那一路克隆补帧链，链不完整则填了会失败
    extra = definition.get("extra_ref_video") or {}
    if isinstance(extra, dict) and extra:
        key = str(extra.get("input") or "ref_videos.ref_video_1")
        h3_hits = _spec_hits(api, extra)
        if len(h3_hits) == 1 and key in ((h3_hits[0][1].get("inputs") or {})):
            warn("模板已接 %s：填第 3 路参考视频时会顶掉模板原来接的那一路" % key)
        reason = _extra_chain_problem(api, definition)
        if reason:
            warn("第 3 路参考视频克隆链不完整（%s）：填了第 3 路会失败" % reason)

    # 4) 条件缓存节点（H3SaveConditioning / H3LoadConditioning）：缺了只是不接管缓存
    #    一采只负责保存、二采只负责读取（契约里两份都写着，别拿另一阶段的那份报警）
    cache = ((definition.get("runtime") or {}).get("cache") or {})
    stage = str(definition.get("stage") or "")
    expected = {"first": ("condition_save", "保存条件"),
                "second": ("condition_load", "读取条件")}.get(stage)
    for group, label in ([expected] if expected else
                         [("condition_save", "保存条件"), ("condition_load", "读取条件")]):
        spec = cache.get(group) or {}
        if isinstance(spec, dict) and spec.get("class") and not _spec_hits(api, spec):
            warn("工作流没有%s节点（%s「%s」）：条件缓存不会接管"
                 % (label, spec.get("class"), spec.get("title")))

    # 5) 帧率：输入 force_rate 不是 0/24 → 源片非 24fps 时会帧错位
    for spec in definition.get("inputs") or []:
        if not isinstance(spec, dict):
            continue
        for _nid, node in _spec_hits(api, spec):
            rate = ((node or {}).get("inputs") or {}).get("force_rate")
            if isinstance(rate, (int, float)) and rate not in (0, 24):
                warn("「%s」的强制帧率 force_rate=%s 不是 0/24：源片不是 24fps 时会帧错位"
                     % (spec.get("title"), rate))

    # 6) VHS_VideoCombine 输出帧率必须 24（深度/遮罩工作流）
    for node in api.values():
        if not isinstance(node, dict) or node.get("class_type") != "VHS_VideoCombine":
            continue
        rate = (node.get("inputs") or {}).get("frame_rate")
        if isinstance(rate, (int, float)) and rate != 24:
            warn("VHS_VideoCombine「%s」输出帧率 %s 不是 24：成片/参考回来会帧错位"
                 % (node_title(node), rate))

    # 7) 单次替换长度现值：不在 17n+5（或 <22）—— 面板会覆盖，仅提示
    spec = next((s for s in (definition.get("params") or [])
                 if isinstance(s, dict) and s.get("role") == "segment_frames"), None)
    if spec:
        hits = _spec_hits(api, spec)
        if len(hits) == 1:
            key = (spec.get("keys") or ["value"])[0]
            raw = (hits[0][1].get("inputs") or {}).get(key)
            if isinstance(raw, (int, float)) and not (raw >= 22 and (int(raw) - 5) % 17 == 0):
                warn("模板里「%s」=%s 不在 17n+5 合法档位（面板会覆盖；没传值时会按它跑）"
                     % (spec.get("title"), raw))
    return notes


def check_dependencies(api: dict, contract: dict) -> list:
    """导入 / 使用前的一次体检。返回 [{level, text}]，error 会拦住运行。"""
    notes: list = []

    try:
        # ComfyUI 跑起来时 nodes 早就加载好了，优先复用，别重新 import 一遍
        comfy_nodes = sys.modules.get("nodes")
        if comfy_nodes is None:
            import nodes as comfy_nodes

        known = set(comfy_nodes.NODE_CLASS_MAPPINGS)
    except Exception:
        known = set()
    if known:
        missing: list = []
        for node in api.values():
            cls = str((node or {}).get("class_type") or "")
            if cls and cls not in known and cls not in missing:
                missing.append(cls)
        for cls in missing:
            notes.append({"level": "error",
                          "text": "本机没装节点 %s（对应插件没安装或没加载）" % cls})

    bindings = definition_bindings(contract)
    spec = bindings.get("source_video") or {}
    hit = find_node(api, spec) if spec else None
    if hit:
        name = str(_inputs(hit[1]).get(spec.get("key") or "video") or "")
        if name:
            path = os.path.join(folder_paths.get_input_directory(), name.replace("\\", "/"))
            if not os.path.isfile(path):
                notes.append({"level": "warn",
                              "text": "工作流里的输入视频 %s 现在不存在（换成面板原片时会覆盖，可忽略）" % name})

    # 帧率对不上是最常见的坑：深度视频 15fps 回来当参考，帧全错位
    load_spec, save_spec = bindings.get("source_video"), bindings.get("save_video")
    load = find_node(api, load_spec) if load_spec else None
    save = find_node(api, save_spec) if save_spec else None
    if load and save:
        rate_in = _inputs(load[1]).get("force_rate")
        rate_out = _inputs(save[1]).get("frame_rate")
        if isinstance(rate_in, (int, float)) and rate_in > 0 \
                and isinstance(rate_out, (int, float)) and rate_out != rate_in:
            notes.append({"level": "warn",
                          "text": "输出帧率 %s 和输入 %s 不一致，回来当参考会帧错位"
                                  % (rate_out, rate_in)})

    notes.extend(check_constraints(api, contract))
    return notes


# ---------------------------------------------------------------- 仓库操作


def api_prompt(name: str | None = None) -> tuple[dict, dict]:
    """取一套可执行的工作流：返回 (api, 接口定义)。"""
    key = safe_name(name or active_name())
    if not key:
        raise ValueError("还没有导入任何工作流")
    path = find_api(key)
    if not path:
        raise FileNotFoundError("工作流「%s」还没有 API 版本" % key)
    api = _read_json(path)
    if not looks_like_api(api):
        raise ValueError("「%s」的 api 文件不是 API 格式" % key)
    return executable_api(api), (definition_for(kind_of(key))[1] or {})


def list_workflows() -> list:
    items: dict = {}
    # 画布 / API 都按栏放文件夹：扫描三个分栏文件夹，栏位就是文件夹本身
    for kind, folder in KIND_FOLDERS.items():
        for root, mark in ((ui_dir(), "ui"), (api_dir(), "api")):
            for path in [p for p in (os.path.join(root, folder, f)
                                     for f in _names(os.path.join(root, folder)))
                         if os.path.isfile(p)]:
                name = os.path.splitext(os.path.basename(path))[0]
                item = items.setdefault(name, {"name": name, "source": "user",
                                               "kind": kind, "ui_at": ""})
                if mark == "ui":
                    item["ui_at"] = _stamp(path)
                else:
                    item["api_at"] = _stamp(path)
                    item["_mtime"] = _mtime(path)
    # 设置页只反映用户仓库（user/h3jianpu2）里真实存在的东西。
    # 插件自带的三套默认由「首次安装自动导入」那条链路负责搬进来 —— 那是另一套逻辑，
    # 不靠这里列出来给用户看。以前把 workflows/ 全树扫进来当「内置」项，结果是
    # 程序目录里随便放个画布（比如导演台自己的存档）都会冒到列表里、还抢「使用中」。

    actives = active_map()
    defs = definitions()
    out = []
    for name, item in items.items():
        api_file = find_api(name)
        kind = item.get("kind") or kind_of(name)
        def_path, definition = defs.get(kind, (None, None))
        item["kind"] = kind
        item["active"] = name == actives.get(kind, "")
        item["has_api"] = os.path.isfile(api_file)
        # 接口定义是程序目录里按用途一份的，同名工作流共用；这里只报「用的是哪一份」
        item["has_definition"] = definition is not None
        item["definition"] = os.path.basename(def_path) if def_path else ""
        item["manual_contract"] = definition is not None
        item["io_text"] = io_text(definition) if definition else ""
        item["bindings"] = definition_bindings(definition) if definition else {}
        problems: list = []
        if item["has_api"]:
            try:
                api = _read_json(api_file)
            except (OSError, ValueError) as error:
                api, problems = None, ["读取 api 失败：%s" % error]
            if api is not None:
                if definition:
                    problems = check_definition(api, definition)
                else:
                    item["bindings"], problems = detect_bindings(api)
        elif not definition:
            problems = ["这个用途还没有接口定义（程序目录 contracts/ 里缺一份）"]
        # 「接入」= 有 API + 有定义 + 按定义核对无误
        item["bound"] = bool(definition) and not problems
        item["ok"] = bool(item["has_api"]) and item["bound"]
        item["problems"] = problems
        item["api_at"] = item.get("api_at") or ""
        out.append(item)
    # 使用中的排最前，其次按用途分组（depth 在前），组内按名字
    order = {kind: index for index, kind in enumerate(KINDS)}
    out.sort(key=lambda i: (not i["active"], order.get(i["kind"], 9), i["name"]))
    return out


def _names(folder: str) -> list:
    try:
        return [f for f in os.listdir(folder) if f.lower().endswith(".json")]
    except OSError:
        return []


def migrate_folders() -> list[str]:
    """一次性搬家：ui/api 根目录下的散文件挪进对应分栏文件夹。

    老版本是平铺的，栏位记在 settings 的 kinds 段里；现在栏位=文件夹，
    搬完把 kinds 段删掉，以后不再按名字记栏位。
    """
    moved: list[str] = []
    recorded = load_settings().get("kinds")
    if not isinstance(recorded, dict):
        recorded = {}
    for root in (ui_dir(), api_dir()):
        for fname in _names(root):
            name = fname[:-5]
            kind = recorded.get(name) if recorded.get(name) in KINDS else _kind_guess(name)
            src = os.path.join(root, fname)
            dst = os.path.join(root, KIND_FOLDERS[kind], fname)
            try:
                _ensure(os.path.dirname(dst))
                os.replace(src, dst)
                moved.append("%s/%s" % (KIND_FOLDERS[kind], fname))
            except OSError:
                continue
    if moved:
        data = load_settings()
        if "kinds" in data:
            data.pop("kinds")
            save_settings(data)
        print("[H3俭朴2] 仓库按栏搬家：%s" % "、".join(moved))
    return moved


def _stamp(path: str) -> str:
    try:
        return time.strftime("%m-%d %H:%M", time.localtime(os.path.getmtime(path)))
    except OSError:
        return ""


def _mtime(path: str) -> float:
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0.0


# ---------------------------------------------------------------- 路由


async def handle_list(request: web.Request) -> web.Response:
    # 顺手补齐默认工作流。放这里而不是只靠插件加载时那一次 —— 用户随时可能把
    # user/h3jianpu2 删掉，打开设置页就该自己长回来，不该看进程是什么时候起的。
    # 幂等：都在时只是几次 isfile，开销可以忽略。
    _seed_quietly()
    return web.json_response({"ok": True, "version": WFS_VERSION, "root": data_root(),
                              "kinds": list(KINDS), "labels": KIND_LABELS,
                              "active": active_map(), "items": list_workflows(),
                              "engine": get_engine()})


def _seed_quietly() -> None:
    """补齐默认工作流，出错只留一行日志，绝不拖累调用方。"""
    try:
        seeded = seed_defaults()
        if seeded:
            print("[H3俭朴2] 已补齐默认工作流：%s" % "、".join(seeded))
    except Exception as error:
        print("[H3俭朴2] 补齐默认工作流失败：%s" % error)


async def handle_get(request: web.Request) -> web.Response:
    """把画布工作流原样吐出去，前端拿到后自己调 graphToPrompt 生成 api。"""
    name = str(request.query.get("name") or "")
    try:
        key = safe_name(name)
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    path = find_ui(key)
    if path:
        return web.json_response({"ok": True, "name": key, "source": "user",
                                  "workflow": _read_json(path)})
    builtin = builtin_ui(key)
    if builtin is not None:
        return web.json_response({"ok": True, "name": key, "source": "builtin",
                                  "workflow": builtin})
    return web.json_response({"ok": False, "error": "没有工作流「%s」" % key}, status=404)


def detect_motion_stage(api: dict) -> str:
    """按画布 API 里的输出节点认归属：有「输出-一采」算一采，有「输出-二采」算二采。

    返回 motion_first / motion_second / both / ""（认不出）。
    """
    def has(title: str) -> bool:
        return any(isinstance(node, dict)
                   and str(node.get("class_type")) == "SaveVideo"
                   and node_title(node) == title
                   for node in api.values())
    first, second = has("输出-一采"), has("输出-二采")
    if first and second:
        return "both"
    if first:
        return "motion_first"
    if second:
        return "motion_second"
    return ""


def _dangling_refs(api: dict) -> list[str]:
    """连线指向不存在的节点 = 有节点没转出来（典型：子图实例没被展开）。"""
    out: list[str] = []
    for nid, node in api.items():
        for key, value in (node.get("inputs") or {}).items():
            if isinstance(value, list) and len(value) == 2 \
                    and isinstance(value[0], str) and str(value[0]) not in api:
                out.append("#%s.%s → #%s" % (nid, key, value[0]))
    return out


async def handle_import(request: web.Request) -> web.Response:
    """导入一套工作流：画布 + API，按程序目录里的接口定义校验，对不上就不许入库。"""
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)

    try:
        name = safe_name(payload.get("name") or "工作流")
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    api = unwrap_api(payload.get("api"))
    if not looks_like_api(api):
        jlog.log("导入被拒：api 参数形状 = %s" % shape_of(payload.get("api")))
        return web.json_response({
            "ok": False,
            "error": "传给后端的不是 API 格式（应为 {节点id: {class_type, inputs}}）。"
                     "如果你手里只有画布 json，请让前端用 graphToPrompt 转换后再传。"
                     "｜实际收到：%s" % shape_of(payload.get("api")),
        }, status=400)
    shells = [key for key, value in api.items()
              if not (isinstance(value, dict) and isinstance(value.get("class_type"), str)
                      and value["class_type"].strip())]
    api = executable_api(api)
    if shells:
        jlog.log("导入 %s：丢掉 %d 个子图壳条目（%s）"
                 % (name, len(shells), "、".join(shells[:6])))
    # 连线悬空的 API 提交到执行器必炸，导入时就拦下，别等跑的时候才报「契约校验未通过」
    dangling = _dangling_refs(api)
    if dangling:
        jlog.log("导入被拒：%s —— 悬空连线 %s" % (name, "、".join(dangling[:4])))
        return web.json_response({
            "ok": False,
            "error": "导入被拒：API 里有连线指向不存在的节点（多半是子图实例没被展开），"
                     "请在画布上重新点「保存到导演台」再试",
            "problems": dangling[:8],
        }, status=400)

    wanted = payload.get("kind")
    kind = wanted if wanted in KINDS else _kind_guess(name)
    # 动作迁移拆成一采/二采两栏：按画布里的输出节点认归属，比选错栏的人更可靠。
    # 一套画布里同时有两个输出节点 = 还是没拆的老图，明确拒掉让用户去拆。
    adjusted = ""
    if kind.startswith("motion"):
        stage_kind = detect_motion_stage(api)
        if stage_kind == "both":
            return web.json_response({
                "ok": False,
                "error": "这套画布里同时有「输出-一采」和「输出-二采」："
                         "一采/二采已经拆成两个工作流，请各自保存后再分别导入",
            }, status=400)
        if stage_kind and stage_kind != kind:
            adjusted = "%s → %s（按输出节点识别）" % (KIND_LABELS.get(kind, kind),
                                                    KIND_LABELS.get(stage_kind, stage_kind))
            kind = stage_kind
    def_path, definition = definition_for(kind)
    if definition is None:
        problems = ["这个用途（%s）还没有接口定义：程序目录 contracts/ 里缺一份"
                    % KIND_LABELS.get(kind, kind)]
    else:
        problems = check_definition(api, definition)
    if problems:
        jlog.log("导入被拒：%s —— %s" % (name, "；".join(problems[:3])))
        return web.json_response({
            "ok": False,
            "error": "导入被拒：这套工作流不满足「%s」的接口定义（%s）"
                     % (KIND_LABELS.get(kind, kind), os.path.basename(def_path or "")),
            "problems": problems,
            "io": definition_io(definition) if definition else {"inputs": [], "outputs": []},
        }, status=400)

    notes = check_dependencies(api, definition)

    _write_json(api_path(name, kind), api)
    workflow = payload.get("ui")
    if isinstance(workflow, dict) and workflow:
        _write_json(ui_path(name, kind), workflow)

    # 接口定义只存程序目录；老版本在这里按名字生成过一份，清掉，免得以后被当成真的定义
    stale = contract_path(name)
    if os.path.isfile(stale):
        try:
            os.remove(stale)
        except OSError:
            pass

    set_kind(name, kind)
    # 该用途还没有「使用中」就自动顶上，导入完立刻能跑
    if not active_name(kind):
        set_active(name, kind)

    jlog.log("工作流已导入：%s（%s，%s，API 节点数=%d，画布节点数=%d）"
             % (name, KIND_LABELS.get(kind, kind), io_text(definition),
                len(api), len((payload.get("ui") or {}).get("nodes") or [])))
    return web.json_response({"ok": True, "name": name, "kind": kind, "bound": True,
                              "adjusted": adjusted,
                              "definition": os.path.basename(def_path or ""),
                              "contract": definition, "io": definition_io(definition),
                              "io_text": io_text(definition), "notes": notes})


async def handle_active(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    try:
        name = safe_name(payload.get("name") or "")
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    if not find_api(name):
        return web.json_response({"ok": False, "error": "「%s」还没有 API 版本，先导入" % name},
                                 status=400)
    kind = str(payload.get("kind") or "") or kind_of(name)
    if kind not in KINDS:
        return web.json_response({"ok": False, "error": "用途只能是 %s" % " / ".join(KINDS)},
                                 status=400)
    set_kind(name, kind)
    set_active(name, kind)
    return web.json_response({"ok": True, "active": active_map(), "kind": kind})


async def handle_delete(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    try:
        name = safe_name(payload.get("name") or "")
    except ValueError as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)

    removed = []
    for path in (find_ui(name), find_api(name), contract_path(name)):
        if path and os.path.isfile(path):
            os.remove(path)
            removed.append(os.path.basename(path))
    if not removed:
        return web.json_response({"ok": False, "error": "没有工作流「%s」" % name}, status=404)
    # 两个用途里只要还指着它，就一起清掉
    actives = active_map()
    if name in actives.values():
        data = load_settings()
        data["active"] = {kind: ("" if value == name else value) for kind, value in actives.items()}
        save_settings(data)
    return web.json_response({"ok": True, "removed": removed})


async def handle_check(request: web.Request) -> web.Response:
    name = str(request.query.get("name") or "") or active_name()
    try:
        key = safe_name(name)
        api, _unused = api_prompt(key)
    except (OSError, ValueError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    kind = kind_of(key)
    def_path, definition = definition_for(kind)
    if definition is None:
        return web.json_response({
            "ok": False,
            "error": "「%s」这一栏还没有接口定义：程序目录 contracts/ 里缺一份" % KIND_LABELS.get(kind, kind),
        }, status=400)
    problems = check_definition(api, definition)
    if problems:
        return web.json_response({"ok": False, "name": key, "kind": kind,
                                  "definition": os.path.basename(def_path or ""),
                                  "error": problems[0], "problems": problems,
                                  "io": definition_io(definition)}, status=400)
    return web.json_response({
        "ok": True, "name": key, "kind": kind,
        "definition": os.path.basename(def_path or ""),
        "contract": definition,
        "io": definition_io(definition),
        "io_text": io_text(definition),
        "candidates": {"input": candidates(api, "input"), "output": candidates(api, "output")},
        "notes": check_dependencies(api, definition),
    })


async def handle_engine(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
        payload = payload or {}
        engine = set_engine(payload.get("motion"), payload.get("tela_mode"))
    except (ValueError, OSError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    return web.json_response({"ok": True, "engine": engine})


async def handle_tela_config_get(request: web.Request) -> web.Response:
    return web.json_response({
        "ok": True,
        "config": get_tela_config(),
        "default": default_tela_config(),
        "model_keys": list(TELA_MODEL_KEYS),
        "lora_modes": list(TELA_LORA_MODES),
        "preview_modes": list(TELA_PREVIEW_MODES),
    })


async def handle_tela_config_set(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
        config = set_tela_config(payload or {})
    except (ValueError, OSError) as error:
        return web.json_response({"ok": False, "error": str(error)}, status=400)
    return web.json_response({"ok": True, "config": config})


async def handle_init_status(request: web.Request) -> web.Response:
    """要不要做首次初始化、要补哪几套。

    口径：default/ 里的默认工作流，哪套的用户 API 还没有就补哪套 ——
    全新安装全部补齐；上次只导成一部分就只补缺的，已有的不重导不覆盖。
    """
    missing = [item for item in default_workflows() if not find_api(item["name"])]
    if missing:
        # 前端来问「缺不缺」的时候顺手补上：补成了就答「不缺」，前端一次转换都不用做
        _seed_quietly()
        missing = [item for item in default_workflows() if not find_api(item["name"])]
    return web.json_response({"ok": True, "needed": bool(missing), "defaults": missing})


def register_routes() -> None:
    migrate_folders()
    # 插件加载时先补一次（纯文件拷贝，毫秒级）；之后每次打开设置页还会再补一次，
    # 所以「运行中把 user/h3jianpu2 删了」也不用重启。
    _seed_quietly()
    routes = PromptServer.instance.routes
    table = (
        ("get", "/h3jianpu2/wf/list", handle_list),
        ("get", "/h3jianpu2/wf/get", handle_get),
        ("get", "/h3jianpu2/wf/init-status", handle_init_status),
        ("post", "/h3jianpu2/wf/import", handle_import),
        ("post", "/h3jianpu2/wf/active", handle_active),
        ("post", "/h3jianpu2/wf/engine", handle_engine),
        ("get", "/h3jianpu2/tela/config", handle_tela_config_get),
        ("post", "/h3jianpu2/tela/config", handle_tela_config_set),
        ("post", "/h3jianpu2/wf/delete", handle_delete),
        ("get", "/h3jianpu2/wf/check", handle_check),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:   # 热重载时重复注册，跳过即可
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
