# PNDS 创作指南

[新建 Blank](#新建-blank-工程) → [创作](#2-创作与迭代工作流) → [试运行](#3-试运行自检) → [生成 .pnds](#4-打包与发布)。

## 新建 Blank 工程

在创作首页或工程选择器选择 **Blank**，填写名称和位置，再选择音频模式。Internal 由 App 托管音频并从静音开始，External 接入指定的 OSC 设备，None 用于谱面和交互。生成工程按所选模式写入 manifest、音频骨架和 Agent 指令。进入工作台后可手动启动测试。

也可以在终端调用目标 PNDS App 随附的命令。新目录的上一级须已存在。音频模式默认为 Internal，示例选择 None。成功后 JSON 返回工程路径、独立 ID 和 Blank 模板版本。

```sh
"/Applications/PNDS.app/Contents/MacOS/pnds" init ./my-score \
  --name "My Score" --audio-mode none --locale zh-CN --json
```

## 从 GitHub 开始创作

使用外部编辑器或 Codespaces 创作时，选择对应的官方模板，用 **Use this template → Create a new repository** 复制默认分支建仓。模板仓决定工程的音频模式。初始化工程后，可运行 `npm run preview:score` 在浏览器中无声检查谱面和演奏页面。 [Internal](https://github.com/xO-xN/PNDS-Template) · [External](https://github.com/xO-xN/PNDS-Template-External) · [None](https://github.com/xO-xN/PNDS-Template-None)

如果已在 App 中新建 Blank 工程，请按[首次模板备份流程](./app-tutorial.md#为首次备份核验官方模板仓库)操作。

## App 本地版本与历史

在工作台保存、查看或切换[工程版本](./app-tutorial.md#工程版本与历史)。

## 准备工作

App 自带编辑器、Node 与本地 Git。使用内置讨论／工作前[配置模型服务](./app-tutorial.md#配置模型服务)。修改 SynthDef 源码后用 SuperCollider [编译产物](./reference/supercollider.md)。

## 1. 创建与初始化工程

工程的 `docs/implementation.md` 记录文件分工和作品规则，`AGENTS.md` 指向装机契约，根 [README](./readme-guide.md) 写演出简介。Blank 提供默认身份、输入、视图、录制和预演基础。

## 2. 创作与迭代工作流

1. 在[讨论与工作](./app-tutorial.md#讨论与工作)中明确目标，进入工作后执行修改。
2. 按需接入[创作资源](./app-tutorial.md#创作资源)中的文档，或采用[模块与共享包](./app-tutorial.md#添加模块与共享包)。
3. [保存并测试](./app-tutorial.md#草稿保存版与运行内容)，再保存工程版本。需要外部接续时[记录交接](./app-tutorial.md#记录交接与外部接续)。

### 在聊天中接入可选 hub

接线与所需依赖见 [hub](./modules/hub.md)。

### 为作品选择连接协议

普通触屏接入使用 HTTP。浏览器确需安全上下文时，按[可信 HTTPS](./reference/https.md)准备。原生设备输入见[原生媒体](./reference/native-media.md)。

### 接入 External 主音量

作者和 Agent 将 `/pnds/v1/master/gain` 留给 PNDS Host，作品参数使用自己的 OSC 地址。在 `PNDS_OSC_TARGET` 所指的同一个 UDP 监听器上注册主音量处理器，校验单个 `[0.0, 1.0]` 的 float32 线性增益。用短斜坡把增益统一应用到作品混音总线的全部通道，收到 `0.0` 时静音。App 中只填写作品 OSC 目标。试运行时用作品消息、底栏滑杆和 `⌘M` 分别验证接线。 [协议和 SuperCollider 示例](./reference/osc.md#外部主音量-v1)

## 3. 试运行自检

用[实时测试](./app-tutorial.md#实时测试与-performer-窗口)启动保存版。改过的 SynthDef 须先编译，再确认已加载。在工程的 `docs/implementation.md` 记录操作者用哪个入口、首先做什么，以及可观察到的作品变化。按作品需要，从 App 主窗口 monitor 和创作测试二维码实际操作，检查投影与声音。

作品使用演出二维码时，用手机打开 App 分享的工程演奏地址，按工程的规则加入，执行一个作品动作并核对结果。交付 `.pnds` 时，从安装后的工程重走这些入口。[二维码](./modules/qr.md) · [浏览器参与协议](./reference/browser-participation.md)

## 4. 打包与发布

在工作台的作品菜单中选择 **生成 .pnds**，确认保存版后选择输出位置。交付规则见[工程包](./reference/pnds-bundle.md)。

在终端可用同一个打包器处理保存版。默认在工程旁生成 `<name>-<version>.pnds`。用 `--output` 指定工程外的路径，用 `--overwrite` 明确替换已存在的包。JSON 返回实际路径和 SHA-256。

```sh
"/Applications/PNDS.app/Contents/MacOS/pnds" pack ./my-score \
  --output ./dist/my-score.pnds --json
```

## 讨论、编辑与独立检查

工作台支持[临时预演](./app-tutorial.md#修改建议与临时预演)和[临时副本运行检查](./app-tutorial.md#临时副本运行检查)。

## 默认演奏输入

Blank 已接通身份接纳后的鼠标单点与触屏多点输入。作品反馈和状态写入现场与回放共用的入口，见工程 `docs/implementation.md` 与[演奏记录协议](./reference/performance-recording.md)。
