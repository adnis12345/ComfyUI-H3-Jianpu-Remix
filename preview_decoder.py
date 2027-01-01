# -*- coding: utf-8 -*-
"""TAEHV H3 步预览解码器（供独立 CPU 进程与主进程 GPU 模式共用）。

两种运行方式：
1. 独立 CPU 进程（默认）：由 preview_guard.py 用 ComfyUI 的 Python 启动，常驻等待任务；
   主进程每完成一个采样步，就把 24 通道视频 latent 存成临时 .pt，再往本进程 stdin
   写一行 JSON：
       {"latent": "绝对路径", "step": 1, "total": 6, "mp": 0.4,
        "preview_dir": "...", "tiny_edge": 720}
2. 主进程 GPU 模式：preview_guard.py 直接 import 本文件的 build_taehv /
   decode_latent / tensor_to_frames / _save_mp4，用同一套解码与落盘逻辑，不另起进程。

独立进程按顺序做四件事，绝不与主采样抢显存：
1. CPU 上加载 taeh3_decoder_int8.safetensors（TAEHV H3，精确帧数），按全尺寸 latent
   解码整段，再把输出空间维缩小到 mp（百万像素）（时间维/帧数不变）；
2. 立刻把模型、输入、输出张量、PIL 帧全部 del + gc.collect() 释放；
3. 写 <preview_dir>/latest.mp4（24fps、无音轨、原子覆盖；只留最新一版，与实时预览同口径）；
4. 把缩略 JPEG 帧（base64）随完成 JSON 从 stdout 回传，供主进程推给前端实时预览。

日志走 stderr（主进程转发到 ComfyUI 控制台），stdout 只走 JSON 协议，互不干扰。
主进程关闭 stdin（ComfyUI 退出）时本进程读到 EOF 自动结束，不留孤儿进程。
"""

from __future__ import annotations

import base64
import gc
import io
import json
import logging
import math
import os
import subprocess
import sys
import time
import uuid

TAEHV_APPROX = "taeh3_decoder_int8.safetensors"
PREVIEW_FPS = 24
#: 步预览分辨率用百万像素（MP）表示，和采样分辨率同口径；默认 0.4MP，最高 0.6MP
MP_MIN = 0.1
MP_MAX = 0.6
MP_DEFAULT = 0.4
#: TAEHV H3 的输出像素 / latent 格倍率（patch_size 2 × 三次 2× 上采样 = 16）
H3_UPSCALE = 16


def _rss_mb():
    """当前进程常驻内存（MB），用来在日志里核对「解码后资源确实释放了」。"""
    try:
        import psutil
        return round(psutil.Process().memory_info().rss / (1024 * 1024), 1)
    except Exception:
        return None


def _ffmpeg_exe():
    """复用主程序里已经实测可用的 ffmpeg 查找逻辑。"""
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import runner
    return runner._ffmpeg_exe()


def _save_mp4(frames, folder: str) -> float:
    """把整段帧写成 latest.mp4（先写临时文件再原子覆盖），返回耗时秒。

    不认段号、不带步号：和实时预览一样只留最新一版，下一步直接覆盖这一步。
    """
    started = time.time()
    exe = _ffmpeg_exe()
    if not exe:
        raise RuntimeError("找不到能用的 ffmpeg")
    os.makedirs(folder, exist_ok=True)
    dst = os.path.join(folder, "latest.mp4")
    tmp = "%s.%s.tmp.mp4" % (dst, uuid.uuid4().hex[:6])
    w, h = frames[0].size
    args = [
        exe, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", "%dx%d" % (w, h), "-r", str(PREVIEW_FPS),
        "-i", "pipe:0", "-an",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp,
    ]
    proc = subprocess.Popen(args, stdin=subprocess.PIPE,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        for frame in frames:
            proc.stdin.write(frame.tobytes())
        proc.stdin.close()
        err = proc.stderr.read().decode("utf-8", "replace")
        code = proc.wait(timeout=180)
    except Exception:
        proc.kill()
        proc.wait(timeout=10)
        raise
    if code != 0:
        raise RuntimeError("ffmpeg rc=%d: %s" % (code, err.strip()[:200]))
    os.replace(tmp, dst)
    return time.time() - started


def _jpeg_frames(frames, tiny_edge: int):
    """给前端推的缩略 JPEG（base64），落盘仍是当前解码分辨率。"""
    from PIL import Image
    out = []
    for image in frames:
        if tiny_edge and max(image.size) > tiny_edge:
            image = image.copy()
            image.thumbnail((tiny_edge, tiny_edge), Image.BICUBIC)
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=75)
        out.append(base64.b64encode(buf.getvalue()).decode("ascii"))
    return out


