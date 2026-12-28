# -*- coding: utf-8 -*-
"""ComfyUI-H3-Jianpu-Remix

只注册节点与几条本地路由，不改动 ComfyUI 本体。前端在 ./web/js/ 下。

路由（都挂在 ComfyUI 自己的 aiohttp 上）：
    GET  /h3jianpu2/contract  契约自检：模板在不在、节点标题对不对
    POST /h3jianpu2/plan      试算：返回打完补丁的 prompt，不排队
    POST /h3jianpu2/run       按契约注入素材/参数，提交执行
    POST /h3jianpu2/depth     用面板上的原片跑一遍用户的深度工作流
    GET  /h3jianpu2/depth     问深度生成好了没，好了把文件搬进 input
    POST /h3jianpu2/mask      用面板上的原片跑一遍用户的遮罩工作流（SAM3 跟踪）
    GET  /h3jianpu2/mask      问遮罩生成好了没，好了把黑、绿两个文件搬进 input
    GET  /h3jianpu2/wf/list   工作流仓库：有哪些、当前用哪个、校验过没过
    GET  /h3jianpu2/wf/get    取一份画布 json（前端拿去 graphToPrompt 转 API）
    POST /h3jianpu2/wf/import 导入：画布 + 自动生成的 API，校验后落盘并生成契约
    POST /h3jianpu2/wf/active 切换当前使用的工作流
    POST /h3jianpu2/wf/delete 删除一套工作流（画布 / API / 契约一起删）
    GET  /h3jianpu2/wf/check  体检：绑定、候选、依赖
    POST /h3jianpu2/project   项目：新建 / 打开 / 存 / 列表 / 扫描导入 / 导入
                              （落盘 output/jianpu2/<项目名>/project.json）
    POST /h3jianpu2/source-24fps   上传即转 24fps 源片（ComfyUI / Tela / 比较 / 帧数共用）
"""

from . import jlog
from .nodes import NODE_CLASS_MAPPINGS, NODE_DISPLAY_NAME_MAPPINGS

jlog.log("插件加载，关键事件日志：%s" % jlog.PATH)

WEB_DIRECTORY = "./web"

try:
    from .cond_cache_path import install as install_cond_cache_path

    install_cond_cache_path()   # 上游可能还没加载；没成也无妨，提交前会再试
except Exception:
    pass

try:
    from .preview_guard import install_preview_guard

    install_preview_guard()
except Exception as _error:  # 预览兜底失败也不该拖垮节点加载
    print("[H3俭朴2] 预览兜底安装失败：%s" % _error)

try:
    from .runner import register_routes

    register_routes()
except Exception as _error:  # 路由注册失败不该拖垮节点加载
    print("[H3俭朴2] 路由注册失败：%s" % _error)

try:
    from .depth_runner import register_routes as register_depth_routes

    register_depth_routes()
except Exception as _error:  # 深度一键生成只是附加功能，坏了不影响主线
    print("[H3俭朴2] 深度路由注册失败：%s" % _error)

try:
    from .mask_runner import register_routes as register_mask_routes

    register_mask_routes()
except Exception as _error:  # 遮罩一键生成也是附加功能
    print("[H3俭朴2] 遮罩路由注册失败：%s" % _error)

try:
    from .workflow_store import register_routes as register_wf_routes

    register_wf_routes()
except Exception as _error:  # 工作流仓库坏了也不该让节点加载失败
    print("[H3俭朴2] 工作流仓库路由注册失败：%s" % _error)

try:
    from .tela_runner import register_routes as register_tela_routes

    register_tela_routes()
except Exception as _error:  # Tela 引擎坏也不该拖垮节点加载
    print("[H3俭朴2] Tela 路由注册失败：%s" % _error)

try:
    from .project import register_routes as register_project_routes

    register_project_routes()
except Exception as _error:  # 项目文件坏了也不该拖垮节点
    print("[H3俭朴2] 项目文件路由注册失败：%s" % _error)

try:
    from .prompt_history import register_routes as register_history_routes

    register_history_routes()
except Exception as _error:  # 提示词历史坏了也不该拖垮节点
    print("[H3俭朴2] 提示词历史路由注册失败：%s" % _error)

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
