# 局域网通信台（LanChat）

一个面向局域网的聊天、图片、语音和文件传输工具。核心网络能力由 Node.js 本地服务提供：UDP 自动发现、HTTPS 设备间通信、文本消息、原图图片、语音消息、任意文件分块传输、断点续传和手动/自动接收。

当前版本包含：

- Node.js 零运行时第三方依赖的局域网服务；
- 响应式 Web 界面，支持手机浏览器和 PWA “添加到主屏幕”；
- Windows Electron 桌面壳与 NSIS/portable 打包配置；
- Android Capacitor 调试 APK 构建配置与 GitHub Actions；
- iPhone Safari/PWA 使用说明。

> 本轮**不包含公网中继、NAT 穿透、公网测速调度、iOS 原生工程/IPA 签名**。手机端当前定位为连接电脑或主机节点的客户端；纯 WebView/PWA 不能直接运行完整 UDP/TCP 服务端。

## 1. 架构与能力边界

### 1.1 运行形态

浏览器和手机 WebView 无法直接监听 UDP 多播、原始 TCP 套接字或运行设备间 TLS 服务，因此本版本采用“主机运行 Node.js 服务 + 多端界面”的结构：

```mermaid
flow LR
  subgraph 主机 A
    UA[桌面 Web/Electron UI] <--> HA[Node 服务<br/>HTTP 127.0.0.1:53317 / HTTPS :53318]
    HA --> DA[UDP 发现 :53317]
    HA --> FA[文件分块与本地存储]
  end

  subgraph 手机/其他电脑
    UB[iPhone Safari/PWA 或 Android Capacitor] <-->|HTTPS + SSE| HA
  end

  subgraph 主机 B
    HB[Node 服务] <--> DB[UDP 发现]
    HA <-->|HTTPS 分块传输 :53318| HB
  end
```

- 本机浏览器：`http://127.0.0.1:53317`，仅绑定回环地址。
- 局域网设备和手机：`https://<主机局域网IP>:53318`。
- UDP 发现：多播 `224.0.0.167:53317`，并向各网卡广播地址发送公告。
- 文件传输：发送方切成 4 MB 分块，逐块 PUT 到接收方；重复块幂等，中断后可续传。
- 实时事件：服务端通过 SSE 推送设备、消息和传输状态。

### 1.2 手机端真实边界

| 平台 | 本轮交付 | 不能声称已实现的能力 |
|---|---|---|
| iPhone | Safari 响应式界面、PWA manifest/图标/离线缓存、“添加到主屏幕”、录音/相册/文件选择和通知降级说明 | 不能作为 UDP/TCP 节点自动发现其他设备；不能后台长期运行 Node 服务；本轮不产出 IPA |
| Android | Capacitor 7 壳、权限配置、调试 APK CI 流程、系统录音/相册/通知权限申请 | WebView 内不能直接运行完整 Node.js UDP/TCP 服务；默认作为主机客户端，而不是独立局域网节点 |
| Windows | Electron 壳、托盘、单实例锁、端口重试、NSIS/portable 配置和 CI | 未做代码签名，SmartScreen 会出现未签名提示 |

若未来要让手机本身成为局域网节点，需要额外原生插件或独立 Flutter/原生实现，例如在 Android/iOS 原生层实现 UDP 发现、TCP/HTTPS 文件服务、前台服务和文件存储；这不属于本轮 Web/PWA + Capacitor 客户端范围。

### 1.3 模块划分

| 文件 | 职责 |
|---|---|
| `src/config.js` | 端口、目录、块大小、设备名等配置 |
| `src/identity.js` | 设备 ID、名称和持久化 |
| `src/store.js` | 消息、传输记录、设置的 JSON 持久化 |
| `src/cert.js` | 首次启动生成包含本机 IP SAN 的自签名证书 |
| `src/network.js` | 枚举 IPv4、子网掩码和广播地址 |
| `src/discovery.js` | UDP 多播/广播公告、查询响应和发现事件 |
| `src/transfers.js` | 文件邀约、确认、分块写入、组装和 SHA-256 校验 |
| `src/server.js` | HTTP/HTTPS 路由、SSE、设备注册表和传输编排 |
| `public/` | 响应式 Web UI、PWA manifest、Service Worker 和图标 |
| `electron/main.js` | Windows 桌面壳、托盘、单实例锁、内置服务生命周期 |
| `capacitor.config.json` | Android Capacitor 配置 |
| `scripts/prepare-android.mjs` | 生成 Android 权限和网络安全配置 |
| `.github/workflows/` | Windows exe 与 Android APK 的 CI 构建流程 |

