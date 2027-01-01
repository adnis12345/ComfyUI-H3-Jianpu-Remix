# -*- coding: utf-8 -*-
"""采样预览：每步把 latent 转成整段画面，支持三种模式（高级设置里可配）。

模式由每次提交的 `params.step_preview` 决定（默认开、CPU、0.4MP）：
1. 开启 + CPU（默认）：主进程每步只挑出 24 通道视频 latent 存成约 4MB 的临时 .pt，
   把任务行发给独立 CPU 进程 `preview_decoder.py`，立刻返回让采样继续；解码、
   资源释放、写 <本段>/cache/步预览/latest.mp4 全在另一个进程里完成，**不占显存**。
2. 开启 + GPU：不单独起进程，主进程内直接加载 TAEHV int8（反量化后）到显卡解码，
   同样落盘 latest.mp4 并推帧；速度快但会占用一部分显存（默认不选）。
3. 关闭：回到原来的 taeh3.safetensors（2D TinyVAE，kjnodes/CRT-Nodes 的
   `load_tiny_vae_decoder`）解析模式：主进程同步解出比 latent 时间格数张图（每张
   代表原片数帧），只推实时预览、不落盘 latest.mp4、不出现步预览卡片。

分辨率用百万像素（MP）表示，和采样分辨率同口径（默认 0.4MP，最高 0.6MP）：
解码前按目标 MP 把 latent 空间维按比例缩小（时间维不动，解码帧数/N 帧数完全不变），
输出画面约为目标百万像素，CPU 解码计算量按面积比下降。

推送前还会先发一条 `jp2_batch` 声明（seq / step / total / frames / mode）：前端拿它定
「整段几帧」和换版边界，不去数「收到了几张图」。
"""

from __future__ import annotations

import atexit
import base64
import json
import math
import os
import struct
import subprocess
import sys
import threading
import time

from PIL import Image

#: 版本号会出现在 /h3jianpu2/preview 里，用来确认跑的是不是带独立解码器的那份代码
VERSION = 25   # 25：GPU 解码器构建后整体转目标 dtype（修动态显存下 fp16 输入 vs fp32 权重）
#: 步预览分辨率合法范围（百万像素）
SP_MP_MIN = 0.1
SP_MP_MAX = 0.6
SP_MP_DEFAULT = 0.4

#: 落盘预览视频的帧率，和统一后的 24fps 源片一致
PREVIEW_FPS = 24
#: 预览帧推给前端时的边长上限（落盘 mp4 仍是当前解码分辨率）
TINY_EDGE = 720

#: 步预览设置：enabled 开关、mp 百万像素分辨率（与采样分辨率同口径）、device "cpu" / "gpu"
_SP = {"enabled": True, "mp": SP_MP_DEFAULT, "device": "cpu"}

#: 当前这一单的预览落盘目录（由 runner.arm 传入，绝对路径）
_PREVIEW_DIR = ""

_STATS = {"decoded": 0, "failed": 0, "last_error": "", "armed": False,
          "patched": False, "batch_error": "", "last_decode": "",
          "tiny": 0, "tiny_ms": 0, "tiny_error": "", "frames_per_step": 0}
#: 当前这次提交的上下文：只推给发起的那一页（sid），并带上 prompt_id 让前端自己认领
_CTX = {"client_id": None, "prompt_id": None, "seq": 0}
#: 最近几批的声明，`/h3jianpu2/preview` 里能直接看到「每步几帧、解了多久」
_BATCHES = []
_WARNED = set()
_FORCE_UNTIL = 0.0

#: 独立 CPU 解码进程（仅 CPU 模式）
_DECODER = {"proc": None, "lock": threading.Lock(), "ready": False}
#: 主进程 GPU 模式缓存的解码器（不单独起进程）
_GPU = {"vae": None, "decoder": None, "dtype": None}
_GPU_LOCK = threading.Lock()
_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))


