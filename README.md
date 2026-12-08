# 音梦屿（Dreamisle）

音梦屿是一个基于 Electron 的本地优先音乐播放器。本体专注离线本地播放体验，不内置任何在线音乐服务；同时提供独立进程隔离的插件系统，按需通过第三方插件扩展在线音源、歌词处理、播控联动、声明式界面交互与调音预设——未启用任何插件时，零额外进程、零界面冗余。

- 支持平台：Windows 10/11（x64）、macOS 12+（Intel / Apple Silicon）
- 界面语言：简体中文 / English
- 许可证：MIT

中文 | [English](./README/README.en.md)

![界面截图](./img/img1.png)  
![专辑界面](./img/img2.png)

## 功能

- **本地曲库**：递归扫描设置中的音乐文件夹，支持 MP3、FLAC、WAV（含 `.wave`）、OGG（`.ogg`/`.oga`）、Opus、M4A/M4B、AAC、WebM Audio（`.weba`）及 Matroska Audio（`.mka`）；使用 `music-metadata` 读取标题、歌手、专辑、码率、采样率、位深和内嵌封面，并生成磁盘缩略图缓存（`dream-thumb://`）。
- **播放**：列表循环、单曲循环、随机播放（洗牌袋算法，不重复漏歌）；持久化音量、播放进度和播放模式。
- **播放队列**：底部按钮或长按左 `Alt` 打开当前播放队列；右键歌曲可「下一首播放 / 添加到播放队列 / 从播放队列移除」；支持定位当前播放曲目、拖动排序、实时搜索过滤、A-Z# 索引（中文按拼音）和清空，重启后完整恢复队列与排序态。
- **歌单与文件夹视图**：长按左 `Ctrl` 打开；支持创建、重命名、删除自定义歌单、右键或拖拽添加本地/插件歌曲；同时按设置的曲库根目录自动生成文件夹树，点击任意文件夹即可将整棵子树作为播放队列。
- **专辑墙（Cover Flow）**：按 `A` 或点击底栏/左抽屉入口打开 3D 专辑封面流，支持键盘/滚轮/进度条浏览、按专辑名或歌手搜索筛选、翻面查看曲目单并直接点播；启用音源插件后可按标签切换浏览插件专辑。
- **歌词**：优先读取同目录同名 `.lrc`（自动识别 UTF-8/UTF-16/GBK/Shift_JIS 等编码并修复乱码），其次读取音频内嵌歌词；由独立开源模块 [universal-lyric-parser](https://github.com/Dreameisle-Dev/universal-lyric-parser) 提供双语自动拆分、同时间戳双语合并、增强型逐字时间戳与 `[offset:]` 校正，支持翻译开关、点击跳转和长行水平滚动。制作人员与版权头部由独立开源规则库 [lyrics-without-credits](https://github.com/Dreameisle-Dev/lyrics-without-credits) 自动剔除，欢迎前往贡献漏剔除或误剔除的歌词样本。
- **桌面歌词**：置顶悬浮窗；可调背景/文字不透明度、颜色和字体；支持单行/双行显示（第二行优先显示翻译，无翻译时显示下一句）；支持鼠标穿透，关闭穿透后可拖动窗口；`Ctrl+Alt+L` / `Cmd+Option+L` 或设置页开关。
- **任务栏歌词（Windows 10/11）**：基于独立开源模块 [electron-taskbar-widget](https://github.com/Dreameisle-Dev/electron-taskbar-widget) 在任务栏空档嵌入封面与两行歌词（自适应 Win10/Win11 任务栏高度与明暗主题）；字体、字重、颜色独立设置；`Ctrl+Alt+T`、托盘菜单或设置页开关。
- **菜单栏歌词（macOS）**：在状态栏图标旁显示当前歌词行；无时间轴歌词时显示歌名/歌手；超长行截断；`Cmd+Option+T`、托盘菜单或设置页开关。
- **播放统计**：长按左 `Shift` 0.5 秒打开；统计音质分级（Hi-Res / SQ / HQ）、完整播放/循环次数、总播放次数、日均播放和歌曲排行（支持记录在线插件曲目快照并在排行榜中直接点击回播）。
- **十段均衡器**：31 Hz–16 kHz，±12 dB，采用 31 Hz lowshelf + 62 Hz–8 kHz peaking + 16 kHz highshelf 级联拓扑，内置 12 组通透向预设与基于真实级联频响的自动前级防削顶；支持合并使用插件声明的 EQ 预设；关闭时旁路音频处理。
- **小窗模式与全屏**：`F5` 切换 300×340 迷你小窗（显示封面、曲目信息、四行歌词、进度与控制键）；`F11`（macOS 为 `Ctrl+Cmd+F`）或标题栏按钮切换应用全屏。
- **插件与扩展生态**：在「设置 → 05 · 插件与扩展」中从本地目录或 `.zip` / `.dplugin` 压缩包安装插件。每个已启用插件运行在独立的 Electron `utilityProcess` 中实现崩溃隔离与渲染器零注入，宿主 API 遵循显式权限声明（HTTPS 优先域名白名单、系统加密凭据 `safeStorage`、播控/队列/曲库/歌单/私有文件目录与声明式 UI 槽位）；注意 `utilityProcess` 并非操作系统级安全沙箱，插件本质上以当前用户权限运行本地 Node 代码（类似 VS Code 扩展），请仅安装来自可信来源的插件。详细开发说明见 [`dreamisle-plugin-sdk` 文档](./packages/dreamisle-plugin-sdk/README.md)。
- **系统集成与性能模式**：Windows SMTC 系统媒体控制；封面主色驱动环境光场；播放栏自动隐藏；封面区域滚轮调节音量；性能模式一键关闭模糊与动画以降低集显占用；完整中英文界面。

## 系统要求

| 平台 | 要求 |
| --- | --- |
| Windows | Windows 10/11 x64 |
| macOS | macOS 12 或更高（Intel / Apple Silicon） |
| 开发 | Node.js 22.12+（Electron 45 支持）、npm |

## 安装

项目暂未提供正式 Release，安装包来自 GitHub Actions 的构建产物（Artifacts），或从源码构建。

- **Windows**：运行 NSIS 安装包。安装包未签名，SmartScreen 可能提示，需选择「更多信息 → 仍要运行」。
- **macOS**：打开 DMG，将 Dreamisle 拖入「应用程序」。构建默认使用 ad-hoc 签名且未公证，首次启动可能需要在「系统设置 → 隐私与安全性」中允许打开。

## 使用

1. 首次启动时按提示添加一个或多个音乐文件夹（若已启用在线音源插件则可跳过本地文件夹引导）。
2. 底部控制栏按钮打开播放队列或专辑墙；右键歌曲可加入播放队列、自建歌单或执行插件扩展动作。
3. 长按左 `Ctrl` 打开歌单、文件夹树与在线音源/插件抽屉分组；长按左 `Alt` 打开播放队列；长按左 `Shift` 打开播放统计。
4. 按 `Ctrl+,` / `Cmd+,` 打开设置中心，可管理外观、曲库、桌面/任务栏/菜单栏歌词、十段均衡器以及第三方插件。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| Space | 播放 / 暂停 |
| Q / E | 上一曲 / 下一曲 |
| R | 切换播放模式（列表循环 / 单曲循环 / 随机） |
| A | 打开 / 关闭专辑墙（Cover Flow） |
| 长按左 Alt 0.5s | 显示 / 隐藏播放队列 |
| 长按左 Ctrl 0.5s | 显示 / 隐藏歌单 |
| 长按左 Shift 0.5s | 显示 / 隐藏播放统计 |
| F5 | 切换小窗模式 |
| F11 / Ctrl+Cmd+F | 切换应用全屏 |
| Ctrl+, / Cmd+, | 打开设置 |
| Ctrl+Alt+L / Cmd+Option+L | 显示 / 隐藏桌面歌词 |
| Ctrl+Alt+T | 显示 / 隐藏任务栏歌词（仅 Windows） |
| Cmd+Option+T | 显示 / 隐藏菜单栏歌词（仅 macOS） |
| H | 打开 / 关闭帮助 |
| Esc | 依次关闭右键菜单 / 详情弹层 / 设置 / 帮助 / 统计 / 抽屉 / 专辑墙 / 在线探索 / 全屏 |
| 封面区域滚轮 | 调节音量 |
| 点击歌词行 | 跳转到对应播放位置 |

说明：Windows 任务栏歌词的 `Ctrl+Alt+T` 仅响应左侧 Ctrl/Alt，避免与 AltGr 冲突；macOS 上的长按类快捷键对应 ⌥ / ⌃ / ⇧。

## 已知限制

- Windows 任务栏歌词依赖 Win32 / UIA 定位；使用第三方任务栏或高度定制的任务栏时可能无法嵌入。嵌入失败不会修改设置，仍可通过托盘菜单或设置关闭。
- macOS 菜单栏歌词为单行文本，超长歌词会截断，不显示翻译或逐字高亮。
- 桌面歌词第一行显示原文，第二行优先显示翻译（受翻译开关控制），没有翻译时显示下一句；菜单栏歌词只显示原文。
- 均衡器仅作用于应用内的播放链路，不影响系统声音。
- 插件运行在独立 `utilityProcess` 中提供崩溃隔离，且不允许向主窗口渲染进程注入任意 JS 或 DOM；但插件代码本身拥有完整 Node.js 能力与当前用户权限，仅应安装可信来源的第三方插件。
- 未实现自动更新，需要手动替换安装包。

## 数据与配置

应用数据目录：

- Windows：`%APPDATA%\dreamisle\`
- macOS：`~/Library/Application Support/dreamisle/`

目录内主要文件与子目录：

- `config.json`：由自研原子写入 JSON 存储（`src/main/json-store.js`）维护，包含曲库缓存、播放进度、音量、播放模式、播放队列、自建歌单、播放统计、插件启停状态与非敏感配置；损坏时会自动备份并提示恢复。
- `cover-thumbs/`：封面缩略图磁盘缓存（由 `dream-thumb://` 只读协议提供服务，超限自动按时间淘汰）。
- `plugins/`：已安装的第三方插件目录。
- `plugin-data/<pluginId>/`：按插件 ID 强隔离的 KV 存储（`storage.json`）、OS 加密凭据（`secrets.enc.json`）以及插件私有文件沙箱目录（`files/`）。
- `lyrics-cache/`：在线歌词插件为本地无歌词曲目匹配后的离线缓存。

歌词查找与处理顺序：同目录同名 `.lrc` → 音频内嵌歌词 →（可选）已启用 `lyrics-provider` 插件匹配 →（可选）已启用 `lyrics-transformer` 插件后处理。

## 技术栈

- Electron 45（ESM，`contextIsolation: true`，`sandbox: true`）
- 原生 JavaScript / CSS
- 自研原子 JSON 配置存储（`JsonStore` + 损坏恢复）
- `music-metadata`：音频元数据与内嵌封面解析
- Web Audio API：共享音频图（实时 FFT 频谱 + 10 段 lowshelf/peaking/highshelf BiquadFilter 级联 + 自动前级）
- Electron `utilityProcess` + `safeStorage` + 自定义协议（`dream-media://` 流媒体 CORS/Range 代理、`dream-thumb://` 缩略图协议）
- `koffi` + Win32 API：任务栏歌词定位、DPI、主题等 Windows 集成

## 开发

环境要求：Node.js 22.12+。

```bash
git submodule update --init --recursive  # 首次克隆未带 --recursive 时拉取全部子模块
npm ci
npm start          # 开发模式（带启动阶段耗时日志）
npm run build:win  # 构建 Windows 安装包
npm run build:mac  # 构建 macOS DMG
npm run format     # Prettier 格式化 src/
```

运行插件 SDK 单元测试：

```bash
npm --prefix packages/dreamisle-plugin-sdk test
```

- 构建产物输出到 `dist/`。
- `build:mac` 默认使用 ad-hoc 签名（`--config.mac.identity=-`），未公证；对外分发需要配置 Developer ID 证书并完成公证。
- Windows 安装包默认未签名；对外分发建议配置代码签名证书。
- GitHub Actions 在每次 push 时构建 Windows 与 macOS 产物（Artifacts）。

## 项目结构

```text
Dreamisle-electron/
├── README.md                    # 中文说明
├── README/README.en.md          # 英文说明
├── build/                       # electron-builder 资源（NSIS 自定义、macOS entitlements）
├── img/                         # 文档截图
├── packages/
│   ├── dreamisle-plugin-sdk/    # 官方零依赖插件 SDK、校验器、TS 类型与完整开发文档
│   ├── electron-taskbar-widget/ # 独立开源的 Windows 10/11 Electron 任务栏嵌入引擎（Git Submodule）
│   ├── lyrics-without-credits/  # 独立开源的歌词制作信息/头部剔除规则库与引擎（Git Submodule）
│   └── universal-lyric-parser/  # 独立开源的双语 + 增强型逐字 LRC 歌词解析器（Git Submodule）
└── src/
    ├── main/                    # 主进程：窗口、托盘、曲库、歌单、队列持久化、IPC
    │   └── plugins/             # 插件宿主：扫描安装、utilityProcess 隔离、权限网关、流代理、存储沙箱
    ├── preload/                 # 预加载桥接（主窗口 / 桌面歌词 / 任务栏歌词）
    ├── lyrics/                  # 桌面歌词悬浮窗
    ├── taskbar/                 # Windows 任务栏歌词（Win32 定位、布局、渲染、日志）
    ├── menubar/                 # macOS 菜单栏歌词（状态栏标题）
    ├── shared/                  # 主/渲染共享纯逻辑（歌词解析、i18n、均衡器、统计、专辑/文件夹分组）
    ├── renderer/                # 主窗口渲染进程（HTML / JS / CSS，含插件桥接与声明式扩展槽位）
    └── assets/                  # 应用图标
```

## License

MIT
