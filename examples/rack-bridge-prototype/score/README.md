# PNDS × Rack · 4×4

在同一台 Apple Silicon Mac 上运行此工程与 VCV Rack 2。安装 PNDSBridgeLab 插件后，在 Rack 中按 ⌘O 选择 `PNDS-Loopback.vcv`，可看到 Bridge、VCA 和五根线缆。在 PNDS 中打开 `Rack-Bridge-Lab.pnds`，选择 External，目标设为 `127.0.0.1:3333`，启动作品。两边都已运行时会自动连接。

- **CV**　Level 推子覆盖 0–10 V，方向键每步 0.01 V。「精调」支持直接输入或每步增减 0.001 V。先输入 3.141 V 并按回车，再输入 3.142 V，经过示例的 50% VCA，Return 应依次显示 1.5705 V 和 1.5710 V。
- **直通校验**　Return 显示该插孔实际收到的电压。要验证 10 V 满量程，可临时把 Return 的输入线从 VCA 输出改接到 Bridge 的 Level 输出。发送 10 V 时应读到 10.0000 V。重新接回 VCA 后，读数随 VCA 的实际增益变化。
- **控制更新**　工程每 10 ms 将所有连续 CV 的最新值合并发送一次。Gate 和 Trigger 操作立即发送，并带上当时的 CV 值。Rack 每收到一帧就回传当前输入。「Rack 回包」显示最近约一秒内的实际回包率，包含 Gate 和 Trigger 的操作帧。面板约每 50 ms 刷新一次读数。
- **Gate**　点 Gate 按钮会立即显示开启或关闭。Hold 交替输出 10 V 和 0 V，Held 显示从 Rack 读回的状态。需要每点一次触发一次时，用旁边的「发送 Trigger」。
- **Trigger**　点五次「发送 Trigger」，Hits 应增加五次。
- **扩展**　切换到「扩展 · 4 进 4 出」，用 PNDS 主音量或静音键改变 Master Gain。示例将该控制电压接回 Aux CV。100% 是 10 V，静音是 0 V。要控制声音，可把 Master Gain 接到 Rack 中混音总线的线性 VCA。
- **修改作品**　切换到「改名、重排、移除 Hold」。Level 在原插孔上显示 Brightness，原 Hold 插孔仍可看到线缆并标为 retired。切回基础声明可恢复该插孔。
- **沿用旧补丁**　保留工程 ID，以及信号的 ID、方向和类型，即可改显示名称或调整声明顺序。新增信号使用该方向从未分配过的插孔。即使旧信号已经移除，其位置仍为原线保留。没有空插孔时，工程会列出未分配的信号。

在空白 patch 中也可添加 **PNDS → Rack Bridge 4×4**，点一次「连接 PNDS 工程」。模块根据作品声明显示插孔。每个方向最多四个单声道插孔。面板左侧 IN 接收 Rack 电压并回传给 PNDS，右侧 OUT 将 PNDS 控制送入 Rack。

随附补丁只有 Bridge 和 VCA。Rack 2.6.6 在这个配置下大约每秒分 60 批运算，因此相邻回包有时会读到同一个电压。[Rack 引擎实现](https://github.com/VCVRack/Rack/blob/v2.6.6/src/engine/Engine.cpp#L1307-L1320)

保存自己的 `.vcv` 后，可以先打开 Rack 查看标签和线缆，再启动 PNDS 自动恢复连接。保存的是工程 ID 和插孔映射，触发计数属于本次运行。测试工程使用 TCP 6878、6879，桥接模块独占本机 UDP 3333。出现 Port 3333 unavailable 时，请检查是否有另一实例或其他 OSC 接收器占用该端口。
