# 局域网通信台（LanChat）

一个零第三方运行时依赖的局域网聊天与文件传输工具：自动发现同一 WiFi 下的设备，支持文本、图片、语音、分块文件传输、断点续传、手动接收、响应式 Web UI、Windows 桌面壳和 Android 调试包构建配置。

> 本项目当前面向可信局域网与自用场景。HTTPS 使用首次启动自动生成的自签名证书；未做代码签名、公网部署或正式 Release 发布。

## 功能

- UDP 广播/多播自动发现，也支持手动输入 IP 添加设备。
- 设备间 HTTPS 通信，支持文本、图片、语音和任意文件。
- 大文件按 4 MB 分块传输，支持重复分块幂等处理和中断后续传。
- 接收方默认手动确认，可在设置中开启自动接收。
- 图片/语音可在浏览器内预览和播放，文件可下载或打开。
- 响应式 Web UI，适配手机浏览器、触摸操作、安全区和底部紧凑布局。
- PWA manifest、图标、Service Worker 离线缓存，可在 iPhone Safari / Android Chrome 中“添加到主屏幕”。
- Windows Electron 桌面壳：单实例锁、托盘、关闭最小化、端口占用提示、内置 Node 服务自动启动。
- Android Capacitor 工程配置与 GitHub Actions debug APK 构建流程。

## 快速开始

### 1. 启动服务

```bash
npm install
npm start
```

Windows 也可双击 `start.bat`。启动后：

- 本机界面：`http://127.0.0.1:53317`
- 局域网 HTTPS 界面：`https://<本机局域网IP>:53318`
- UDP 发现端口：`53317`

其他设备打开 `https://<主机IP>:53318`。首次访问会出现自签名证书警告，这是本地加密证书未被公共 CA 签发导致的；可在浏览器中选择“高级 → 继续访问”。Android WebView 已配置允许用户安装的 CA，但系统仍可能提示证书不受信任。

### 2. Windows 防火墙

首次在 Windows 上运行时，允许 Node.js 或“局域网通信台”通过专用网络防火墙。若未弹出提示，可在“Windows 安全中心 → 防火墙和网络保护 → 高级设置 → 入站规则”中放行：

- TCP `53317`：本机 Web 界面。
- TCP `53318`：设备间 HTTPS 与文件传输。
- UDP `53317`：局域网设备发现。

仅在可信家庭/办公 WiFi 下使用，不要把这些端口暴露到公网。

### 3. 手机浏览器与 PWA

iPhone 使用 Safari 打开主机的 `https://<IP>:53318`，点击分享 → “添加到主屏幕”。Android Chrome 可使用“添加到主屏幕”或“安装应用”。

手机浏览器中的录音、相册、拍照和文件选择需要用户主动授权；若浏览器拒绝权限，请在系统设置中检查 Safari/Chrome 权限。iOS Safari 对后台运行、本地网络和 PWA 离线能力有系统限制；锁屏后 Web 页面可能被挂起，不能像原生应用一样持续运行 UDP/TCP 服务。

### 4. 手机作为客户端，而不是节点

当前 Android/iOS WebView 或 PWA 不能直接运行完整 Node.js UDP/TCP 服务端，因此手机端定位为连接电脑/主机节点的客户端。手机和电脑必须在同一 WiFi、同一网段，并能访问主机的 `53318` 端口。

若未来要求手机也成为可被发现、可接收文件的节点，需要额外原生插件或独立 Flutter/原生实现，例如：

- Android：`NsdManager`/`WifiManager` 多播锁、前台服务、原生 HTTP/TCP 服务。
- iOS：`NetService`/`NWListener`、本地网络权限、后台模式和文件共享能力。

本轮不声称已实现手机 P2P 节点能力。

## Windows 桌面版

### 本地构建

需要 Windows 10/11、Node.js 20+ 和 npm：

```powershell
npm install
npm run icons:generate
npm run dist:win
```

产物位于 `dist/`：