def stats() -> dict:
    out = dict(_STATS)
    out["armed"] = time.time() < _FORCE_UNTIL
    out["prompt_active"] = panel_prompt_active()
    out["version"] = VERSION
    out["batches"] = list(_BATCHES)
    out["prompt_id"] = _CTX.get("prompt_id") or ""
    out["step_preview"] = dict(_SP)
    out["mode"] = _mode()
    out["decoder"] = {
        "cpu": "preview_decoder.py (CPU 独立进程)",
        "gpu": "主进程 GPU（不单独起进程）",
        "tiny": "taeh3.safetensors（旧 2D TinyVAE 即时预览）",
    }[_mode()]
    out["preview_dir"] = _PREVIEW_DIR
    return out


def _mode() -> str:
    """当前生效的预览模式：tiny（关闭步预览）/ cpu / gpu。"""
    if not _SP.get("enabled", True):
        return "tiny"
    return "gpu" if _SP.get("device") == "gpu" else "cpu"


def normalize_step_preview(raw) -> dict:
    """把前端 params.step_preview 归一成 {enabled, mp, device}。

    mp 是百万像素（与采样分辨率同口径），夹在 0.1~0.6，默认 0.4。
    旧版前端发的 scale（相对原片比例）不再使用，缺 mp 时按默认 0.4MP 处理。
    """
    raw = raw if isinstance(raw, dict) else {}
    enabled_raw = raw.get("enabled", True)
    if isinstance(enabled_raw, str):
        enabled = enabled_raw.strip().lower() not in ("false", "0", "off", "no", "")
    else:
        enabled = bool(True if enabled_raw is None else enabled_raw)
    try:
        mp = float(raw.get("mp", SP_MP_DEFAULT))
    except Exception:
        mp = SP_MP_DEFAULT
    if not math.isfinite(mp):
        mp = SP_MP_DEFAULT
    mp = max(SP_MP_MIN, min(SP_MP_MAX, round(mp, 2)))
    device = "gpu" if str(raw.get("device") or "").strip().lower() == "gpu" else "cpu"
    return {"enabled": enabled, "mp": mp, "device": device}


def bind(prompt_id=None, client_id=None) -> None:
    """提交拿到 prompt_id 之后回填：声明批次时带上，前端只认自己那一单。"""
    if prompt_id:
        _CTX["prompt_id"] = str(prompt_id)
    if client_id:
        _CTX["client_id"] = str(client_id)


def _server():
    try:
        import server
        return server.PromptServer.instance
    except Exception:
        return None


def panel_prompt_active() -> bool:
    """当前正在执行的这一单，是不是导演台面板提交的？

    守卫是**全局**接管 `latent_preview.prepare_callback` 的（ComfyUI 启动时装一次）。
    不认身份的话，任何人在画布上点一次「运行」都会走 H3 的整段解码：日志照打、
    `jp2_batch` 照发，声明里还带着面板上一单的 prompt_id —— 这就是「不在导演台
    跑也有 [H3俭朴2] 日志」的原因。ComfyUI 每执行一单都会 `reset_progress_state(
    prompt_id, ...)`，所以拿它和 `bind()` 回填的那一单比对，是最准的身份判定。
    """
    pid = str(_CTX.get("prompt_id") or "")
    if not pid or time.time() >= _FORCE_UNTIL:
        return False
    try:
        from comfy_execution.progress import get_progress_state
        current = str(getattr(get_progress_state(), "prompt_id", "") or "")
    except Exception as error:
        if "prompt_id" not in _WARNED:
            _WARNED.add("prompt_id")
            print("[H3俭朴2] 拿不到当前 prompt_id（%s）：这一单不启用实时预览" % error)
        return False
    return current == pid


def _target_sid():
    """只推给发起的那一页；那一页没连上（换标签页 / 断线重连）就广播。"""
    sid = _CTX.get("client_id")
    try:
        svr = _server()
        if sid and svr is not None and sid not in getattr(svr, "sockets", {}):
            sid = None
    except Exception:
        sid = None
    return sid


