# 原生渲染 SDK

[English](README.md) | 中文

`@deepseek-ai/libreoffice-kit/native-render` 将经过授权的原生生产者连接到 Electron Main，像素不经过 DSH Host。这个公开子路径提供 Node/TypeScript 生产者与接收者，以及不依赖 Electron 的 C/C++ SDK。包内明确列出可供编译的源码；macOS 使用 IOSurface 与 Mach 端口传递，Windows 使用 D3D11 共享 NT 句柄和仅拥有者可访问的命名管道。独立 browser 与 Electron 子路径提供呈现和纹理所有权管理；消费方负责鉴权和应用控制协议。

## 接收端

每个窗口创建一个 `createBudget(maxBytes)`，传给窗口内所有 `createReceiver({ maxFrames, maxBytes, budget, displayAdapter, readbackTimeoutMs, framePolicy }, onEvent)`。通过应用已有生命周期启动生产者，仅调用一次 `bindProducer(pid)` 绑定其 PID，并直接向生产者提供私有 `endpoint`。端点包含认证凭据，不得进入 Renderer 或日志。

帧事件通过 `transport: "shared-texture"` 携带八字节原生句柄、生产者的 `frameId` 和接收端持有的 `deliveryId`。仅在 Electron 发出 `allReferencesReleased` 后调用 `release(deliveryId)`；提交队列和帧超时不解除消费者的所有权。生产者复用已释放的帧 ID 时，交付 ID 仍然不同。重复释放返回 false。`close()` 异步等待已提交 GPU 工作完成并回收所属线程；已交付资源保留至显式释放或接收端销毁。GPU 停滞可能使关闭持续等待；取消操作不会释放该 GPU 仍在使用的资源。

Windows shared-texture 接收端要求 `displayAdapter` 提供合成器实际使用的适配器 LUID；缺失时创建失败。生产者在认证时报告设备 LUID，接收端逐帧验证纹理的实际适配器。同卡时，带 keyed mutex 的生产者纹理直接导入；旧纹理复制到接收端持有的共享目标。`sourceKeyedMutex` 报告实际源纹理描述符，与握手声明无关。跨卡时，原生工作线程读回整张源纹理，将其预乘 BGRA 像素上传到合成器所用适配器上的共享纹理。JavaScript 仅接收句柄。`adapterId` 标识源卡；`presentationAdapterId` 标识导出纹理所属适配器，macOS IOSurface 的该值为 null。

接收端在 Windows 上通过 Chromium 可识别的 keyed mutex 协调目标纹理的 GPU 访问；Electron 的引用释放回调控制生命周期，不能代替这项同步。跨卡复制遵循行跨度，GPU 读回复制完成后立即归还源信用；独立目标仍保持占用，直到 Electron 释放其交付。同卡复制和 macOS IOSurface 的源信用仍随交付释放。GPU 完成通知在设备支持时复用 fence 事件，否则使用有界 query 轮询。`readbackTimeoutMs` 限制原生帧准备与交付的时间；超时或取消会停止新工作，同时保留已提交复制的资源，直到 GPU 完成或设备移除。Worker 终止和接收端垃圾回收使用相同的异步清理。

