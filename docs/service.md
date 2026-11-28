# 服务与接口

服务把「邀约答复」「生产计划」「设备回执」「电表」四类事实放在同一个串行状态里。
所有写操作经过同一把锁，因此同时到达的新工单与新邀约按到达顺序依次核算，不会各自看到同一份富余。

## 关键规则

### 答复

- 基准在**答复前一刻**冻结：`answerInvitation` 捕获工单快照与馈线上限快照，之后新增工单、改计划、订正电表都不会改写已答复的基准。
- 每个 15 分钟区间分别核算，功率承诺按 `kW × 0.25h` 换算为该区间电量（kWh）。
- 可承诺量取以下最小值：
  - 邀约要求量；
  - `基准 - 刚性保产底线`（保护每段刚性保产用电）；
  - 尚未被先答复邀约占用的可移用电；
  - 相关工序剩余的可推迟电量（`bufferKwh`）；
  - 恢复窗口内排得下的电量（见下）。
- 每个未能足额承诺的区间都带 `reasons`：`BASELINE_UNKNOWN`、`LIMIT_UNKNOWN`、`RIGID_OVER_LIMIT`、`NO_REDUCIBLE_LOAD`、`NO_DEFERRABLE_JOB`、`SURPLUS_RESERVED`、`BUFFER_SHORT`、`RECOVERY_SHORT`、`PARTIAL`、`RECOVERY_BACKLOG`。
- 若整单承诺为 0，邀约为 `declined`，`declinedBecause` 给出首要原因。

### 恢复

- 恢复窗口为 `[邀约结束, 恢复截止)`，并以馈线配置的 `recoveryMinutes` 截断。
- 恢复时的负荷按 `max(确认基准, 刚性保产底线)` 计，只有馈线上限之下的余量可用于补回；同一区间还要扣除其他邀约已排定的恢复电量。
- 同一馈线不同工序可以错峰恢复，只要各自补回的电量在截止前排得下。
- 工序未能如期恢复（`恢复拒绝` 且之后没有恢复）时，其欠电量会重新排入余下窗口。若余下窗口已排不下，馈线进入 `RECOVERY_BACKLOG`，之后新的答复不再承诺可移用电，避免挤占其恢复。

### 撤回

- 只能撤回尚未开始、且没有回执证明已停机的区间。
- 撤回请求列出区间与额度，`grid.status` 初始为 `pending`。
- `pending` 期间旧承诺仍计入 `externalCommitment.standingKwh`，同时把无法做到的部分列入 `externalCommitment.unachievable`；这部分容量不会给下一单。
- 电网确认后（`acknowledged`），相应区间才从在账承诺中移除；电网拒绝（`rejected`）则旧承诺原样继续。

### 设备回执

- `停机确认` 打开一个执行区间，起点就是回执的 `acceptedAt`；晚到的回执不能把起点前移。
- `解除确认` 关闭当前区间。
- `恢复拒绝` 不关闭区间，表示设备没有回来，并触发欠电量重算。
- `execution.confirmedStopped` 为 `false` 时，不得对外宣称削减已执行；`executedKwh` 只累计回执所示的已作用区间，并按区间内该工序的承诺量折算。

### 结算

对每条馈线、每个 15 分钟区间：

1. 只读该馈线的确认电表，购电与回送分别汇总，回送不冲减购电。
2. `实测削减 = max(0, 基准电量 - 购电电量)`。
3. `可分配削减 = min(实测削减, 该区间对外确认的削减合计)`。
4. 按电网确认先后（同刻按邀约编号）依次分配，每单不超过其在该区间的承诺。
5. 无有效购电读数或基准缺失的区间为 `pendingEvidence`，不分配，留待补证。
6. 已结算且 `verified` 的区间被冻结：之后更高修订号只产生 `adjustments` 差额披露，既不改写生产基准，也不重开补偿。

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查 |
| POST | `/feeders` | 配置馈线（`limits`、`baselineKw`、`recoveryMinutes`、`meters`、`slotMinutes`） |
| GET | `/feeders/:id/plan?start=&end=` | 区间视图：基准、上限、刚性底线、已占用承诺与恢复 |
| POST | `/feeders/:id/settle` | 结算（可选 `at` 截止时刻） |
| GET | `/feeders/:id/settlement` | 最近一次结算 |
| GET | `/feeders/:id/grid` | 电网核看：承诺、变更、实测、差额归属 |
| POST | `/workorders` | 新增工单 |
| PUT | `/workorders` | 以新计划整体替换（`{"workorders": [...]}`） |
| GET | `/workorders` | 工单列表 |
| POST | `/invitations` | 登记邀约（`id`、`feeder`、`start`、`end`、`bidKw`、`recoveryEnd`） |
| GET | `/invitations?feeder=` | 邀约列表 |
| GET | `/invitations/:id` | 邀约状态：答复、对外承诺、撤回、执行、恢复 |
| POST | `/invitations/:id/answer` | 答复（可选 `at`、`gridConfirmedAt`） |
| POST | `/invitations/:id/withdrawals` | 申请撤回（`at`、`reason`、`scope=all\|next\|slots`、`slotStarts`） |
| POST | `/invitations/:id/withdrawals/:wid/confirm` | 记录电网答复（`acknowledged`、`at`、`note`） |
| POST | `/controls` | 设备回执（`id`、`target`、`dispatch`、`kind`、`acceptedAt`） |
| POST | `/meters` | 电表读数（`meter`、`feeder`、`bucket`、`direction`、`revision`、`kwh`） |
| GET | `/handover?feeder=` | 下一班须恢复的工作、欠电量与截止时刻 |

错误返回 `{ "error": "...", "message": "...", "details": {...} }`，状态码为 400（校验）、404（未找到）或 409（状态冲突）。

## 示例

```shell
npm start

curl -s localhost:3000/invitations/DR-5/answer -X POST -H 'content-type: application/json' -d '{}'
curl -s localhost:3000/invitations/DR-6/answer -X POST -H 'content-type: application/json' -d '{}'
curl -s localhost:3000/handover?feeder=F11
```
