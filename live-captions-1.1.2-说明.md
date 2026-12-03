# dsh-live-captions 1.1.2 — 字幕“不滚动 / 停在最上面 / 漏内容”修复说明

## 症状
长会议（尤其是英文会议）到某个时刻后，桌面字幕框不再跟随最新一行，停在上面不动；
内容仍在产生，但屏幕上永远只有旧的几行，看起来像“卡住”，会后发现关键信息丢了。

## 根因（两层，互相独立）

### 1. 跟随逻辑把“浏览器事件”误判成“用户手动上滑”，然后永久停止跟随
`client.js` 里桌面字幕框用滚动位置推断是否跟随：

```js
const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24
pinnedRef.current = atBottom      // 只要判定“不在底部”，就停止跟随
```

`scrollHeight` / `clientHeight` 在下面这些时刻会读出“不在底部”，而用户什么都没做：

- 面板被折叠、切到别的会话（`display:none` 时 `clientHeight` 为 0、`scrollTop` 被夹到 0）；
- 一行英文在拿到译文后行高变大（内容重排）；
- 缩放窗口、改字号、跨屏 DPI 变化。

一旦被判成“用户在看历史”，跟随就永久关闭。更糟的是关掉后恢复按钮只在“未锁定”时渲染：

```js
!lyricLocked && !pinned ? h('button', …) : null
```

会议场景下用户几乎都会锁定浮层（锁定后点击可穿透），于是**没有任何办法再回到最新行**，
字幕框就一直停在那里，直到会议结束。这就是“不滚动、一直停留在最上面”的来源。

### 2. 视图渲染完就滚动，滚动发生在布局之前
WPF 浮层 `native/overlay.ps1` 每次更新都是“清空行 → 重建 → `ScrollToEnd()`”。
`ScrollToEnd` 依赖已经算好的 `ExtentHeight`；重建后布局还没跑，读数还是上一帧的，
偏移会停在比最新行更靠上的位置。机器越快越没事，慢一点、DPI 不同、行高变化大时会明显落后。

### 3. 静音/断流的“假活”
系统输出被静音、默认设备被切走（`AUDCLNT_E_DEVICE_INVALIDATED`）时，采集流会静默失败，
没有任何提示，浮层保持“在运行”的样子。用户看到的就是“有画面、不更新”。

## 修复

| 文件 | 改动 |
|---|---|
| `client.js` | 跟随状态只由真实手势决定（`onWheel` / `onTouchMove` 记录时间戳，1.5 s 内才允许暂停）；任何“非手势”导致的偏移落后都会自动回到底部；新增 `applyFollow()` 统一三个列表；恢复按钮不再依赖锁定状态（锁定下也可点击）；跟随滚动改用双 `requestAnimationFrame`，等换行后的最终行高 |
| `native/overlay.ps1` | 新增 1 秒跟随看门狗：只要 `VerticalOffset < ScrollableHeight` 就重新贴底，与渲染时序无关；`ScrollToEnd` 之后再按 `Loaded` 优先级补一次；每 5 秒把 `rows/extent/viewport/offset/scrollable/win/dpi` 写进 `%TEMP%\lc-overlay-diag.log`，用于远程排查 |
| `native/capture.ps1` | 采集流按 1 秒上报电平与存活状态（`level` 事件）；设备失效时自动重开默认端点并上报 `rebind` |
| `lib/capture.js` | 解析 `level` / `rebind` 并转发 |
| `lib/controller.js` | 新增 `audio` 快照与**分音源**静音计时；`audioHint()` 按场景给精确提示；新增“有声音但 N 秒没有新字幕”的判定；`unmuteSpeaker()` 一键取消静音 |
| `lib/api.js` | 新增 `unmute` 指令 |
| `native/unmute.ps1` | 新增：取消默认输出端点的静音 |
| `package.json` | 1.1.1 → 1.1.2 |

## 验证

1. **回归模型**（`_follow_sim.mjs`，模拟长会议 + 面板折叠 + 行高变化）：
   - 旧规则：一次折叠事件后 `pinned=false`，之后 894 个采样点全部不跟随，最终落后 5200 px；
   - 新规则：`pinned=true`，落后 0 px。
2. **跟随看门狗单测**（`_follow_watchdog_test.ps1`）：把 40 行内容强制滚到顶部
   （`offset=0`，`scrollable=3446`），只启动看门狗，1.5 s 后 `offset=3446`。
3. **真机端到端**：采集运行、内容持续增长时，`%TEMP%\lc-overlay-diag.log` 连续采样
   `offset == scrollable`（如 `rows=11 extent=489 viewport=175 offset=315 scrollable=315`），
   浮层始终停在最新一行。
4. **提示分支单测**（`_audiohint_test.mjs`）：静音优先于卡住、安静房间仍报“没有声音”、
   声音正常时不出提示。

## 给使用者的操作建议

- “音频来源”选 **系统声音 + 麦克风**（远程会议对方声音走输出，只录麦克风抓不到）；
- 浮层锁定后也能用左下角“回到最新”恢复跟随；
- 如果浮层一直不动，先看顶部黄色提示条：它会直接说明是“输出被静音”“设备断开”
  还是“有声音但识别卡住”；
- 需要排查时把 `%TEMP%\lc-overlay-diag.log` 和 `~/.dsh/live-captions/logs/live-captions.log` 一起提供。

## 升级方式

```bash
# 用打包好的包覆盖安装（推荐）
npm i <path>/dsh-live-captions-1.1.2.tgz
# 或在插件源码仓库里应用补丁
git apply -p1 live-captions-1.1.2.patch
```

升级后需重启 DSH（或重载 live-captions 插件），因为 `client.js` 是构建产物、
`native/*.ps1` 是随插件启动的独立进程。
