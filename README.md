# WindowRelay

用 Chrome 或 Edge 远程操作 Mac 上的 Codex 窗口。支持中文输入、文字划选和右键菜单。一次只连接一个浏览器页面，只共享一个窗口。

**[下载 WindowRelay 1.1.1 安装包](https://github.com/962412311/WindowRelay/raw/refs/heads/main/WindowRelay-1.1.1-macOS-arm64.pkg)** · Apple 芯片 · macOS 15 或以上 · 免激活

[查看完整源码和构建步骤](DEVELOPMENT.md) · [非商业许可](LICENSE)

## 如何连接

```mermaid
flowchart TD
    A{"两台电脑在同一个局域网吗？"}
    A -->|是| B["使用 Mac 的局域网地址"]
    A -->|否| C["两端连接同一个 Tailscale 网络"]
    C --> D["使用 Mac 的 Tailscale 地址"]
    B --> E["打开 WindowRelay 提供的 HTTPS 地址"]
    D --> E
    E --> F["核对证书指纹 → 输入配对码 → 开始控制"]
```

**同一局域网**　让两台电脑接入能互相访问的 Wi-Fi 或有线网络。在浏览器打开 Mac 的局域网地址，例如 `https://192.168.1.20:8787`。同一网络下无需安装 Tailscale。

**在外连接**　出门前先完成以下设置并试连一次。

1. Mac 和浏览器所在电脑都[安装 Tailscale](https://tailscale.com/download)，用同一个账号登录，确认两台设备在[同一个网络](https://tailscale.com/docs/how-to/quickstart)中在线。
2. 在 Mac 的 Tailscale 设置中确认已开启 [Allow incoming connections](https://tailscale.com/docs/features/client/manage-preferences)。若网络设有访问规则，需允许浏览器所在设备访问 Mac 的 TCP `8787`。
3. 在 Tailscale 中查看 **Mac 的 [100.x 地址](https://tailscale.com/docs/concepts/tailscale-ip-addresses)**，在浏览器打开对应的地址，例如 `https://100.88.12.34:8787`。保持 Mac 唤醒、桌面解锁、共享开启。

WindowRelay 自动监听 `0.0.0.0:8787`，所有 IPv4 接口同时可用，不用选择网卡或配置网段。请把示例 IP 换成 Mac 上实际可达的地址。无需配置路由器端口转发，请勿把控制端口暴露到公网。

## 首次连接

| 在哪里 | 怎么做 |
| --- | --- |
| **Mac · 安装** | 双击 `.pkg`，从「应用程序」打开 WindowRelay。升级前先退出旧版。 |
| **Mac · 授权** | 打开「应用程序」中的 ChatGPT.app，登录 Codex，保留一个未最小化的主窗口。按提示允许 WindowRelay 使用辅助功能和屏幕录制，按系统要求重新打开应用。 |
| **Mac · 开始共享** | 点 **开始共享**，在需要的网址旁点 **复制地址**。若系统询问是否允许 Relay 或 WindowRelay 接受传入连接，请核实应用后点 **允许**。 |
| **浏览器 · 配对** | 打开复制的完整地址。首次访问时核对浏览器所示自签名证书的 SHA-256 指纹，须与 Mac 窗口一致。输入 Mac 显示的 12 位配对码，在 5 分钟内点 **配对**。 |

> **无需申请激活码。请只给自己的浏览器配对，配对码不要发给他人。** 已配对的浏览器再次打开同一地址会自动接管。更换地址或清除浏览器数据后，可在 Mac 上点 **生成配对码**。新配对会替换原浏览器的授权。

## 操作速查

| 要做什么 | 操作 |
| --- | --- |
| 查看或控制 | 顶部点 **仅查看** 暂停输入。再点画面时，第一次只恢复控制。 |
| 操作鼠标 | 左键点击，按住左键划选文字，滚轮滚动。右键打开快捷菜单，按 <kbd>Esc</kbd> 或点菜单外关闭。 |
| 输入文字 | 点击 Codex 输入框即可使用输入法。<kbd>Shift</kbd> + <kbd>Enter</kbd> 换行，<kbd>Enter</kbd> 发送。 |
| 编辑文字 | <kbd>Ctrl</kbd> + <kbd>A</kbd> 全选，<kbd>Ctrl</kbd> + <kbd>Z</kbd> 撤销，<kbd>Ctrl</kbd> + <kbd>Y</kbd> 重做。 |
| 调整画面 | 顶部选 **适应** 看完整窗口。H.265 解码异常时切回 **H.264**。右上角箭头展开延迟、帧率和流量。 |

**结束使用**　浏览器点 **断开** 仅断开当前连接。Mac 点 **停止共享** 或关闭 WindowRelay 才会结束共享。换电脑前可点 **撤销配对**。已授权的浏览器能执行窗口内的真实操作，包括审批。

<details>
<summary>安装受阻、无法连接或需要校验安装包</summary>

- 该版本尚未获得 Apple Developer ID 签名和公证。若 macOS 拦截安装，请先核实来源和下方校验值，再参考 [Apple 的安全打开说明](https://support.apple.com/zh-cn/102445)。不必关闭系统安全保护。
- 页面打不开时，先核对地址是否包含 `https://` 和 `:8787`，再检查 Mac 是否休眠、[防火墙](https://support.apple.com/zh-cn/guide/mac-help/mh34041/mac)是否允许应用接收连接。访客 Wi-Fi 可能隔离设备。
- 换网后地址和证书可能更新。重新复制地址并核对指纹，指纹不符时请停止连接。

在下载目录运行 `shasum -a 256 WindowRelay-1.1.1-macOS-arm64.pkg`。**安装包**的 SHA-256 为

```text
1c32222f23e6dcc99235a65e334e6ea7ed9d4b32b1fbc7af0d7f69b2bbc164d2
```

</details>

## 源码与许可

[Mac 界面](mac/) · [视频与输入](native/) · [服务端](backend/) · [网页](backend/ui/) · [测试](test/) · [打包](scripts/)

WindowRelay 的自有代码和安装包采用 [PolyForm Noncommercial 1.0.0](LICENSE)。允许在许可范围内非商业使用、修改和再分发。分发时请附上许可全文或[许可链接](https://polyformproject.org/licenses/noncommercial/1.0.0)，并保留许可要求的声明。超出许可范围的商业使用须另获授权。第三方组件沿用[各自的许可](DEVELOPMENT.md#第三方组件)。