- `LanChat-Setup-0.1.0.exe`：NSIS 安装包，含开始菜单和卸载入口。
- `LanChat-Portable-0.1.0.exe`：免安装便携版。

安装包未做代码签名，Windows SmartScreen 可能显示“未知发布者”。这是因为没有购买和配置代码签名证书；不要把未签名安装包分发到不可信环境。

桌面版用户数据位于 Electron `userData/data`，接收文件默认保存到“下载/LanChat”。

## Android APK

### 本地构建

需要 JDK 17、Android SDK、Build-Tools 和 Platform-Tools：

```bash
npm install
npm run icons:generate
npm run mobile:add:android
node scripts/prepare-android.mjs
npx cap sync android
cd android
./gradlew assembleDebug
```

Debug APK 路径：

```text
android/app/build/outputs/apk/debug/app-debug.apk
```

该 APK 使用 Android debug 签名，仅适合测试和内网分发；不是正式发布签名包。

## GitHub Actions

仓库包含两个工作流：

- `.github/workflows/windows-build.yml`：在 `windows-latest` 上安装依赖、生成图标、运行冒烟测试、执行 electron-builder，并上传 NSIS 与 portable 产物。
- `.github/workflows/android-build.yml`：在 `ubuntu-latest` 上安装依赖、生成图标、运行冒烟测试、添加 Capacitor Android 工程、执行 Gradle 构建并上传 debug APK。

两者均在 `push` 到 `main` 和手动 `workflow_dispatch` 时触发，产物保留 30 天。

查看 Actions：

```text
https://github.com/sequoia-cyber/lan-im-file-transfer/actions
```

如果 Linux 本地缺少 Wine、Android SDK 或 JDK 17，无法在当前环境生成 Windows/Android 产物；以 GitHub Actions 或对应系统本地构建结果为准。工作流失败时，应先查看失败步骤日志，再修复并重跑。

## iPhone 边界

本轮 iOS 交付范围仅为：

- iPhone Safari 响应式布局、安全区、触摸目标和底部导航。
- PWA manifest、图标、Service Worker 离线缓存和“添加到主屏幕”。
- 录音、相册、拍照、文件选择权限提示。
- HTTPS 自签名证书信任说明。
- iOS 本地网络/局域网访问限制说明。

本轮不包含 iOS 原生工程、IPA、代码签名、macOS 构建工作流或 Apple Developer 账号配置。未来原生 App 需要 Mac、Xcode、Apple Developer 账号、Bundle ID、签名证书和描述文件。

## 常见问题

### 手机找不到电脑

1. 确认手机和电脑连接同一 WiFi，且没有开启 AP 隔离/客户端隔离。
2. 在电脑防火墙中放行 TCP `53317`、TCP `53318` 和 UDP `53317`。
3. 在手机浏览器手动输入 `https://<电脑局域网IP>:53318`。
4. 确认电脑没有使用 VPN、代理或多网卡导致地址不一致。

### 浏览器提示证书不受信任

这是自签名证书的正常提示。本地自用可选择继续访问；Android 可安装主机生成的 `cert.pem`，但企业策略或较新系统可能限制用户证书。生产部署应使用受信任 CA 签发的证书。

### 手机不能接收文件

当前手机端是客户端，文件由电脑主机发送到手机浏览器；手机浏览器可能限制后台下载、存储空间和大文件。若需要手机作为接收节点，需要后续原生实现。

### Windows 安装包被 SmartScreen 拦截

未签名安装包会出现“未知发布者”。仅在确认来源可信时选择“仍要运行”。正式分发前需要代码签名证书。

### 端口被占用

默认端口为 `53317`、`53318`、UDP `53317`。可通过环境变量修改：

```bash
LAN_CHAT_PORT=53317 LAN_CHAT_TLS_PORT=53318 npm start
```

## 测试

```bash
npm test
```

冒烟测试覆盖文本消息、文件分块、手动确认、断点续传和 SHA-256 一致性。

## 许可证

本项目仅用于学习和可信内网工具场景。未包含代码签名、正式 Release、公网服务或外部发布。
