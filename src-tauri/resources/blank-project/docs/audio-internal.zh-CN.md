## Internal 音频

`audio/controller.js` 加载静音 SynthDef，并为 App 分配的每个输出通道创建实例。使用
`PNDS_AUDIO_OUTPUT_BUS` 和 `PNDS_AUDIO_OUTPUT_CHANNELS` 提供的私有 bus 和通道数。
源码保存在 `supercollider/source/`，编译产物保存在 `supercollider/synthdefs/`。

修改 SynthDef 源码或发现必需产物缺失、失效时，实际编译并核对内嵌名称、文件名和
manifest 引用，再重启保存版工程。只改控制映射或参数而源文件与产物仍匹配时，复用
有效编译结果。编译契约见装机帮助 `reference/supercollider.md`。App 的工作模式会
执行必要编译，助手也可调用 `compile_synthdefs`。`pnds check --run --compile` 编译
临时副本。交付前发布并核验实际工程产物。

在 PNDS App 测试听觉效果，核对已加载的 SynthDef、各输出通道和底栏主音量。