[Chromium 152 使用 `INFINITE` 获取 key 0](https://github.com/chromium/chromium/blob/24072c1aa400ec4a89dc738b6b6acd12a8589b6f/gpu/command_buffer/service/dxgi_shared_handle_manager.cc#L129)。直接交付前，接收端工作线程有界获取并释放锁，检查源纹理是否就绪。这将可能的 CPU 等待移至该线程，不复制像素，也无法限制 Chromium 自身的等待。生产者必须在提交前释放锁，且在信用归还前不得访问表面。在检查后违反规则的生产者仍可能阻塞 Chromium 或触发 GPU 看门狗。

shared-texture 的 `framePolicy` 默认为 `ordered`，保留 Office 瓦片等独立请求与响应帧。连续流可以选择 `latest`：完成的中转读回替换尚未开始上传的帧，最多保留一帧等待和一帧上传。两个暂存槽允许源复制与等待目标的准备帧并存。目标被持有时停止后续上传；有序交付在两个暂存槽均占用时也停止读回。

字节预算为每个 macOS 分配或声明 keyed mutex 的 Windows 同卡分配预留一份表面。旧同卡分配预留源和目标各一份。可选 hello 能力声明允许较小的预留；声明 keyed mutex 却提供无锁纹理的生产者会被拒绝。未声明但带锁的源纹理也可直接导入，预算仍按旧路径保守预留。中转最多预留 `N = maxFrames` 张源纹理、`N` 张独立目标及两张暂存纹理。目标和暂存容量按当前连接申请过的最大帧计算；源及池扩容通过一次原子预算授予。中转将每帧限制为 `maxBytes / (2N + 2)` 字节，向生产者声明其 `N` 倍的额度。三帧、256 MiB 配置下，三张 4K BGRA 源与五张接收端纹理合计预留 253.125 MiB。闲置存储保留预算；关闭释放独立池槽，仍被持有的各目标仅保留自己的预算直到释放。渲染进程队列和画布存储有独立限制；该预算不是进程内存上限。

`send(json)` 将控制消息加入有界队列，不让 Main 阻塞于原生 I/O。生产者消息以 `message` 事件到达。除端点凭据外还验证操作系统提供的对端身份。接收端只接受一个生产者连接且不能重新绑定。发生错误时消费者应终止或替换该连接。交付前丢弃的帧释放其原生资源；已交付帧在连接关闭后仍需显式释放。

## Windows 原生子窗口

不透明视口可以选择 `presentation: 'native-window'`，传入 `parentWindow: browserWindow.getNativeWindowHandle()` 和 `displayAdapter: null`。接收端在父窗口的 UI 线程上创建子 HWND，生产者永远不会接收它。`setGeometry({ x, y, width, height, clip, visible })` 用父窗口客户区物理像素提供完整视口和交集裁剪矩形。定位不等待 GPU 工作。鼠标命中测试穿透至同线程的 Chromium 子窗口，消费者保留现有 DOM 输入处理。

子窗口覆盖其可见矩形中的全部 HTML。它适用于全屏放映和没有 HTML 覆盖层的视口；Office 编辑、HTML 选区和 HTML 光标视图继续使用 shared-texture。HTML 放映控件与其重叠时隐藏子窗口。HWND swapchain 不透明（`DXGI_ALPHA_MODE_IGNORE`），预乘 BGRA 保持原样，但不支持与 HTML 逐像素透明混合。需要包含子窗口的页面截图或 GIF 应使用操作系统采集；Electron `capturePage` 不包含它。

`QueryDisplayConfig` 选择驱动子窗口所在显示器的适配器，与 Electron 的 GPU 无关。工作线程使用双缓冲 flip-discard swapchain，最大帧延迟为一帧，并由帧延迟可等待对象驱动。同卡源复制和跨卡读回在 GPU fence 完成后归还生产者信用；目标图像和后台缓冲区的复用仍等待 GPU 与 flip 完成。该后端要求 `framePolicy: 'latest'`，省略时自动选择，显式 `ordered` 会被拒绝。呈现进行期间最多等待一张准备好的图像。

原生子窗口容量为 `N + 5` 帧：最多 `N` 张生产者表面、一张保留图像、两张 flip 缓冲区和两个源暂存槽。同卡也预留暂存容量，因此移动到另一显示适配器时无需增加生产者信用或超出已预留的池。每帧上限为 `maxBytes / (N + 5)`。切换显示卡时先等旧 flip 完成并回收其缓冲区，再通过临时暂存转移保留图像，最后创建新 swapchain；无需生产者重新发布。隐藏或最小化时停止呈现和消费新源帧，恢复时复用保留图像。遮挡通知负责唤醒暂停的 swapchain，不进行空闲轮询。

`presented` 事件包含帧元数据及源卡、呈现卡 ID，不携带句柄或释放租约。它表示 `Present` 接受了该图像，不代表物理扫描输出完成。`capture()` 同时只允许一个请求，返回 PNG `image` Buffer 及保留的成功呈现帧元数据。正在处理的替换图像完成呈现后才会被捕获，等待受请求发起时的 `readbackTimeoutMs` 截止时间约束。没有可用图像或超过截止时间时，截图请求失败。GPU 读回及 WIC 编码在原生工作线程执行。截图在帧池预算之外增加一张有界暂存图像及编码器、PNG 存储；它按需执行，不是逐帧显示路径。

## Node/TypeScript 生产者

在所属 Node 进程中，从 `@deepseek-ai/libreoffice-kit/native-render` 导入 `createProducer`。将接收端绑定至该 Node 进程的 PID；进程内插件使用 `process.pid`。传入私有端点、`maxPendingOperations`、`operationTimeoutMs` 及可选原生引擎描述符。等待 `ready`，并在所属插件的销毁流程中注册显式 `close()`。[TypeScript API](index.d.ts) 定义操作和资源所有权。

专用原生工作线程串行执行连接、上传、引擎回调、锁等待及提交。独立轮询线程收到信用和控制事件后唤醒它；表面获取不使用定时器轮询。就绪前可以将操作入队；超出额度的普通操作被拒绝，包括控制消息。每个持有的租约均预留一个 discard 队列位置，因此队列满时仍可归还表面。等待额度的获取操作不会阻塞工作线程执行。获取超时仅拒绝该请求，不关闭生产者。传输故障或无法确认 GPU 完成的错误会关闭连接。`closed` 在排队操作全部完成，且工作线程、客户端和引擎销毁后解决。事件监听器异常被隔离；监听器自行负责诊断。Worker 终止通过异步原生清理处理。 设置 `DSH_RENDER_DIAGNOSTICS=1` 可将已隔离的生产者回调异常报告到 stderr。

`acquire(width, height)` 返回显式表面租约。等待 `writeBgra(buffer, stride)` 或 `render()`，再调用 `submit(frameId, metadata)` 或 `discard()`；表面的 `close()` 等同于 discard。忙碌或已消费的表面拒绝复用。垃圾回收不会归还帧额度。提交消耗租约，但底层纹理仍须等待接收端释放该帧后才可复用。

CPU 上传借用非共享的 Node Buffer，直到返回的 promise 完成。在此期间，调用者不得修改 Buffer、分离其底层 ArrayBuffer 或转移所有权。行跨度可以大于紧密排列的行宽。绑定层持有 Buffer，省去绑定层的中间复制；C SDK 仍需复制或上传像素。CPU 上传不属于 GPU 零拷贝。

持续 GPU 渲染需要提供由另一 Node addon 通过 [dsh_render_node.h](include/dsh_render_node.h) 导出的引擎。[引擎回调](include/dsh_render_engine.h) 在生产者工作线程上串行运行，描述符保留至引擎销毁。`render` 借用已获取的原生纹理，并在返回前释放导入对象。Windows 回调在所提供设备的即时上下文上排队命令，由 SDK 持有 key 0；回调不得重复获取该锁。macOS 回调在返回前完成 GPU 工作。两者都须遵守取消回调。第三方回调必须及时返回；SDK 无法抢占任意引擎代码。引擎创建、更新和销毁不得调用 JavaScript。

`start({ width, height, generation, frameIntervalMs })` 在原生代码中持续渲染；`update(json, inputSequence)` 批量更新引擎状态，`stop()` 停止新帧。帧间隔包含渲染耗时，支持 `1000 / 60` 等小数；已过的截止时刻会被跳过，不会突发补帧。启动前必须释放手动租约。帧元数据包含请求 ID、视口代次、修订号和最新应用的输入序列。[Direct2D 适配器](examples/direct2d/engine.cc) 与 [Node 导出](examples/direct2d/addon.cc) 在共享 GPU 纹理上绘制，并与 C 对照使用同一引擎。它是渲染适配示例，不是应用启动入口。

引擎 ABI v2 在获取表面前增加 `prepare`：有变化返回 1，无变化返回 0，失败返回 -1。无变化的帧不获取、不提交，也不消耗信用。已声明的变化在等待信用期间保持待处理；准备工作继续按流的节奏执行，新更新也可以替换信用到达后要绘制的状态。启动和调整尺寸强制生成一帧，更新会让下一次变化检查立即具备执行条件。ABI v1 保持持续渲染；Node 手动调用方通过不获取、不提交来跳过一帧。手动 `surface.render()` 不调用 `prepare`。

同卡时，显示可以沿用 C 生产者的原生路径，不逐帧执行 JavaScript 或像素读回。端到端性能仍取决于引擎工作量、回调、节奏、GPU 选择及 CPU 复制。实际显示帧间隔、跳过的修订、输入到观测帧延迟和内存需分别测量；到达吞吐不等于显示 FPS。两种语言使用相同的接收端自动传输策略。

## C/C++ 生产者

包含 `include/dsh_render.h` 并链接对应的 `libdsh_render_sdk.a` 或 `dsh_render_sdk.lib`，也可以构建 `sdk.json` 列出的源码。API 不依赖 Node 或 Electron。仅一个线程执行轮询；获取、写入、提交和归还表面可以在另一线程执行。调用者必须串行使用同一图形上下文。先中断轮询并等待该线程退出，所有 API 调用返回后再关闭客户端。

在 Windows 上，`dsh_render_connect_with_device` 接受应用的 `ID3D11Device`，并保留引用至关闭。传入空值或使用 `dsh_render_connect` 会创建默认设备。`dsh_render_connect_with_options` 还限制连接及握手时长，并接受在连接线程执行的取消回调。应用自行选择 GPU，DSH 选择传输方式。使用被接管设备的即时上下文时须与 SDK 写入串行执行。macOS 要求传入空设备。

首次获取表面时返回空值，等待接收端授予分配额度。轮询后在所属应用适合的时机重试，不得忙等。分配请求进入共享 FIFO 预算队列。额度同时覆盖闲置池和显示中的帧。其他获取空值表示额度不足；终止性分配错误由轮询返回 `kind = -1` 和说明文本。轮询返回负数时停止处理，并在关闭前保留诊断信息。消费者必须限制操作总时长，超时后断开连接。

纹理采用左上原点、sRGB、BGRA8 预乘像素。Windows 表面带有使用 key 0 的 keyed mutex。获取租约不加锁：SDK CPU 上传和引擎回调持有写锁；外部 GPU 写入方通过 `dsh_render_surface_keyed_mutex` 或导入 API 自行持锁。写入方将命令排队后释放 key 0，并在提交或归还前释放导入对象和视图。CPU 上传在返回前复制输入，不等待 GPU 完成；`dsh_render_write_bgra_with_timeout` 限制锁获取时间。`AcquireSync` 可能阻塞 CPU。macOS 写入方必须在提交或归还前完成 GPU 工作。复用表面需要重新获取租约，Windows 上还必须取得写锁。GPU 访问释放失败时，应关闭连接，不得复用表面。

帧 ID 必须是 1 到 9007199254740991 之间的整数，且在尚未释放的提交中唯一。`dsh_render_submit` 提交成功返回 1，失败返回 0。提交失败后，有效的获取仍归调用方所有，可在满足相同 GPU 完成要求后重试或归还。

Windows Vulkan 和 D3D12 消费者在表面获取期间，通过 `dsh_render_surface_shared_handle` 借用 NT 句柄。消费者必须使用 SDK 所在的 GPU 适配器，并在导入 API 中启用 keyed mutex 同步，遵守上述所有权规则。句柄归 SDK 所有，调用方不得关闭。macOS 上该函数返回空值。接收端复制会在实际纹理描述符声明 keyed mutex 时有界获取源锁；旧纹理仍要求写入已经完成。

应用 JSON、帧关联、输入语义、视口代次及输入确认由消费者协议定义。控制消息上限为 16383 个 UTF-8 字节。SDK 不向网页暴露任意进程启动或原生句柄。

## 构建与验证

在目标平台运行 `node scripts/build.mjs`，并提供完整且匹配的 Node 头文件。SDK 版本读取公开 Kit 包元数据。需要时显式设置 `DSH_NODE_INCLUDE`；Windows 还需要开发者工具链环境和 `DSH_NODE_LIB`。构建产出预编译 Node-API 插件、静态 SDK 及 SHA-256 回执。正常安装不调用编译器。公开 Kit 打包必须包含同一源码提交的四个平台，不能打包局部产物。校验同时检查插件和静态库架构、二进制和源码哈希、版本及协议。Desktop 运行时仅保留目标平台插件和必要元数据、许可证。

构建后在本目录运行 `pnpm test`。测试沿用串行范围，覆盖 C 传输、Node 生产者、异步关闭及 Worker 终止。`DSH_NATIVE_RENDER_PACKAGE_ROOT` 可选择已安装 SDK，`DSH_NATIVE_RENDER_DIAGNOSTICS` 可将失败诊断保留到包外目录。Windows 子窗口测试使用本包声明的 Electron 测试依赖，并需要无遮挡的交互桌面；另一个窗口冒烟测试加载未经修改的已安装 addon，无需编译夹具，检查呈现、保留图像捕获、恢复、替换接收者和关闭。托管 ARM64 环境先清理首次登录界面，本地测试不会关闭其他应用。性能及 Electron 共享纹理导入仍需实际 GPU 验证。

## 浏览器与 Electron 呈现

`@deepseek-ai/libreoffice-kit/native-render/browser` 导出 `NativeFrameDisplay`、`createNativeFramePainter`、`createNativeWindowPainter` 及其类型。导入此入口不会加载 Electron、Office 或原生 addon，也不会分配图形资源。泛型视图标识保留应用定义的字符串类型。原生窗口桥接仅提供几何、捕获和错误观察；应用负责视图创建、鉴权、生产者控制和输入仲裁。

`NativeFrameDisplay.present()` 接管帧租约，在绘制或拒绝后释放。隐藏文档等待恢复可见；代次变化或销毁会取消等待。所属应用另行更新生产者的可见性。移除画布前先销毁 display。原生窗口占位元素不创建画布上下文，只跟踪几何和裁剪；HTML 控件覆盖时应隐藏子窗口。

`@deepseek-ai/libreoffice-kit/native-render/electron` 为 Electron Main 导出 `detectNativeRenderAdapter` 和 `sendNativeFrame`。适配器探测在同一指定期限内等待 Chromium 完整 GPU 信息，并观察其导出的 Direct3D11 纹理。不支持的后端或软件合成模式会返回 `null`，不创建离屏窗口。取消操作同时覆盖 GPU 初始化和窗口构造。应用验证接收方和帧元数据后，`sendNativeFrame` 接管交付信用，直至提交失败或 Electron 释放最后一个 GPU 引用。其完成不代表 GPU 已释放。必需的失败回调在 Main 释放导入引用或归还交付信用前同步停止生产者 I/O；随后提交 Promise 拒绝。

`@deepseek-ai/libreoffice-kit/native-render/electron/preload` 为沙箱 preload 导出 `createNativeTextureReceiver`。打包此入口时将 Electron 保持为外部依赖，并在启动生产前安装文档唯一的接收器。每个视图最多注册一个监听器。取消订阅和撤销只停止未来交付；消费者显式释放前仍持有已交付租约。无消费者、提取帧失败或监听器抛错均会释放导入纹理。调用方负责 IPC 鉴权和应用生命周期。

## 分发

公开 Kit 包独立提供 Node SDK、SDK 元数据、校验器、browser 和 Electron 入口。`./native-render/examples/direct2d` 导出编译后的 Direct2D 生产者；`./native-render/examples/node-producer` 和 `./native-render/examples/electron-baseline` 定位可执行诊断示例。以 SDK JSON 所在目录为根解析 `header`、`sources` 和 `staticLibraries[target]`。原生渲染无需 LibreOffice 引擎，只使用此功能时可用 `--omit=optional` 安装 Kit。正常安装和运行使用包内插件，不编译或下载额外原生二进制。Direct2D 生产者入口已编译为 JavaScript；显式诊断构建在调用方临时目录产出引擎插件，再通过 `addonPath` 传入。

浏览器绘制器、display、窗口几何、Electron 适配器探测及通用纹理所有权测试源自 DeepSeek Harness 提交 `21261bee8b9a820c62c9e42cade3ff644b747a29` 的 `packages/client/native-render` 与 `apps/desktop`。通用生产者和基线诊断源自该提交的 `apps/desktop/tests/native-render-{gpu,node-gpu}`。单元测试随实现维护；DSH 保留产品集成测试。SDK 元数据通过 `examples.gpuProducer` 和 `examples.direct2dReference` 提供 C 示例路径。基线诊断在输出旁创建唯一 profile；启动器仅在 Electron 退出后删除该目录。

MIT SDK 来自 DeepSeek Harness 提交 `4438b67c13d529c9882d89893ed5cd610ace11cc`，WebGPU 适配器保留 LibreOffice Kit 提交 `2ae2de8c7e88df00e74ee538ebd5662f47c7a1df` 的 Office 修复。Node 绑定、独立 C SDK 与 Kit 引擎使用同一源码目录。协议版本 1 及引擎 ABI 版本 1、2 保持不变。
