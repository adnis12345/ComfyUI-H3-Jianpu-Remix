# 架构与代码地图（ComfyUI-H3-Jianpu-Remix）

> 行号随改动漂移，以函数名/路由名为准，用 grep 定位。

## 1. 节点与扩展

- Python 节点：`nodes.py` → `H3JianpuMotion`（`NODE_CLASS_MAPPINGS` 在 `__init__.py`），参数：`mode`、`first_megapixels`、`second_megapixels`、`aspect_ratio`、`segment_frames`、`size_step` 等，面板改值通过 `setWidgetValue` 写回原生 widget。
- 前端扩展：`web/js/h3_jianpu.js`，`app.registerExtension({ name: "H3JianpuMotion.Editor", ... })`，挂 `onNodeCreated`/`onConfigure`/`onRemoved`/`afterLoadGraph`。
- 前端由 `web/js/h3_jianpu.js` 单文件承载（~8000 行），`injectStyle()` 注入全部 CSS，`buildUI()` 建面板，`render()`/`renderBoard()` 重绘。

## 2. 后端路由（都挂在 ComfyUI aiohttp，前缀 `/h3jianpu2/`）

| 路由 | 方法 | 处理函数/模块 | 作用 |
|---|---|---|---|
| `/contract` | GET | `runner.handle_contract` | 契约自检：模板/节点标题是否匹配 |
| `/plan` | POST | `runner` | 试算 prompt，不排队 |
| `/run` | POST | `runner.handle_run` | 按契约注入素材/参数并提交执行 |
| `/outputs` | GET | `runner.handle_outputs` | 轮询输出文件 |
| `/stage-info` | GET | `runner.handle_stage_info` | 分段信息 |
| `/batch-check`、`/batch-report` | POST | `runner` | 批处理检查/回报 |
| `/merge` | POST | `runner.handle_merge` | 拼接各段 + 原声替换 |
| `/compare-proxy` | GET | `runner.handle_preview` 一带 | 24fps 对比代理 |
| `/preview` | GET/POST | `runner.handle_preview` | 预览 |
| `/delete`、`/clip-remove`、`/rename` | POST | `runner` | 删除/移卡片/重命名 |
| `/cache-clear` | POST | `runner` | 清缓存 |
| `/open` | POST | `runner.handle_open` | 在文件管理器打开 |
| `/nodes` | GET | `runner.handle_nodes` | 节点信息 |
| `/depth` | POST/GET | `depth_runner.py` | 深度视频生成与查询 |
| `/mask` | POST/GET | `mask_runner.py` | 遮罩视频生成与查询（黑/绿） |
| `/wf/list`、`/wf/get`、`/wf/import`、`/wf/active`、`/wf/delete` | GET/POST | `workflow_store.py` | 工作流仓库 |
| `/project`、`/settings`、`/ui`、`/api` | GET/POST | `project.py` 等 | 项目读写/设置/画布与 API 存取 |
| 提示词历史 | GET/POST | `prompt_history.py` | SQLite 历史 |

## 3. 后端模块职责

### runner.py（核心）
- 契约：`CONTRACT_PATHS`、`load_contract`、`contract_mode`、`contract_stage`、`resolve_template`、`load_template`、`find_nodes`/`find_one`（按 class+title 寻址）、`input_spec`/`param_spec`/`output_spec`、`validate`。
- 注入：`build_prompt`（素材、提示词、分辨率、分段参数、参考图/视频、第 3 路、种子、`_dangling` 校验）、`_bind_ref_images`、`_bind_ref_videos`（按 `refIgnore` 断开 `ref_video_N`）、`_bind_extra_ref_video`（人物替换第 3 路克隆链挂 `ref_video_1`）、`_apply_seed_controls`。
- 画幅：`_aspect_option`（查契约 `aspect_options`，认不出按比值就近）、`_parse_ratio`。
- 提交：`prepare_submission`、`handle_run`、`_post_prompt`、`handle_outputs`。
- 合并：`concat_videos`、`replace_with_source_audio`（`-c:v copy`，音轨取原片起点帧，`-shortest`，**无 apad**）、`handle_merge`、`_publish`、`_merge_out_name`。
- 代理/对比：`MERGE_FPS=24`、`COMPARE_FPS=24`、`_compare_input_path`。
- ffmpeg：`_ffmpeg_candidates`（env → imageio_ffmpeg → PATH）、`_ffmpeg_exe`、`_run_ffmpeg`。
- 工作区：`_prepare_workspace`、`_restore_assets`、`WorkspaceBlocked`。

