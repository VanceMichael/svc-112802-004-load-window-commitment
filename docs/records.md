# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `shift.json` | job 是车间承诺的工单，mandatoryKw 属于时段刚性保产底线，bufferKwh 为可移回窗口后的用电 |
| `request.json` | bidKw 是要求答复的削减量，start 与 end 为左闭右开区间 |
| `control.json` | target 是启停边界上实际受控的设备，acceptedAt 是值班系统确认时刻 |
| `meter.json` | direction 为购电或回送，revision 为同一电表和区间的修订号 |
| `feeder.json` | slotMinutes 是计量周期，limits 记录馈线的分时购电上限，baselineKw 为相应区间获确认的基准功率 |
