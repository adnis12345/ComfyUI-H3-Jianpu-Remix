# -*- coding: utf-8 -*-
"""Tela 引擎（仅动作迁移）：直调 tela.exe render，内部分窗一次出整条。

和 ComfyUI 工作流完全独立：不走 prompt 队列，不依赖工作流模板。
参考素材按槽位映射成 --ref，提示词写成 UTF-8 文件用 --prompt @file 传
（中文 Windows 的命令行是 CP936，直接传中文会乱码）。
输出落进导演台的一采结果目录，音轨统一换成原片原声。
"""

import os
import re
import shlex
import subprocess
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


CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
TELA_EXE = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "comfyui-h3-Tela-main", ".runtime", "tela-0.5.22", "bin", "tela.exe",
)

# 设置页 Tela 模式 -> 固定参数串，想改直接改对应字符串。
# 模型写文件名即可自动从 ComfyUI/models 解析，也可以直接写绝对路径。
# 宽高 / 总帧数 / 窗口帧数 / 重叠帧数不在这里，跟导演台通用参数走。
# 加新模式：在 workflow_store.TELA_MODES 加名字，再在这里补一条固定参数串。
TELA_PRESETS = {
    "tela-pika-放大": (
        '--checkpoint "minimax_h3_ref2va_pruned_int8_convrot.safetensors" '
        '--text-encoder "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors" '
        '--video-vae "minimax_h3_video_vae_fp16.safetensors" '
        '--video-vae-decode "minimax_h3_video_vae_fp16.safetensors" '
        '--audio-vae "minimax_h3_audio_vae_fp32.safetensors" '
        '--steps 6 --sampler lcm --cfg 1.0 --seed 8888 '
        '--knots "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0" '
        '--vram-budget 6gb --preview on --cuda-graph auto '
        '--audio none '
        '--lora "pika_h3_flex_ref2va_v1_bf16.safetensors:1:fold" '
        '--upscaler "relayvsr_x2_lightx2v_int8_convrot.safetensors" '
        '--window-blend auto --window-rope local'
    ),
}

# 参数开关 -> ComfyUI/models 下的目录
WEIGHT_FOLDERS = {
    "--checkpoint": "diffusion_models",
    "--text-encoder": "text_encoders",
    "--video-vae": "vae",
    "--video-vae-decode": "vae",
    "--audio-vae": "vae",
    "--lora": "loras",
    "--upscaler": "diffusion_models",
}

JOBS: dict[str, dict] = {}
JOB_LOCK = threading.Lock()


def _weight_path(folder: str, value: str) -> str:
    """把配置里的模型文件名解析成绝对路径；lora/upscaler 允许带 :后缀。

    找不到就报错，不静默沿用别的模型。
    """
    text = str(value or "").strip().strip('"')
    if not text:
        raise ValueError("Tela 模型没配置：%s" % folder)
    head, sep, tail = text.partition(":")
    if folder_paths is None:
        raise RuntimeError("folder_paths 不可用")
    full = folder_paths.get_full_path(folder, head)
    if not full or not os.path.isfile(full):
        raise ValueError("模型找不到：models/%s/%s" % (folder, head))
    return full + (sep + tail if sep else "")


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


def _refs_of(clip: dict) -> list[str]:
    """按槽位取已填且未忽略的素材：参考图在前，视频在后（和用户命令一致）。"""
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
    """解析所选模式的固定参数串，把裸模型文件名换成 ComfyUI/models 下的绝对路径。"""
    preset = TELA_PRESETS.get(str(mode or "").strip())
    if preset is None:
        raise ValueError("未知的 Tela 模式：%s" % mode)
    tokens = shlex.split(preset)
    out: list[str] = []
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok in WEIGHT_FOLDERS and i + 1 < len(tokens):
            val = tokens[i + 1]
            out.append(tok)
            if os.path.isabs(val.split(":", 1)[0]):
                out.append(val)
            else:
                out.append(_weight_path(WEIGHT_FOLDERS[tok], val))
            i += 2
            continue
        out.append(tok)
        i += 1
    return out


def build_command(mode: str, params: dict, prompt_file: str, refs: list[str], out_path: str) -> list[str]:
    """固定预设串 + 导演台通用参数（宽高、总帧数、窗口帧数、重叠帧数）拼命令行。"""
    args = [TELA_EXE, "render"] + _preset_args(mode)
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
    if overlap > 0:
        args += ["--window-frames", str(window), "--window-overlap", str(overlap)]
    args += ["--prompt", "@" + prompt_file]
    for ref in refs:
        args += ["--ref", ref]
    args += ["-o", out_path]
    return args


