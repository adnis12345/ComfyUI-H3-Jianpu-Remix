# -*- coding: utf-8 -*-
"""H3 俭朴 · 段落规划（外围实现）

这个文件只负责节点的「外围」：输入参数与校验。真正的分镜 / 替换调度逻辑
留在 web/js/h3_jianpu.js 里，后续往里面填即可，不用动这里的接口。

节点目前不向外部输出任何数据（RETURN_TYPES = ()）：所有参数都通过前端
面板设置并随工作流保存，等调度链定下来再决定要不要开输出口。

换算口径与 H3 导演台的二采一致：
    百万像素(MP) + 画幅比例 -> 宽高
    width  = sqrt(MP * 1e6 * (rw / rh))
    height = sqrt(MP * 1e6 / (rw / rh))
    再按 32 对齐，因为 H3 的 VAE 长边需要能被 32 整除。

画幅列表与 WAS Resolution Selector (Advanced) 完全一致，方便两个节点互换。
"""

from __future__ import annotations

import math

CATEGORY = "H3俭朴"

#: 玩法切换：动作迁移 / 人物替换。两套玩法各有自己的一采/二采契约与工作流栏，
#: 这个下拉随工作流保存，决定点一采/二采时 runner 走哪套契约、哪套底层工作流。
GAME_MODES = ("动作迁移", "人物替换")

#: 与「一采分辨率」（WAS Resolution Selector）下拉完全一致的 8 个选项。
#: 写进那个节点的字符串必须一字不差，所以这里不再放短比值（27 个），
#: 面板选什么就存什么，提交时原样落进工作流。
ASPECT_RATIOS = (
    "1:1 (Square)",
    "4:3 (Standard)",
    "3:2 (Photo)",
    "16:9 (Widescreen)",
    "21:9 (Ultrawide)",
    "3:4 (Portrait Standard)",
    "2:3 (Portrait Photo)",
    "9:16 (Portrait Widescreen)",
)

#: 宽高对齐步长。H3 latent 空间下采样 8，时间维之外的硬件友好值是 32。
SIZE_STEP = 32
MAX_EDGE = 16384

#: 分辨率上下限（百万像素）。一采/二采共用同一档天花板：2.0MP，
#: 再高显存和耗时都不划算，所以从前端输入到后端换算一律夹在这里。
MP_MIN = 0.05
MP_MAX = 2.0

#: 单段帧数必须落在 17n+5 上（H3 时序长度约束）。默认 90 = 17*5+5。
FRAME_STEP = 17
FRAME_BASE = 5
FRAME_MIN = FRAME_STEP * 1 + FRAME_BASE          # 22
FRAME_MAX = FRAME_STEP * 240 + FRAME_BASE        # 4085
FRAME_DEFAULT = FRAME_STEP * 5 + FRAME_BASE      # 90


def snap_frames(value) -> int:
    """把任意帧数吸附到最近的 17n+5，并夹在 [FRAME_MIN, FRAME_MAX]。"""
    try:
        raw = float(value)
    except (TypeError, ValueError):
        return FRAME_DEFAULT
    if raw != raw:  # NaN
        return FRAME_DEFAULT
    n = int(round((raw - FRAME_BASE) / float(FRAME_STEP)))
    snapped = n * FRAME_STEP + FRAME_BASE
    return max(FRAME_MIN, min(FRAME_MAX, snapped))



def parse_ratio(text: str) -> tuple[float, float]:
    """把 "16:9 (Widescreen)" / "16:9" / "16/9" / "2.0" 读成 (宽, 高) 两个正数。"""
    try:
        raw = str(text or "").strip().split("(", 1)[0].strip().replace("/", ":")
        if ":" in raw:
            left, right = raw.split(":", 1)
            rw, rh = float(left), float(right)
        else:
            rw, rh = float(raw), 1.0
        if rw <= 0 or rh <= 0:
            return 1.0, 1.0
        return rw, rh
    except (TypeError, ValueError):
        return 1.0, 1.0