def normalize_mp(value) -> float:
    """步预览分辨率（百万像素）夹在 0.1~0.6；非法值回默认 0.4。"""
    try:
        mp = float(value)
    except Exception:
        return MP_DEFAULT
    if mp != mp:      # NaN
        return MP_DEFAULT
    return max(MP_MIN, min(MP_MAX, round(mp, 2)))


def mp_to_scale(mp: float, latent_h: int, latent_w: int) -> float:
    """目标百万像素 → latent 空间缩放比例（不放大，最高 1.0）。

    原片像素 = latent 格数 × 16；面积比 = mp / 原片MP，边长比取平方根。
    例：640×1152（0.737MP）设 0.4MP → scale≈0.737 → 全尺寸解出后再缩到 472×848 ≈ 0.40MP。
    """
    mp = normalize_mp(mp)
    src_px = (int(latent_h) * H3_UPSCALE) * (int(latent_w) * H3_UPSCALE)
    if src_px <= 0:
        return 1.0
    scale = math.sqrt(mp * 1000000.0 / float(src_px))
    return max(0.05, min(1.0, scale))


def scale_output(out, scale: float = 1.0):
    """把全尺寸解码输出 [B, 3, T, H, W] 的空间维按比例缩小（时间维/帧数不动）。

    必须全尺寸解码后再缩输出：TAEHV 是在全尺寸 latent 上训练的，先缩 latent 会把高频
    平均掉、画面发糊。用 bicubic + antialias（107 帧 1072p→0.4MP 约 0.4s CPU）；
    按时间块分段缩，避免 fp32 全尺寸中间张量把内存峰值拉高。
    """
    import torch
    import torch.nn.functional as F
    scale = float(scale)
    if scale >= 0.999:
        return out
    h, w = int(out.shape[-2]), int(out.shape[-1])
    # 宽高取偶数，ffmpeg yuv420p 要求
    th = max(2, int(round(h * scale)) // 2 * 2)
    tw = max(2, int(round(w * scale)) // 2 * 2)
    if th == h and tw == w:
        return out
    frames = int(out.shape[2])
    result = torch.empty((frames, out.shape[1], th, tw), dtype=torch.float32)
    for i in range(0, frames, 16):
        chunk = out[0, :, i:i + 16].permute(1, 0, 2, 3).contiguous()
        if chunk.dtype != torch.float32:
            chunk = chunk.float()
        result[i:i + 16] = F.interpolate(chunk, size=(th, tw), mode="bicubic", antialias=True)
    return result.permute(1, 0, 2, 3).unsqueeze(0)


def decode_latent(decoder, x, mp: float = MP_DEFAULT):
    """全尺寸解码出 [1, 3, T, H, W]，再把输出空间维缩小到目标 MP（帧数不变）。"""
    import torch
    scale = mp_to_scale(mp, int(x.shape[-2]), int(x.shape[-1]))
    # 主进程存的是 fp16，解码器权重可能是 fp32/fp16，类型必须一致
    x = x.to(dtype=next(decoder.parameters()).dtype, device=next(decoder.parameters()).device)
    with torch.no_grad():
        out = decoder.decode(x)
    return scale_output(out, scale)


def load_taehv_state() -> dict:
    """加载 taeh3_decoder_int8.safetensors 并反量化 int8 权重为浮点。"""
    import comfy.utils
    import folder_paths
    path = folder_paths.get_full_path("vae_approx", TAEHV_APPROX)
    if path is None:
        raise RuntimeError("models/vae_approx 里找不到 %s" % TAEHV_APPROX)
    sd = comfy.utils.load_torch_file(path)
    # int8 权重必须与同名的 *_weight_scale 相乘还原成浮点，否则卷积值爆掉、
    # 解码输出全是 nan，转成 uint8 后整段视频全黑。scale 是逐输出通道的。
    for key in list(sd):
        if key.endswith(".weight_scale"):
            weight_key = key[:-len("_scale")]
            weight = sd.get(weight_key)
            scale = sd[key]
            if weight is None or scale.ndim != 1 or scale.shape[0] != weight.shape[0]:
                continue
            sd[weight_key] = weight.float() * scale.float().reshape(
                -1, *([1] * (weight.ndim - 1)))
            del sd[key]
    return sd


def build_taehv(device: str = "cpu", dtype=None):
    """构建 TAEHV H3 解码器并放到目标设备，返回 (vae, decoder)。

    VAE 构造器走 ModelPatcher 延迟加载，权重默认留在 offload 设备；GPU 模式必须
    再把 decoder 搬到目标设备，否则直接调 decoder.decode 会报权重/输入设备不一致。
    """
    import torch
    from comfy.sd import VAE
    sd = load_taehv_state()
    if dtype is None:
        dtype = torch.float32 if str(device) == "cpu" else torch.float16
    vae = VAE(sd, device=device, dtype=dtype)
    decoder = vae.first_stage_model
    if not getattr(decoder, "is_h3", False):
        raise RuntimeError("%s 不是 H3 24 通道 TAEHV 解码器" % TAEHV_APPROX)
    # 动态显存下 VAE 用 assign 把反量化后的 fp32 权重原样装进 decoder，而没被权重覆写的
    # encoder 仍是目标 dtype；只转设备不转 dtype 会出现「输入 fp16、权重 fp32」报错，
    # 所以这里整体转到目标设备和 dtype（CPU 模式 float32，GPU 模式 fp16）。
    decoder.to(device=device, dtype=dtype)
    return vae, decoder


def tensor_to_frames(decoded):
    """[1, 3, T, H, W] 浮点张量 → PIL Image 列表（RGB）。"""
    import torch
    from PIL import Image
    array = decoded[0].clamp(0, 1).mul(255).round().clamp(0, 255)
    array = array.to(torch.uint8).movedim(0, -1).cpu().numpy()   # [T, H, W, 3]
    frames = [Image.fromarray(array[i]) for i in range(array.shape[0])]
    del array
    return frames


#: 解码器常驻缓存：常驻进程里模型只加载 + int8 反量化一次（首次约 8~9 秒，主要含
#: import 初始化），之后每一步直接复用；输入/输出张量与中间帧仍然每步释放。
_DECODER_CACHE = {"vae": None, "decoder": None}


def cached_decoder():
    """取进程内常驻的 CPU 解码器；第一次调用才加载并反量化权重。"""
    if _DECODER_CACHE["decoder"] is not None:
        return _DECODER_CACHE["vae"], _DECODER_CACHE["decoder"]
    import torch
    t0 = time.time()
    vae, decoder = build_taehv(device="cpu", dtype=torch.float32)
    _DECODER_CACHE["vae"] = vae
    _DECODER_CACHE["decoder"] = decoder
    print("[H3俭朴2] 步预览解码器常驻就绪（首次加载 + 反量化 %.2fs，之后各步复用）"
          % (time.time() - t0), file=sys.stderr, flush=True)
    return vae, decoder


def handle_task(task: dict) -> dict:
    """解码一步（独立 CPU 进程）：CPU 解码 → 释放资源 → 落盘 → 回传前端帧。"""
    import torch

    step = int(task.get("step") or 0)
    total = int(task.get("total") or 0)
    latent_path = str(task.get("latent") or "")
    preview_dir = str(task.get("preview_dir") or "")
    tiny_edge = int(task.get("tiny_edge") or 720)
    mp = normalize_mp(task.get("mp", MP_DEFAULT))
    prompt_id = str(task.get("prompt_id") or "")

    result = {"step": step, "total": total, "frames": 0, "prompt_id": prompt_id,
              "mp": mp, "decode_ms": 0, "save_ms": 0, "release_ms": 0,
              "rss_before": _rss_mb(), "rss_after": None,
              "jpeg": [], "error": ""}
    rss_peak = None
    decoder = vae = sd = x = decoded = array = frames = None
    try:
        t0 = time.time()
        x = torch.load(latent_path, map_location="cpu", weights_only=True)
        # 模型常驻复用，不再每步重新加载/反量化（省掉每步约 8~9 秒的加载时间）
        vae, decoder = cached_decoder()
        decoded = decode_latent(decoder, x, mp)     # [1, 3, T, H, W]
        # 兜底：反量化缺失 / latent 数值异常时会解出 nan 或全黑，别再静默写出黑片
        if torch.isnan(decoded).any() or float(decoded.mean()) < 0.001:
            raise RuntimeError("解码结果是 nan 或全黑（mean=%.5f）" % float(decoded.mean()))
        decode_s = time.time() - t0
        result["decode_ms"] = int(decode_s * 1000)
        rss_peak = _rss_mb()

        # 解码一结束就释放输入/输出张量：模型常驻缓存不释放（只加载一次），
        # 大块的输入/输出/中间帧仍每步清干净，常驻进程内存不会逐段累积
        t_rel = time.time()
        del x
        x = None
        frames = tensor_to_frames(decoded)
        del decoded
        decoded = None
        gc.collect()
        result["release_ms"] = int((time.time() - t_rel) * 1000)

        result["frames"] = len(frames)
        if frames:
            result["width"], result["height"] = frames[0].size
        if preview_dir:
            result["save_ms"] = int(_save_mp4(frames, preview_dir) * 1000)
        result["jpeg"] = _jpeg_frames(frames, tiny_edge)
    except Exception as error:
        result["error"] = "%s: %s" % (type(error).__name__, str(error)[:200])
    finally:
        # 无论成功失败，都把这一轮剩下的大对象全部清干净
        decoder = vae = sd = x = decoded = array = frames = None
        gc.collect()
        result["rss_after"] = _rss_mb()
        try:
            if latent_path and os.path.isfile(latent_path):
                os.remove(latent_path)
        except Exception:
            pass

    # 打印解码耗时 + 资源释放情况（stderr 由主进程转发到 ComfyUI 控制台）
    if result["error"]:
        print("[H3俭朴2] 步预览 step %d/%d CPU 解码失败：%s（耗时 %dms）"
              % (step, total, result["error"], result["decode_ms"]),
              file=sys.stderr, flush=True)
    else:
        rss = ("，RSS %s→%s MB（峰值 %s MB）"
               % (result["rss_before"], result["rss_after"], rss_peak)) \
            if result["rss_before"] is not None else ""
        size = (" %dx%d" % (result["width"], result["height"])) if result.get("width") else ""
        print("[H3俭朴2] 步预览 step %d/%d：CPU 解码 %d 帧%s（%.2fMP）耗时 %.2fs，"
              "写盘 %.2fs，资源释放 %dms%s"
              % (step, total, result["frames"], size, mp, result["decode_ms"] / 1000.0,
                 result["save_ms"] / 1000.0, result["release_ms"], rss),
              file=sys.stderr, flush=True)
    return result


def main() -> None:
    # 独立进程里压掉 VAE 只有 decoder（没有 encoder）刷出的 Missing VAE keys 警告。
    # 注意放在 main() 里而不是模块顶层：主进程 GPU 模式 import 本文件时不能动全局日志级别。
    logging.getLogger().setLevel(logging.ERROR)
    print("[H3俭朴2] 独立 CPU 步预览解码进程就绪（%s）" % TAEHV_APPROX,
          file=sys.stderr, flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            task = json.loads(line)
            # 预热指令：面板刚提交任务、还在采样第一步时，先把解码器加载好（约 8~9 秒），
            # 这样第一步采样跑完时直接解码，不把加载时间算进第一步的等待里
            if task.get("warmup"):
                t_warm = time.time()
                cached_decoder()
                print("[H3俭朴2] 步预览解码器预热完成（%.2fs）"
                      % (time.time() - t_warm), file=sys.stderr, flush=True)
                continue
            out = handle_task(task)
        except Exception as error:
            out = {"step": 0, "total": 0, "frames": 0, "jpeg": [],
                   "error": "%s: %s" % (type(error).__name__, str(error)[:200])}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
