# KOOK 语音用户音量 dB 调节插件

一款无损增强插件，将 KOOK（原开黑啦）语音频道中右键成员弹出的「调整用户音量」百分比滑块替换为真正的对数 **dB（分贝）** 调节滑块，并在左下角语音控制栏新增独立的 **入场/离场音效与他人伴奏 dB 混音模块**，同时为 KOOK 原生伴奏音量竖向滑块附加实时 dB 数值显示（v1.2.0）。

## 核心特性

1. **真正对数 dB 刻度与精准增益**：
   - 基准 **`0.0 dB` = `100%` 原生音量**（`1.0x` 线性增益）。
   - 默认量程 **`-40.0 dB ~ +12.0 dB`**（滑块最左端死区为 **`-∞ dB`** 静音；`±0.6 dB` 内自动磁吸 `0.0 dB`，按住 `Shift` 禁用磁吸）。
   - 绕过 KOOK `PcRtcBackend` 在 `100%` 以上偷偷按 `0.25x` 压缩的限制，在底层媒体客户端直接传入精确浮点增益 $g = 10^{\text{dB}/20}$（底层音频引擎支持 `0.0 ~ 10.0`，最高 `+20.0 dB`）。
2. **极简原生风格 UI**：
   - 保持 KOOK 原有菜单视觉不变，仅在「调整用户音量」标题右侧显示实时 `dB` 读数，并在滑块悬停/拖拽/滚轮气泡中同步显示实时 `dB` 值。
   - **双击**滑块或右上角 `dB` 读数：立即复位 **`0.0 dB`**。
   - **鼠标滚轮**：按 `0.5 dB` 精细步进调节（按住 `Shift` 为 **`0.1 dB`** 步进）。
   - **右键点击**标题旁的 `dB` 读数：快捷切换量程预设：
     - `-40 ~ +12 dB (默认)`
     - `-60 ~ +20 dB (宽量程/最大增益)`
     - `-40 ~ +9.5 dB (300% 上限)`
     - `-30 ~ +6 dB (精细微调)`
3. **独立入场/离场音效与伴奏 dB 混音模块（左下角语音栏入口）**：
   - 在 KOOK 左下角语音控制栏（`.audio-controller-icos`）中嵌入原生风格的 **混音图标按钮**（点击弹出混音面板，有伴奏成员时亮起琥珀色状态点，有独立 dB 覆盖时亮起绿色状态点）。
   - **入场 / 离场音效（所有人）**：支持 `-40.0 ~ 0.0 dB` 与 `-∞ dB` 静音，通过 `voiceService._enterLeaveSound` 与 `HTMLMediaElement.prototype.play` 双层拦截，独立控制所有人的特殊 VIP 入场/离场音效（`join_voice` / `leave_voice`）及默认进出房提示音，完全不改动 KOOK 全局提示音音量（不影响消息提示、开闭麦、听筒静音音）；支持实时削减播放中音效、点击「试听」即时预览，以及随时点击徽章切回「跟随系统」。
   - **他人伴奏音量**：自动实时识别语音频道中开启伴奏的其他成员（排除自己），对其音频流叠加全局「他人伴奏 dB」调节（支持跟随主量程预设，负 dB 衰减或正 dB 增益，`0 dB` 刻度参考线与安全静音保护）；成员停止伴奏后立即无损恢复其原有个人音量（注：由于 KOOK 将对方的伴奏与人声混合为单条流传输，衰减伴奏期间会同步按该 dB 比例作用于该开伴奏成员的语音流）。
   - **KOOK 原生伴奏滑块实时 dB 显示**：保留 KOOK 自带伴奏音量竖向滑块的同时，在其顶部无损附加实时 `dB` 读数徽章（如 `0.0 dB`、`-6.0 dB`、`-∞ dB`），支持鼠标滚轮微调与双击复位 `0.0 dB`。
