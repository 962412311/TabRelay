# 从源码构建 TabRelay

普通用户可直接[下载安装包](README.md)。从 1.2.0 起，WindowRelay 更名为 TabRelay。首次共享无需激活，浏览器仍须配对。升级时请先退出旧版，确认新版能用后可移除原来的 WindowRelay.app。

## 构建

在 Apple 芯片 Mac 上安装 macOS 15 或更高版本、Xcode 命令行工具、Go 1.25 或更高版本。

```sh
git clone https://github.com/962412311/TabRelay.git
cd TabRelay
bash scripts/build.sh
python3 scripts/audit.py dist/TabRelay-1.3.9-macOS-arm64.pkg
```

首次构建需要下载 Go 模块。构建脚本会校验依赖，运行 Go 测试，把网页嵌进 Relay，编译三个原生可执行文件，对应用做本地临时签名，最后在 `dist/` 生成安装包。整个过程无需设备 ID、授权文件、私钥或开发者证书。安装包未使用 Developer ID 签名或公证。本地重建的时间戳和签名可能不同，[README 中的校验值](README.md)仅对应本次构建的安装包。

## 源码导航

| 位置 | 负责的功能 |
| --- | --- |
| [mac/](mac/) | AppKit 窗口、权限提示、共享状态、配对码和撤销操作 |
| [backend/](backend/) | Go 服务、Codex 账号核对、地址发现、HTTPS、浏览器配对、WebSocket 中继 |
| [backend/ui/](backend/ui/) | 可直接编辑的 HTML、CSS、JavaScript，含 WebCodecs 解码、输入法与流量统计 |
| [native/](native/) | 从当前 Mac 读取光标、ScreenCaptureKit 采集、VideoToolbox 编码、窗口定向输入 |
| [scripts/](scripts/) | 图标生成、安装器配置、构建与校验 |
| [test/](test/) 和 [backend/relay_test.go](backend/relay_test.go) | 原生窗口、浏览器交互、权限与网络测试 |

## 回归测试

先完成构建。在已登录图形桌面的 Mac 上安装 Node.js、Chrome 和 Edge，然后从仓库根目录运行以下命令。

```sh
npm install --prefix .tools --no-save --no-package-lock --ignore-scripts playwright
export VIDEO_PLAYWRIGHT="$PWD/.tools/node_modules/playwright"
bash scripts/check.sh
```

默认检查会执行 Go 竞态检测、静态检查、安装包审计、隐藏窗口布局和坐标测试，并用模拟的视频流检查安装包内的网页。它不会安装应用或连接真实的 Codex 窗口。

需要验证真实采集时，先登录 `/Applications/ChatGPT.app`，保留一个未最小化的 Codex 窗口，为运行测试的终端授予辅助功能和录屏权限，再运行 `bash scripts/check.sh --live`。此模式会读取当前 Codex 登录状态，并在临时目录启动仅监听回环地址的服务。Chrome 和 Edge 会各自完成配对、H.264 和 H.265 解码、页面刷新和撤销授权。测试不向窗口发送键鼠输入。H.265 测试需要浏览器支持硬件解码。

## 运行与隐私

- 当系统权限齐全时，TabRelay 启动后会尝试自动共享。共享期间监听 `0.0.0.0:8787`，每 5 秒自动更新本机 IPv4 地址和证书，不按来源网段筛选。控制接口仍会检查配对授权、Host 和 Origin。只允许一个已配对页面接入。浏览器能看到可用会话名，可切换、新建、控制和请求关闭 Codex 窗口。一次只采集选中的窗口。
- 共享期间，Relay 通过本机 ChatGPT 应用自带的 Codex CLI 核对账号。浏览器连接视频时才启动窗口采集。关闭 TabRelay 管理窗口后共享继续运行。点「停止共享」或退出应用会结束共享。
- 为兼容旧版，应用和安装包的标识符、数据目录、浏览器存储键和配对协议保留原值。在同一台 Mac、同一用户和原浏览器地址下升级，可继续使用已有授权和偏好。
- 配对记录和 HTTPS 证书及私钥保存在 `~/Library/Application Support/WindowRelay/`。请勿提交或公开这个目录、配对码、浏览器凭据或包含它们的截图。
- 新建项目的目录选择器沿用父窗口标签。辅助功能树中直接附属的 `AXSheet` 提供画面，系统打开面板服务接收输入。宿主窗口、子窗口及服务进程的标识留在 Mac 上。打开或关闭面板时更换视频流并丢弃旧流的输入。
- 剪贴板操作使用当前连接和窗口的视频流编号。每个上传分块最多 36 KiB，每四块由 Mac 确认一次。接收端检查传输编号、字节偏移、大小、文件名和目标输入框。类型 5 的响应独立于视频帧计数，包含传输编号、结果类型和可选数据。浏览器不会在恢复焦点时主动查询系统剪贴板。
- 普通文件只接受文件名和内容。Mac 在临时目录中创建私有子目录，保留文件供目标应用读取。反向传输只处理本次复制产生的本地普通文件。网页要求用户点按保存，不能指定 Mac 上的读取路径。
- macOS 的窗口定向指针依赖非公开系统接口。升级 macOS 或 ChatGPT.app 后应重新验证鼠标、文字选择和右键菜单。

## 第三方组件

TabRelay 的自有代码采用 [PolyForm Noncommercial 1.0.0](LICENSE)。[Go](https://go.dev/LICENSE) 和 [Gorilla WebSocket 1.5.3](https://github.com/gorilla/websocket/blob/v1.5.3/LICENSE) 各自保留原许可。三份许可全文都随应用安装在 `TabRelay.app/Contents/Resources/` 中。[Playwright](https://github.com/microsoft/playwright/blob/main/LICENSE) 用于浏览器测试。