## 2. 协议摘要

### UDP 发现

公告报文示例：

```json
{
  "type": "announce",
  "v": 1,
  "device": {
    "id": "uuid",
    "name": "Alice",
    "port": 53318,
    "addresses": ["192.168.1.10"],
    "version": "0.1.0"
  },
  "sentAt": "2026-12-26T12:00:00.000Z"
}
```

启动后立即公告，之后每 5 秒公告一次；收到查询时单播回复。自动发现失败时，可手动输入 `IP` 或 `IP:53318`，前端会自动补全 HTTPS 端口。

### 主要 HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/info` | 设备身份、名称、HTTPS 端口和本机地址 |
| GET | `/api/state` | 设备、消息、传输和设置快照 |
| POST | `/api/devices/manual` | 手动连接设备 |
| POST | `/api/messages` | 发送文本消息 |
| POST | `/api/outgoing/prepare` | 创建发送方文件邀约 |
| PUT | `/api/outgoing/:id/chunks/:index` | 上传文件分块 |
| POST | `/api/files/offers` | 接收方创建文件邀约 |
| PUT | `/api/files/:id/chunks/:index` | 接收方写入分块 |
| POST | `/api/files/:id/accept` | 手动模式接受文件 |
| POST | `/api/files/:id/decline` | 拒绝文件 |
| GET | `/api/files/:id/content` | 下载或内联预览文件 |
| POST | `/api/settings` | 修改自动保存和设备名称 |
| GET | `/api/events` | SSE 实时状态流 |

## 3. 源码运行

### 3.1 环境要求

- Node.js 20 或更高版本（开发验证使用 Node.js 22）；
- OpenSSL 命令行工具，用于首次生成自签名证书；
- Windows 防火墙允许 UDP `53317` 和 TCP `53318`。

```bash
cd lan-chat
npm install
npm start
```

启动后：

- 本机浏览器：`http://127.0.0.1:53317`
- 其他电脑或手机：`https://<主机局域网IP>:53318`
- 首次访问 HTTPS 时会出现自签名证书警告，这是局域网自签名证书的预期现象。

### 3.2 环境变量

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `LAN_CHAT_PORT` | `53317` | 本地 HTTP UI 端口，同时作为默认 UDP 端口 |
| `LAN_CHAT_TLS_PORT` | `53318` | 设备间 HTTPS 端口 |
| `LAN_CHAT_UDP_PORT` | `53317` | UDP 发现端口 |
| `LAN_CHAT_MULTICAST` | `224.0.0.167` | 多播地址 |
| `LAN_CHAT_DEVICE_NAME` | 主机名 | 初始设备名称 |
| `LAN_CHAT_DATA_DIR` | `./data` | 身份、消息、传输和证书目录 |
| `LAN_CHAT_DOWNLOAD_DIR` | `./data/downloads` | 接收文件目录 |
| `LAN_CHAT_AUTO_SAVE` | `false` | 是否自动接受并保存文件 |
| `LAN_CHAT_CHUNK_SIZE` | `4194304` | 文件分块大小，单位字节 |
| `LAN_CHAT_DISABLE_DISCOVERY` | `false` | 测试时关闭 UDP 发现 |

## 4. Windows 桌面版

### 4.1 本地打包

在 Windows 上执行：

```powershell
cd lan-chat
npm install
npm test
npm run dist:win
```

`dist:win` 直接调用 electron-builder；内置服务首次启动时会在 Electron `userData/data` 中生成自签名证书。若希望把证书预置进安装包，可先执行 `npm run cert:generate`，但这不是打包成功的必要条件。

