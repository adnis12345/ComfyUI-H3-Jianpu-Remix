# -*- coding: utf-8 -*-
"""让上游 H3SaveConditioning 把条件缓存写进这张原片自己的 cache/h3_cond_cache。

上游节点（ComfyUI-H3-Conditioning-Cache）把保存目录写死在
`<output>/h3_cond_cache`，只暴露一个文件名输入；读取节点 H3LoadConditioning
倒是支持 `cache_dir`。导演台要求一采写的 .pt 和二采读的 .pt 都落在
`<原片目录>/cache/h3_cond_cache/`，否则整包搬项目时条件缓存会掉队。

这里不改上游文件，只在上游节点加载后给它打补丁：
    * 把 `cache_dir` 补进 INPUT_TYPES——ComfyUI 只把声明过的输入传给节点，
      不声明的话提交时写进 prompt 也会被丢掉；
    * `save` 里取走 `cache_dir`（绝对路径，由 runner/workspace 写入），
      保存期间把模块里的 `_cache_dir()` 临时指向这个目录；
    * 没传 `cache_dir` 时保持上游原行为（写公共 output/h3_cond_cache）。

用线程局部变量而不是全局变量：ComfyUI 可能在不同线程里跑不同的 prompt，
每个保存调用只影响自己这一次。
"""

from __future__ import annotations

import os
import sys
import threading

_LOCK = threading.Lock()
_LOCAL = threading.local()
_INSTALLED = False
_REASON = ""


def _node_class(name: str):
    try:
        import nodes
    except Exception:
        return None
    try:
        return nodes.NODE_CLASS_MAPPINGS.get(name)
    except Exception:
        return None


def _module_of(cls):
    module = sys.modules.get(getattr(cls, "__module__", ""))
    if module is not None:
        return module
    for module in list(sys.modules.values()):
        if module is not None and getattr(module, "H3SaveConditioning", None) is cls:
            return module
    return None


def install() -> bool:
    """给 H3SaveConditioning 打补丁；上游没装 / 结构不认识就返回 False。"""
    global _INSTALLED, _REASON
    with _LOCK:
        cls = _node_class("H3SaveConditioning")
        if cls is None:
            _REASON = "没找到 H3SaveConditioning 节点"
            return False
        module = _module_of(cls)
        if module is None or not hasattr(module, "_cache_dir"):
            _REASON = "找不到上游模块的 _cache_dir"
            return False
        if getattr(cls, "_jianpu_cond_path_patched", False):
            _INSTALLED = True
            return True

        original_cache_dir = module._cache_dir
        original_save = cls.save
        original_input_types = getattr(cls, "INPUT_TYPES", None)

        def cache_dir():
            override = getattr(_LOCAL, "path", None)
            if override:
                os.makedirs(override, exist_ok=True)
                return override
            return original_cache_dir()

        def save(self, *args, **kwargs):
            requested = kwargs.pop("cache_dir", None)
            previous = getattr(_LOCAL, "path", None)
            path = str(requested or "").strip()
            _LOCAL.path = path or None
            try:
                return original_save(self, *args, **kwargs)
            finally:
                _LOCAL.path = previous

        if callable(original_input_types):
            @classmethod
            def input_types(cls_):
                data = original_input_types()
                optional = data.setdefault("optional", {})
                optional.setdefault("cache_dir", ("STRING", {
                    "default": "",
                    "tooltip": "导演台写入：这张原片的条件缓存目录（绝对路径）。",
                }))
                return data

            cls.INPUT_TYPES = input_types

        module._cache_dir = cache_dir
        cls.save = save
        cls._jianpu_cond_path_patched = True
        _INSTALLED = True
        _REASON = ""
        print("[H3俭朴2] 条件缓存目录接管完成：H3SaveConditioning 支持 cache_dir")
        return True


def installed() -> bool:
    return _INSTALLED


def reason() -> str:
    return _REASON
