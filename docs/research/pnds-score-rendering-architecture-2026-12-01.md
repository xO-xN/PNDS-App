# PNDS 乐谱工程的 Web 渲染架构评估

2026-12-01。**新作品以 Blank 为底，由工程服务协调演奏状态，以原生 JavaScript 模块编写页面。文字、控件和离散图形用 HTML/CSS 与 SVG，连续绘制的谱面按需加入 Canvas 2D。** 手机显示演奏控件和分谱，monitor 显示指挥台，投影面呈现观众画面。三者以同一场演出的状态与时间为依据。浏览器直接加载模块，作者保存页面源码后刷新即可预览。[Blank 页面](../../src-tauri/resources/blank-project/public/page.html) · [HTML 模块脚本](https://html.spec.whatwg.org/multipage/scripting.html#the-script-element) · [SVG 规范](https://www.w3.org/TR/SVG2/) · [Canvas 2D 规范](https://html.spec.whatwg.org/multipage/canvas.html#the-2d-rendering-context)

## 演奏逻辑与页面

```mermaid
flowchart LR
  A[演奏输入、指挥命令、回放事件] --> B[工程服务中的作品状态和调度]
  B --> C[按工程模式驱动声音]
  B --> D[各角色所需的状态快照]
  D --> E[performer 乐手谱面]
  D --> F[monitor 指挥台]
  D --> G[投影面]
```

- **工程服务应用作品规则。** 现场输入、指挥命令和回放事件共用状态更新入口，作品按音频模式驱动声音。页面加入或重连时读取当前谱面与进度，平滑动画可在本地插值。回放按记录时间派发事件。乐谱进度可以暂停和重新定位，`requestAnimationFrame` 负责安排显示帧。开启记录的作品保存会改变乐谱的实际生成结果。Blank 已有演奏快照与现场、回放共用入口，作品规则可以直接在 Node 中验证。[Blank 服务](../../src-tauri/resources/blank-project/server.js) · [作品状态](../../src-tauri/resources/blank-project/performance/state.js) · [现场与回放接线](../../src-tauri/resources/blank-project/performance/recording.js) · [演奏记录协议](../zh-CN/reference/performance-recording.md) · [ADR-0015](../adr/0015-performance-recording-realtime-audio.md) · [HTML 动画帧](https://html.spec.whatwg.org/multipage/imagebitmap-and-animations.html#animation-frames)
- **页面按角色接线和渲染。** 当前 Blank 演奏页使用普通脚本、标准 DOM 与 Socket.IO。声明统一投影面的作品由池主与池客加载同一个只读页面，读取观众所需的状态，呈现初始画面后报告就绪。monitor 提供指挥和媒体采集。标准 HTML 按钮和范围输入可直接参与 PNDS 的原生控制器映射，Canvas 自绘控件可通过已有接口注册。两种呈现都能把触摸和控制器操作交给同一个作品处理器。[Blank 演奏页](../../src-tauri/resources/blank-project/public/performer.js) · [当前投影脚本](../../src-tauri/resources/direct-participation/venue.js) · [参与和投影契约](../zh-CN/reference/browser-participation.md#池客投影) · [控制器映射](../zh-CN/reference/controller-mapping.md)
- **App 按运行契约托管工程。** App 依照 manifest 启动并监督工程服务，管理音频设备和工程包安装。工程提供两类 HTTP 入口和作品的音频映射，页面、字体、模型与脚本沿用工程同源 URL。App 共享资源按 manifest 中的确切版本解析。[运行契约](../zh-CN/reference/runtime-contract.md) · [打包契约](../zh-CN/reference/pnds-bundle.md)

## 如何按作品选择

| 作品需要                                   | 选型                    | 作者承担的工作                                                                                                                                                                                                                                                 |
| ------------------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 演奏提示、按钮、符号卡、少量矢量图         | HTML/CSS 与 SVG         | 使用标准控件、可缩放图形和 CSS 排版，复杂连续动画需要测量布局与绘制开销。[SVG 规范](https://www.w3.org/TR/SVG2/)                                                                                                                                               |
| 卷轴谱、密集轨迹、波形、频繁绘制的 2D 图层 | HTML 控件叠加 Canvas 2D | 管理画布分辨率、尺寸变化和坐标换算。需要命中判断时，由作品记录交互区域。[Canvas 2D 规范](https://html.spec.whatwg.org/multipage/canvas.html#the-2d-rendering-context)                                                                                          |
| 大量精灵、纹理、2D 滤镜或复杂画面层级      | PixiJS                  | 可使用场景树和 GPU 渲染。v8 文档推荐 WebGL，把 WebGPU 与 CanvasRenderer 列为实验性。作品需验证实际效果、目标设备和回退路径。[PixiJS 场景树](https://pixijs.com/8.x/guides/concepts/scene-graph) · [渲染器](https://pixijs.com/8.x/guides/components/renderers) |
| 摄像机、空间对象、3D 场景与材质            | Three.js                | WebGLRenderer 使用 WebGL 2。WebGPURenderer 可回退至 WebGL 2，作品仍需实测所用材质与效果。[WebGLRenderer](https://threejs.org/docs/pages/WebGLRenderer.html) · [WebGPURenderer](https://threejs.org/docs/pages/WebGPURenderer.html)                             |

复杂作品可在创作期用 TypeScript 检查跨页面的事件和状态类型，用 Vite 生成工程服务可直接提供的静态文件。演出机使用包里的构建产物。接入参数预演时，保存的文本路径、唯一行锚和运行时加载的源码摘要须对应，作品需把这层接线纳入构建流程。[打包契约](../zh-CN/reference/pnds-bundle.md) · [参数预演](../zh-CN/reference/parameter-preview.md) · [TypeScript 类型擦除](https://www.typescriptlang.org/docs/handbook/typescript-from-scratch.html#erased-types) · [Vite 构建](https://vite.dev/guide/build.html)

WebGPU 要求安全上下文，PNDS 手机通过普通 LAN 直连可使用 HTTP。Mac 上 Tauri v2 使用随系统更新的 WKWebView，App 最低支持 macOS 13.5。GPU 渲染应按作品和目标设备选用。实测主线程绘图影响响应时，再比较 Worker/OffscreenCanvas 与主线程版本，在主线程处理 DOM 控件并以实际创建画布上下文来核验支持。[工程直连与 HTTPS](../zh-CN/reference/browser-participation.md#完整-performer-url-与可信-https) · [App 最低系统版本](../../src-tauri/tauri.conf.json) · [Tauri v2 WebView](https://v2.tauri.app/reference/webview-versions/#macos--ios) · [WebGPU 规范](https://www.w3.org/TR/webgpu/#navigatorgpu) · [OffscreenCanvas 规范](https://html.spec.whatwg.org/multipage/canvas.html#the-offscreencanvas-interface)

## 现有作品与验证

Blank 默认已经无需 p5。Classic 明确引用共享 p5 并在两种角色的页面加载。已有 sketch 可继续用确切版本的同源资产。Inarticulate IV 的迁移记录里，单是 p5 版本更新就需要处理异步载图和 Canvas 裁剪状态。改写已演出的 sketch，应由具体作品需求驱动，并对照原版视觉、时间与输入行为。[PNDS p5 加载](../zh-CN/reference/p5js.md) · [Classic 清单](../../src-tauri/resources/classic-project/source/manifest.json) · [Classic 页面](../../src-tauri/resources/classic-project/source/public/index.html) · [Inarticulate IV 验收](../acceptance/219-inarticulate-iv-shared-libraries.md)

ASBS 2.1.0 用 Vite 预编译 Preact 页面与 Canvas，工程无 p5。受控 Chromium 在源工程和安装后的工程中验证了 684 张 PNG 解码、24 个声部 Canvas 的绘制、指挥与重连，并完成安装和重打包往返。这证明该构建路线能随 `.pnds` 交付。本轮依据现有实现、历史记录及 Web 规范做架构判断，实机性能仍待测量。[ASBS 开发说明](../developer/shared-libraries.md#precompiled-preact-works-asbs-220) · [ASBS 验收](../acceptance/220-asbs-shared-libraries.md)

建议用 Blank 衍生一个可暂停、跳段、回放的小作品，让同一组演奏事件驱动手机 HTML/SVG 谱面与 Canvas 投影。装包后断开公网，保留 LAN，在原生 WKWebView、实际手机和 4K 投影上核对首帧、重连、缩放和回放的一致性。测量输入到声音的延迟、输入到画面的延迟及投影的帧耗时，再据瓶颈选择图形库或 Worker。[运行合规验证](../zh-CN/reference/runtime-contract.md#13-runtime-合规验证) · [页面交互](../zh-CN/reference/page-interaction.md)