预期产物：

- `dist/LanChat-Setup-0.1.0.exe`：NSIS 安装包；
- `dist/LanChat-Portable-0.1.0.exe`：免安装便携版；
- `dist/win-unpacked/局域网通信台.exe`：未压缩的 Windows 程序目录。

安装包支持：

- 中文产品名“局域网通信台”；
- 开始菜单和桌面快捷方式；
- 卸载入口；
- 自定义应用图标；
- 每用户安装，默认不要求管理员权限；
- 安装目录可更改。

Electron 主进程已处理：

- 单实例锁：重复启动时聚焦已有窗口；
- 关闭窗口时最小化到托盘；
- 托盘菜单显示/退出；
- 默认端口被占用时向后重试 10 次；
- 启动失败弹窗；
- 退出时停止内置 Node 服务；
- 用户数据放在 Electron `userData/data`；
- 接收文件默认放在系统“下载/LanChat”目录。

### 4.2 Windows 防火墙与权限

首次运行时，Windows 可能弹出防火墙提示。需要允许：

- UDP `53317`：局域网设备发现；
- TCP `53318`：设备间 HTTPS、消息和文件传输。

如果只在本机使用，可只允许专用网络；如果需要手机或其他电脑访问，应允许专用网络入站规则。

### 4.3 未签名提示

当前没有代码签名证书，因此：

- 安装包和便携版均**未做代码签名**；
- Windows SmartScreen 可能显示“Windows 已保护你的电脑”；
- 可点击“更多信息”→“仍要运行”；
- 这不是已经完成可信签名的正式发布包。

如需消除 SmartScreen，需要后续购买并配置 Windows 代码签名证书，或使用受信任的签名服务；本轮未获得授权，不会执行签名或公开发布。

### 4.4 常见问题

1. **手机/其他电脑打不开页面**  
   确认与主机在同一 WiFi/子网，使用 `https://主机IP:53318`，并在防火墙中放行 TCP `53318`。

2. **看不到其他设备**  
   检查 UDP `53317` 是否被防火墙拦截；关闭 VPN、AP 隔离或访客网络；也可手动输入对方 IP。

3. **端口被占用**  
   Electron 会自动尝试后续端口；若仍失败，可设置 `LAN_CHAT_PORT` 和 `LAN_CHAT_TLS_PORT` 后重试。

4. **文件保存在哪里**  
   桌面版默认在“下载/LanChat”；源码运行时默认在 `data/downloads`。

5. **证书警告是什么**  
   服务使用首次生成的自签名证书。局域网内可继续访问，但它不代表公网可信身份；不要把该服务直接暴露到公网。

## 5. iPhone Safari / PWA

本轮不做 iOS 原生工程、签名或 IPA。iPhone 端通过 Safari 使用响应式 Web 界面，并支持“添加到主屏幕”。

### 5.1 使用步骤

1. 在 Windows 或另一台主机上启动 LanChat 服务。
2. iPhone 连接同一 WiFi，打开：

   ```text
   https://<主机局域网IP>:53318
   ```

3. 首次访问时信任自签名证书：
   - 点击“高级”；
   - 选择“继续访问”；
   - 若 Safari 不允许直接继续，需要在主机上使用受信任证书，或把主机证书安装到 iPhone 并信任。
4. 点击 Safari 底部“分享”→“添加到主屏幕”。
5. 从主屏幕图标启动后，界面以独立 PWA 形式显示，包含主题色、图标和离线 app shell 缓存。

### 5.2 已适配的移动端体验

- 安全区 `env(safe-area-inset-*)` 适配刘海屏和底部手势条；
- 触摸目标至少 44 px；
- 底部输入区和紧凑设备列表；
- 录音按钮、相册/拍照/文件选择；
- 图片预览、语音内联播放和 `playsinline`；
- PWA manifest、192/512/maskable 图标、Apple touch icon；
- Service Worker 缓存 app shell；API 请求不缓存；
- 页面隐藏时，若已授予通知权限，新消息可显示系统通知；
- 不支持通知或后台运行时，界面会保留在线 SSE 连接和手动刷新降级。

