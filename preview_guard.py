# -*- coding: utf-8 -*-
"""采样预览：让 H3 这类「嵌套 latent（音视频）」也能出预览帧。

背景（都是实测出来的，不是猜的）：

1. ComfyUI 的采样预览在 `prepare_callback` 里做：每步把 `preview_bytes` 交给
   `ProgressBar.update_absolute`，非空才推 b_preview 给浏览器。
2. 它取预览图的方式写死成 `x0 = x0.tensors[0]`。H3（MiniMaxH3AV）的 latent 是
   「视频 24 通道 + 音频 32 通道」叠起来的，万一先拿到音频那个，`linear` 会抛异常，
   而异常发生在采样回调里 —— 结果就是一帧预览都没有。
3. 这个版本 `decode_latent_to_preview_image` 返回的是
   `("JPEG", PIL.Image, 分辨率)` 三元组（没编码的图），而推送侧只认字节；
   类型不对时不报错、直接不发。
4. 某些扩展（例如 CRT-Nodes 的 H3 预览接管）会把预览解码方法换掉，运行时返回空值，
   同样一声不响 —— 于是「采样在跑、预览格子永远是空的」。

所以这里接管 `prepare_callback`，做三件事：
- 嵌套 latent 逐个张量试（谁的通道数对得上就用谁），用 taeh3 小 VAE 解出整段画面；
- 解不出来这一步就不出画面（不留色系矩阵之类的降级退路），只报一次解析失败；
- 全程不抛异常，坏一帧预览绝不打断采样。

另外 `GET /h3jianpu2/preview` 可以查解码 / 失败帧数、以及最近几批的声明（每步几帧、解了多久），
用来判断「没生成」还是「没送到」。
推送前还会先发一条 `jp2_batch` 声明（seq / step / total / frames）：前端拿它定
「整段几帧」和换版边界，不去数「收到了几张图」——数出来的是传过来的张数，
混进上一步或上一段就会变成 48 这种假数。
"""

from __future__ import annotations

import time

from PIL import Image

#: 版本号会出现在 /h3jianpu2/preview 里，用来确认跑的是不是带新兜底的那份代码
VERSION = 14   # 14：预览只走 taeh3 小 VAE 一条路，解不出就不显示（每单报一次解析失败），不再有预览器/色系矩阵退路
# 13：预览解码不再打任何进度日志（累计解码/小 VAE 解出），有预览就够了；只保留解码失败的报错
# 11：采样一启动就先声明 0/N，一步没跑完时不谎报成 1/N
# 10：日志里的「17 帧」改成「17 张」，避免被当成成片帧数

_STATS = {"decoded": 0, "failed": 0, "last_error": "", "armed": False,
          "patched": False, "batch_error": ""}
#: 当前这次提交的上下文：只推给发起的那一页（sid），并带上 prompt_id 让前端自己认领
_CTX = {"client_id": None, "prompt_id": None, "seq": 0}
#: 最近几批的声明，`/h3jianpu2/preview` 里能直接看到「每步几帧、解了多久」
_BATCHES = []
_WARNED = set()
_FORCE_UNTIL = 0.0


def stats() -> dict:
    out = dict(_STATS)
    out["armed"] = time.time() < _FORCE_UNTIL
    out["prompt_active"] = panel_prompt_active()
    out["version"] = VERSION
    out["frames_per_step"] = _STATS.get("frames_per_step", 0)
    out["batches"] = list(_BATCHES)
    out["prompt_id"] = _CTX.get("prompt_id") or ""
    return out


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


def _emit_batch(step: int, total: int, frames: int, elapsed_ms: int, mode: str) -> None:
    """在推图**之前**先声明这一批：整段几帧、第几步、解了多久。

    前端拿这个当唯一口径 —— 「整段 N 帧」不再靠数收到了几张图，
    换版边界也用它（每批 seq 自增），收到几张不会被上一批/上一步混进来。
    """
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
    # 只推给发起的那一页；那一页没连上（换了标签页 / 断线重连）就广播，别把声明丢了
    sid = _CTX.get("client_id")
    try:
        if sid and sid not in getattr(server, "sockets", {}):
            sid = None
    except Exception:
        sid = None
    try:
        server.send_sync("jp2_batch", info, sid)
    except Exception as error:
        _STATS["batch_error"] = "%s: %s" % (type(error).__name__, str(error)[:80])


def arm(seconds: float = 6 * 3600, client_id=None, prompt_id=None) -> None:
    """标记「面板刚提交」，并把身份和统计都换成这一单的。"""
    global _FORCE_UNTIL
    _FORCE_UNTIL = time.time() + float(seconds)
    # 每次从面板提交都先试整段解码（新的一次运行，显存状态可能比上次空闲）
    _TINY["prefix"] = False
    _TINY["slow"] = 0
    # 身份先清掉：提交成功、bind() 回填本单 prompt_id 之前，守卫对任何采样都不生效，
    # 免得把上一单的 id 用在这段时间里别人跑的采样上。
    _CTX["prompt_id"] = str(prompt_id) if prompt_id else None
    _CTX["client_id"] = str(client_id) if client_id else None
    # 统计归零：decoded/failed 这些是「这一单」的累计，不是开机以来所有采样的和
    for key in ("decoded", "failed", "tiny"):
        _STATS[key] = 0


def disarm() -> None:
    global _FORCE_UNTIL
    _FORCE_UNTIL = 0.0
    _CTX["prompt_id"] = None


