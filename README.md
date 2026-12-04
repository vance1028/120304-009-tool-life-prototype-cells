# 定制饰件共轨刀库的试切与接力加工

使用 Node.js 24 和 npm。设备标识、工况和往来订单均为本地合成资料。

## 现场资料

`tools` 的 `edge` 是刀刃实物代次，`holder` 是可复用刀柄，`budget` 为合成寿命点。`machineWire` 记录累计点数或单件消耗，`library` 的 `returned` 和 `checked-out` 是独立的实际保管记录。`trial` 的试切合格作用于设备、刀刃及材料组合。`orders` 的 `sameEdge` 是要求关键面使用同一经试切刀刃，`uncertainUse` 为保守工况点数范围。

`roughness` 为现场检验对已加工面的合成结果。 `reservations` 中确认上机的预留影响实物刃的剩余寿命，修正只触及明确的加工段。

## 本地设备通讯

合成设备可在不同终端独立运行。同一资料可拆成各自的 JSON 文件，保留所需的来件流。默认监听 127.0.0.1 的临时端口，启动时输出端口 JSON。第二个参数可指定本地端口。

    node tools/device-station.mjs inputs.json
    npm test

从 GET /events 读取来件，以 stream 标明资料顶层的数组名。after 是已读取条数，从 0 开始，limit 为本页最多读多少条。该端点返回 stream、items、next、complete。items 每项有 offset 和原 event。偏移用于重复读取，不是设备动作号或时间。

向 POST /commands 发送 JSON，包含请求 id 和 data。替身把原始来件输出到标准输出，用 HTTP 202 及同一个 id 回复 received。这只是传输收讫；设备实况和动作结果以各业务来件为准。

## 下一次办理的合成资料

handover-scenario.json 中 before 是共用前序。每次单独选一组后续，和已有历史资料分开回放。at 为同一合成时钟。检验台只实证当时刀刃、工况和已加工面。新订单的短时加工可选择有余量的刀刃，但必须先检查它与旧订单尚未做的关键面是否共占寿命和试切时段。后两条分别使两张单的关键面接续和等候发生变化。