### 5.3 iOS 限制

- Safari/PWA 不能在后台持续运行 Node.js UDP/TCP 服务；手机本身不是自动发现节点。
- iOS 本地网络访问、局域网权限和后台刷新策略由系统控制；企业/学校网络或 AP 隔离可能阻止设备互访。
- 自签名 HTTPS 证书在 iOS 上的信任策略比桌面浏览器更严格；生产使用建议配置受信任证书或设备证书管理方案。
- 录音、相册、通知等权限需用户在系统弹窗中授权；拒绝后可在 iOS“设置 → Safari”中调整。
- 本轮没有生成 IPA，也没有配置 Apple Developer 账号、描述文件或 App Store 发布。

## 6. Android Capacitor 客户端

### 6.1 构建配置

Android 端使用 Capacitor 7，`webDir` 指向 `public`。执行：

```bash
npm install
npx cap add android
node scripts/prepare-android.mjs
npx cap sync android
cd android
./gradlew assembleDebug
```

Windows 本地构建 Android 时，最后一步可使用：

```powershell
cd android
.\gradlew.bat assembleDebug
```

调试 APK 输出位置：

```text
android/app/build/outputs/apk/debug/app-debug.apk
```

`scripts/prepare-android.mjs` 会补齐：

- `INTERNET`；
- `RECORD_AUDIO`；
- `CAMERA`；
- `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO`；
- `POST_NOTIFICATIONS`；
- 允许用户安装的 CA 证书进入信任锚的网络安全配置。

### 6.2 Android 使用说明

1. 安装 CI 生成的 debug APK，或在 Android Studio 中运行。
2. 手机与主机连接同一 WiFi。
3. 在设置中填写主机地址：

   ```text
   https://<主机局域网IP>:53318
   ```

4. 首次连接自签名主机时：
   - 可通过 Android 系统证书安装入口安装主机 `cert.pem`；
   - 或使用由受信任 CA 签发的证书；
   - 仅靠 Capacitor WebView 不会自动绕过所有证书错误。
5. 录音、相册、通知权限在首次使用时申请；拒绝后可在系统应用设置中开启。

当前 debug APK 使用 Android 调试密钥签名，可用于测试安装，但不是正式发布签名。

## 7. GitHub Actions 构建产物

仓库已提供两个 workflow：

- `.github/workflows/windows-build.yml`
  - 运行在 `windows-latest`；
  - 执行 `npm install`、图标生成、语法检查、紧凑冒烟测试、NSIS 构建和 portable 构建；
  - 分别上传 `dist/LanChat-Setup-*.exe` 为 `LanChat-NSIS-<run_number>`、`dist/LanChat-Portable-*.exe` 为 `LanChat-Portable-<run_number>` artifact；失败时上传构建诊断 artifact。
- `.github/workflows/android-build.yml`
  - 运行在 `ubuntu-latest`；
  - 配置 Node 22、JDK 21、Android SDK 35 和 Gradle 缓存；
  - 执行语法检查、紧凑冒烟测试、`cap add android`、权限准备、`cap sync` 和 `:app:assembleDebug`；
  - 上传 `android/app/build/outputs/apk/debug/app-debug.apk` 为 `LanChat-Android-debug-<run_number>` artifact。

在 GitHub 仓库的 **Actions** 页面选择对应 workflow，或推送 `main` 分支即可触发。Windows 分别上传 NSIS 安装包和 portable 可执行文件，Android 上传 debug APK；Artifact 保留 30 天，具体以仓库设置为准。


### 7.1 最近一次已验证产物

提交 `dd051eabcf43aa51fa8e5790ba4e38530a73fb76`（Actions #31）已实际构建成功：

