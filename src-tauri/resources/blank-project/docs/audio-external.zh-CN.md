## External 音频

`audio/controller.js` 提供 `audio.send(address, args)`，供作品效果调用。为作品参数
定义自己的地址，传入带类型的参数，例如 `[{ type: 'float', value: 0.5 }]`。
App 从 External OSC 目标注入 `PNDS_OSC_TARGET`。独立测试音频时，在执行
`npm start` 前设置同一个环境变量。

接收端在作品消息的同一个 UDP 端口登记 `/pnds/v1/master/gain`，把该地址留给
PNDS Host。校验一个 `[0.0, 1.0]` 的 float32 线性增益，用短斜坡统一设置作品
混音总线各通道，`0.0` 表示静音。协议见装机帮助 `reference/osc.md`。

用实际设备或适配器测试。通过控制器发送一条作品消息，再操作 App 底栏音量和 `⌘M`，
核对两种消息到达同一端口，并检查实际总线电平。
