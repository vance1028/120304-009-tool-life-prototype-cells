# 定制饰件共轨刀库的试切与接力加工

使用 Node.js 24，零第三方依赖。设备标识、工况、订单、检验结果均为本地合成资料；
**不做任何设备运动控制或刀路生成**，只做寿命记账、试切确证、工单编排与现场来件交换。

## 现场模型

几个档口共用一间样件加工房：两台小型加工机共用一套交换刀库。

- **刀柄（holder）可复用，刀刃（edge）是实物代次**。一把刀重新磨过后刀柄号码不变，
  但产生新的刀刃代次与刀刃指纹（fingerprint），寿命按实际装入的刀刃独立记账，新旧刃不混算。
- **左机是旧设备**：一个启动段（boot）只报累计用刀点数 `start/end`，系统按两次累计差值扣一次。
- **右机是新设备**：逐件上报本件实际点数与刀刃指纹，指纹不符直接拒绝扣点。
- **工位报告"换好刀"不等于试切完成**。试切合格只作用于 `设备 × 刀刃 × 材料` 组合，
  跨工位不自动生效；通过过不同工位试切的备刀到新机台仍须本机台实测。
- 刀从左机退回刀库后才能再分给右机（保管链强制）。掉线时已确认的旧预约继续保留寿命。
- 重复上报（同一来件 id）不产生第二次扣点；当前刀刃补磨前后的寿命不混算。
- 工单分两类：允许两台设备分段接力的（`relayAllowed`），和要求关键面必须在同一把
  通过试切的刀上做完的（`sameEdge`）。
- 工作站突发硬点时，已排队的件换新的预估区间；某把备刀有已确证能力时，只隔离问题单刃，
  不冻结整套刀库。

## 架构

```
                    ┌─────────────────────────────┐
   档口工单台 4101 ─┤                             │
   交换刀库   4102 ─┤      世界状态服务 4100       │
   左加工机   4103 ─┤  （唯一权威合成世界 + 时钟）  │
   右加工机   4104 ─┤   /rpc/:role  /commands      │
   现场检验台 4105 ─┤   /events    /status         │
                    └─────────────────────────────┘
```

- **世界状态服务**（`src/world-server.mjs`）：本地持有唯一一份合成世界，保证五个角色看到
  同一状态；按角色路由命令，领域规则冲突返回 HTTP 422 与结构化错误码。
- **五个角色终端**（`src/nodes/role-node.mjs` + `tools/nodes/*.mjs`）：各自独立端口与 REPL，
  办理动作转发到世界服务。加工机和刀库可在各自终端接口上交换现场来件。
- **通讯约定**（沿用既有 `device-station` 原型）：
  - `POST /commands`：来件收讫，返回 `202 {kind:'received', id}`，只是传输收讫，业务结果看事件流；
  - `GET /events?stream=journal|inbox&after=N&limit=M`：按偏移分页，可重复重放，返回 `items/next/complete`；
  - `POST /rpc/:role`：终端同步办理，直接返回业务结果或 422 领域错误。

### 目录

- `src/domain/`：纯领域逻辑，无 IO，可单测。
  - `ledger.mjs` 刀刃寿命台账（建档/补磨/保管/预约/实扣/容量修正/隔离，幂等索引）
  - `trials.mjs` 试切与已确证适用能力（跨工位不认、磨损失效、待复验）
  - `orders.mjs` 工单与加工面状态机、分批签收、完工证据链
  - `machines.mjs` 两台机的来件处理（累计段 / 单件指纹、掉线、硬点）
  - `planner.mjs` 编排规则（同刃约束、接力分段、试切闸门、硬点/磨损联动、排产查询）
- `src/seed.mjs`：两个合成世界
  - `history`：复刻 `inputs.json`（H7 已 E1→E2 补磨、E3 在右机、w4 同刃、w5 接力）
  - `handover`：复刻 `handover-scenario.json`（A 同刃旧单 × B 接力急单，E3 9 点、E4 最早 27 领且须跨机试切）