### 其它
- `nodes.py`：`ASPECT_RATIOS`、`FRAME_STEP=17`、`FRAME_BASE=5`、`MP_MIN/MAX`、`SIZE_STEP=32`。
- `depth_runner.py`：模板=`user/h3jianpu2/api/深度视频/*.json`，契约 `contracts/深度视频.json`（`VHS_LoadVideo「输入-原视频」`、`VHS_VideoCombine「输出-深度视频」`）。
- `mask_runner.py`：模板=`user/h3jianpu2/api/遮罩视频/*.json`，契约 `contracts/遮罩视频.json`（`VHS_LoadVideo「输入-原视频」`、`CLIPTextEncode「输入-提示词」`、`SAM3_VideoTrack「视频跟踪」`、`H3RelayExpandMask「遮罩扩散」`、两个 `VHS_VideoCombine` 输出黑/绿）。
- `preview_guard.py`：接管 `prepare_callback`，兼容嵌套 latent（视频+音频通道）与不同返回值格式，推 `b_preview` 给前端。
- `project.py`：`project.json` 原子写；`CLIP_KEYS` 白名单（含 `extraVideo`、`extraIgnore`、`segmented`、`joinFrames`、`segPrompts`、`segActive` 等）；`archive_assets`、`clip_refs`。
- `workspace.py`：目录布局、`clip_dir`、`project_slug`、回收站删除（send2trash / 手动删）。
- `workflow_store.py`：画布 JSON + API JSON + 契约校验入库；`active_name`/`find_ui`；跳过 optional 缺失。体检分两档：`check_definition` 直接复用运行时 `runner.validate` 并补画幅真实选项（`ResolutionSelector`）/参考图落点/ref 槽位上限/悬空连线（error，导入与运行同一口径）；`check_constraints` 报高级配置提醒（可选参数节点缺失、末段噪声 ifElse、第 3 路克隆链、条件缓存节点、force_rate、17n+5，warn）。
- `prompt_history.py`：`prompt_history.sqlite`。
- `cond_cache_path.py`：条件缓存路径补丁。

## 4. 前端 h3_jianpu.js 区块（行号为参考）

| 行范围 | 内容 |
|---|---|
| 1–235 | 常量（`ASPECT_RATIOS`、`FRAME_DEFAULT=90`、`FRAME_MIN=22`、`VIDEO_FPS=24`、`JOIN_FRAME_CHOICES=[22,5,39,56]`、`DEFAULT_MODE`）、换算函数 `snapFrames`/`parseRatio`/`normalizeAspect`/`sizeForMegapixels`、`collectPlan` |
| 235–460 | 数据层：`ensureState`、`projectName`、`withScope`、`viewUrl`、上传 `uploadFile`/`pickFile(s)` |
| 459–835 | 预览浮层：`closePreview`、`chooseDialog`、`openPreview`、`openCompare`（对比：24fps 代理 + `segmentMadeStartFrame` 起点 + 时间戳防缓存） |
| 834–873 | 原生 widget 隐藏/写回 |
| 873–1450 | 全部 CSS（`injectStyle`） |
| 1450–1815 | DOM 工具、`newClip`、`replaceClipCard`/`removeClip`、`clipCard`、`addCard`、`addVideos`、`batchImport` |
| 1805–2416 | 深度/遮罩：`paintDepthNote(node,clip,key,busyKey)`、`startDepthGenerate`、`pollDepthJob`、`askMaskParams`、`startMaskGenerate`、`pollMaskJob`、`videoSlot`、`sourceSlot`、`refStrip` |
| 2496–2810 | 提示词放大镜、提示词历史（`openPromptHistory`、`saveHistoryButton`） |
| 2794–3008 | 分段：`joinFramesOf`、`segmentCountOf`、`segmentStartFrame`、`segmentMadeStartFrame`、`activePrompt`、`segmentTimeline`、`previewSegment`、`segmentButton` |
| 3008–3141 | `editorFor`：素材区渲染（原片槽、深度/遮罩槽、人物替换第 3 格 `extraVideo`、参考图条） |
| 3141–3620 | 实时预览：`runtimeOf`/`runtimeKey`/`nodeAlive`/`cleanupNode`/`pruneLiveNodes`、`pushLive`（缓冲+160ms 定时播放）、`startLiveCycle`/`stopLiveCycle`、`livePanel`、`clearLive` |
| 3621–3930 | 结果区：`mergeStillMatches`、`resultBlock` |
| 3874–4199 | 状态栏、`adoptRunningUI`、`phaseOf`、`paintNow`、`runPayload`、`missingFields`、`postJSON`、`setRunning` |
| 4199–4710 | 运行：`runSegmented`、`confirmWipe`、`runStage`、`collectVideos`、`rememberResults`、`renameResampled`、`putResult`、`currentClip`、`projectParams`、`clipPayload`、`saveProject` |
| 4710–5360 | 项目加载/结果：`ensureProject`、`hydrateResults`、`findCard`、`clearClipFiles`、`removeResult`、`removeMerged`、`mergeStage`、`watchRun`、`listOutputs`、`mergeVideos` |
| 5351–5800 | 参数行 `paramsRow`、高级设置 `openAdvanced`（末端不加噪声等）、对比目录选择、`paintFrames`/`framesStepper` |
| 5800–6800+ | 工作流设置页、项目栏、导入导出、节点构建/布局 |
| 7650–8011 | `buildUI`、`settleSize`、`app.registerExtension`（`afterLoadGraph` 清旧节点、`onRemoved` 清理） |

