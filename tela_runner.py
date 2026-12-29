# -*- coding: utf-8 -*-
"""Tela 引擎（仅动作迁移）：直调 tela.exe render，内部分窗一次出整条。

和 ComfyUI 工作流完全独立：不走 prompt 队列，不依赖工作流模板。
参考素材按槽位映射成 --ref，提示词写成 UTF-8 文件用 --prompt @file 传
（中文 Windows 的命令行是 CP936，直接传中文会乱码）。
输出落进导演台的一采结果目录，音轨统一换成原片原声。
"""

import asyncio
import base64
import io
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import uuid

from aiohttp import web

try:
    import folder_paths
except ImportError:  # 离线测试
    folder_paths = None

try:
    from . import runner as runner_mod
    from . import workspace
    from . import workflow_store
except ImportError:
    import runner as runner_mod
    import workspace
    import workflow_store


# 跨平台发行包放在本插件目录的 tela/bin/ 下；也可把该目录加入系统 PATH
TELA_BIN_NAME = "tela.exe" if os.name == "nt" else "tela"
TELA_EXE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "tela", "bin", TELA_BIN_NAME,
)
# Windows 隐藏 tela 自己的控制台：HUD 和 Kitty 预览图从 stderr 管道读，不再弹黑框
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# Kitty 图形协议：ESC _ G <控制参数>;<base64 数据> ESC \
KITTY_ESC = b"\x1b_G"
KITTY_ST = b"\x1b\\"
PREVIEW_JPEG_QUALITY = 85
STEP_RE = re.compile(rb"step\s*(\d+)\s*/\s*(\d+)")
ANSI_RE = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")
HUD_ART_CHARS = "▀░▒▓█· "
# H3 生成帧数必须满足 17n+5；不足时把视频参考补到该帧数，出片后再裁回
H3_FRAME_STEP = 17
H3_FRAME_BASE = 5
VIDEO_EXTS = {".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"}


class TelaExeNotFoundError(ValueError):
    """找不到 tela 可执行文件。"""


def _wrap_path(path: str, limit: int = 52) -> str:
    """按目录分隔符折行，避免弹窗把长路径中间省略成 ..."""
    sep = os.sep
    drive, rest = os.path.splitdrive(path)
    if not drive and path.startswith("/"):
        drive = "/"
    parts = [p for p in rest.replace("\\", "/").split("/") if p]
    lines, cur = [], drive
    for part in parts:
        join = sep if cur and not cur.endswith(("/", "\\")) else ""
        nxt = cur + join + part
        if cur and len(nxt) > limit:
            lines.append(cur + join)
            cur = part
        else:
            cur = nxt
    if cur:
        lines.append(cur)
    return "\n".join(lines)


def _tela_install_hint() -> str:
    return (
        "安装方法二选一：\n"
        "1. 把 tela.exe 所在目录加入系统 PATH（Windows 用 tela.exe，Linux 用 tela），\n"
        "   然后完全退出 Comfy Desktop 再重新打开（改 PATH 后已运行的进程读不到）；\n"
        "2. 或把对应平台的 Tela 发行包放到上面这个目录。"
    )


def resolve_tela_exe() -> str:
    """定位 tela：先查插件目录，再查系统 PATH，找不到明确提示。"""
    if os.path.isfile(TELA_EXE):
        return os.path.abspath(TELA_EXE)
    found = shutil.which(TELA_BIN_NAME)
    if found:
        return os.path.abspath(found)
    raise TelaExeNotFoundError(
        "找不到 %s：\n%s\n%s" % (TELA_BIN_NAME, _wrap_path(TELA_EXE), _tela_install_hint())
    )


def _format_command(args: list[str]) -> str:
    return " ".join('"%s"' % a if " " in a else a for a in args)

# 设置页 Tela 模式 -> 固定参数串；模型与 LoRA 由设置页配置（workflow_store.TELA_CONFIG_DEFAULT），
# 宽高 / 总帧数 / 窗口帧数 / 重叠帧数跟导演台通用参数走。
# 加新模式：在 workflow_store.TELA_MODES 加名字，再在这里补一条固定参数串。
TELA_PRESETS = {
    "tela-pika-放大": (
        '--steps 6 --sampler lcm --cfg 1.0 '
        '--knots "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0" '
        '--cuda-graph auto '
        '--audio none --window-blend auto --window-rope local'
    ),
}

# 命令行开关 / 配置键 / 模型目录 / 设置页标签
TELA_MODEL_FIELDS = (
    ("--checkpoint", "checkpoint", "diffusion_models", "扩散模型 checkpoint"),
    ("--text-encoder", "text_encoder", "text_encoders", "文本编码器"),
    ("--video-vae", "video_vae", "vae", "视频 VAE（编码）"),
    ("--video-vae-decode", "video_vae_decode", "vae", "视频 VAE（解码）"),
    ("--audio-vae", "audio_vae", "vae", "音频 VAE"),
    ("--upscaler", "upscaler", "diffusion_models", "放大模型 upscaler"),
)

JOBS: dict[str, dict] = {}
JOB_LOCK = threading.Lock()


def _model_roots(folder: str, existing_only: bool = True) -> list[str]:
    """模型查找目录：$TELA_MODELS（默认 ~/.tela/models）+ ComfyUI 对应 folder_paths。

    existing_only=False 时连不存在的目录也保留，体检时把「该放哪」列给用户看。
    """
    roots = []
    tela_models = os.environ.get("TELA_MODELS", "").strip().strip('"')
    roots.append(tela_models or os.path.join(os.path.expanduser("~"), ".tela", "models"))
    if folder_paths is not None:
        roots.extend(folder_paths.get_folder_paths(folder))
    seen = set()
    out = []
    for root in roots:
        key = os.path.normcase(os.path.abspath(root))
        if key in seen:
            continue
        if existing_only and not os.path.isdir(key):
            continue
        seen.add(key)
        out.append(key)
    return out


