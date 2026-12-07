# Open Sound Control (OSC) 协议

Open Sound Control（OSC）是用于声音合成器、多媒体软件和交互设备的实时消息协议，通常通过 UDP 发送带类型参数的地址消息，例如 `/filter/cutoff`。它传输控制与事件，不直接传输音频流。

## PNDS 中的 OSC 路由

| 音频模式 | 接收方                     | 消息与目标归属                                                            |
| -------- | -------------------------- | ------------------------------------------------------------------------- |
| Internal | App 管理的 scsynth         | 工程按标准 scsynth OSC 协议控制 SynthDef、节点和 buffer；目标由 Host 注入 |
| External | 用户配置的外部合成器或设备 | 作品定义音乐消息语义；Host 注入本次应用的外部 OSC target                  |
| None     | 不启用音频目标             | 乐谱页面和网络交互可运行，不因此产生声音                                  |

作品自行定义触控、参数与声音的映射；这些艺术语义与 Host 负责的目标配置不同。`PNDS_OSC_TARGET` 的值和模式区别见[运行环境变量](./runtime-contract.md#3-app-注入的环境变量)，三模式比较见[音频模式](./audio-modes.md)。更改外部目标在下次启动／手动重启应用。

编写 SCD 后，在创作模式的文件工具栏编译，再重启采用 `.scsyndef`；源码、产物和编译要求见[SynthDef 编译契约](./supercollider.md#synthdef-编译契约)。

## 外部主音量 v1

External 模式下，作品消息和 App 主音量共用本次运行的 `PNDS_OSC_TARGET`，即同一个 `host:port`。接收器在该 UDP 端口按 OSC 地址分发消息。作品作者和 Agent 要把 `/pnds/v1/master/gain` 留给 PNDS Host，并在同一接收器为它注册增益处理器。作品控制使用自己的地址，例如 `/score/note`。设备采用厂商协议时，将统一接收并转译两类消息的适配器设为 External OSC 目标。 [App 配置](../app-tutorial.md#外部主音量) · [创作接线](../template-guide.md#接入-external-主音量)

| 字段     | 约定                                           |
| -------- | ---------------------------------------------- |
| 地址     | `/pnds/v1/master/gain`                         |
| 类型     | `,f`，一个 OSC float32                         |
| 值       | 有限线性振幅增益，范围 `[0.0, 1.0]`            |
| 语义     | 将指定多声道总线的全部通道设置为同一个绝对增益 |
| 生命周期 | 仅由就绪会话中的滑杆、静音按钮或 `⌘M` 操作触发 |

100% 发送 `1.0`（0 dB），80% 发送约 `0.501187`（−6 dB），0% 发送 `0.0`（静音）。其余正值按 `10 ^ (30 × (百分比 / 100 − 1) / 20)` 换算。重复的报文每次都设置同一增益。接收端按地址和参数类型接收，忽略额外参数、非有限值和越界值。设备使用 dB 推子时，正值可用 `20 × log10(gain)` 换算，`0.0` 映射到设备静音。 [OSC 1.0 规范](https://opensoundcontrol.stanford.edu/spec-1_0.html)

App 合并尚未发送的滑杆更新，约每 33 毫秒发送最新值。静音优先发送并替换尚在排队的滑杆值。启动、重启和结束会话时，设备保留原电平。解除静音恢复本次会话中最近成功发送的非零值；若只有静音操作，用滑杆指定新电平。

界面显示「OSC 已发送」时，本机 UDP 写入已完成。现场请在接收器和设备电平表上核对应用情况。v1 是单向协议，UDP 可能丢包或乱序，旧的非零报文可能迟于静音到达。 [UDP 送达与顺序](https://www.rfc-editor.org/rfc/rfc8085.html#section-3.3)

### SuperCollider 参考接收器

在接收机的 SuperCollider 中执行两段代码。第一段注册辅助函数和应用同一短斜坡的多声道增益级。示例在 `127.0.0.1:57120` 上接收，作品自己的 `OSCdef` 也使用该端口。传入实际的作品监听端口和运行 PNDS App 的源 IP。

```supercollider
(
~installPndsVolume = { |applyGain, port = 57120, hostIP = "127.0.0.1"|
    if(thisProcess.openUDPPort(port).not) {
        Error("Cannot open the PNDS OSC volume port").throw;
    };
    OSCdef(\pndsExternalVolume, { |msg, time, sender|
        var gain = msg[1];
        if((sender.ip == hostIP) and: { msg.size == 2 }
            and: { gain.isFloat }
            and: { (gain >= 0.0) and: { gain <= 1.0 } }) {
            applyGain.value(gain);
        };
    }, '/pnds/v1/master/gain', recvPort: port);
};

~pndsExternalGainDef = { |channels|
    SynthDef(\pndsExternalGain, { |inBus = 0, outBus = 0, gain = 0.25|
        Out.ar(outBus, In.ar(inBus, channels) * Ramp.kr(gain, 0.03));
    });
};
)
```

下面以四通道为例。在启动外部 scsynth 前按设备设置输出数，执行后将工程声源写入 `~pndsMix.index`，并把声源节点排在 `~pndsMaster` 之前。按需要调整输出总线和设备增益。

```supercollider
(
s.waitForBoot {
    var channels = 4;
    ~pndsMix = Bus.audio(s, channels);
    ~pndsExternalGainDef.(channels).add;
    s.sync;
    ~pndsMaster = Synth.tail(s.defaultGroup, \pndsExternalGain, [
        \inBus, ~pndsMix.index, \outBus, 0, \gain, 0.25
    ]);
    ~installPndsVolume.({ |gain| ~pndsMaster.set(\gain, gain) });
};
)
```

接到实际设备后，检查 80% 时各路相对 100% 同降约 6 dB，检查静音、恢复及启动时的电平。用设备电平表确认满音量时外部总线和后级输出有足够的余量。 [SuperCollider OSCdef](https://doc.sccode.org/Classes/OSCdef.html) · [Ramp](https://doc.sccode.org/Classes/Ramp.html)
