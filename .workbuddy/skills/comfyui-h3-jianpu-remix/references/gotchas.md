# 已知坑与历史修复（ComfyUI-H3-Jianpu-Remix）

## 1. 合并成片声音卡 / 原声替换没生效（已修）
- 现象：合并后声音在接缝处卡；文件已生成却报 `Fetch timeout`；`project.json` 里 `merged` 为空。
- 根因：后端实际用 imageio-ffmpeg 的 **ffmpeg 7.1**（`python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe`，优先于 PATH 的 9.0.1）。`replace_with_source_audio` 命令里的 `-af apad` 与 `-c:v copy` + 双输入组合在 7.1 上**挂起不返回**：concat 2 秒写好文件后卡在音轨替换，前端超时，文件停在「只有拼接音轨」中间态。
- 修法：去掉 `-af apad`，保留 `-shortest -movflags +faststart`。实测 7.1 下秒级完成，音轨与原片相关 0.9992（纯 Python 波形相关），画面 601 帧不变。
- 注意：`apad` 只用于原片比画面短时补静音；去掉后若原片更短由 `-shortest` 截断、尾部无声，可接受。
- 排障提示：比较音频时务必用**后端同款 ffmpeg**（7.1）；用系统 9.0.1 会复现不出卡死。环境无 numpy，波形相关用 `struct`+纯 Python 计算。

## 2. 第二段 shape mismatch（已修，第三方插件）
- 报错：`[356,32] vs [430,32]` 之类 `cond_audio_latents` 形状不匹配。
- 根因：第三方 `ComfyUI-H3-Multishot-master/h3_avbank_probe.py` 运行时 monkey-patch `MiniMaxH3.extra_conds`，`payload["cond_audio_latents"] = aud` 只取 refs 音频 356 行，丢掉 keyframes 74 行。
- 处理：已把该插件目录移入回收站并重启后端，之后 Motion Context 正常。
- 误判记录：`audio_context_length=0` 是**正确语义**（`a_frames = int(audio_context_length) or span`，0/5 都报错，不是根因），不要改成 5。

## 3. 实时预览只有末尾几帧 / 加速（已修）
- 根因：`pushLive()` 每帧直接 `img.src = url`，解码跟不上导致只看到末尾、播放加速。
- 修法：推帧只入缓冲（`liveBuf`），由 160ms 定时器 `startLiveCycle` 逐帧播放。
- 相关：`clearLive` 在开跑前清上一轮；`livePanel` 大预览按原比例显示。

## 4. 对比黑屏 / 按钮失灵 / 帧起点错（已修）
- 黑屏/按钮失灵：对比 URL 未带时间戳被浏览器缓存坏文件。`openCompare` 用 `liveUrl()` 给左右两路都加 `jp2live=Date.now()`。
- 关闭：`closePreview()` 一次清掉所有 `.jp2-viewer`；关闭按钮热区 26×26、提高 z-index、半透明背景、hover 红色；Esc 监听清理。
- 帧对齐：单段替换长度 `per=107`、接续 `join=22` → 成片起点 **0 / 107 / 192**（不是 0/85/170）。
  - 时间轴/合并音频起点：`segmentStartFrame(seg) = base + (per-join)*(seg-1)`
  - 成片/对比/分段预览起点：`segmentMadeStartFrame(seg) = base + (per-join)*(seg-1) + join`（seg≥2）
- 对比代理 `/compare-proxy` 统一 24fps。

## 5. 合并 `Fetch timeout` 但文件已生成
- 直接原因见第 1 条（apad 挂起）。`handle_merge` 先 concat 写正式文件再替换音轨；替换失败/中断时文件留在中间态，前端 catch 不登记 `clip.merged`。
- 界面补登记：轨道上的「⟳ 刷新成片」按钮从磁盘对账补 `merged`。
- 未决：用户未选「异步任务+轮询」等根治方案；当前仅去掉 apad + 保留耗时日志（前缀 `[H3俭朴2][merge]`）。

## 6. 高级设置面板 UI
- 「末端不加噪声」勾选框变上下排列：`.jp2-advcheck`(row) 被后面的 `.jp2-field`(column) 同优先级覆盖；修法：选择器提为 `.jp2-field.jp2-advcheck`。
- 关闭行为：删掉 mask 的 `if (event.target === mask) finish()`，只点「完成」关闭（Esc 保留）。其它面板的遮罩关闭未动。
- 需 Ctrl+F5 才生效。

