# -*- coding: utf-8 -*-
"""关键事件文件日志：写到 ComfyUI 自己的 temp 目录（ComfyUI/temp/jianpu.log）。

只记关键节点，不替代 ComfyUI 控制台；写文件失败时仍照常 print，不影响主流程。
"""

import datetime
import os
import threading

try:
    import folder_paths
    _TEMP_DIR = folder_paths.get_temp_directory()
except ImportError:      # 离线跑测试时没有 ComfyUI 上下文：插件目录往上两级就是 ComfyUI 根目录
    _TEMP_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "temp")

PATH = os.path.join(_TEMP_DIR, "jianpu.log")
_LOCK = threading.Lock()
_LIMIT = 5 * 1024 * 1024


def log(line):
    text = "%s [H3俭朴2] %s" % (datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), line)
    try:
        with _LOCK:
            os.makedirs(_TEMP_DIR, exist_ok=True)
            if os.path.exists(PATH) and os.path.getsize(PATH) > _LIMIT:
                with open(PATH, "w", encoding="utf-8"):
                    pass
            with open(PATH, "a", encoding="utf-8") as handle:
                handle.write(text + "\n")
    except OSError as error:
        print("[H3俭朴2] jianpu.log 写入失败：%s" % error)
    print(text, flush=True)   # 控制台不缓冲，日志才能按发生时刻实时刷出来
