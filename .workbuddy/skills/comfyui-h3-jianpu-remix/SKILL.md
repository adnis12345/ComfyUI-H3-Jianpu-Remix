---
name: comfyui-h3-jianpu-remix
description: 处理 ComfyUI-H3-Jianpu-Remix（H3 俭朴导演台）插件的代码修改、排障、契约/工作流/前端 UI 调整时使用。提供文件地图、核心口径公式、数据落盘结构、已知坑与验证流程，接手时不必通读 1.6 万行代码。当用户提到 H3俭朴、导演台、动作迁移/人物替换、一采/二采、深度/遮罩生成、分段接续、合并成片、h3_jianpu.js、runner.py 或该插件目录时触发。
agent_created: true
---

# ComfyUI-H3-Jianpu-Remix（H3 俭朴导演台）项目速览

## 唯一实例与工作约定（硬约束）

- **代码只改这一处**：`D:/ComfyUI/ComfyUI_46/ComfyUI/custom_nodes/ComfyUI-H3-Jianpu-Remix`。不要去别的 ComfyUI 目录，也不要主动做两处对比。
- 设计层面的改动（加机制、改架构、加兜底逻辑）**先说明方案、等用户确认再动手**；修 bug 可直改，改完说明。
- **不要自动 git commit / push**，只有用户明确说「提交」「推送」才动 git。
- 不要多余逻辑、不要静默兜底、不要覆盖用户文件。
- 改完提醒：**Python/契约改了要重启 ComfyUI 后端**；**JS/CSS 改了要浏览器 Ctrl+F5**。后端 print 有 stdout 缓冲，`comfyui.log` 里可能看不到，别只靠日志判断。
- 用户偏好：画面版式居中、动画克制、演示板简洁；界面元素「勾在前、文字在后」；弹层点空白不关闭、点按钮才关。

## 一分钟认识项目

ComfyUI 自定义节点插件「导演台」（节点类 `H3JianpuMotion`，扩展名 `H3JianpuMotion.Editor`）：

- **双玩法**：动作迁移（motion）/ 人物替换（replace），各有一采、二采两阶段。
- **工作流来源**：用户在设置页导入/激活自己的画布工作流（`user/h3jianpu2/ui|api/`），插件**只按契约 class+title 寻址**改 API prompt，**不改工作流模板**；缺的节点在 `build_prompt` 运行时往 prompt 里补。
- **一键辅助生成**：深度视频（`depth_runner.py`）、遮罩视频（`mask_runner.py`，SAM3 跟踪 + 遮罩扩散），产出搬进 `input/` 供 H3 使用。
- **分段**：长片按「单段替换长度 + 接续帧」切段循环跑，每段可不同提示词；一采 latent 缓存供二采续接。
- **预览/对比/合并**：采样实时预览走 `preview_guard.py` 后端推帧；对比用 24fps 代理；合并拼接后**替换为原片连续原声**。
- **项目持久化**：`project.py` 把卡片、参数、提示词、素材归档到 `output/jianpu2/<项目>/`。

## 文件地图

| 文件 | 行数 | 职责 |
|---|---|---|
| `__init__.py` | ~85 | 注册节点 + 挂所有路由到 ComfyUI aiohttp |
| `nodes.py` | ~196 | 节点 `H3JianpuMotion` 的输入参数/校验；`ASPECT_RATIOS`、帧数/MP 约束 |
| `runner.py` | ~2512 | 核心：契约加载、`build_prompt` 注入、提交/轮询、合并+原声替换、对比代理、工作区准备 |
| `web/js/h3_jianpu.js` | ~8000 | 全部前端：面板 DOM/CSS、卡片、槽位、预览/对比、分段、状态栏、项目保存、工作流设置页 |
| `depth_runner.py` | ~841 | 深度视频一键生成（POST/GET `/h3jianpu2/depth`） |
| `mask_runner.py` | ~329 | 遮罩视频一键生成（POST/GET `/h3jianpu2/mask`，产出黑/绿两个文件） |
| `preview_guard.py` | ~385 | 接管 `prepare_callback`，嵌套 latent 也能推采样预览帧 |
| `project.py` | ~792 | `project.json` 读写、字段白名单 `CLIP_KEYS`、素材归档 |
| `workspace.py` | ~512 | 项目/原片子目录布局、回收站删除、路径工具 |
| `workflow_store.py` | ~1274 | 工作流仓库：画布→API→契约 三件套校验与激活 |
| `prompt_history.py` | ~137 | 提示词历史 SQLite（`prompt_history.sqlite`） |
| `cond_cache_path.py` | ~117 | 条件缓存路径补丁 |
| `contracts/*.json` | 6 份 | 4 个主流程 + 深度 + 遮罩的接口定义（class+title 寻址） |
| `workflows/default/` | — | 出厂画布模板与 `_api/` 版本（不是运行时激活的那份） |