def _progress_of(text: str):
    """从 Tela 输出里抓一个粗进度百分比，抓不到就返回 None。"""
    m = list(re.finditer(r"(\d{1,3})\s*%", text))
    if m:
        return int(m[-1].group(1))
    m = list(re.finditer(r"(\d+)\s*/\s*(\d+)\s*(?:frames|steps)", text, re.I))
    if m:
        cur, total = int(m[-1].group(1)), int(m[-1].group(2))
        if total > 0:
            return min(100, int(cur * 100 / total))
    return None


def _run_job(job_id: str, args: list[str], out_path: str, source_path: str,
             work_dir: str, prompt_file: str) -> None:
    job = JOBS[job_id]
    log_path = os.path.join(work_dir, "tela.log")
    try:
        job["status"] = "running"
        job["command"] = args
        with open(log_path, "w", encoding="utf-8") as log:
            proc = subprocess.Popen(
                args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                creationflags=CREATE_NO_WINDOW,
            )
            job["proc"] = proc
            tail = ""
            for line in proc.stdout:
                tail = (tail + line)[-4000:]
                job["log_tail"] = tail
                job["progress"] = _progress_of(tail)
                job["elapsed"] = round(time.time() - job["started"], 1)
                log.write(line)
                log.flush()
            code = proc.wait()
        if job.get("stopped"):
            job["status"] = "stopped"
            return
        if code != 0:
            job["status"] = "error"
            job["error"] = "tela.exe 退出码 %d：%s" % (code, tail[-400:] or "看 tela.log")
            return
        if not os.path.isfile(out_path) or os.path.getsize(out_path) == 0:
            job["status"] = "error"
            job["error"] = "Tela 没写出视频：%s" % out_path
            return
        # 音轨换成原片原声（复用现有已验证的替换逻辑，不用 apad）
        runner_mod.replace_with_source_audio(out_path, source_path, 0, work_dir)
        job["status"] = "done"
        job["progress"] = 100
        job["elapsed"] = round(time.time() - job["started"], 1)
    except Exception as error:
        job["status"] = "error"
        job["error"] = "%s: %s" % (type(error).__name__, error)
    finally:
        job["proc"] = None
        try:
            if os.path.isfile(prompt_file):
                os.remove(prompt_file)
        except OSError:
            pass


async def handle_tela_run(request: web.Request) -> web.Response:
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "请求体不是合法 JSON"}, status=400)
    try:
        if workflow_store.get_engine()["motion"] != "tela":
            raise ValueError("动作迁移当前不是 Tela 引擎")
        if not os.path.isfile(TELA_EXE):
            raise ValueError("找不到 tela.exe：%s" % TELA_EXE)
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
        os.makedirs(out_dir, exist_ok=True)
        # 清掉这一阶段目录里的旧视频（前端跑前已确认），保证结果卡片按段号认
        workspace.clear(rel)
        out_path = os.path.join(out_dir, "clip_00001.mp4")
        # 项目素材补回 input，和用户现有提交口径一致
        runner_mod._restore_assets(payload)
        refs = _refs_of(clip)
        if not refs:
            raise ValueError("没有可用参考素材")
        source_path = _asset_path(clip.get("file") or {})
        work_dir = os.path.join(os.path.dirname(out_dir), "tela_work")
        os.makedirs(work_dir, exist_ok=True)
        prompt_file = os.path.join(work_dir, "prompt.txt")
        with open(prompt_file, "w", encoding="utf-8") as fh:
            fh.write(prompt)
        engine = workflow_store.get_engine()
        args = build_command(engine.get("tela_mode"), common, prompt_file, refs, out_path)
    except (OSError, ValueError, RuntimeError) as error:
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
        args=(job_id, args, out_path, source_path, work_dir, prompt_file),
        daemon=True,
    ).start()
    return web.json_response({"ok": True, "job_id": job_id})


async def handle_tela_status(request: web.Request) -> web.Response:
    job_id = str(request.query.get("job_id") or "").strip()
    with JOB_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return web.json_response({"ok": False, "error": "找不到这个任务"}, status=404)
        data = {k: v for k, v in job.items() if k != "proc"}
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
        ("get", "/h3jianpu2/tela-status", handle_tela_status),
        ("post", "/h3jianpu2/tela-stop", handle_tela_stop),
    )
    for method, path, handler in table:
        try:
            getattr(routes, method)(path)(handler)
        except Exception as error:
            print("[H3俭朴2] 路由 %s 注册跳过：%s" % (path, error))