## 5. 契约（contracts/*.json）

顶层键：`_comment`、`version`、`name`、`kind`、`stage`、`inputs`、`ref_images`、`ref_videos`、`extra_ref_video`、`outputs`、`params`、`stages`、`runtime`、`aspect_options`、`output_files`。

- `inputs`：`source`、`depth`、`length`（原片/深度参考/段长参考）。
- `params` 角色：`prompt_first`、`resolution_first`、`segment_frames`、`start_offset`、`segment_index`、`segment_redraw`、`skip_segments`、`join_frames`、`ref_video_resolution`。
- `runtime`：`loop`（easy forLoopStart/End）、`condition_format`（StringFormat 保存/读取条件文件）、`tail_noise`（末段旁路，节点标题「接续噪声判断」）。
- `aspect_options`：8 档「键=选项字符串」映射，必须与 `ResolutionSelector` 真实选项一致。
- `ref_videos`：`class`、`title`、`max: 3`、`input_pattern: "ref_videos.ref_video_%d"`；只用于按 `clip.refIgnore` 断开对应路。
- `extra_ref_video`（仅人物替换一采）：`class`、`title`、`input: "ref_videos.ref_video_1"`。

## 6. 工作流仓库与激活

- `user/h3jianpu2/settings.json`：各用途（动作迁移/人物替换/深度视频/遮罩视频）的一采/二采「使用中」工作流名。
- `user/h3jianpu2/ui/<用途>/<名>.json`：画布；`api/<用途>/<名>.json`：API prompt 模板（实际提交时加载它）。
- 前端设置页把用户导入的画布用 ComfyUI 自身 `graphToPrompt` 转成 API 后上传；`workflow_store.py` 用契约校验后入库。
- 模板不因插件功能改动而改；运行时差异全在 `build_prompt`。

## 7. 数据落盘

- 项目根：`D:/Comfy-Desktop/ComfyUI-Shared/output/jianpu2/<项目名>/`
  - `project.json`：`clips[]`（每张卡片：`file`、`depthVideo`、`maskBlack`、`maskGreen`、`extraVideo`、`extraIgnore`、`refImages`、`refIgnore`、`refImageIgnore`、`prompt`、`segmented`、`joinFrames`、`segPrompts`、`segActive`、`results`、`merged`…）、参数、`merged` 记录。
  - `assets/`：素材副本（`archive_assets` 归档）。
  - `<NN_原片名_指纹>/`：`一采结果/`、`二采结果/`、`合并结果/`、`cache/{motion_transfer,motion_transfer_2,h3_cond_cache}`。
- `input/`：ComfyUI 公共上传区（面板导入、深度/遮罩生成结果搬到这里）。
- 提示词历史：项目目录下 `prompt_history.sqlite`。

## 8. 关键链路

- **提交**：`runStage` → `POST /h3jianpu2/run` → `handle_run` → `prepare_submission` → `build_prompt`（复制模板并注入）→ `_post_prompt` 排队 → 前端 `watchRun` 轮询 `/outputs`、`/stage-info`、`/history`，收齐后 `rememberResults`/`putResult`。
- **实时预览**：`preview_guard` 推 `b_preview` → 前端 `installPreviewBridge` 收帧 → `pushLive` 入 `liveBuf` → `startLiveCycle` 每 160ms 播一帧；节点卸载时 `cleanupNode` 释放 blob URL/定时器/video。
- **合并**：`mergeStage` → `POST /h3jianpu2/merge`（传 `items`、`source`、`audio_start_frame`）→ `handle_merge`：`concat_videos` 拼接 → `replace_with_source_audio` 用原片连续原声覆盖 → 登记 `clip.merged`；前端超时会报 `Fetch timeout`，可用「⟳ 刷新成片」从磁盘补登记。
- **分段**：前端 `segmentButton`/`runSegmented` 按 `segmentCountOf` 逐段提交，参数 `segment_index`/`skip_segments`/`join_frames` 驱动模板里的 for 循环；一采 latent 落 `cache/motion_transfer` 供二采读。
- **深度/遮罩**：前端 `startDepthGenerate`/`startMaskGenerate` → POST 提交用户工作流 → 轮询 GET，完成后后端把结果搬进 `input/` 并回填 `clip.depthVideo`/`maskBlack`/`maskGreen`。
