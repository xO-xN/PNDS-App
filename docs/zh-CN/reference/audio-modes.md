# 音频模式

音频模式决定工程的声音由谁发出。演出使用 manifest 默认模式；创作测试可在工程声明允许的模式中选择：

| 模式           | 说明                                               |
| -------------- | -------------------------------------------------- |
| Internal Synth | 使用 App 内置的 `scsynth` 与工程自带的 `.scsyndef` |
| External Synth | 将 OSC 发送到用户指定的外部合成器或设备            |
| None           | 不使用音频，仅运行乐谱与网络交互                   |

运行时行为（scsynth 启动、OSC target、App master stage）见 [runtime-contract.md](./runtime-contract.md#6-音频模式)；模式、设备或 External target 的变更通过完整 session restart 生效，不做运行时热切换。

External 的[主音量 OSC](./osc.md#外部主音量-v1)与作品消息共用 `PNDS_OSC_TARGET`。接收端在同一端口为 Host 保留的 OSC 地址注册总线增益处理器。
