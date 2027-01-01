# LanChat v0.1.1 预发布

本版本修复 Windows 源码目录包含空格时，`src/config.js` 未解码 `file://` URL，导致程序把字面量 `Document%20Files` 当作真实目录并在创建 `data` 目录时抛出 `ENOENT` 的问题。

## 修复内容

- 使用 `fileURLToPath(import.meta.url)` 解析源码根目录，正确处理 `Program Files`、`Document Files` 等含空格路径。
- 同步修复 `scripts/prepare-android.mjs` 中同类 URL 路径解析。
- 新增含空格目录的路径回归测试：
  - `npm run test:paths`
- Windows 与 Android Release CI 均会执行该回归测试。
- 安装包与 Release 资产版本号为 `0.1.1`。

## 临时绕行方案

如果仍使用旧版 `v0.1.0`，可先采用以下任一方式：

1. 将源码移动到不含空格的目录，例如 `D:\LanChat`；
2. 设置 `LAN_CHAT_DATA_DIR` 指向不含空格的可写目录。

注意：`LAN_CHAT_DATA_DIR` 只重定向数据目录；源码根目录仍用于静态资源等路径，因此含空格源码目录下最稳妥的方案是移动到无空格路径，或升级到本版本。

## 构建产物与校验

- Windows NSIS 安装包：`LanChat-Setup-0.1.1.exe`
- Windows 便携版：`LanChat-Portable-0.1.1.exe`
- Android Debug 包：`LanChat-Android-debug-0.1.1.apk`
- 各平台 SHA-256 清单会作为 Release 附件上传：
  - `LanChat-Windows-0.1.1-SHA256.txt`
  - `LanChat-Android-0.1.1-SHA256.txt`

请以 Release 附件中的实际哈希和文件大小为准；不要复用 `v0.1.0` 的哈希。

## 发布限制

- 当前 Windows 包未配置正式代码签名证书，首次运行可能出现 SmartScreen 提示。
- 当前 Android 包为 debug 构建，不是使用正式 release keystore 签名的发布包。
- 本版本为预发布版本，用于验证 Windows 空格路径修复和 CI 产物。