def align_side(value: float) -> int:
    """把一个边长对齐到 SIZE_STEP 的整数倍，并夹在 [STEP, MAX_EDGE]。"""
    snapped = int(round(max(0.0, float(value)) / SIZE_STEP)) * SIZE_STEP
    return max(SIZE_STEP, min(snapped, (MAX_EDGE // SIZE_STEP) * SIZE_STEP))


def size_for_megapixels(megapixels: float, ratio_text: str) -> tuple[int, int]:
    """百万像素 + 画幅 -> 对齐后的 (宽, 高)。"""
    rw, rh = parse_ratio(ratio_text)
    pixels = max(0.000001, float(megapixels)) * 1_000_000.0
    aspect = rw / rh
    return align_side(math.sqrt(pixels * aspect)), align_side(math.sqrt(pixels / aspect))


def _mp_label(width: int, height: int) -> str:
    return "%dx%d (%.2fMP)" % (width, height, width * height / 1_000_000.0)


class H3JianpuMotion:
    """一采/二采分辨率 + 画幅 + 单段替换帧数，一次性算出可用的整数宽高。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "mode": (list(GAME_MODES), {
                    "default": "动作迁移",
                    "tooltip": "选玩法：动作迁移 / 人物替换。各自有独立的一采/二采约束与底层工作流。",
                }),
                "first_megapixels": ("FLOAT", {
                    "default": 0.4, "min": MP_MIN, "max": MP_MAX, "step": 0.05,
                    "display": "number",
                    "tooltip": "一采分辨率，单位百万像素，上限 2.0MP。H3 常用 0.3~0.4，先出小图再修。",
                }),
                "second_megapixels": ("FLOAT", {
                    "default": 1.0, "min": MP_MIN, "max": MP_MAX, "step": 0.05,
                    "display": "number",
                    "tooltip": "二采分辨率，单位百万像素，上限 2.0MP。必须让二采的实际像素严格大于一采。",
                }),
                "aspect_ratio": (list(ASPECT_RATIOS), {
                    "default": "16:9 (Widescreen)",
                    "tooltip": "画幅比例，与「一采分辨率」节点的下拉同一张表。",
                }),
                "segment_frames": ("INT", {
                    "default": FRAME_DEFAULT, "min": FRAME_MIN, "max": FRAME_MAX,
                    "step": FRAME_STEP, "display": "number",
                    "tooltip": "单段替换帧数量，必须满足 17n+5（默认 90，加减各 17 帧）。",
                }),
            },
            "optional": {
                "size_step": ([str(SIZE_STEP), "16", "64", "8"], {
                    "default": str(SIZE_STEP),
                    "tooltip": "宽高对齐步长。默认 32；想完全照搬别的节点尺寸时再改。",
                }),
            },
        }

    # 暂时不向外输出任何数据，节点只负责「设定 + 保存」。
    RETURN_TYPES = ()
    RETURN_NAMES = ()
    FUNCTION = "plan"
    CATEGORY = CATEGORY
    DESCRIPTION = ("玩法（动作迁移/人物替换）+ 一采/二采分辨率 + 画幅 + 单段替换帧数(17n+5)。"
                   "目前不输出数据，前端面板在 web/js/h3_jianpu.js。")

    def plan(self, first_megapixels, second_megapixels, aspect_ratio="16:9 (Widescreen)",
             segment_frames=FRAME_DEFAULT, size_step=str(SIZE_STEP), mode="动作迁移"):
        step = int(float(size_step or SIZE_STEP))
        rw, rh = parse_ratio(aspect_ratio)
        # 老工作流里可能存着 4MP / 8MP，这里统一夹到 2.0MP 以内，别让老值把上限绕过去
        raw_first = float(first_megapixels)
        raw_second = float(second_megapixels)
        first_mp = max(MP_MIN, min(MP_MAX, raw_first))
        second_mp = max(MP_MIN, min(MP_MAX, raw_second))
        pixels_first = first_mp * 1_000_000.0
        pixels_second = second_mp * 1_000_000.0

        def side(value: float) -> int:
            snapped = int(round(max(0.0, value) / step)) * step
            return max(step, min(snapped, (MAX_EDGE // step) * step))

        aspect = rw / rh
        first_w, first_h = side(math.sqrt(pixels_first * aspect)), side(math.sqrt(pixels_first / aspect))
        second_w, second_h = side(math.sqrt(pixels_second * aspect)), side(math.sqrt(pixels_second / aspect))

        area_first, area_second = first_w * first_h, second_w * second_h
        notes = []
        if area_second <= area_first:
            notes.append("二采需大于一采")
        if raw_first > MP_MAX or raw_second > MP_MAX:
            notes.append("分辨率上限 %.1fMP" % MP_MAX)
        if max(first_w, first_h, second_w, second_h) >= MAX_EDGE:
            notes.append("已达边长上限 %d" % MAX_EDGE)

        frames = snap_frames(segment_frames)
        summary = "%s · 一采 %s · 二采 %s · %s · 单段 %d 帧" % (
            mode, _mp_label(first_w, first_h), _mp_label(second_w, second_h),
            aspect_ratio, frames)
        if notes:
            summary = "⚠ " + "；".join(notes) + " · " + summary

        print("[H3俭朴] " + summary)
        return ()


NODE_CLASS_MAPPINGS = {"H3JianpuMotion": H3JianpuMotion}
NODE_DISPLAY_NAME_MAPPINGS = {"H3JianpuMotion": "H3 俭朴 · 动作迁移"}
