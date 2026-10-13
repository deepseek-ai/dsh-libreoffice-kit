# 升级到 0.2.0-alpha6

帧转发 SDK 使用 `@deepseek-ai/libreoffice-kit/frame-forwarding` 及其 `/sdk`、`/verify`、`/browser`、`/electron`、`/electron/preload` 子路径。`native-render` 路径和旧导出名称已移除。

1. 将导入路径和发布目录中的 `native-render` 替换为 `frame-forwarding`。
2. 将 `NativeRender` 前缀替换为 `FrameForwarding`。其他 SDK 专属的 `Native` 前缀也替换为 `FrameForwarding`：例如，`NativeFrameLease` 改为 `FrameForwardingFrameLease`，`sendNativeFrame` 改为 `sendFrameForwardingFrame`。
3. 将 C/C++ 头文件 `dsh_render*.h` 改为 `dsh_frame_forwarding*.h`，符号前缀 `dsh_render_*` 改为 `dsh_frame_forwarding_*`，常量前缀 `DSH_RENDER_*` 改为 `DSH_FRAME_FORWARDING_*`。macOS 链接 `libdsh_frame_forwarding_sdk.a`，Windows 链接 `dsh_frame_forwarding_sdk.lib`。Node addon 改为 `frame-forwarding.node`。
4. 使用 alpha6 头文件和库重新构建原生消费方。更新打包、裁剪和签名文件清单，验证安装后的 alpha6 导出，并运行生产者连接、帧展示、输入和显式关闭检查。

通信字段、协议编号和引擎 ABI 结构版本不变。Windows ARM64 保留 0.1.5 转换引擎，WASM 保留已发布的 0.2.0-alpha5 包；这些保留引擎不使用改名后的 C SDK。
