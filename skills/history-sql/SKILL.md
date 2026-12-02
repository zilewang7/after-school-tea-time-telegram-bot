---
name: history-sql
description: >
  使用 history(action="query") 编写只读 PostgreSQL / PGroonga SQL 查询 luoxu 历史归档：
  表结构、按年分区裁剪、PGroonga 全文检索与正则、hN 自动引用及常用统计/回复链范例。
license: MIT
compatibility: 需要本聊天开启 history 工具
metadata:
  bot.required-tools: "history"
  bot.any-tools: ""
  bot.scope: "all"
  bot.owner-only: "false"
  bot.version: "1"
  bot.updated-at: "2026-12-02"
---
# 历史归档只读 SQL 规范（`history(action="query")`）

## 1. 适用场景与限制

- **何时用 `query`**：聚合统计（发言排行、按月/按小时分布）、正则表达式匹配（`~` / `~*`）、按回复关系追踪（`in_reply_to` / `WITH RECURSIVE`）、查历史曾用名（`usernames`）或已删消息记录（`deleted_messages`）、以及组合多条件筛选。简单关键词翻找仍优先用 `action="search"`。
- **执行边界**：仅支持单条只读 `SELECT` / `WITH ... SELECT`；超时 **3 秒**；默认最多返回 **50 行**（`limit` 最大 200）；会话时区已设为 `Asia/Shanghai`。
- **权限隔离**：数据库内核自动按 `scope` 过滤数据——`scope="chat"`（默认）下所有视图只可见本群数据；`scope="all"`（仅机主）可见全部归档群。无需也不能访问 `public.*` 原表。

## 2. 可查视图与字段

- **`messages`**（按 `created_at` 按年分区，覆盖 2016–至今）：
  - `group_id bigint`：群 ID
  - `msgid bigint`：消息 ID
  - `from_user bigint`：发言人 Telegram UID（可能为 NULL）
  - `from_user_name text`：发言时昵称
  - `text text`：归档全文（含消息正文、链接预览、Instant View、图片 OCR）
  - `created_at timestamptz`：发送时间
  - `updated_at timestamptz`：最后编辑时间（可能为 NULL）
  - `in_reply_to bigint`：回复目���的 `msgid`（可能为 NULL）
  - `in_reply_to_group bigint`：跨群回复目标群 ID（可能为 NULL）
- **`tg_groups`**：`group_id bigint`, `name text`, `pub_id text`, `loaded_first_id bigint`, `loaded_last_id bigint`
- **`usernames`**：`name text`, `uid bigint[]`, `group_id bigint[]`, `last_seen timestamptz`
- **`deleted_messages`**：`group_id bigint`, `msgid bigint`, `deleted_at timestamptz`

## 3. 性能与 `hN` 衔接技巧

1. **尽量带 `created_at` 范围**：`messages` 按年分区，加上如 `created_at >= '2026-01-01'` 或 `created_at >= now() - interval '30 days'` 可触发分区裁剪，通常几十毫秒返回；无时间范围的全表正则扫描容易触发 3 秒超时。
2. **优先用 PGroonga 全文索引过滤**：先用 `text &@~ '关键词'` 走倒排索引缩小候选集，再叠加 `text ~* '正则'` 精筛，速度比纯正则快几个数量级。
3. **带上 `group_id, msgid` 自动获得 `hN`**：结果列只要包含 `msgid`（以及跨群时的 `group_id`），工具会自动注册 `hN` 并展示在 `ref` 列；随后可直接用 `history(action="read", ids=["h1", "h2"])` 读完整原文或 `fetch_image` 看原图。

## 4. 常用查询范例

**最近 30 天发言排行**
```sql
SELECT from_user, max(from_user_name) AS name, count(*) AS cnt
FROM messages
WHERE created_at >= now() - interval '30 days'
GROUP BY from_user
ORDER BY cnt DESC
LIMIT 20
```

**按月统计某关键词出现次数（PGroonga）**
```sql
SELECT to_char(created_at, 'YYYY-MM') AS month, count(*) AS cnt
FROM messages
WHERE created_at >= '2025-01-01' AND text &@~ 'docker'
GROUP BY 1
ORDER BY 1
```

**找最近被回复最多的消息（自动分配 `hN`）**
```sql
SELECT r.group_id, r.in_reply_to AS msgid, count(*) AS reply_cnt,
       max(m.from_user_name) AS author, left(max(m.text), 80) AS snippet
FROM messages r
LEFT JOIN messages m ON m.group_id = r.group_id AND m.msgid = r.in_reply_to
WHERE r.created_at >= now() - interval '30 days' AND r.in_reply_to IS NOT NULL
GROUP BY r.group_id, r.in_reply_to
ORDER BY reply_cnt DESC
LIMIT 15
```

**查某 UID 历史上用过的昵称**
```sql
SELECT name, last_seen
FROM usernames
WHERE 123456789 = ANY(uid)
ORDER BY last_seen DESC
LIMIT 20
```

**正则匹配（带时间范围 + 返回 `hN`）**
```sql
SELECT group_id, msgid, from_user_name, created_at, left(text, 120) AS snippet
FROM messages
WHERE created_at >= now() - interval '90 days'
  AND text ~* 'https?://github\.com/[a-z0-9_-]+/[a-z0-9_.-]+'
ORDER BY created_at DESC
LIMIT 20
```