## 7. 遮罩生成进度不显示（已修）
- 深度的进度是「已完成 N 段」（其模板有 `VHS_BatchManager` 批处理）；遮罩模板无批处理、一次跑完，没有段数。
- 真 bug：动作迁移+无深度时遮罩空槽登记为 `depthVideo`(busyKey=`depthBusy`)，进度却写 `maskBusy`/`maskNote`，两边对不上。
- 修法：`paintDepthNote(node, clip, key, busyKey)` 按 busyKey 兜底找槽（优先 `maskBusy` 槽，退而 `depthBusy` 槽），并同步进度到槽实际认的字段；槽登记补存 `key`；空槽/底条文字改读 `clip[noteKey]`；遮罩三处调用补 `"maskBusy"`；遮罩完成/失败时清借用的 `depthBusy/depthNote`（深度在跑时不碰）。

## 8. 画幅校验失败（已修）
- 报错：`ResolutionSelector: Value not in list: aspect_ratio: '3:4 (Portrait Photo)' not in [...]`。
- 根因：真实节点选项是 `2:3 (Portrait Photo)`，插件 `nodes.py`/js/4 份契约都错写成 `3:4 (Portrait Photo)`；项目里已存旧值。
- 修法：全部改为 `2:3 (Portrait Photo)`。旧项目值 `3:4 (Portrait Photo)` 经 `_aspect_option` 按比值就近落到 `3:4 (Portrait Standard)`。
- 真实 8 档：`1:1 (Square)`、`2:3 (Portrait Photo)`、`3:2 (Photo)`、`3:4 (Portrait Standard)`、`4:3 (Standard)`、`9:16 (Portrait Widescreen)`、`16:9 (Widescreen)`、`21:9 (Ultrawide)`。

## 9. 切换工作流显存/内存持续上涨（已修）
- 现象：ComfyUI 内置浏览器里切一次工作流涨一次；msedge 单独开不明显。
- 根因（前端泄漏）：`liveNodes` Set 只增不减（旧节点被强引用）；`runStates` Map 按 node.id 永久保存（含 DOM 与 `liveBuf`）；`liveTimer`(160ms)/`tickTimer`(1s) 节点移除后不停；无 `onRemoved`；`<video preload="metadata">` 解码器/GPU 纹理不释放；`.jp2-viewer` 浮层与 Esc 监听残留。
- 为何表现为显存：DOM/JS 占内存，但 video 硬件解码器与 img 帧纹理由浏览器 GPU 合成器管理，在 Windows 任务管理器里算「GPU 专用/共享内存」。
- 修法：新增 `cleanupNode()`（停定时器、revoke blob URL、清 img src、pause+清 src+load 所有 video、关浮层、非运行态删 runStates）；`pruneLiveNodes()`/`nodeAlive()`；`onRemoved` 钩子；扩展 `afterLoadGraph()` 兜底；`buildUI` 里 prune + 同 id cleanup；`setRunning(false)` 若节点已移除则删 runStates；`adoptRunningUI` 恢复 tickTimer。
- 排查显存：WDDM 下 `nvidia-smi --query-compute-apps` 全是 N/A，只能用 Windows GPU 性能计数器 `\GPU Process Memory(*)\Dedicated Usage` / `Shared Usage`（按 `pid_xxxx` 汇总），或任务管理器「详细信息」加列。

## 10. 人物替换第 3 路参考视频（新增）
- UI：人物替换模式参考视频区固定三格：1 原片、2 遮罩、3 附加参考（空着是「+」导入框，无「生成」按钮）。新字段 `extraVideo`（素材）、`extraIgnore`（独立忽略开关，不占 `refIgnore` 下标）。遮罩格去掉了无意义的「忽略」按钮。
- 后端：契约 `extra_ref_video`（仅人物替换一采），`_bind_extra_ref_video` 运行时按原片那一路克隆 5 个节点（`jp2_extra_load/from/amount/repeat/batch`：加载视频 → 取末帧 → 补帧数量 → 复制末帧 → Image Batch），挂 H3 的 `ref_videos.ref_video_1`。**不改工作流模板**。没填/忽略/动作迁移跳过。
- 持久化：`project.py` `CLIP_KEYS`/`archive_assets`/`clip_refs` 与前端 `clipPayload`/`runPayload`/`clipFromProject`/`newClip` 均补 `extraVideo`/`extraIgnore`。
- 用户最终确认接 `ref_video_1`（不是 `ref_video_2`）。

