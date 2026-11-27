# 园区需求响应的保产底线与回执

这是一组虚构园区的用电需求响应资料，使用功率计划、工单和电表回执，时间均为本地有偏移时间，功率单位为 kW。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- control ctl-72
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