详细模块职责、路由清单、前端区块表见 `references/architecture.md`。

## 数据与外部路径（都在代码目录之外）

- **用户工作流（实际运行用）**：`D:/ComfyUI/ComfyUI_46/ComfyUI/user/h3jianpu2/{ui,api}/<用途>/<名称>.json`，激活状态在 `settings.json`。例如 `api/人物替换-一采/人物替换-一采-PIKA.json`。
- **项目输出**：`D:/Comfy-Desktop/ComfyUI-Shared/output/jianpu2/<项目名>/`
  - `project.json`（卡片/参数/结果索引/合并记录）
  - `assets/`（素材副本）
  - `<NN_原片名_指纹>/`：`一采结果/`、`二采结果/`、`合并结果/`、`cache/`（一采 latent / 二采续接 / `h3_cond_cache`）
  - 注意：`ComfyUI_46/ComfyUI/output` 可能是空的，别去那里找成片。
- **ComfyUI input（公共上传区）**：`D:/Comfy-Desktop/ComfyUI-Shared/input/`
- **后端 Python**：`D:/ComfyUI/ComfyUI_46/python_embeded/python.exe`
- **后端实际 ffmpeg**：`D:/ComfyUI/ComfyUI_46/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe`（优先于 PATH 里的 9.0.1）
- **日志**：`D:/ComfyUI/ComfyUI_46/logs/comfyui.log`（注意 stdout 缓冲）

## 核心口径（改代码前必须对齐）

- **帧率统一 24fps**：`VIDEO_FPS = 24`、`COMPARE_FPS = 24`、合并 `MERGE_FPS = 24`、对比代理 24fps。
- **帧数约束**：单段长度落在 `17n+5`（默认 90，范围 22 起）；接续帧 `joinFrames` 可选 `[22, 5, 39, 56]`。
- **分段步长**：加载步长 = `per - join`（例如 per=107、join=22 → 每段前移 85 帧，加载 107 帧后砍掉开头 22 帧，成片 85 帧）。
- **原片时间轴起点**：`segmentStartFrame(seg) = base + (per - join) * (seg - 1)`（时间轴/合并音频口径）。
- **成片起点（对比/分段预览口径）**：`segmentMadeStartFrame(seg) = base + (per - join) * (seg - 1) + join`（seg≥2），即 0 / 107 / 192（per=107, join=22）。别用 0/85/170。
- **分辨率换算**：`width = sqrt(MP*1e6*(rw/rh))`，`height = sqrt(MP*1e6/(rw/rh))`，按 32 对齐；MP 夹在 `[0.05, 2.0]`。默认一采 0.4MP、二采 1.0MP。
- **画幅 8 档**（必须与 ResolutionSelector 节点一字不差）：`1:1 (Square)`、`2:3 (Portrait Photo)`、`3:2 (Photo)`、`3:4 (Portrait Standard)`、`4:3 (Standard)`、`9:16 (Portrait Widescreen)`、`16:9 (Widescreen)`、`21:9 (Ultrawide)`。**注意是 `2:3 (Portrait Photo)`，没有 `3:4 (Portrait Photo)`**。
- **H3 参考视频槽**：`ref_videos.ref_video_0/1/2`（最多 3 路）。动作迁移：0=原片、1=深度；人物替换：0=原片（+遮罩拼接），第 3 路面板槽运行时挂 `ref_video_1`。

## 契约与工作流机制

- 契约按 **class + 节点标题** 找落点（`find_nodes`/`find_one`），不存节点 id；换画布只要标题对得上就能用。
- `build_prompt(contract, payload, clip_id)` 是注入入口：素材输入 → 提示词 → 分辨率/画幅 → 分段参数 → 参考图（`_bind_ref_images`）→ 参考视频忽略（`_bind_ref_videos`）→ 人物替换第 3 路（`_bind_extra_ref_video`，运行时克隆原片加载+末帧补帧链，挂 `ref_video_1`）→ 种子控制 → 校验 `_dangling`。
- 契约里常见块：`inputs`（source/depth/length）、`outputs`、`params`（prompt_first/resolution_first/segment_frames/start_offset/segment_index/skip_segments/join_frames/ref_video_resolution…）、`runtime`（loop/condition_format/tail_noise）、`ref_images`、`ref_videos`、`extra_ref_video`、`aspect_options`。
- 工作流模板（`workflows/default` 和 `user/h3jianpu2` 激活文件）**不要改**；需要新节点就在 `build_prompt` 里往 prompt 副本加。

