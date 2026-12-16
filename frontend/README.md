# frontend/

不需要构建或安装依赖；`backend/src/server.mjs` 直接提供这些静态文件。调试时先运行后端，再访问 `http://127.0.0.1:43118`。

```text
index.html                    壳 + 首屏主题初始化 + 样式/模块入口
src/main.js                   构建 header/main/底栏/footer，挂路由
src/router.js                 History API、链接拦截、404、滚动/焦点
src/api.js                    /api/* 请求
src/components/               搜索联想、分段、视图切换、分页、卡片、骨架/空态、数字滚动、壳
src/pages/                    home / explore / place / warnings / tips / dashboard / about
src/lib/                      dom、图标、格式化、反馈汇总、分页窗口、高亮、explore URL 状态、主题、toast
src/styles/                   tokens / base / layout / components / pages
assets/favicon.svg
test/helpers.test.mjs         纯函数测试
```

- 主题：`data-theme="light|dark"`，由 `theme-init.js` 在样式绘制前设置；切换写入 `localStorage`。
- 路由：`/`、`/explore`、`/place/:id`、`/warnings`、`/tips`、`/dashboard`、`/about`、`/workspace`（`/login` 同义）；未知地址显示 404。`/place/:id` 返回店铺聚合详情，多条推荐时展示全部推荐记录。
- 登录：右上角“登录 / 工作台”进入 `/workspace`；邀请码登录后显示昵称/角色，管理员可生成邀请码，审核员可审核，成员可投稿。
- 会话：`src/session.js` 统一维护 `/api/auth/me` 状态；写接口带 `X-SZMS-CSRF: 1` 头。
- 搜索联想：最多 6 条、输入防抖、AbortController 取消、`role=combobox/listbox`；数据来自 `/api/suggest`。
- 网页评价：店铺详情页提供夯/拉按钮；登录后一人一店一票，可改选或取消；网页票并入页面夯/拉统计。
- 反馈展示：夯 = 原表点赞 + 原表夯 + 网站夯，拉 = 原表拉 + 网站拉，打卡 = 夯 + 拉；`src/lib/feedback.js` 统一计算。
- 地图：普通店铺的“地图里看看”走 `/go/map/:id`，由后端解析百度首条结果坐标；源表显式地图短链直接打开。
- Explore 状态：全部进 URL（`q/category/district/sort/page/view`）；移动端强制列表视图。
- 复用设计知识库的模式和偏差记录见 [docs/DESIGN.md](../docs/DESIGN.md#组件与设计知识库对应)。

```bash
node --test frontend/test/helpers.test.mjs
```
