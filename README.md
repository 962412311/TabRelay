# TabRelay · 通过网页远程控制 Codex 窗口

在另一台电脑上用 Chrome 或 Edge 打开共享地址，就能看到 Mac 上的 Codex 实时画面，点击按钮、输入中文或使用右键菜单。一次只共享一个窗口，只允许一个浏览器页面接入。

**[下载 TabRelay 1.2.0](https://github.com/962412311/TabRelay/raw/refs/tags/v1.2.0/TabRelay-1.2.0-macOS-arm64.pkg)**　Apple 芯片 · macOS 15 及以上 · 免激活

**从 WindowRelay 升级**　先退出旧版，再安装并打开 TabRelay。原地址、配对和流量统计继续有效。若系统提示，请重新授权。

## 三步开始

1. **Mac 安装**　双击 `.pkg`，从「应用程序」打开 TabRelay。打开同目录的 ChatGPT.app 并登录 Codex，保持 Mac 唤醒、桌面解锁，只留一个未最小化的 Codex 主窗口。
2. **Mac 共享**　按提示允许「辅助功能」「录屏与系统录音」和 Relay 的传入连接。按需重开应用，点 **开始共享**，在可访问的网址旁点 **复制地址**。
3. **浏览器配对**　打开完整的 HTTPS 地址。首次连接时，将浏览器显示的证书 SHA-256 指纹与 Mac 上的指纹逐一核对。一致后，在 5 分钟内输入 Mac 显示的 12 位配对码，点 **配对**。下次打开同一地址即可自动接管。

> 配对后可以输入文字、点击按钮和批准操作。只给自己的浏览器配对，切勿分享配对码。指纹不符时请停止连接。

## 打开哪个地址？

```mermaid
flowchart LR
    A{"两台电脑在同一局域网？"} -->|是| B["Mac 局域网 IP"]
    A -->|否| C["两端连入同一 Tailscale 网络"]
    C --> D["Mac 的 Tailscale IP"]
    B --> E["浏览器打开 https://IP:8787"]
    D --> E
```

- **同一局域网**　两台电脑接入可互访的 Wi-Fi 或有线网络，打开类似 `https://192.168.1.20:8787` 的地址。
- **异地使用**　两端[安装 Tailscale](https://tailscale.com/download)，用同一账号登录并确认均在线。Mac 开启 [Allow incoming connections](https://tailscale.com/docs/features/client/manage-preferences)，访问规则须允许 TCP `8787`。打开 Mac 的 Tailscale 地址，例如 `https://100.88.12.34:8787`。

示例 IP 请换成 Mac 的实际地址。应用监听 `0.0.0.0:8787`，无需选择网卡或网段。请勿将端口转发到公网。

## 操作速查

| 操作 | 方法 |
| --- | --- |
| 鼠标 | 左键点击，按住划选文字，滚轮滚动。右键打开菜单，`Esc` 关闭。 |
| 输入 | 点击输入框即可使用中文输入法。`Enter` 发送，`Shift + Enter` 换行。 |
| 编辑 | `Ctrl + A` 全选，`Ctrl + Z` 撤销，`Ctrl + Y` 重做。 |
| 画面 | 选 **适应** 查看完整窗口。可切换 H.264 / H.265。右上角箭头展开延迟、帧率和流量，累计值保存在浏览器，可手动清零。 |
| 控制 | 点 **仅查看** 暂停控制。再次点击画面时，第一次点击只恢复控制。 |
| 退出 | 网页 **断开** 只结束当前连接。Mac 点 **停止共享** 或关闭应用结束共享，点 **撤销配对** 取消授权。 |

<details>
<summary>安装受阻、连不上或没有画面</summary>

- **安装受阻**　本包未经 Apple Developer ID 签名和公证。先核对下方校验值，再按 [Apple 指引](https://support.apple.com/zh-cn/102445)操作。
- **无法访问**　确认 Mac 保持唤醒且已开始共享，防火墙允许 Relay 传入连接。换网后重新复制地址并核对指纹。
- **配对失效**　在 Mac 点 **生成配对码**。新配对会替换原浏览器的授权。
- **黑屏或断连**　确认 Mac 已解锁、窗口未最小化、辅助功能和录屏权限已开启。关闭重复页面，切回 **H.264** 后点 **重连**。

在下载目录运行 `shasum -a 256 TabRelay-1.2.0-macOS-arm64.pkg`，结果应为

```text
21e5d6a245e49cd8091e0c3b7d1caeb6f7cf6016a0e1d7ab85858313361523eb
```

</details>

## 源码与许可

[完整源码、构建与测试](DEVELOPMENT.md) · [第三方许可](DEVELOPMENT.md#第三方组件)

TabRelay 是独立开发的第三方工具，与 OpenAI 无隶属关系。自有代码和安装包采用 [PolyForm Noncommercial 1.0.0](LICENSE)。可按许可非商业使用、修改和再分发。分发时须附许可或其链接并保留必要声明，超出许可范围的商业用途须另获授权。