def _emit_batch(step: int, total: int, frames: int, elapsed_ms: int, mode: str) -> None:
    """在推图**之前**先声明这一批：整段几帧、第几步、解了多久。"""
    _CTX["seq"] += 1
    info = {"seq": _CTX["seq"], "step": int(step), "total": int(total),
            "frames": int(frames), "ms": int(elapsed_ms), "mode": mode,
            "prompt_id": _CTX.get("prompt_id") or ""}
    _BATCHES.append(info)
    if len(_BATCHES) > 10:
        del _BATCHES[:-10]
    server = _server()
    if server is None:
        return
    try:
        server.send_sync("jp2_batch", info, _target_sid())
    except Exception as error:
        _STATS["batch_error"] = "%s: %s" % (type(error).__name__, str(error)[:80])


def _push_preview_frames(jpegs: list[str]) -> None:
    """按 ComfyUI 原生 b_preview 二进制格式逐帧推给前端。"""
    server = _server()
    if server is None:
        return
    from protocol import BinaryEventTypes
    sid = _target_sid()
    for raw in jpegs:
        payload = struct.pack(">I", 1) + base64.b64decode(raw)   # 1 = JPEG
        server.send_sync(BinaryEventTypes.PREVIEW_IMAGE, payload, sid)


# ============================================================================
# 旧模式：taeh3.safetensors（kjnodes/CRT-Nodes 的 2D TinyVAE 即时预览）
# 关闭步预览时回到这条路径：不落盘、不起进程，主进程同步解出几十张图。
# ============================================================================

_TINY = {"state": 0, "decoder": None, "error": "", "prefix": False, "slow": 0}
#: 整段解码超过这么久（毫秒）就记一次「偏慢」，连续两次太慢就退回段头前缀，保住运行时长。
SLOW_MS = 6000