def _weight_matches(folder: str, filename: str) -> list[str]:
    """按精确文件名在 $TELA_MODELS 与 ComfyUI 对应目录里找，返回全部命中路径。"""
    if not filename:
        return []
    if os.path.isabs(filename):
        return [os.path.abspath(filename)] if os.path.isfile(filename) else []
    hits = []
    for root in _model_roots(folder, existing_only=True):
        for dirpath, _dirs, names in os.walk(root):
            if filename in names:
                hits.append(os.path.abspath(os.path.join(dirpath, filename)))
    return hits


class TelaModelNotFoundError(ValueError):
    """配置的模型文件名在两个目录里都找不到。"""


def _weight_path(folder: str, value: str) -> str:
    """把预设里写死的模型文件名解析成绝对路径；lora/upscaler 允许带 :后缀。

    只查 $TELA_MODELS 与 folder_paths 对应目录，按精确文件名匹配；都找不到就报明确错误。
    """
    text = str(value or "").strip().strip('"')
    if not text:
        raise ValueError("Tela 模型没配置：%s" % folder)
    head, sep, tail = text.partition(":")
    if folder_paths is None:
        raise RuntimeError("folder_paths 不可用")
    roots = _model_roots(folder)
    for root in roots:
        for dirpath, _dirs, names in os.walk(root):
            if head in names:
                return os.path.abspath(os.path.join(dirpath, head)) + (sep + tail if sep else "")
    raise TelaModelNotFoundError(
        "模型找不到：%s\n已查目录：\n%s\n请把该权重放到 $TELA_MODELS 或 ComfyUI models 对应目录。"
        % (head, "\n".join(_wrap_path(r) for r in roots))
    )


def _asset_path(ref: dict) -> str:
    """导演台的 {name, subfolder, type} -> input/output 下的绝对路径。"""
    if not isinstance(ref, dict):
        raise ValueError("素材引用不是对象")
    name = str(ref.get("name") or "").strip()
    if not name:
        raise ValueError("素材引用没有文件名")
    sub = str(ref.get("subfolder") or "").strip().replace("\\", "/").lstrip("/")
    kind = str(ref.get("type") or "input").strip().lower()
    if folder_paths is None:
        raise RuntimeError("folder_paths 不可用")
    root = folder_paths.get_output_directory() if kind == "output" else folder_paths.get_input_directory()
    path = os.path.abspath(os.path.join(root, sub, name))
    if not os.path.isfile(path):
        raise ValueError("素材文件不存在：%s" % path)
    return path