## 常见任务 → 改哪里

| 任务 | 落点 |
|---|---|
| 加/改节点参数 | `nodes.py`（输入定义）+ `web/js/h3_jianpu.js`（面板 widget/高级设置）+ `runner.py`（注入）+ 契约 `params` |
| 加画幅/改画幅表 | `nodes.py` `ASPECT_RATIOS`、`web/js/h3_jianpu.js` `ASPECT_RATIOS`、4 份主契约 `aspect_options`（必须与节点选项一致） |
| 改素材槽位/参考视频 | 前端 `editorFor`/`videoSlot`/`sourceSlot` + `runPayload`/`clipPayload`/`clipFromProject`；后端 `build_prompt` + 契约；持久化 `project.py` 的 `CLIP_KEYS`/`archive_assets`/`clip_refs` |
| 改预览/对比 | `h3_jianpu.js` 的 `pushLive`/`startLiveCycle`/`openCompare`/`segmentMadeStartFrame`；后端 `/compare-proxy` |
| 改合并/音轨 | `runner.py` `concat_videos`/`replace_with_source_audio`/`handle_merge` |
| 改遮罩/深度生成 | `mask_runner.py`/`depth_runner.py` + 契约 `遮罩视频.json`/`深度视频.json` + 前端 `startMaskGenerate`/`startDepthGenerate` |
| 改工作流导入/激活 | `workflow_store.py` + `__init__.py` 路由 + 前端设置页 |
| 改分段/接续帧 | 前端 `segmentStartFrame`/`segmentMadeStartFrame`/`segmentCountOf`/`segmentTimeline`；后端契约 `segment_frames`/`join_frames`/`segment_index`/`skip_segments` |

## 验证与生效

1. **语法**：`python -m py_compile runner.py project.py nodes.py ...`；`node --check web/js/h3_jianpu.js`；契约 `python -c "import json; json.load(open(...))"`。
2. **离线测 `build_prompt`**：用后端 python，stub `folder_paths`（`get_input_directory/get_user_directory/get_output_directory`）和 `server.PromptServer` 后再 `import runner`，读取 `user/h3jianpu2/api/...` 的真实模板跑，检查 `prompt` 里目标节点输入与 `_dangling(prompt)`。
3. **媒体验证**：用后端同款 ffmpeg 7.1 与 ffprobe 检查流信息/帧数/时长；音频对比用纯 Python 波形相关（环境无 numpy），相关≈1 表示原声。
4. **生效**：后端重启 + 前端 Ctrl+F5。若行为没变，先确认新代码是否真的被加载（进程启动时间、文件路径、是否旧页面缓存）。

## 已知坑（详见 `references/gotchas.md`）

- **ffmpeg 7.1 + `-af apad` + `-c:v copy` 双输入会挂起**：原声替换已去掉 `apad`，只留 `-shortest`。
- **第三方 `ComfyUI-H3-Multishot-master`** 会 monkey-patch `MiniMaxH3.extra_conds` 覆盖 `cond_audio_latents` 导致 shape mismatch；已删除，别装回。
- **`audio_context_length=0` 是正确的**，不要改成 5。
- **实时预览** `pushLive` 不能每帧直接覆盖 `img.src`（会只显示末尾帧/加速）；推帧入缓冲，由 160ms 定时器播放。
- **对比/预览 URL 必须带时间戳**防浏览器缓存；对比起点用 `segmentMadeStartFrame`。
- **切换工作流内存/显存上涨**：`liveNodes`/`runStates`/定时器/`<video>` 不释放；已加 `cleanupNode` + `onRemoved` + `afterLoadGraph` 兜底 + `pruneLiveNodes`。
- **高级设置勾选框**被 `.jp2-field` 覆盖过，已用 `.jp2-field.jp2-advcheck` 提优先级；遮罩点击不关闭。
- **遮罩进度**在「动作迁移+无深度」时借用 `depthVideo` 槽，靠 `paintDepthNote(..., "maskBusy")` 同步字段。
- **合并超时** `Fetch timeout`：曾因 `apad` 卡死；`project.json` 的 `merged` 可能为空，用「⟳ 刷新成片」补登记。
- **ComfyUI 里 print 可能被缓冲**，`comfyui.log` 看不到不一定是没执行。

## 参考文件

- `references/architecture.md`：模块详细职责、全部路由、前端大文件区块与关键函数位置、契约字段、数据落盘细节。
- `references/gotchas.md`：历史问题根因、修法、验证数据与未决事项。