def _tensors_of(x0):
    if getattr(x0, "is_nested", False):
        return list(x0.tensors)
    if isinstance(x0, (list, tuple)):
        return list(x0)
    return [x0]


_TINY = {"state": 0, "decoder": None, "error": "", "prefix": False, "slow": 0}
#: 预览帧的边长上限：面板上的大预览是 728 宽 × 300 高，720 够用又不至于把带宽吃光
TINY_EDGE = 720
#: 整段解码超过这么久（毫秒）就记一次「偏慢」，连续两次太慢就退回段头前缀，保住运行时长。
#: 门槛别调太低：一次采样 20s 上下，解 2s 换「整段全帧」是值得的；
#: 只有解到 6s 才说明这一段太长，宁可少看尾巴也别拖住采样。
SLOW_MS = 6000


def _tiny_vae():
    """加载 tiny VAE 解码器（taeh3），把它当作「预览专用小 VAE」。

    核心的 TAESD 分支建不出这个 96 宽 / 4 次上采样的解码器（core 的 Decoder 写死 64 宽 3 次），
    所以借 kjnodes 里那份能按 checkpoint 反推结构的加载器；装不到就没有实时预览。
    """
    if _TINY["state"]:
        return _TINY["decoder"]
    _TINY["state"] = -1
    try:
        import os
        import sys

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
    """把 decode_video 的返回值拆成逐帧张量。

    ⚠ 这里踩过一次坑：`decode_video` 返回的是 `[n, H, W, 3]` 的 **tensor**，不是 list。
    写成 `for frame in (frames or [])` 时，`frames or []` 会先对 tensor 求真假，
    直接抛 `Boolean value of Tensor with more than one value is ambiguous` ——
    整段解码白做，回落到色系矩阵只剩一张静态图（面板上就是「只有一个图片」）。
    所以只按 shape[0] 逐个取，不对 tensor 做任何布尔判断。
    """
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
    """用 tiny VAE 解出**整段**的画面（一个 latent 时间格一张）。拿不到就返回空列表。

    ⚠ `taeh3.safetensors` 加载出来是 **TinyVAEDecoder**（二维 TAE：16x 空间上采样，
    没有时间上采样层），不是 TAEHV。所以一个 latent 时间格只能解一张图：
    17 格 → 17 张，覆盖整段（每张代表原片三四帧）。它做不出 TAEHV 那条
    「5 个 token 折 17 像素帧」的逐帧展开，别再按那个公式算帧数。
    代价约 0.4~1.2 秒/步；连续两次超过 SLOW_MS 就退回段头前缀（少一张），
    宁可少看尾巴，也不让预览拖慢整段生成。
    """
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
            # 保护模式：解码器状态顺着时间往前串，只能从头部切一段前缀（快路径）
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
        frames = run(bool(_TINY.get("prefix")))
    except Exception as error:
        # 显存被主模型占着时整段解码可能撑不住：清一次缓存再退回段头前缀。
        # 有连续画面看，也比直接退成一张色块强。
        _TINY["error"] = "%s: %s" % (type(error).__name__, str(error)[:120])
        try:
            import comfy.model_management as model_management
            model_management.soft_empty_cache()
        except Exception:
            pass
        try:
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
        _STATS["tiny_error"] = ""      # 这一轮解出来了，别让上一次的报错留在自检里误导
    if not _TINY.get("prefix"):
        if elapsed_ms > SLOW_MS:
            _TINY["slow"] = _TINY.get("slow", 0) + 1
        else:
            _TINY["slow"] = 0
        if _TINY.get("slow", 0) >= 2:
            _TINY["prefix"] = True
            print("[H3俭朴2] 整段预览解码 %dms 偏慢 → 本次运行改为只解段头前缀" % elapsed_ms)
    return out


def install_preview_guard() -> None:
    try:
        import latent_preview
        import comfy.utils
    except Exception as error:  # 极端情况下（组件被裁剪）跳过即可
        print("[H3俭朴2] 预览兜底未安装：%s" % error)
        return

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
        # 小 VAE 只认 H3 的 24 通道视频 latent；其它模型别去硬解，也不交回原生预览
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
        # 不声明的话，前端要等第一步的批次才知道 N，中间这段时间状态栏没有步号。
        total_steps = int(steps or 0)
        if total_steps > 1:
            _emit_batch(0, total_steps, 0, 0, "tiny")

        def callback(step, x0, x, total_steps):
            nonlocal warned
            if x0_output_dict is not None:
                x0_output_dict["x0"] = x0

            # 唯一路径：tiny VAE 解出一串真画面（画质接近成片，能连成小视频）。
            # 没有退路 —— 解不出来这一步就不出画面，只报一次解析失败。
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
            # 先声明这一批（几帧、第几步），前端据此定角标和换版，再逐帧推图
            _emit_batch(step + 1, total_steps, len(payloads), elapsed_ms, "tiny")
            # 同一采样步的多帧按顺序推下去，前端收齐后按 6fps 循环播放（一帧=一个 latent
            # 时间格、代表原片约 3 帧，6fps 才≈原速），看起来就是小视频
            for payload in payloads:
                pbar.update_absolute(step + 1, total_steps, payload)

        warned = False   # 解析失败每单只报一次，别每个采样步都刷一行
        return callback
    prepare_callback._jp2_patched = True
    latent_preview.prepare_callback = prepare_callback
    _STATS["patched"] = True
    print("[H3俭朴2] 预览守卫 v%d 已接管（整段解码 + 每批声明帧数）" % VERSION)