def h3_frame_target(frames: int) -> int:
    """返回 >= frames 的最小 17n+5 帧数（H3 的生成粒度）。"""
    frames = int(frames)
    if frames <= 0:
        raise ValueError("Tela 总帧数无效：%s" % frames)
    n = max(1, (frames - H3_FRAME_BASE + H3_FRAME_STEP - 1) // H3_FRAME_STEP)
    return H3_FRAME_STEP * n + H3_FRAME_BASE


def _ffmpeg_bin() -> str:
    exe = runner_mod._ffmpeg_exe()
    if not exe:
        raise RuntimeError("找不到能用的 ffmpeg（Tela 补帧/裁帧靠它）")
    return exe


def _ffprobe_bin() -> str:
    found = shutil.which("ffprobe")
    if found:
        return found
    exe = os.path.join(os.path.dirname(_ffmpeg_bin()), "ffprobe.exe")
    if os.path.isfile(exe):
        return exe
    raise RuntimeError("找不到 ffprobe（Tela 补帧需要读视频帧数）")


def _run_ffmpeg_local(args: list[str], what: str) -> None:
    done = subprocess.run([_ffmpeg_bin()] + args, capture_output=True, timeout=600)
    err = (done.stderr or b"").decode("utf-8", "replace").strip()
    if done.returncode != 0:
        raise RuntimeError("%s失败：%s" % (what, err[-400:] or "exit %d" % done.returncode))


def _video_frame_count(path: str) -> int:
    done = subprocess.run(
        [_ffprobe_bin(), "-v", "error", "-count_frames", "-select_streams", "v:0",
         "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path],
        capture_output=True, timeout=600,
    )
    lines = (done.stdout or b"").decode("utf-8", "replace").strip().splitlines()
    if done.returncode != 0 or not lines or not lines[0].isdigit():
        raise RuntimeError("读不到视频帧数：%s" % path)
    return int(lines[0])


def pad_video_ref(src: str, target: int, work_dir: str, index: int) -> str:
    """视频参考不满 target 帧时复制末帧补到 target；返回可直接送 --ref 的路径。"""
    have = _video_frame_count(src)
    if have >= target:
        return src
    dst = os.path.join(work_dir, "ref_pad_%02d.mp4" % index)
    _run_ffmpeg_local([
        "-y", "-hide_banner", "-loglevel", "error", "-i", src,
        "-vf", "tpad=stop_mode=clone:stop=%d" % (target - have),
        "-map", "0:v:0", "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", dst,
    ], "Tela 参考补帧")
    got = _video_frame_count(dst)
    if got != target:
        raise RuntimeError("Tela 参考补帧帧数不对：%s（要 %d，实际 %d）"
                           % (os.path.basename(dst), target, got))
    return dst


def _pad_video_refs(refs: list[str], target: int, work_dir: str) -> tuple[list[str], list[str]]:
    """给所有视频参考（原片、深度等）补帧；图片原样保留。

    返回 (补帧后的 refs, 本次生成的临时文件路径列表)，调用方负责在任务结束后删除。
    """
    out, created, idx = [], [], 0
    try:
        for ref in refs:
            if os.path.splitext(ref)[1].lower() in VIDEO_EXTS:
                padded = pad_video_ref(ref, target, work_dir, idx)
                if padded != ref:
                    created.append(padded)
                out.append(padded)
                idx += 1
            else:
                out.append(ref)
        return out, created
    except Exception:
        _remove_files(created)
        raise


def _remove_files(paths: list[str]) -> None:
    for path in paths:
        try:
            if os.path.isfile(path):
                os.remove(path)
        except OSError:
            pass


def trim_padded_frames(path: str, keep: int, work_dir: str) -> None:
    """裁掉 Tela 出片尾部补出来的帧，只留前 keep 帧，就地覆盖。"""
    if _video_frame_count(path) <= keep:
        return
    tmp = os.path.join(work_dir, "tela_trim.mp4")
    try:
        _run_ffmpeg_local([
            "-y", "-hide_banner", "-loglevel", "error", "-i", path,
            "-map", "0:v:0", "-frames:v", str(keep), "-c:v", "copy",
            "-movflags", "+faststart", tmp,
        ], "Tela 裁掉补帧")
        if _video_frame_count(tmp) != keep:
            raise RuntimeError("Tela 裁帧后帧数不对（要 %d）：%s" % (keep, tmp))
        os.replace(tmp, path)
    finally:
        _remove_files([tmp])


def _refs_of(clip: dict) -> list[str]:
    """按槽位取已填且未忽略的素材：参考图在前，视频在后（和用户命令一致）。

    上传时已统一转成 24fps 源片，clip.file 直接送进 Tela 即可。
    """
    refs: list[str] = []
    img_ignore = clip.get("refImageIgnore") or []
    for i, ref in enumerate(clip.get("refImages") or []):
        if ref and not img_ignore[i]:
            refs.append(_asset_path(ref))
    vid_ignore = clip.get("refIgnore") or []
    # refIgnore 下标和前端一致：0=原片、1=深度；遮罩黑 / 第 3 路没有独立忽略位。
    # 用了哪个传哪个，忽略的不传。
    for key, ignore_idx in (("file", 0), ("depthVideo", 1),
                            ("maskBlack", None), ("extraVideo", None)):
        ref = clip.get(key)
        if not ref:
            continue
        if ignore_idx is not None and len(vid_ignore) > ignore_idx and vid_ignore[ignore_idx]:
            continue
        refs.append(_asset_path(ref))
    return refs


def _preset_args(mode: str) -> list[str]:
    """固定参数串 + 设置页配置的模型 / LoRA，把裸文件名解析成绝对路径。"""
    preset = TELA_PRESETS.get(str(mode or "").strip())
    if preset is None:
        raise ValueError("未知的 Tela 模式：%s" % mode)
    args = shlex.split(preset)
    cfg = workflow_store.get_tela_config()
    if cfg.get("seed") is not None:
        args += ["--seed", str(cfg["seed"])]
    vram_budget = str(cfg.get("vram_budget") or "").strip()
    if vram_budget:
        args += ["--vram-budget", vram_budget]
    preview = str(cfg.get("preview") or "").strip()
    if preview:
        if preview.lower() in workflow_store.TELA_PREVIEW_MODES:
            args += ["--preview", preview.lower()]
        else:
            # VAE 预览必须带模型路径：裸文件名按 vae 目录解析成绝对路径
            args += ["--preview", preview if os.path.isabs(preview) else _weight_path("vae", preview)]
    models = cfg.get("models") or {}
    for flag, key, folder, _label in TELA_MODEL_FIELDS:
        val = str(models.get(key) or "").strip()
        if not val:
            continue
        args += [flag, val if os.path.isabs(val) else _weight_path(folder, val)]
    for item in cfg.get("loras") or []:
        spec = "%s:%s:%s" % (item["file"], item["weight"], item["mode"])
        args += ["--lora", spec if os.path.isabs(spec) else _weight_path("loras", spec)]
    return args


# 本机访问判定统一放在 runner.py（「打开目录」和「选择本地文件」共用一套口径）
_is_loopback = runner_mod._is_loopback
_host_name = runner_mod._host_name
_is_local_request = runner_mod._is_local_request


def _pick_local_file() -> str:
    """在运行 ComfyUI 的本机弹出系统文件选择框，返回绝对路径；取消返回空串。

    云端 / 无桌面环境没有可用对话框，抛错让前端明确提示。
    """
    title = "选择 Tela 模型文件"
    if os.name == "nt":
        script = (
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
            "Add-Type -AssemblyName System.Windows.Forms\n"
            "Add-Type -AssemblyName System.Drawing\n"
            "$owner = New-Object System.Windows.Forms.Form\n"
            "$owner.TopMost = $true\n"
            "$owner.ShowInTaskbar = $false\n"
            "$owner.FormBorderStyle = 'None'\n"
            "$owner.Opacity = 0\n"
            "$owner.StartPosition = 'Manual'\n"
            "$owner.Location = New-Object System.Drawing.Point(-3000, -3000)\n"
            "$owner.Size = New-Object System.Drawing.Size(1, 1)\n"
            "$dlg = New-Object System.Windows.Forms.OpenFileDialog\n"
            "$dlg.Title = '" + title + "'\n"
            "$dlg.Filter = '模型权重 (*.safetensors)|*.safetensors|所有文件 (*.*)|*.*'\n"
            "$dlg.CheckFileExists = $true\n"
            "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) "
            "{ [Console]::Out.Write($dlg.FileName) }\n"
        )
        try:
            done = subprocess.run(
                ["powershell", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script],
                capture_output=True, timeout=1800,
            )
        except FileNotFoundError:
            raise RuntimeError("找不到 powershell，无法打开本机文件选择框")
        except subprocess.TimeoutExpired:
            raise RuntimeError("打开本机文件选择框超时")
        if done.returncode != 0:
            err = (done.stderr or b"").decode("utf-8", "replace").strip()
            raise RuntimeError("打开本机文件选择框失败：%s"
                               % (err[-300:] or "exit %d" % done.returncode))
        return (done.stdout or b"").decode("utf-8-sig", "replace").strip().strip('"')
    if sys.platform == "darwin":
        script = 'POSIX path of (choose file with prompt "%s")' % title
        done = subprocess.run(["osascript", "-e", script], capture_output=True, timeout=1800)
        if done.returncode == 0:
            return (done.stdout or b"").decode("utf-8", "replace").strip()
        err = (done.stderr or b"").decode("utf-8", "replace").strip()
        if "-128" in err or "cancel" in err.lower():
            return ""
        raise RuntimeError("打开本机文件选择框失败：%s" % (err[-300:] or "exit %d" % done.returncode))
    # Linux 等：没有图形会话就是云端 / 无桌面环境，直接报错
    if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        raise RuntimeError("当前没有桌面环境（云端 / 远程设备不支持选择本地文件），请用下拉从模型目录里选")
    if shutil.which("zenity"):
        cmd = ["zenity", "--file-selection", "--title=" + title,
               "--file-filter=模型权重 | *.safetensors", "--file-filter=所有文件 | *"]
    elif shutil.which("kdialog"):
        cmd = ["kdialog", "--getopenfilename", os.path.expanduser("~"), "*.safetensors|模型权重"]
    else:
        raise RuntimeError("找不到 zenity / kdialog，无法打开本机文件选择框")
    done = subprocess.run(cmd, capture_output=True, timeout=1800)
    if done.returncode == 0:
        return (done.stdout or b"").decode("utf-8", "replace").strip()
    if done.returncode == 1:
        return ""
    err = (done.stderr or b"").decode("utf-8", "replace").strip()
    raise RuntimeError("打开本机文件选择框失败：%s" % (err[-300:] or "exit %d" % done.returncode))


async def handle_tela_pick_file(request: web.Request) -> web.Response:
    """设置页「选择本地文件」：在本机弹系统文件选择框并返回绝对路径；云端 / 远程访问报错。"""
    if not _is_local_request(request):
        return web.json_response(
            {"ok": False, "alert": True,
             "error": "当前是云端 / 远程访问，不支持选择本地文件；请用下拉从模型目录里选。"},
            status=400,
        )
    try:
        path = await asyncio.to_thread(_pick_local_file)
    except Exception as error:
        return web.json_response({"ok": False, "alert": True, "error": str(error)}, status=400)
    if path:
        path = os.path.abspath(path)
        if not os.path.isfile(path):
            return web.json_response(
                {"ok": False, "alert": True, "error": "选中的文件不存在：%s" % path},
                status=400,
            )
    return web.json_response({"ok": True, "path": path})


async def handle_tela_models(request: web.Request) -> web.Response:
    """设置页模型选择用：列出 $TELA_MODELS 与 ComfyUI/models 下已装的权重文件名及扫描目录。"""
    out = {}
    roots_out = {}
    for folder in ("diffusion_models", "text_encoders", "vae", "loras"):
        roots = _model_roots(folder, existing_only=False)
        roots_out[folder] = roots
        names = set()
        for root in roots:
            if not os.path.isdir(root):
                continue
            for _dirpath, _dirs, files in os.walk(root):
                names.update(f for f in files if f.lower().endswith(".safetensors"))
        out[folder] = sorted(names)
    return web.json_response({"ok": True, "models": out, "roots": roots_out})


def check_tela_config(config: dict | None = None) -> dict:
    """体检：每项模型 / LoRA 是否在对应目录里；返回逐项状态和已查目录。"""
    cfg = config if isinstance(config, dict) else workflow_store.get_tela_config()
    models = cfg.get("models") if isinstance(cfg.get("models"), dict) else {}
    items = []
    for _flag, key, folder, label in TELA_MODEL_FIELDS:
        value = str(models.get(key) or "").strip()
        hits = _weight_matches(folder, value)
        status = "empty" if not value else ("ok" if hits else "missing")
        items.append({
            "key": key, "label": label, "folder": folder, "value": value,
            "status": status, "paths": hits,
            "roots": _model_roots(folder, existing_only=False),
        })
    raw_loras = cfg.get("loras") if isinstance(cfg.get("loras"), list) else []
    lora_roots = _model_roots("loras", existing_only=False)
    folds = []
    for i, item in enumerate(raw_loras):
        if not isinstance(item, dict):
            continue
        value = str(item.get("file") or "").strip()
        weight = item.get("weight", 1.0)
        mode = str(item.get("mode") or "branch")
        if mode == "fold" and value:
            folds.append(value)
        hits = _weight_matches("loras", value)
        status = "empty" if not value else ("ok" if hits else "missing")
        items.append({
            "key": "lora-%d" % i,
            "label": "LoRA #%d（%s × %s）" % (i + 1, mode, weight),
            "folder": "loras", "value": value, "status": status,
            "paths": hits, "roots": lora_roots,
        })
    warnings = []
    preview = str(cfg.get("preview") or "").strip()
    if preview and preview.lower() not in workflow_store.TELA_PREVIEW_MODES:
        hits = _weight_matches("vae", preview)
        items.append({
            "key": "preview", "label": "预览 VAE", "folder": "vae", "value": preview,
            "status": "ok" if hits else "missing", "paths": hits,
            "roots": _model_roots("vae", existing_only=False),
        })
    if len(folds) > 1:
        warnings.append(
            "有 %d 条 LoRA 设为 fold（%s）；多个 fold 覆盖同一层可能报 "
            "conflicting DiT adapter overlays，建议只留 1 条 fold。"
            % (len(folds), "、".join(folds))
        )
    try:
        exe_info = {"ok": True, "path": resolve_tela_exe()}
    except TelaExeNotFoundError as error:
        exe_info = {"ok": False, "error": str(error)}
    summary = {s: sum(1 for x in items if x["status"] == s) for s in ("ok", "missing", "empty")}
    return {"items": items, "tela": exe_info, "warnings": warnings, "summary": summary}


async def handle_tela_check(request: web.Request) -> web.Response:
    """设置页「体检」：按当前表单（未保存也行）或已保存配置检查模型 / LoRA 目录。"""
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    if isinstance(payload, dict) and ("models" in payload or "loras" in payload):
        cfg = {"models": payload.get("models") or {}, "loras": payload.get("loras") or []}
    else:
        cfg = workflow_store.get_tela_config()
    result = await asyncio.to_thread(check_tela_config, cfg)
    return web.json_response({"ok": True, **result})


def build_command(mode: str, params: dict, prompt_file: str, refs: list[str], out_path: str) -> list[str]:
    """固定预设串 + 导演台通用参数（宽高、总帧数、窗口帧数、重叠帧数）拼命令行。"""
    args = [resolve_tela_exe(), "render"] + _preset_args(mode)
    width = int(params.get("width") or 0)
    height = int(params.get("height") or 0)
    frames = int(params.get("frames") or 0)
    window = int(params.get("window_frames") or 0)
    overlap = int(params.get("window_overlap") or 0)
    if width <= 0 or height <= 0:
        raise ValueError("Tela 分辨率无效：%sx%s" % (width, height))
    if frames <= 0:
        raise ValueError("Tela 总帧数无效：%s" % frames)
    if window <= 0:
        raise ValueError("Tela 窗口帧数（单段帧数）无效：%s" % window)
    if overlap >= window:
        raise ValueError("重叠帧数必须小于窗口帧数（窗口 %d / 重叠 %d）" % (window, overlap))
    args += ["--width", str(width), "--height", str(height), "--frames", str(frames)]
    # 只有真正分窗（窗口盖不住整条）才给分窗参数；单段不传，避免多余的 overlap
    if window < frames:
        args += ["--window-frames", str(window)]
        if overlap > 0:
            args += ["--window-overlap", str(overlap)]
    args += ["--prompt", "@" + prompt_file]
    for ref in refs:
        args += ["--ref", ref]
    args += ["-o", out_path]
    return args


# ── Kitty 图形协议速查 ──────────────────────────────────────────────────────────
# 一条序列的样子：ESC _ G <控制参数>;<base64 图像数据> ESC \
#   ESC _ G = KITTY_ESC，ESC \ = KITTY_ST
# 一帧图可以拆成多条序列分块发：
#   首条 a=T,m=1  →  中间条 m=1  →  末条 m=0（帧结束）
# 控制参数常用键：
#   a=动作（T/t 传图，d 删除图片）、m=是否还有后续分块（1=还有，0=没了）
#   f=像素格式（24=24bit RGB）、s=图像宽、v=图像高
# 这些序列混在 Tela 的 stderr 里，和 HUD 进度文字、报错文字一起流出来。
# ──────────────────────────────────────────────────────────────────────────────


def _kitty_params(ctrl: bytes) -> dict:
    """把 b"a=T,m=1,f=24,s=640,v=1120" 拆成 {b"a": b"T", b"m": b"1", ...}。"""
    out = {}
    for part in ctrl.split(b","):
        if b"=" in part:
            key, value = part.split(b"=", 1)
            out[key.strip()] = value.strip()
    return out


def _store_kitty_frame(job: dict, params: dict, chunks: list[bytes], diag=None) -> None:
    """把一帧 Kitty 图形协议（f=24 RGB）解成原始像素存到任务上，最新一帧覆盖旧帧。

    diag 是可选的诊断回调；每个 return 都属于「静默丢弃」，以前无日志，
    现在通过 diag 写清具体被哪条规则拒掉，方便区分「Tela 没吐」和「解不出来」。
    """
    # 只认 f=24（24bit RGB）；若 Tela 改成 f=32(RGBA) 或 f=100(PNG)，这一帧会被丢掉
    if params.get(b"f", b"24") != b"24":
        if diag:
            diag("丢弃帧：f=%s 不是 24(RGB)" % params.get(b"f", b"24").decode("ascii", "replace"))
        return
    # s=宽、v=高，必须能转成正整数
    try:
        width = int(params.get(b"s") or 0)
        height = int(params.get(b"v") or 0)
    except ValueError:
        if diag:
            diag("丢弃帧：s/v 宽高不是整数 %r/%r" % (params.get(b"s"), params.get(b"v")))
        return
    if width <= 0 or height <= 0:
        if diag:
            diag("丢弃帧：宽高无效 %dx%d" % (width, height))
        return
    # 把各分块的 base64 拼在一起解码；validate=False 表示遇到杂字符也尽量解
    try:
        raw = base64.b64decode(b"".join(chunks), validate=False)
    except Exception as error:
        if diag:
            diag("丢弃帧：base64 解码失败 %s" % error)
        return
    # RGB 一帧需要 宽×高×3 字节；不够说明分块没收齐或数据被截断
    need = width * height * 3
    if len(raw) < need:
        if diag:
            diag("丢弃帧：解出 %d 字节，不足 %dx%d RGB 需要的 %d 字节（分块 %d 条）"
                 % (len(raw), width, height, need, len(chunks)))
        return
    # seq 是预览帧序号：前端轮询时带它，没变后端回 204 省流量，变了才传新 JPEG
    seq = int(job.get("preview_seq") or 0) + 1
    job["preview_seq"] = seq
    job["preview"] = {"seq": seq, "w": width, "h": height, "rgb": raw[:need]}
    job["preview_encoded"] = None   # 清掉旧 JPEG 缓存，下次请求时重新编码
    if diag:
        diag("解出预览帧 seq=%d，%dx%d，RGB %d 字节，分块 %d 条"
             % (seq, width, height, len(raw), len(chunks)))


def _hud_text_lines(raw: bytes) -> list[str]:
    """从一段 HUD 原文里挑出可读文字行：剥掉 ANSI 转义、纯块字符画进度条和控制字符。"""
    clean = ANSI_RE.sub(b"", raw).decode("utf-8", "replace")
    out = []
    for line in clean.replace("\r", "\n").split("\n"):
        # 去掉 ANSI 残余控制字符和色块字符，只留正常文字
        line = "".join(ch for ch in line.strip()
                       if ch >= " " and ch not in "▀░▒▓█").strip()
        if line:
            out.append(line)
    return out


def _pump_tela_preview(stream, job: dict, log=None) -> None:
    """持续读 tela 的 stderr：解析 Kitty 预览帧、取采样步进度，并把文本照常落盘。

    这是 Tela stderr 的唯一消费者，同时干三件事：
      1. 拆出 Kitty 图像序列 → 解成 RGB → 存 job["preview"] 给前端轮询；
      2. 抓 "step 12/100" → 更新 job["progress"]；
      3. 剩下的 HUD/报错文字 → 写 tela_work/tela.log 并留 job["log_tail"]。
    整个循环没有 try/except，read 一旦抛异常线程会直接结束（且无日志）。
    """
    carry = b""          # 上一块 read 末尾被切断的半条 ESC 序列，留到下一块拼上
    pending = None       # 正在收的分块帧：{"params": 首块控制参数, "chunks": [各块 base64]}
    total = 0            # stderr 累计字节数，仅用于诊断
    # 诊断日志上限，避免一帧上千条分块把 tela.log 撑爆
    diag_state = {"left": 3000, "warned": False}

    def diag(msg):
        """把 Kitty 解析过程写成一行可读日志到 tela.log（不进状态栏）。"""
        if log is None:
            return
        if diag_state["left"] <= 0:
            if not diag_state["warned"]:
                diag_state["warned"] = True
                log.write("[kitty] 诊断日志已达上限，后续省略\n")
                log.flush()
            return
        diag_state["left"] -= 1
        log.write("[kitty] " + msg + "\n")
        log.flush()

    read = getattr(stream, "read1", stream.read)   # read1：有多少先读多少，预览不用等凑满缓冲
    while True:
        chunk = read(65536)
        if not chunk:
            diag("stderr 结束，累计 %d 字节" % total)
            break        # Tela 关闭了 stderr，说明进程已结束
        total += len(chunk)
        diag("收到 stderr 数据 %d 字节（累计 %d）" % (len(chunk), total))
        # ① 先从原始字节里抓采样进度 "step x/y"，换算成百分比（100 留给最终出片）
        for match in STEP_RE.finditer(chunk):
            cur, total_step = int(match.group(1)), int(match.group(2))
            if total_step > 0 and 0 <= cur <= total_step:
                job["progress"] = min(99, int(cur * 100 / total_step))
        # ② 拼上上次的残留，开始逐条扫描 Kitty 序列
        data = carry + chunk
        carry = b""
        pos = 0
        plain = []       # 收集「非 Kitty」的普通文本，稍后写进 tela.log
        while True:
            start = data.find(KITTY_ESC, pos)      # 找下一个 ESC _ G
            if start < 0:
                # 本块找不到起始符了；若结尾恰好是 ESC 或 ESC _，
                # 可能是 \x1b_G 被切成两块，留着下轮拼（同时也 append 进 plain）
                if data.endswith(b"\x1b"):
                    carry = b"\x1b"
                    diag("块尾是半截起始符 ESC，暂存 1 字节待下轮拼")
                elif data.endswith(b"\x1b_"):
                    carry = b"\x1b_"
                    diag("块尾是半截起始符 ESC _，暂存 2 字节待下轮拼")
                plain.append(data[pos:])
                break
            end = data.find(KITTY_ST, start + len(KITTY_ESC))   # 找这条序列的结尾 ESC \
            if end < 0:
                # 有开头没结尾：整段留到下一轮，等补齐再解析
                carry = data[start:]
                diag("找到 KITTY_ESC @%d，但块内没有 KITTY_ST，暂存 %d 字节待下轮拼"
                     % (start, len(carry)))
                plain.append(data[pos:start])
                break
            # 找到一条完整序列：前面的 data[pos:start] 是普通文本
            plain.append(data[pos:start])
            body = data[start + len(KITTY_ESC):end]
            pos = end + len(KITTY_ST)
            ctrl, sep, payload = body.partition(b";")   # 按第一个分号拆「控制参数;数据」
            params = _kitty_params(ctrl)
            action = params.get(b"a")
            is_new = action in (b"T", b"t")
            is_cont = pending is not None and b"a" not in params and b"m" in params
            diag("找到 KITTY_ESC @%d：%s，数据 %d 字节，m=%s"
                 % (start, ctrl.decode("ascii", "replace"), len(payload) if sep else 0,
                    params.get(b"m", b"?").decode("ascii", "replace")))
            if is_new:
                # 一帧开始：a=T 分块传，a=t 一条传完
                pending = {"params": params, "chunks": [payload] if sep else []}
                if params.get(b"m") == b"1":
                    diag("新帧开始（分块传输中，已收 1 块）")
                    continue          # m=1：后面还有续块，先不解码
                diag("新帧单条传完，开始解码")
                _store_kitty_frame(job, pending["params"], pending["chunks"], diag)
                pending = None
            elif is_cont:
                # 续块：特征是「不带 a、带 m」，把这段 base64 接到当前帧后面
                if sep:
                    pending["chunks"].append(payload)
                if params.get(b"m") != b"1":
                    # m=0/缺省：最后一块到了，整帧解出来
                    diag("续块到齐，累计 %d 块，开始解码" % len(pending["chunks"]))
                    _store_kitty_frame(job, pending["params"], pending["chunks"], diag)
                    pending = None
                else:
                    diag("续块已收，累计 %d 块，等待后续" % len(pending["chunks"]))
            else:
                diag("忽略这条控制序列（非新帧、非续块）")
            # 其他控制序列（如 a=d 删除图片）忽略；续块若带了 a 或没带 m 也会被忽略
        # ③ 普通文本只留可读文字行写 tela.log，并同步到 log_tail 供失败时显示
        if log is not None:
            lines = _hud_text_lines(b"".join(plain))
            if lines:
                log.write("\n".join(lines) + "\n")
                log.flush()
                job["log_tail"] = (job.get("log_tail", "") + "\n".join(lines) + "\n")[-2000:]


def _encode_preview_jpeg(preview: dict) -> bytes:
    """原始 RGB 像素 → JPEG（Pillow 随 ComfyUI 一起装，只在真正请求预览时编码）。"""
    from PIL import Image

    image = Image.frombuffer("RGB", (preview["w"], preview["h"]), preview["rgb"],
                             "raw", "RGB", 0, 1)
    buf = io.BytesIO()
    image.save(buf, format="JPEG", quality=PREVIEW_JPEG_QUALITY)
    return buf.getvalue()


def _run_job(job_id: str, args: list[str], out_path: str, source_path: str,
             work_dir: str, prompt_file: str, keep_frames: int,
             pad_files: list[str]) -> None:
    job = JOBS[job_id]
    log_path = os.path.join(work_dir, "tela.log")
    try:
        job["status"] = "running"
        job["command"] = args
        # TELA_PREVIEW_PROTO=kitty 让 tela 把预览帧按 Kitty 图形协议写到 stderr（不是块字符画），
        # 由 _pump_tela_preview 解成图片给前端大预览位；Windows 隐藏控制台窗口
        env = dict(os.environ)
        env["TELA_PREVIEW_PROTO"] = "kitty"
        flags = CREATE_NO_WINDOW if os.name == "nt" else 0
        proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                env=env, creationflags=flags)
        job["proc"] = proc
        with open(log_path, "w", encoding="utf-8") as log:
            log.write("# " + _format_command(args) + "\n")
            log.flush()
            pump = threading.Thread(target=_pump_tela_preview, args=(proc.stderr, job, log), daemon=True)
            pump.start()
            code = proc.wait()
            pump.join(timeout=5)
            log.write("# exit code: %d\n" % code)
        if job.get("stopped"):
            job["status"] = "stopped"
            return
        if code != 0:
            tail = (job.get("log_tail") or "").strip().splitlines()
            detail = " | ".join(tail[-3:])[-400:] if tail else ""
            job["status"] = "error"
            job["error"] = "Tela 退出码 %d%s" % (code, ("：" + detail) if detail else "，详见 tela.log")
            return
        if not os.path.isfile(out_path) or os.path.getsize(out_path) == 0:
            job["status"] = "error"
            job["error"] = "Tela 没写出视频：%s" % out_path
            return
        # 出片后裁掉尾部补出来的帧，再换原声（原声仍取未补帧的 24fps 源片）
        trim_padded_frames(out_path, keep_frames, work_dir)
        runner_mod.replace_with_source_audio(out_path, source_path, 0, work_dir)
        job["status"] = "done"
        job["progress"] = 100
        job["elapsed"] = round(time.time() - job["started"], 1)
    except Exception as error:
        job["status"] = "error"
        job["error"] = "%s: %s" % (type(error).__name__, error)
    finally:
        job["proc"] = None
        _remove_files([prompt_file] + pad_files)


async def handle_tela_run(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    pad_files: list[str] = []
    try:
        if workflow_store.get_engine()["motion"] != "tela":
            raise ValueError("动作迁移当前不是 Tela 引擎")
        # 先确认 exe 可用，再清目录，避免找不到 tela.exe 时误删已有成片
        resolve_tela_exe()
        params = payload.get("params") or {}
        common = {
            "width": params.get("tela_width"),
            "height": params.get("tela_height"),
            "frames": params.get("tela_frames"),
            "window_frames": params.get("segment_frames"),
            "window_overlap": params.get("join_frames"),
        }
        clip = payload.get("clip") or {}
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("提示词是空的")
        project, dirname = runner_mod.scope_of(payload)
        rel = workspace.rel_stage(project, dirname, "first")
        out_dir = workspace.abs_output(rel)
        out_path = os.path.join(out_dir, "clip_00001.mp4")
        # 项目素材补回 input，和用户现有提交口径一致
        runner_mod._restore_assets(payload)
        # clip.file 在上传时就已转成 24fps 源片并保留原音轨，Tela 和换原声都用它
        source_path = _asset_path(clip.get("file") or {})
        refs = _refs_of(clip)
        if not refs:
            raise ValueError("没有可用参考素材")
        work_dir = os.path.join(os.path.dirname(out_dir), "tela_work")
        os.makedirs(work_dir, exist_ok=True)
        # H3 生成帧数要满足 17n+5：视频参考按实际帧数补到 target 帧，出片后再裁回 frames
        frames = int(common["frames"] or 0)
        target = h3_frame_target(frames)
        common["frames"] = target
        refs, pad_files = await asyncio.to_thread(_pad_video_refs, refs, target, work_dir)
        if pad_files:
            print("[H3俭朴2] Tela 视频参考补帧到 %d 帧（复制末帧，补了 %d 个临时文件）"
                  % (target, len(pad_files)), flush=True)
        prompt_file = os.path.join(work_dir, "prompt.txt")
        with open(prompt_file, "w", encoding="utf-8") as fh:
            fh.write(prompt)
        engine = workflow_store.get_engine()
        args = build_command(engine.get("tela_mode"), common, prompt_file, refs, out_path)
        # 上面全部校验通过后才清旧视频，避免缺 exe / 缺模型时误删已有成片
        os.makedirs(out_dir, exist_ok=True)
        workspace.clear(rel)
        print("[H3俭朴2] Tela 可执行文件：" + args[0], flush=True)
        print("[H3俭朴2] Tela 命令：" + _format_command(args), flush=True)
    except (OSError, ValueError, RuntimeError) as error:
        _remove_files(pad_files)
        print("[H3俭朴2] Tela 启动失败：%s" % error, flush=True)
        # 找不到 tela.exe / 模型：交给前端用原生弹窗告知怎么装，不写状态栏
        if isinstance(error, (TelaExeNotFoundError, TelaModelNotFoundError)):
            return web.json_response({"ok": False, "alert": True, "error": str(error)}, status=400)
        return web.json_response({"ok": False, "error": "%s: %s" % (type(error).__name__, error)},
                                 status=400)

    with JOB_LOCK:
        running = [j for j in JOBS.values() if j["status"] in ("starting", "running")]
        if running:
            return web.json_response({"ok": False, "error": "已有 Tela 任务在跑，等它结束"}, status=409)
        job_id = uuid.uuid4().hex[:12]
        JOBS[job_id] = {
            "id": job_id, "status": "starting", "progress": None, "log_tail": "",
            "error": "", "stopped": False, "started": time.time(), "elapsed": 0,
            "proc": None, "command": args,             "out": out_path, "rel": rel, "stage": "first",
            "project": project, "clip_dir": dirname,
        }
    threading.Thread(
        target=_run_job,
        args=(job_id, args, out_path, source_path, work_dir, prompt_file, frames, pad_files),
        daemon=True,
    ).start()
    return web.json_response({"ok": True, "job_id": job_id})


async def handle_tela_preview(request: web.Request) -> web.Response:
    """返回 Tela 最新一帧 Kitty 预览（JPEG）；seq 没变时回 204，省得重复传图。"""
    job_id = str(request.query.get("job_id") or "").strip()
    with JOB_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return web.json_response({"ok": False, "error": "找不到这个任务"}, status=404)
        preview = job.get("preview")
        if not preview:
            return web.json_response({"ok": False, "error": "还没有预览帧"}, status=404)
        seq = int(preview.get("seq") or 0)
        want = str(request.query.get("seq") or "").strip()
        if want.isdigit() and int(want) == seq:
            return web.Response(status=204)
        cached = job.get("preview_encoded")
    if cached and cached.get("seq") == seq:
        data = cached["bytes"]
    else:
        try:
            data = await asyncio.to_thread(_encode_preview_jpeg, preview)
        except Exception as error:
            return web.json_response({"ok": False, "error": "预览编码失败：%s" % error}, status=500)
        with JOB_LOCK:
            if job.get("preview") is preview:
                job["preview_encoded"] = {"seq": seq, "bytes": data}
    return web.Response(
        body=data, content_type="image/jpeg",
        headers={"Cache-Control": "no-store", "X-Tela-Preview-Seq": str(seq)},
    )


async def handle_tela_status(request: web.Request) -> web.Response:
    job_id = str(request.query.get("job_id") or "").strip()
    with JOB_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return web.json_response({"ok": False, "error": "找不到这个任务"}, status=404)
        data = {k: v for k, v in job.items() if k not in ("proc", "preview", "preview_encoded")}
        data["preview_seq"] = job.get("preview_seq") or 0
        data["elapsed"] = round(time.time() - job["started"], 1) if job["status"] in ("starting", "running") else job["elapsed"]
    return web.json_response({"ok": True, "job": data})


async def handle_tela_stop(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        payload = {}
    job_id = str(payload.get("job_id") or "").strip()
    with JOB_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return web.json_response({"ok": False, "error": "找不到这个任务"}, status=404)
        job["stopped"] = True
    proc = job.get("proc")
    if proc and proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
    return web.json_response({"ok": True})


def register_routes() -> None:
    routes = runner_mod.PromptServer.instance.routes
    table = (
        ("post", "/h3jianpu2/tela-run", handle_tela_run),
        ("get", "/h3jianpu2/tela-models", handle_tela_models),
        ("post", "/h3jianpu2/tela/check", handle_tela_check),
        ("post", "/h3jianpu2/tela/pick-file", handle_tela_pick_file),
        ("get", "/h3jianpu2/tela-status", handle_tela_status),
        ("get", "/h3jianpu2/tela-preview", handle_tela_preview),
        ("post", "/h3jianpu2/tela-stop", handle_tela_stop),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
