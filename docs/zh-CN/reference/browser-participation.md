# 浏览器参与与演奏入口

## 工程直连

池主在底栏分享本次就绪演出的完整工程演奏地址。创作模式在测试就绪后分享同一类地址。复制和扫码使用同一个 URL，设备直接打开工程的 performer 页。演奏者按工程自己的加入、席位和恢复规则进入。地址使用实际监听端口。可信 HTTPS 生效时沿用配置生效的完整地址。

从 beta.6 起，现场池主和池客须一起升级。旧公共等待页、共享代理及原公共链接已退役。已有可用直连地址的旧工程仍可供浏览器演奏。

## 原生池客直连

Bonjour 广告及手动核验使用池主地址。该地址的 `GET /__pnds/participation` 提供协议版本 `2`，包括池主身份、角色和当前演出。空闲节点返回 `performance: null`。演出描述包含工程身份、演出身份、工程名和邀请 URL。支持原生接入或池客投影时另提供 `nativePerformerUrl` 或 `venueUrl`。演出身份在每次运行生成。池客明确确认后才打开谱面。

`scoreServer.directParticipation: 1` 声明工程支持原生池客。App 通过环境变量 `PNDS_PARTICIPATION_RUN_ID` 注入本次演出身份。工程的实际 performer 监听器只在就绪时于 `GET /__pnds/performance` 返回 JSON `{"performanceId":"<当前演出身份>"}`。携带 `X-PNDS-Performance-Id` 的页面、资源、polling 和 WebSocket 请求须匹配当前演出。发生冲突时拒绝请求。普通浏览器请求可省略该头。

原生池客保留本机私有 WebView 来源，再直达已核验的工程。工程可在演奏页加载 `./__pnds/context.js`，读取 `globalThis.PNDS_PARTICIPATION` 中的 `hostId`、`projectId`、`performanceId`、`storageKey(key)` 与 `socketOptions`，并按页面初始化结果调用 `reportPrepared()` 或 `reportPreparationFailed()`。原生页面的资源基路径为 `/`。浏览器页按没有此上下文的路径运行，工程可提供同一路由的空脚本。

暂时无法查询状态时，原生池客保留现有页面及仍工作的连接。确认停演、换场或换池主后撤销旧场次接入。留在原页的自主演奏继续遵守工程规则。新场次需明确确认。缺少核验支持的工程显示「工程需要适配」。

## 池客投影

`scoreServer.clientProjection: 1` 声明工程为池主和池客提供同一个投影面。操作员点击「投影开演」后，App 从实际 performer 监听器加载 `/__pnds/venue?surface=venue&pndsPerformanceId=<演出身份>`。池主通过回环地址连接本机工程，池客通过已核验的池主地址连接。工程在提供页面和建立实时连接时均核对演出身份。

投影面读取观众状态并自动绘制，App 处理窗口和输入，工程在 monitor 提供指挥、录制和媒体采集。投影无需加入演奏或占用席位。

投影面准备好本场初始画面后，通过 `window.parent.postMessage()` 发送 `{type:'pnds:venue-ready', performanceId}`。有效的空场画面也可以报告就绪。App 核对当前页面、来源和演出身份后，从简介切换到投影面。十秒内未就绪时保留简介，主窗口显示「重试投影」。

建立和丢失连接时通过 `window.parent.postMessage()` 报告 `{type:'pnds:venue-connection', performanceId, connected}`。连接状态用于跟踪实时连接。临时失联保留已展示的投影面，待连接恢复。池客二维码在查询失败且观众连接同时中断时撤下。确认停演或换选先回待机。

## 完整 performer URL 与可信 HTTPS

证书、域名与端口配置见 [HTTPS](./https.md)。普通 LAN 演奏使用工程的实际 performer 监听器。

### 变量与能力声明

`scoreServer.supportsPerformerUrl: true` 表示工程支持完整 performer URL 与同源连接。需要安全上下文的作品另声明 `scoreServer.needsHttps: true`。两项均声明、开关开启且配置有效时启用 HTTPS。声明需要但未适配时，开启开关后须明确选择「使用 HTTP 启动」。

有 `PNDS_PERFORMER_URL` 时，工程原样使用该根 URL。缺省为 `http://<PNDS_HOST_IP>:<performerPort>/`。脚本与 Socket.IO 使用 performer 页的当前 origin。

### 工程身份与入口接入上下文

池主核验使用根据实际工程目录生成的工程身份。工程 health 的 `projectId` 使用 `manifest.id`。页面角色由服务端确定。使用 `__config.js` 时由服务端提供 `role`。monitor 使用工程内部监听器。工程管理演奏者[接纳与恢复](../modules/players.md)。

### claim token 与 origin

claim token 按浏览器 origin 存在 localStorage。协议、域名或端口变化时，设备按新 origin 的加入规则处理。

### 故障、重试与隔离

绑定、材料校验或网关创建失败时，本次启动失败。工程就绪后 10 秒内未探测成功，或入口在运行中失效时，入口报错并保留 URL，本地服务与音频继续运行。手动重启演出恢复，配置改动在下次启动生效。结束演出关闭本次服务并撤销原生接入。复用同一浏览器地址时，设备按工程自己的加入规则处理。

## 演奏端连接名册

在 `GET /__pnds/health` 的可选 `performers` 字段中列出已接纳且在线的演奏端。断开时移除，重连时替换连接。缺少字段、无效名册或读取失败时，App 显示未知状态。

```json
{
  "performers": {
    "schemaVersion": 1,
    "clients": [
      {
        "id": "ephemeral-connection-id",
        "label": "Performer 3",
        "testClient": null
      },
      {
        "id": "test-connection-id",
        "label": "Performer 1",
        "testClient": "performer-00000000-0000-4000-8000-000000000001"
      }
    ]
  }
}
```

最多 128 项。`id` 是唯一临时连接 ID，最多 128 个 UTF-8 字节，`label` 为可读名称，最多 160 个 UTF-8 字节。两者均非空且不含控制字符。名册排除凭据、IP 和作品数据。

创作测试页携带 `pndsTestClient=<窗口 UUID label>`。工程可以回显为 `testClient`，仅供 App 匹配窗口。普通浏览器返回 `null` 或省略。名册读取上限 64 KiB。

### App 内置演奏端二维码

App 提供二维码。操作见[演奏端二维码](../modules/qr.md)。