- `src/mesh.mjs` 本地端口与 HTTP 客户端；`src/clock.mjs` 合成逻辑时钟；`src/id.mjs` 合成 id。
- `tools/`：可运行入口（世界服务、五终端、集群、演示）。

## 运行

```bash
npm test                 # 29 个测试：纯领域规则 + HTTP 集成契约

node tools/demo.mjs handover   # 交班世界两分支（22 项检查）
node tools/demo.mjs history    # 历史世界全部规则（18 项检查）

# 长期运行的集群（世界服务 + 五个角色终端）
node tools/run-cluster.mjs --world handover
```

集群起来后，对任一角色端口发同步办理：

```bash
curl -s -X POST http://127.0.0.1:4102/rpc -H 'content-type: application/json' \
  -d '{"command":"edge-list","data":{}}'
```

或直接开交互终端（输入 `命令 参数JSON`，`help` 列命令）：

```bash
node tools/nodes/stall.mjs
[stall] schedulable {"at":22}
[stall] plan-segment {"orderId":"B","surface":"back","unit":"right","edge":"E3","segmentId":"s1","pointsHigh":5,"at":23}
```

终端之间交换现场来件（202 收讫语义）：

```bash
curl -s -X POST http://127.0.0.1:4103/commands -H 'content-type: application/json' \
  -d '{"id":"msg-1","source":"left","target":"left","type":"set-online","data":{"online":false,"at":50}}'
```

## 关键规则如何落实

| 现场要求 | 实现位置 | 行为 |
| --- | --- | --- |
| 补磨后刀柄不变、寿命不混算 | `ledger.regrind` | 旧刃封存留账，新刃独立 budget 与指纹 |
| 重复上报不二次扣点 | `ledger.commitUsage`（`reportIndex`） | 同 reportId 命中幂等索引直接回原记录 |
| 左机累计段、右机指纹件 | `machines.leftBoot* / rightPieceReport` | 差值扣点；指纹不符 422 拒绝 |
| 掉线保留旧预约 | `machines.setOnline` + 台账 | 掉线只改设备状态，不释放任何寿命 |
| 退库才能再分配 | `ledger.checkIn/checkout`、`planner.handoverEdge` | 保管位置不符即 422 |
| 试切不跨工位、结果未知不动工 | `trials` + `planner.planSegment` | 无已确证能力时段落 `trial-pending`，只能待办 |
| 同刃关键面 | `planner.assertSameEdgeRule` | 已用锚刃后改派别刃即 `SAME_EDGE_BREACH` |
| 硬点改区间 | `planner.applyHardspot` / `orders.reviseEstimate` | 仅未动工面回 replan，已完工面不动 |
| 磨损修正 | `planner.applyWearCorrection` | 只改容量、失效旧能力；已扣点不回改，未动工按新限制重排 |
| 单刃隔离不冻结刀库 | `ledger.quarantineEdge` | 仅该刃未动工预约重排，其它刃照常 |
| 分批交付退寿命 | `orders.signDeliveryChange` + `planner.signSplit` | 原收件人实际签收后才释放未用预约，错人拒签 |
| 试切不适配取消安排 | `planner.failTrial` | 释放未兑现预约，已加工证据全部保留 |
| 查可排产/证据/下次开工 | `stall` 查询 `schedulable/recommend/next-start/order-evidence` | 给出交付状态、真实阻塞项与证据链 |

## 现场资料

`inputs.json` 的 `edge/holder/budget`、`machineWire`、`library`、`trial`、`orders`、
`reservations`、`roughness` 仍是原始来件资料；`tools/device-station.mjs` 保留为只读到件/
收讫回 202 的回放替身。`src/seed.mjs` 把这些资料建成可办理的初始世界。
`handover-scenario.json` 的两分支由 `tools/demo.mjs handover` 各自从共同前序独立回放。
