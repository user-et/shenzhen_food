# 数据快照

`sheet-data.json` 是腾讯文档 [「深圳焚诀」](https://docs.qq.com/sheet/DR1h3c3drWVZIUkN3) 的当前快照，由 `../scripts/fetch-sheet.mjs` 生成。

## 结构

```json
{
  "title": "深圳焚诀",
  "docId": "DR1h3c3drWVZIUkN3",
  "exportedAt": "ISO 时间",
  "tabs": [{ "id": "W8HlwQ", "name": "总览", "hidden": false, "type": "grid" }],
  "sheets": [
    {
      "id": "W8HlwQ",
      "name": "总览",
      "hidden": false,
      "maxR": 29,
      "maxC": 4,
      "cells": 46,
      "rows": [["单元格或 null", "…"]]
    }
  ]
}
```

单元格值为 `{ "v": 显示值, "l": "链接" }`；链接只在单元格有超链接时出现。`cells` 是非空单元格数，`rows` 覆盖 `maxR + 1` 行、`maxC + 1` 列。

## 抓取说明

- 源接口：`https://docs.qq.com/dop-api/opendoc`（与网页端一致的非官方接口；JSONP 回调名 `clientVarsCallback`）。
- 每个 tab 请求会校验 `clientVars.collab_client_vars.padSubId`；匿名读取若被忽略 `tab` 参数，会判为失败。
- 匿名可读的文档无需登录；需要登录的文档可以通过环境变量 `TENCENT_DOCS_COOKIE` 提供浏览器会话 Cookie（不要提交 Cookie）。
- 图像 / 附件不在当前解析范围内，原表中的图片列多数为空。
- 接口是私有的、无公开 schema；如果腾讯调整 payload 结构，抓取可能失败，需要更新解码器。

## 重新抓取

```bash
node database/scripts/fetch-sheet.mjs
node database/scripts/build-db.mjs
pnpm test
```

抓取成功会覆盖 `database/source/sheet-data.json`；请先确认原表的共享权限和当前变更是否可接受。只要有子表失败，脚本会保留现有快照，并把本次部分结果写到 `sheet-data.partial.json`，同时以非零退出码结束。