def _tiny_vae():
    """加载旧 taeh3.safetensors（2D TinyVAE 解码器），装不到就没有即时预览。"""
    if _TINY["state"]:
        return _TINY["decoder"]
    _TINY["state"] = -1
    try:
        name = "taeh3"
        if not name.endswith(".safetensors"):
            name = "%s.safetensors" % name
        try:
            from tiny_vae import load_tiny_vae_decoder
        except ImportError:
            root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            for folder in ("comfyui-kjnodes/nodes", "CRT-Nodes/py"):
                path = os.path.join(root, folder)
                if os.path.isdir(path) and path not in sys.path:
                    sys.path.insert(0, path)
            from tiny_vae import load_tiny_vae_decoder
        decoder = load_tiny_vae_decoder(name)
        if decoder is not None:
            _TINY["decoder"] = decoder
            _TINY["state"] = 1
            print("[H3俭朴2] 预览用小 VAE 就绪：%s（%d 通道，%dx 上采样）"
                  % (name, decoder.latent_channels, decoder.upscale_ratio))
    except Exception as error:
        _TINY["error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
    if _TINY["state"] != 1:
        print("[H3俭朴2] 小 VAE 不可用（%s），实时预览将无法解析（不影响采样本身）"
              % (_TINY["error"] or "加载失败"))
        _TINY["state"] = -1
    return _TINY["decoder"]


def _frame_items(frames):
    """把 decode_video 的返回值拆成逐帧张量（只按 shape[0] 取，不对 tensor 求真假）。"""
    if frames is None:
        return []
    if isinstance(frames, (list, tuple)):
        return [frame for frame in frames if frame is not None]
    try:
        return [frames[index] for index in range(int(frames.shape[0]))]
    except Exception as error:
        _STATS["tiny_error"] = "拆帧失败 %s: %s" % (type(error).__name__, str(error)[:80])
        return []


def _tiny_frames(x0):
    """用旧 2D TinyVAE 解出整段画面（一个 latent 时间格一张）。拿不到就返回空列表。"""
    decoder = _tiny_vae()
    if decoder is None:
        return []
    video = None
    for tensor in _tensors_of(x0):
        if tensor.ndim == 5 and int(tensor.shape[1]) == int(decoder.latent_channels):
            video = tensor
            break
    if video is None:
        return []

    total = int(video.shape[2])
    started = time.time()

    def run(prefix_only):
        if prefix_only:
            count = max(1, total - 1 if total > 1 else 1)
            return decoder.decode_video(video, frame_indices=list(range(count)))
        return decoder.decode_video(video)

    try:
        import torch
    except Exception as error:
        _STATS["tiny_error"] = "import: %s" % error
        return []

    frames = None
    try:
        with torch.no_grad():
            frames = run(bool(_TINY.get("prefix")))
    except Exception as error:
        # 显存被主模型占着时整段解码可能撑不住：清一次缓存再退回段头前缀。
        _TINY["error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
        try:
            import comfy.model_management as model_management
            model_management.soft_empty_cache()
        except Exception:
            pass
        try:
            with torch.no_grad():
                frames = run(True)
            _TINY["prefix"] = True
            print("[H3俭朴2] 整段预览解码失败（%s）→ 改为段头前缀" % _TINY["error"])
        except Exception as again:
            _STATS["tiny_error"] = "%s: %s" % (type(again).__name__, str(again)[:120])
            return []

    out = []
    for frame in _frame_items(frames):
        try:
            array = frame.clamp(0, 1).mul(255).round().clamp(0, 255)
            array = array.to(torch.uint8).cpu().numpy()
            out.append(Image.fromarray(array))
        except Exception as error:
            _STATS["tiny_error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
            break

    elapsed_ms = int((time.time() - started) * 1000)
    _STATS["tiny"] = _STATS.get("tiny", 0) + 1
    _STATS["tiny_ms"] = elapsed_ms
    _STATS["frames_per_step"] = len(out)
    if out:
        _STATS["tiny_error"] = ""
    if not _TINY.get("prefix"):
        if elapsed_ms > SLOW_MS:
            _TINY["slow"] = _TINY.get("slow", 0) + 1
        else:
            _TINY["slow"] = 0
        if _TINY.get("slow", 0) >= 2:
            _TINY["prefix"] = True
            print("[H3俭朴2] 整段预览解码 %dms 偏慢 → 本次运行改为只解段头前缀" % elapsed_ms)
    return out


# ============================================================================
# 步预览（开启）：TAEHV int8 精确帧数，CPU 独立进程 / GPU 主进程
# ============================================================================

def _decoder_output(line: str) -> None:
    """收到独立 CPU 进程的一行完成 JSON：声明批次 → 推图 → 记状态。"""
    try:
        info = json.loads(line)
    except Exception:
        return
    # 模式已经切走 / 这一单已换：上一条进程迟到的回包直接丢掉，别污染新单
    if _mode() != "cpu":
        return
    pid = str(info.get("prompt_id") or "")
    current = str(_CTX.get("prompt_id") or "")
    if pid and current and pid != current:
        return
    step = int(info.get("step") or 0)
    total = int(info.get("total") or 0)
    frames = int(info.get("frames") or 0)
    ms = int(info.get("decode_ms") or 0)
    _STATS["last_decode"] = "step %d/%d：%d 帧 / %dms" % (step, total, frames, ms)
    if info.get("error"):
        _STATS["failed"] += 1
        _STATS["last_error"] = str(info["error"])
        print("[H3俭朴2] 步预览解码失败（采样继续）：%s" % info["error"], flush=True)
        return
    if not frames:
        _STATS["failed"] += 1
        _STATS["last_error"] = "没有解出预览帧"
        return
    _STATS["decoded"] += frames
    _STATS["frames_per_step"] = frames
    _emit_batch(step, total, frames, ms, "cpu")
    try:
        _push_preview_frames(info.get("jpeg") or [])
    except Exception as error:
        _STATS["batch_error"] = "%s: %s" % (type(error).__name__, str(error)[:80])


def _decoder_stderr(stream) -> None:
    """把独立进程的可读日志（含耗时 / 资源释放）转发到 ComfyUI 控制台。"""
    read = getattr(stream, "readline", None)
    if read is None:
        return
    while True:
        try:
            line = read()
        except Exception:
            break
        if not line:
            break
        print(line.rstrip(), flush=True)


def _decoder_stdout(stream) -> None:
    while True:
        try:
            line = stream.readline()
        except Exception:
            break
        if not line:
            break
        if line.strip():
            _decoder_output(line)


def _start_decoder() -> None:
    """懒启动常驻 CPU 解码进程；主进程退出时 stdin 关闭，它自动结束。"""
    with _DECODER["lock"]:
        proc = _DECODER["proc"]
        if proc is not None and proc.poll() is None:
            return
        script = os.path.join(_PLUGIN_DIR, "preview_decoder.py")
        if not os.path.isfile(script):
            print("[H3俭朴2] 找不到独立解码进程 %s" % script)
            return
        proc = subprocess.Popen(
            [sys.executable, script],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            cwd=os.path.dirname(_PLUGIN_DIR),
        )
        _DECODER["proc"] = proc
        threading.Thread(target=_decoder_stdout, args=(proc.stdout,), daemon=True).start()
        threading.Thread(target=_decoder_stderr, args=(proc.stderr,), daemon=True).start()
        print("[H3俭朴2] 独立 CPU 步预览解码进程已启动（不占主进程显存）")
        # 预热：趁采样第一步还在跑，先让常驻进程把解码器加载 + 反量化好（约 8~9 秒），
        # 之后每一步直接解码，加载时间不再算进第一步的等待里（模型全程常驻复用）
        try:
            if proc.stdin is not None:
                proc.stdin.write(json.dumps({"warmup": True}) + "\n")
                proc.stdin.flush()
        except Exception:
            pass


def _stop_decoder(force: bool = False) -> None:
    """停掉独立 CPU 进程；force=True 用于切模式/关预览，不等它慢慢解完当前步。"""
    proc = _DECODER.get("proc")
    _DECODER["proc"] = None
    if proc is None:
        return
    try:
        if proc.stdin:
            proc.stdin.close()
    except Exception:
        pass
    if force:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=3)
        except Exception:
            pass
        return
    try:
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _release_gpu() -> None:
    """释放主进程 GPU 模式缓存的解码器（切到 CPU / 关闭预览时调用）。"""
    if _GPU.get("decoder") is None:
        return
    _GPU.update(vae=None, decoder=None, dtype=None)
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _preview_decoder():
    """取同级模块 preview_decoder：插件被当包加载时用相对导入，找不到再把插件目录加进 sys.path。"""
    try:
        from . import preview_decoder
        return preview_decoder
    except ImportError:
        if _PLUGIN_DIR not in sys.path:
            sys.path.insert(0, _PLUGIN_DIR)
        import preview_decoder
        return preview_decoder


def _gpu_decoder():
    """主进程 GPU 模式：按需构建并缓存 TAEHV 解码器（fp16，不单独起进程）。"""
    if _GPU.get("decoder") is not None:
        return _GPU["decoder"]
    import torch
    pd = _preview_decoder()
    if not torch.cuda.is_available():
        raise RuntimeError("当前环境没有可用的 CUDA 显卡")
    dtype = torch.float16
    vae, decoder = pd.build_taehv(device="cuda", dtype=dtype)
    _GPU.update(vae=vae, decoder=decoder, dtype=dtype)
    print("[H3俭朴2] 步预览 GPU 解码器就绪（主进程内，fp16）")
    return decoder


def _find_video_latent(x0):
    """从嵌套 latent 里挑出 H3 的 24 通道视频张量。"""
    for tensor in _tensors_of(x0):
        if getattr(tensor, "ndim", 0) == 5 and int(tensor.shape[1]) == 24:
            return tensor
    return None


def _gpu_step_preview(x0, step: int, total: int) -> None:
    """GPU 主进程模式：同步解码一步 → 落盘 latest.mp4 → 推送前端帧。"""
    video = _find_video_latent(x0)
    if video is None:
        return
    started = time.time()
    decoded = frames = None
    try:
        pd = _preview_decoder()
        with _GPU_LOCK:
            decoder = _gpu_decoder()
            mp = _SP.get("mp", SP_MP_DEFAULT)
            # 主进程里的 latent 本来就在显卡上；统一成 fp16 给解码器
            x = video[:1].to(device=next(decoder.parameters()).device,
                             dtype=next(decoder.parameters()).dtype)
            decoded = pd.decode_latent(decoder, x, mp)
        if _mode() != "gpu":
            return
        import torch
        if torch.isnan(decoded).any() or float(decoded.mean()) < 0.001:
            raise RuntimeError("解码结果是 nan 或全黑（mean=%.5f）" % float(decoded.mean()))
        decode_s = time.time() - started
        frames = pd.tensor_to_frames(decoded)
        del decoded
        decoded = None
        save_s = 0.0
        if _PREVIEW_DIR and frames:
            save_s = pd._save_mp4(frames, _PREVIEW_DIR)
        jpegs = pd._jpeg_frames(frames, TINY_EDGE)
        if _mode() != "gpu":
            return
        count = len(frames)
        _STATS["decoded"] += count
        _STATS["frames_per_step"] = count
        _STATS["last_decode"] = "step %d/%d：%d 帧 / %dms（GPU）" % (step, total, count, int(decode_s * 1000))
        w, h = frames[0].size if frames else (0, 0)
        print("[H3俭朴2] 步预览 step %d/%d：GPU 解码 %d 帧 %dx%d（%.2fMP）耗时 %.2fs，写盘 %.2fs"
              % (step, total, count, w, h, _SP.get("mp", SP_MP_DEFAULT), decode_s, save_s), flush=True)
        _emit_batch(step, total, count, int(decode_s * 1000), "gpu")
        _push_preview_frames(jpegs)
    except Exception as error:
        _STATS["failed"] += 1
        _STATS["last_error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
        if "gpu" not in _WARNED:
            _WARNED.add("gpu")
            print("[H3俭朴2] 步预览 GPU 解码失败（采样继续，可改回 CPU 模式）：%s"
                  % _STATS["last_error"], flush=True)
    finally:
        decoded = frames = None


def _clean_preview_dir(preview_dir: str, drop_latest: bool) -> None:
    """清掉上次异常中断留下的临时文件；关闭步预览时连 latest.mp4 一起清掉。"""
    if not preview_dir or not os.path.isdir(preview_dir):
        return
    for name in os.listdir(preview_dir):
        full = os.path.join(preview_dir, name)
        if not os.path.isfile(full):
            continue
        drop = (name.startswith("step_") and name.endswith(".mp4")) \
            or (name.startswith("latest.mp4.") and name.endswith(".tmp.mp4")) \
            or (drop_latest and name == "latest.mp4")
        if drop:
            try:
                os.remove(full)
            except Exception:
                pass


def arm(seconds: float = 6 * 3600, client_id=None, prompt_id=None,
        preview_dir: str = "", step_preview=None) -> None:
    """标记「面板刚提交」，并把身份、统计、落盘目录和步预览设置换成这一单的。"""
    global _FORCE_UNTIL, _PREVIEW_DIR, _SP
    _FORCE_UNTIL = time.time() + float(seconds)
    _PREVIEW_DIR = str(preview_dir or "")
    _SP = normalize_step_preview(step_preview)
    mode = _mode()

    # 身份先清掉：提交成功、bind() 回填本单 prompt_id 之前，守卫对任何采样都不生效，
    # 免得把上一单的 id 用在这段时间里别人跑的采样上。
    _CTX["prompt_id"] = str(prompt_id) if prompt_id else None
    _CTX["client_id"] = str(client_id) if client_id else None
    # 统计归零：decoded/failed 这些是「这一单」的累计，不是开机以来所有采样的和
    for key in ("decoded", "failed", "save_error", "last_decode", "last_error",
                "tiny", "tiny_ms", "frames_per_step"):
        _STATS[key] = "" if key.endswith("error") or key == "last_decode" else 0
    _STATS["tiny_error"] = ""

    # 切模式：CPU 才起独立进程；GPU / 关闭模式杀掉遗留进程、释放主进程 GPU 解码器
    if mode == "cpu":
        _release_gpu()
    else:
        _stop_decoder(force=True)
        if mode != "gpu":
            _release_gpu()

    # 清临时文件；关闭步预览时把 latest.mp4 也清掉（卡片随文件存在性消失）
    _clean_preview_dir(_PREVIEW_DIR, drop_latest=(mode == "tiny"))
    # 清掉上一次异常中断留下的临时 .pt，只删自己生成的目录
    latent_dir = os.path.join(_PREVIEW_DIR, "_latent") if _PREVIEW_DIR else ""
    if latent_dir and os.path.isdir(latent_dir):
        for name in os.listdir(latent_dir):
            if name.endswith(".pt"):
                try:
                    os.remove(os.path.join(latent_dir, name))
                except Exception:
                    pass

    if mode == "tiny":
        # 旧模式每次从面板提交先试整段解码
        _TINY["prefix"] = False
        _TINY["slow"] = 0
    elif mode == "cpu":
        _start_decoder()


def disarm() -> None:
    global _FORCE_UNTIL
    _FORCE_UNTIL = 0.0
    _CTX["prompt_id"] = None
    _stop_decoder(force=True)
    _release_gpu()


def _tensors_of(x0):
    if getattr(x0, "is_nested", False):
        return list(x0.tensors)
    if isinstance(x0, (list, tuple)):
        return list(x0)
    return [x0]


def _submit_latent(x0, step: int, total: int) -> None:
    """挑出 24 通道视频 latent，存成临时 .pt，发给独立 CPU 进程；立即返回。"""
    if not _PREVIEW_DIR:
        return
    if _mode() != "cpu":
        return
    import torch
    video = _find_video_latent(x0)
    if video is None:
        return
    latent_dir = os.path.join(_PREVIEW_DIR, "_latent")
    os.makedirs(latent_dir, exist_ok=True)
    latent_path = os.path.join(latent_dir, "step_%02d.pt" % step)
    # fp16 存盘约 4MB，解码进程在 CPU 上再转 fp32；主线程只做这一次轻量拷贝
    torch.save(video[:1].detach().to(device="cpu", dtype=torch.float16), latent_path)
    task = {"latent": latent_path, "step": step, "total": total,
            "preview_dir": _PREVIEW_DIR, "tiny_edge": TINY_EDGE,
            "mp": _SP.get("mp", SP_MP_DEFAULT),
            "prompt_id": _CTX.get("prompt_id") or ""}
    with _DECODER["lock"]:
        proc = _DECODER["proc"]
        if proc is None or proc.poll() is not None or proc.stdin is None:
            raise RuntimeError("独立 CPU 解码进程未运行")
        proc.stdin.write(json.dumps(task, ensure_ascii=False) + "\n")
        proc.stdin.flush()


def install_preview_guard() -> None:
    try:
        import latent_preview
        import comfy.utils
    except Exception as error:  # 极端情况下（组件被裁剪）跳过即可
        print("[H3俭朴2] 预览兜底未安装：%s" % error)
        return

    atexit.register(_stop_decoder)

    # ---- 接管 prepare_callback --------------------------------------------
    if getattr(latent_preview.prepare_callback, "_jp2_patched", False):
        return
    original_prepare = latent_preview.prepare_callback

    def prepare_callback(model, steps, x0_output_dict=None):
        # 别的工作流 / 别人在画布上点的运行：整个交回 ComfyUI 原生预览，
        # 不做整段解码、不推 jp2_batch、也不打 [H3俭朴2] 的心跳日志。
        if not panel_prompt_active():
            return original_prepare(model, steps, x0_output_dict)
        # 同一单里还会跑别的采样器（如 PIKA 的 RelayVSR 1 步放大，latent 48 通道），
        # TAEHV 只认 H3 的 24 通道视频 latent；其它模型别去硬解，也不交回原生预览
        # （原生会推一张色块，前端会把它当采样预览），只保留进度条。
        latent_format = getattr(getattr(model, "model", None), "latent_format", None)
        if getattr(latent_format, "taesd_decoder_name", None) != "taeh3":
            pbar = comfy.utils.ProgressBar(steps)

            def passthrough(step, x0, x, total_steps):
                if x0_output_dict is not None:
                    x0_output_dict["x0"] = x0
                pbar.update_absolute(step + 1, total_steps, None)

            return passthrough
        pbar = comfy.utils.ProgressBar(steps)
        # 采样一启动就先声明「0/steps」：这一步还没跑完，画面是空的，进度就该是 0/N。
        total_steps = int(steps or 0)
        if total_steps > 1:
            _emit_batch(0, total_steps, 0, 0, _mode())

        def callback(step, x0, x, total_steps):
            nonlocal warned
            if x0_output_dict is not None:
                x0_output_dict["x0"] = x0
            mode = _mode()
            # 最后一步（如 PIKA 6 步的第 6 步）跑完马上就是正式 VAE 解码出成片，
            # 步预览已经没有意义：不再解码，只更新进度条。总步数为 1 的采样仍照常预览。
            last_step = total_steps > 1 and (step + 1) >= total_steps
            if mode == "cpu":
                if last_step:
                    pbar.update_absolute(step + 1, total_steps, None)
                    return
                # 只存 latent、发任务，不在这里解码：采样立刻往下走
                try:
                    _submit_latent(x0, step + 1, total_steps)
                except Exception as error:
                    _STATS["failed"] += 1
                    _STATS["last_error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
                    if not warned:
                        warned = True
                        print("[H3俭朴2] 步预览提交失败（采样继续）：%s" % _STATS["last_error"],
                              flush=True)
                pbar.update_absolute(step + 1, total_steps, None)
                return
            if mode == "gpu":
                # 主进程内同步解码（不单独起进程），解完再往下走采样
                pbar.update_absolute(step + 1, total_steps, None)
                if not last_step:
                    _gpu_step_preview(x0, step + 1, total_steps)
                return

            # ---- 旧模式（关闭步预览）：taeh3.safetensors 2D TinyVAE ----
            frames = []
            started = time.time()
            try:
                frames = _tiny_frames(x0)
            except Exception as error:
                _STATS["tiny_error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
            elapsed_ms = int((time.time() - started) * 1000)

            payloads = []
            for image in frames:
                if max(image.size) > TINY_EDGE:
                    image = image.copy()
                    image.thumbnail((TINY_EDGE, TINY_EDGE), Image.BICUBIC)
                payloads.append(("JPEG", image, TINY_EDGE))

            if not payloads:
                _STATS["failed"] += 1
                _STATS["last_error"] = _STATS.get("tiny_error") or "没有可用 latent"
                if not warned:
                    warned = True
                    print("[H3俭朴2] 预览解析失败（采样继续，只是没有实时预览）：%s"
                          % _STATS["last_error"])
                pbar.update_absolute(step + 1, total_steps, None)
                return

            _STATS["decoded"] += len(payloads)
            _emit_batch(step + 1, total_steps, len(payloads), elapsed_ms, "tiny")
            for payload in payloads:
                pbar.update_absolute(step + 1, total_steps, payload)

        warned = False   # 失败每单只报一次，别每个采样步都刷一行
        return callback
    prepare_callback._jp2_patched = True
    latent_preview.prepare_callback = prepare_callback
    _STATS["patched"] = True
    print("[H3俭朴2] 预览守卫 v%d 已接管（步预览：CPU 独立进程 / GPU 主进程 / 关闭回旧 TinyVAE）" % VERSION)


if __name__ == "__main__":
    # 独立跑本文件等价于启解码进程；正常由 ComfyUI 加载插件时调用 install_preview_guard()
    from preview_decoder import main
    main()