| 平台 | Actions 运行 | Artifact | 大小 / 校验 |
|---|---|---|---|
| Windows NSIS | [52050580448](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580448) | [`LanChat-NSIS-31`](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580448/artifacts/17951219458) | 116 MB；artifact ZIP SHA-256 `da0b292240e2065e0a7983d785f9457aac2d804b10b7f66ae9956a79ebd5ff6b` |
| Windows portable | [52050580448](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580448) | [`LanChat-Portable-31`](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580448/artifacts/17952765271) | 106 MB；artifact ZIP SHA-256 `26597345b58ce1f1abcb6abc30cb026315ef2d5129737c9a87070ce7ac4afe84` |
| Android debug APK | [52050580432](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580432) | [`LanChat-Android-debug-31`](https://github.com/sequoia-cyber/lan-im-file-transfer/actions/runs/52050580432/artifacts/17951793930) | ZIP 3.57 MB；ZIP SHA-256 `08da6e6ef6709c2f2f7369da888900f182b876e956ab918627e57ff890d936a8`；解压后 `app-debug.apk` 为 4,125,581 字节，APK SHA-256 `a534392b1940c150db88ba04592fd13f4886a610751edcf968715b46989a29de` |

下载方式：打开对应 Actions run 页面，在 **Artifacts** 区域下载；也可直接打开上表的 artifact 链接。Artifact 由 GitHub 保留 30 天。Windows exe 未做代码签名，Android APK 使用 debug 密钥签名，均不是正式发布产物。

## 8. 已执行的验证

### 8.1 自动化测试

已重新执行：

```bash
npm test
```

结果：

```text
smoke test passed: 文本、文件分块、手动确认、断点续传、SHA-256 一致性均通过
```

覆盖：

- 设备信息和手动 IP 连接；
- 文本消息投递；
- 200 KB 文件按 64 KB 分块传输；
- 手动接受后完成传输；
- 接收文件 SHA-256 与源文件一致；
- 断点续传和重复分块幂等。

### 8.2 桌面与移动端配置验证

当前 Linux 环境已实际完成：

- JavaScript/JSON 语法检查通过；
- `npm install` 成功；
- `npx cap add android` 成功生成 Android 工程；
- `node scripts/prepare-android.mjs` 成功补齐权限和网络安全配置；
- `npx cap sync android` 成功同步 Web 资源；
- Windows 打包过程中成功生成 `dist/win-unpacked/局域网通信台.exe`（PE32+ x64）和 NSIS 中间包。

GitHub Actions 已在 Windows runner 上实际完成 NSIS 与 portable 构建，并在 Ubuntu runner 上实际完成 Android debug APK 构建；最近成功结果见 [7.1 节](#71-最近一次已验证产物)。这些产物来自 CI，不代表已进行代码签名、Release 发布或正式分发。

当前 Linux 环境仍缺少 Wine，且默认 JDK 为 11、未配置完整 Android SDK，因此不能在本机完整复现 Windows exe 或 Android APK；本地可执行语法检查、冒烟测试、Capacitor 工程生成和资源同步。完整安装包/APK 以 GitHub Actions 或对应原生平台本地构建结果为准。

## 9. 数据与隐私

默认数据目录：

```text
data/
├── device.json
├── messages.json
├── transfers.json
├── settings.json
├── cert.pem / key.pem
└── downloads/
    ├── partial/
    └── outgoing/
```

Windows Electron 版使用 Electron `userData/data`，接收文件默认在“下载/LanChat”。消息和文件只在局域网设备之间传输，不经过内置中心服务器。

当前安全边界：

- 设备间使用 TLS，但证书为自签名，尚未做证书指纹锁定或配对校验；
- 本地 HTTP 仅绑定回环地址，局域网访问走 HTTPS；
- 接口默认信任同一局域网内设备，不适合直接暴露公网；
- 未做代码签名、发布签名或公网部署。

## 10. 后续演进

1. 手机原生节点：Android 前台服务、UDP 发现、HTTPS 文件服务和系统分享。
2. 设备配对码、证书指纹钉扎、消息端到端加密和文件校验增强。
3. 可选 WebSocket 中继、NAT 穿透、公网连通性测速和阈值可配置调度。
4. 语音格式选择、波形展示、后台播放和传输历史搜索。
5. 正式 Windows/Android 代码签名、版本发布和自动更新。
