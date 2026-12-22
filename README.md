# AIDE+ EdgeOne Pages 下载站 + 统计后端

统计后端已按 `E:\aide-download\统计相关文件\totals_5Sr8M` 的实际 PHP 统计逻辑迁移：支持 batch、自定义事件、版本变更、最新版本抓取；统计页面按此前要求只展示四个卡片和日活/启动趋势图。

## 结构

```text
index.html                         原 index.html 静态下载站页面
cloud-functions/totals/index.js     EdgeOne Node Function，路由 /totals
package.json                       依赖 pg
```

## EdgeOne 部署

1. 在 EdgeOne Pages 新建项目，导入这个目录或 Git 仓库。
2. 静态页面入口使用根目录的 `index.html`。
3. Node Function 路由文件：

```text
cloud-functions/totals/index.js
```

平台会自动生成路由：

```text
https://你的项目域名/totals
```

4. 在 EdgeOne Pages 项目环境变量中配置：

```text
DATABASE_URL=postgresql://user:password@host:5432/dbname?sslmode=require
APP_KEY_B64=与 Android DeviceStatsClient.java 相同的 32 字节 Base64 密钥
```

可选：

```text
ONLINE_WINDOW=300
TREND_DAYS=14
```

`DATABASE_URL` 可以是 EdgeOne 提供的 PostgreSQL/Supabase 连接串，必须能在 Node Functions 中访问。

> EdgeOne Pages 的 KV 只在 Edge Functions 中提供；本项目使用 Node Functions，因此数据库使用 PostgreSQL。

## 接口

### GET /totals

返回统计页面，页面直接服务端渲染数据，不再额外请求 JSON 接口：

```text
设备量
今日日活
同时启动
总启动量
日活 / 启动量走势图
```

### POST /totals

Android 客户端调用的加密统计接口，协议与原来的 PHP 后端一致：

```text
v=1&iv=...&data=...&mac=...
```

- AES-256-CBC
- HMAC-SHA256
- HTTPS
- 响应也加密

Java 客户端只需要修改：

```java
private static final String ENDPOINT =
    "https://你的项目域名/totals";
```

`APP_KEY_B64` 必须和 EdgeOne 环境变量一致。

### 统计事件

```text
start      启动，写入设备、日活、启动次数、在线状态
heartbeat  心跳，更新在线状态和日活
stats      返回统计指标和走势图数据
stop       标记离线
custom     自定义事件，写入 events 表
```

支持 `events` 数组批量上报。最新版本从 `https://aide.eu.org/` 页面中的 GitHub release 链接解析，缓存 300 秒。

`start / heartbeat / stop` 只返回 `{ ok: true }`，不返回趋势数据；只有 `stats` 返回指标，减少请求和响应开销。

## 数据库表

首次访问 `/totals` 会自动建表：

```text
devices        唯一设备、首次/最后版本
daily_active   每日活跃设备与版本
launches       启动次数
online         在线设备
version_changes 版本升降级
events         自定义事件
meta           最新版本缓存
```

## Java 客户端

保持：

```java
DeviceIdManagert deviceIdManager = new DeviceIdManagert(this);
deviceIdManager.init();
```

它会自动发送 start、heartbeat(stats) 请求；不需要 App 内再加按钮或页面。

如果请求数紧张，可以把 Java 里的：

```java
DeviceStatsClient.startHeartbeat(mContext, uniqueId, 60000);
```

改成：

```java
DeviceStatsClient.startHeartbeat(mContext, uniqueId, 120000);
```

对应的 `ONLINE_WINDOW` 可以使用 300 秒。

## 与 PHP 原版的区别

- 不再需要 PHP 和 SQLite
- 数据库改为 PostgreSQL
- 统计条目缩减为：

```text
设备量
今日日活
同时启动
总启动量
```

- 趋势图保留日活和启动量
- 首页继续使用原来的静态 `index.html`
- 后台路径统一为 `/totals`