## 11. 末段不加噪（已加）
- 高级设置「末端不加噪声」默认开启；契约 `runtime.tail_noise` 定位节点标题「接续噪声判断」（ifElse）；仅末段把 `on_false` 指向 `on_true` 的原始 latent 走旁路。节点名曾叫「末端不加噪声」后改「接续噪声判断」。

## 12. 日志与生效
- 后端 `print` 在 ComfyUI 下可能被 stdout 缓冲，`comfyui.log` 里看不到；不要仅凭日志判断代码未执行。
- 日志位置：`D:/ComfyUI/ComfyUI_46/logs/comfyui.log`。
- Python/契约改动需重启后端；JS/CSS 改动需 Ctrl+F5。若界面还是旧样式，先怀疑缓存/未重启。

## 13. 离线测试 `build_prompt` 的桩
```python
import sys, types, json, os
root = r"D:\ComfyUI\ComfyUI_46\ComfyUI\custom_nodes\ComfyUI-H3-Jianpu-Remix"
sys.path.insert(0, root)
fp = types.ModuleType("folder_paths")
fp.get_input_directory = lambda: r"D:\ComfyUI\ComfyUI_46\ComfyUI\input"
fp.get_user_directory = lambda: r"D:\ComfyUI\ComfyUI_46\ComfyUI\user"
fp.get_output_directory = lambda: r"D:\ComfyUI\ComfyUI_46\ComfyUI\output"
fp.get_temp_directory = lambda: r"D:\ComfyUI\ComfyUI_46\ComfyUI\temp"
sys.modules["folder_paths"] = fp
srv = types.ModuleType("server")
class PromptServer: pass
srv.PromptServer = PromptServer
sys.modules["server"] = srv
import runner
# 用后端 python: D:/ComfyUI/ComfyUI_46/python_embeded/python.exe
```
读 `user/h3jianpu2/api/人物替换-一采/人物替换-一采-PIKA.json` 作为模板，构造 payload 调 `runner.build_prompt(contract, payload, "clip-x")`，检查目标输入与 `runner._dangling(prompt)`。

## 14. 其它既有约定
- 24fps 口径贯穿：`VIDEO_FPS=24`、`COMPARE_FPS=24`、代理 24fps。
- 接续帧锁定到卡片：`clip.joinFrames`，可选 `[22,5,39,56]`。
- 删除走回收站：`workspace.py` 优先 send2trash，否则手动删（Windows）。
- 提示词历史存 SQLite；每次提交一采自动存一版。
- 参考视频忽略：`clip.refIgnore` 数组按 H3 槽下标；第 3 路用独立 `extraIgnore`。
- 遮罩/深度生成结果会搬进 `input/`，面板引用的是 input 里的文件名。
- 成片输出实际在 `D:/Comfy-Desktop/ComfyUI-Shared/output/jianpu2/`，不是 `ComfyUI_46/ComfyUI/output`。

## 15. 接续帧数三处必须同步（易漏）
- 面板「接续帧数」(`params.join_frames`) → 契约 `join_frames`：写 `INTConstant「接续帧数」`（公式跳帧/段数）**以及** `targets` 里的 `MiniMaxH3MotionContext.context_length`（模型真正 trim 帧数）和 `MiniMaxH3ContextLatentTaperNoise.tail_frames`（接续噪声窗口）。
- 后两者是下拉字符串档位（"22"/"5"/"39"/"56"，`as:"str"`），写整数会被拒；`tail_frames` 必须等于 `context_length`。
- 只在基础节点 `接续帧数` 唯一命中且传了值时才连带写 targets；没有该节点的工作流（默认模板、动作迁移-二采）整组不动，保持原图写死的 5。
- 排障看日志 `h3_motion_context: ... trim N`：如果 N 和面板设置不一致，就是 context_length 没跟上。