4. **无损挂载、不修改 `app.asar` 任何字节**：
   - 由于 Electron 默认启动顺序为 `app.asar -> app`，安装器将官方 `resources/app.asar` **无损重命名为 `resources/app-orig.asar`**，同时保留 `resources/app.asar.unpacked` 并创建 NTFS 目录联接 `resources/app-orig.asar.unpacked -> resources/app.asar.unpacked`，然后由 `resources/app/index.js` 优先接管并引导加载原版 `app-orig.asar/src/bootstrap.js`。
   - 卸载时自动移除联接点与 `resources/app` 并把 `app-orig.asar` 原封不动改回 `app.asar`。
   - 保留原版旧用户音量百分比无损折算为初始 dB（如 `100% -> 0.0 dB`、`50% -> -6.0 dB`、`300% -> +3.5 dB`），首次升级后音量不跳变。

## 安装与卸载

> **重要**：因为 Windows 下运行中的 `KOOK.exe` 会锁定 `app.asar` 文件，安装或卸载切换加载入口前需要先彻底退出 KOOK（或通过批处理脚本自动关闭并重启）。

### 单文件 EXE 安装器（推荐用于分享与传播）

- **直接分发**：将 `dist/KOOK-dB音量插件安装器.exe`（约 132 KB，内嵌全部插件源码、零外部依赖、无需 Node.js）直接发送给好友即可。
- **使用方式**：在 Windows 10/11 双击运行，支持自动探测 KOOK 安装目录（注册表 / 运行中进程 / 常见路径）、一键安装或更新、一键安全卸载还原、自动关闭并重启 KOOK，以及查看 `%TEMP%\kook-db-volume.log` 诊断日志。
- **命令行静默模式**（可选）：支持 `--install`、`--uninstall`、`--status`、`--kook-dir <目录>`、`--restart`、`--log-file <路径>`。
- **修改源码后重新打包**：双击 `打包EXE.bat`（或运行 `node build-exe.mjs`），将自动调用系统内置 `.NET Framework 4` 的 `csc.exe` 重新生成单文件 EXE。

### 桌面客户端版（源码目录批处理方式）

- **安装**：双击运行 `安装插件.bat`（若 KOOK 正在运行，按 `Y` 可自动关闭并重启 KOOK 完成生效）；或在退出 KOOK 后运行 `node installer.mjs install`（也可带 `--restart` 参数自动重启）。
- **检查状态**：`node installer.mjs status`（需 `active=true` 且 `shadowedByAsar=false`）。
- **卸载**：双击运行 `卸载插件.bat`（或运行 `node installer.mjs uninstall --restart`），恢复官方原生滑块。
- **启动日志诊断**：启动后可在 `%TEMP%\kook-db-volume.log` 查看加载器与 preload 注入记录。

> **客户端更新提示**：当 KOOK 官方客户端自动更新或覆盖出新的 `app.asar` 后，只需再次打开单文件 EXE 点击「一键安装 / 更新插件」（或双击 `安装插件.bat`）即可 1 秒重新适配新版本。

### 网页版（Tampermonkey 油猴脚本）

在浏览器扩展 Tampermonkey 中导入 `dist/kook-db-volume.user.js`，打开 [KOOK 网页版](https://www.kookapp.cn/app) 即可使用对数 dB 刻度与滚轮/双击复位 UI（网页版最大增益上限取决于浏览器 WebRTC/KOOK 网页端接口限制）。

## 文件结构

- `dist/KOOK-dB音量插件安装器.exe`：单文件独立安装包（内嵌引导器与插件核心，适合传播）
- `packager/KookDbInstaller.cs`、`build-exe.mjs`、`打包EXE.bat`：单文件 EXE 源码与编译打包脚本
- `src/db-math.js`：dB / 线性振幅增益 / 滑块归一化位置 / KOOK 百分比换算纯函数模块
- `src/kook-db-volume.js`：核心双层音频钩子与原生样式滑块 UI
- `loader/index.js`、`loader/preload-inject.js`：Electron 36 无损引导与早期 preload 拦截器
- `installer.mjs`、`安装插件.bat`、`卸载插件.bat`：Node.js 安装/卸载与状态校验工具
- `dist/kook-db-volume.user.js`：KOOK 网页版油猴脚本
- `tests/verify.mjs`、`tests/verify-exe.mjs`：核心插件自动化测试与单文件 EXE 端到端验证脚本
