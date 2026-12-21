# AGENTS.md

本仓库是 ComfyUI 插件 **ComfyUI-H3-Jianpu-Remix（H3 俭朴导演台）**。
接手前请先读项目速览，不必通读全仓代码：

- 主文档：`.workbuddy/skills/comfyui-h3-jianpu-remix/SKILL.md`
- 模块/路由/前端区块：`.workbuddy/skills/comfyui-h3-jianpu-remix/references/architecture.md`
- 已知坑与验证流程：`.workbuddy/skills/comfyui-h3-jianpu-remix/references/gotchas.md`

硬约定：

- 代码只改本目录；设计层面改动先出方案等确认；修 bug 可直改。
- 不要自动 `git commit` / `git push`，等用户明确要求。
- 改 Python / 契约需重启 ComfyUI 后端；改 JS / CSS 需浏览器 Ctrl+F5。
- 不要改 `workflows/` 里的工作流模板（含 `workflows/default` 和用户激活文件），需要补节点就在 `runner.py` 的 `build_prompt` 运行时改 API prompt。
