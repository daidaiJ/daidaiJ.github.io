---
title: "一个 15 MB 的跨会话记忆服务：memvault 的设计与取舍"
slug: memvault-cross-session-memory-mcp
date: 2026-12-09T03:17:20+08:00
lastmod: 2026-12-09T03:17:20+08:00
draft: false
toc: true
hidden: false
weight: false
musicid: 5264842
qqmusic: 
categories:
    - 技术笔记
    - ai
tags:
    - mcp
    - sqlite
    - 记忆
    - 检索
    - go
image: https://picsum.photos/seed/5214f4c9/800/600
---
# 一个 15 MB 的跨会话记忆服务：memvault 的设计与取舍
------
> 我给自己和几个朋友用的 LLM 网关挂了个记忆服务。它要回答的问题很简单：上一轮会话里定下的事，这一轮还能不能记起来。做完之后的形态是单文件 SQLite、三把工具、常驻 15 MB 左右，不碰嵌入模型。这篇记录为什么这么设计，以及哪些地方是被实测数据推翻之后重做的。代码在 [daidaiJ/memvault](https://github.com/daidaiJ/memvault)，MIT。

## 起点：为什么不在提示词里塞历史
------
> 最早的做法是把上一轮的关键结论拼进 system prompt。撑了两周就崩了。

三个问题按出现顺序：

1. **拼多少没有边界。** 每加一条结论都要问"这条值不值得占 token"，而这个问题没有稳定答案，最后变成越拼越长。
2. **过时的事实会留下来。** 端口换了、上游换了，旧结论还在 prompt 里，模型照着旧的答。
3. **只对本人有效。** 网关是分发给几个朋友的，一人一把 key。提示词方案没法让每个人的历史互相隔离。

所以需要的是一个真服务：按 key 分租户、能检索、能治理、能被 agent 调用。

## 为什么是 SQLite，而不是别的
------
> 这不是"轻量就好"的审美选择，是被机器规格逼出来的。

目标机器是一台 2 vCPU / 2 GB 的小机器，上面已经跑着网关和另一个 MCP 服务：

| 项 | 实测 |
|---|---|
| 内存 | 2 GB，可用 1.2–1.4 GB |
| 已占用 | 网关约 110 MB，另一个 MCP 约 56 MB |
| 系统 SQLite | 3.46.1，FTS5 可用，无 ICU 分词器 |

Postgres 能跑，但为了几万条记忆再养一个常驻进程不划算；纯内存方案重启即失；向量库要带嵌入模型，那是几百 MB 的常驻开销，还要为每次写入付一次推理成本。SQLite 的 FTS5 自带 BM25，正好是"关键词检索 + 排序"这个需求的现成实现。

最终结构：一个租户一个 `.db` 文件。**隔离靠文件系统，不靠 `where tenant_id = ?`**——后者只要有一处漏写条件就会串数据，而前者的错误方式是"打不开文件"，会立刻暴露。

```go
path := filepath.Join(root, tenant+".db")
dsn := "file:" + fileURI(path) + "?" + dsnPragmas(cacheMiB, mmapMiB, false)
```

分片是懒创建的：第一次请求才建库，30 分钟无访问关闭连接。常驻内存只跟活跃用户数有关，实测三个租户、300 次混合请求之后 RSS 18.6 MB。

## 中文检索：FTS5 的三个坑
------
> 这一节是整篇里唯一一个"方案被数据推翻"的地方，值得单独写。

SQLite 自带的 `unicode61` 分词器把连续汉字当成**一个 token**：

```sql
-- 库里有：用户喜欢喝乌龙茶
select * from mem_fts where mem_fts match '乌龙茶';   -- 0 行
```

原因是"用户喜欢喝乌龙茶"整体是一个 token，`乌龙茶` 匹配不上。三个候选方案实测：

| 方案 | 索引体积 | 2 字命中 | 4 字命中 |
|---|---|---|---|
| `unicode61` 单列 | 2.84 MB | 否 | 否（只有整串能中） |
| `trigram` | 约 2 倍 | **否**（要求 ≥3 字符） | 是 |
| `unicode61` + 二元组列 | 5.78 MB | 是 | 是 |

`trigram` 看着最省事，但它要求至少三个字符，而中文检索里最常用的查询长度恰恰是两个字。ICU 分词器在多数发行版的 SQLite 里没编译进去，不能依赖。

最后选二元组：写入时把汉字串拆成重叠的两字片段，存进独立列；查询时同样切分，拼成 FTS5 的短语查询。

```go
// 乌龙茶 → "乌龙 龙茶"，查询时按短语匹配，保证顺序
func bigrams(s string) string {
    var out []string
    var run []rune
    flush := func() {
        if len(run) == 1 {
            out = append(out, string(run))
        } else {
            for i := 0; i+1 < len(run); i++ {
                out = append(out, string(run[i:i+2]))
            }
        }
        run = run[:0]
    }
    for _, r := range s {
        if isCJK(r) {
            run = append(run, r)
            continue
        }
        flush()
    }
    flush()
    return strings.Join(out, " ")
}
```

代价是索引膨胀约一倍。换来的是所有长度都能查，且零依赖。

> 一个容易被忽略的细节：原始标签列和 FTS 标签列必须分开。最早图省事把二元组直接混进 `tags` 列，结果标签变成一堆碎片，`tags like '%归档%'` 会命中 `归档策略`，精确过滤失效。

## 排序：标签要压过正文
------
> 标签是调用方自己选的助记词。它在语义上比正文里顺带出现的词更接近"这条记忆讲什么"，所以排序要给足权重。

两处一起调：

```sql
-- 列序：title, body, tags, grams
bm25(mem_fts, 3.0, 1.0, 10.0, 0.5) as rank
```

`tags` 是正文的十倍，`grams` 压到正文之下——它只是为了可查，不代表语义。

只调 bm25 不够。重排阶段还要引入时效、重要度、复用次数，如果这些项权重过大，一条刚写下、很重要但只在正文提到查询词的记忆，仍然会压过一条标签直接命中的旧记忆。所以标签覆盖做成**分档**，不是加分：

```go
base := 0.45*norm + 0.25*rec + 0.20*imp + 0.10*use

h.Score = base * 0.45          // 正文档封顶 0.45
h.Via = "text"
switch covered := tagHits(terms, h.Tags); {
case covered == len(terms):
    h.Score += 1.0             // 标签全覆盖
    h.Via = "tag"
case covered > 0:
    h.Score += 0.6             // 部分覆盖
    h.Via = "tag+text"
}
```

这样任何被标签覆盖的结果都排在正文命中之前，档内再看 bm25、时效、重要度。返回里带 `via` 字段，调用方不用重读正文就知道这条为什么被召回。

标签同时是**前置过滤条件**，不只是排序信号。按整词匹配，多个标签取交集：

```go
for _, t := range req.Tags {
    where = append(where, `(' '||m.tags||' ' like ? escape '\')`)
    args = append(args, "% "+likeEscape(tagToken(t))+" %")
}
```

两端都要求词边界。只补词首空格的时候，`归档` 仍然会命中 `归档策略`——这个 bug 是被测试抓出来的，不是设计时想到的。

> 交集而不是并集是个有意的选择：过滤器的价值在缩小结果集。多给一个标签反而放宽范围，那这个参数就没有存在意义。

## 时间线是一等公民
------
> 需求里最硬的一条不是检索，是"要能用时间做推理"。

四条独立的列，都建了索引：

| 列 | 语义 |
|---|---|
| `created_at` | 记下的时刻 |
| `occurred_at` | 事情发生的时刻，可空；空时按 `created_at` 参与排序 |
| `valid_from` / `valid_to` | 事实的有效区间，slot 冲突时旧值写 `valid_to` |
| `last_used_at` / `use_count` | 命中后累加，参与排序 |

`axis` 参数在这几条轴之间切换。所以"上周发生了什么"和"上周记下了什么"是两个不同的查询，不能混为一谈。

`delta` 接口按天/周/小时分桶，直接返回该时间窗的汇总：

```json
{"bucket":"week","new":37,"superseded":4,"archived":11,
 "buckets":[{"bucket":"2026-12-01","counts":{"new":9,"superseded":1}}]}
```

问"最近有什么变化"时一次调用就够，不需要客户端自己遍历时间线再聚合。

## 治理：三种不同的"消失"
------
> 这三个动作容易混，混了就会丢数据。

| 动作 | 语义 | 数据去哪 |
|---|---|---|
| supersede | 新值取代旧值 | 旧行保留，`status=superseded`、写 `valid_to`，历史查询仍可见 |
| forget（默认） | 内容错误或作废 | 软删，`status=deleted`，可追溯 |
| forget `hard=true` | 彻底清除 | 物理删除 |
| expire | TTL 到期 | 压进 `archived` 冷层，zstd 压缩，可恢复 |

`subject` + `slot` 的冲突是自动的：写 `svc.port = 8342` 时，同 slot 的旧值自动置为 superseded。这一步在写入路径里做，不依赖调用方记得。

归档之后要回收空间，这里踩了个坑：

| 步骤 | 库大小 |
|---|---|
| 删除 2000 条前 | 19.7 MB |
| 删除后 | 21.1 MB |
| `incremental_vacuum` | 21.1 MB（无变化） |
| `vacuum into` | 12.0 MB |

`incremental_vacuum` 不回收 FTS5 外部内容表的页。必须用 `vacuum into` 重写文件，而且**替换文件后要删掉旧的 `-wal` 和 `-shm`**，否则新库会挂上旧页。

> 另一个反直觉的现象：删完行库反而变大。原因是删除写进了 WAL，主库还没重写。看库大小要在 checkpoint 之后看。

## 驱动选型：三次压测的结论
------
> SQLite 的 Go 驱动不止一个，性能差得很远，而且是分场景的。

三种构建用 build tag 切换，同一份代码：

```sh
CGO_ENABLED=0 go build -tags lius .          # liustack/sqlite，group commit
CGO_ENABLED=1 go build -tags sqlite_fts5 .   # mattn/go-sqlite3
CGO_ENABLED=0 go build .                     # modernc.org/sqlite
```

同一份代码、同一份数据（2 万条，8 worker 并发检索）：

| 驱动 | 2 万条写入 | 并发检索 rps | 并发 p50 | 归档 2000 条 | 堆 |
|---|---|---|---|---|---|
| cgo (mattn) | 118 s | 589 | 10.2 ms | 785 ms | 15.9 MB |
| modernc（纯 Go） | 39.7 s | 152 | 50.8 ms | 861 ms | 16.1 MB |
| liustack（纯 Go） | **32.2 s** | **734** | **9.6 ms** | **336 ms** | **14.8 MB** |

`liustack` 赢在 group commit：把多个 goroutine 的提交合并成一次 fsync，批量写入和归档都快一截，而且纯 Go，不需要 C 工具链。`modernc` 也是纯 Go，正确性没问题，但在并发下翻译层的开销很明显——152 rps 对 734 rps。

这里有两个实测抓出来的坑，都会让 cgo 版本慢到没法用，而且**都不报错**。

第一个是 DSN 方言。`_pragma=name(value)` 只有 `modernc`/`liustack` 认，`mattn` 用的是 `_journal_mode=WAL`、`_cache_size=` 这种参数。同一个 DSN 字符串在 cgo 构建里会被静默忽略，于是数据库跑在 rollback journal 模式、页缓存只有默认的 2 MiB、连 `busy_timeout` 都没设。修法是让每种驱动提供自己的 DSN 构造器：

```go
// driver_cgo.go
func dsnPragmas(cacheMiB, mmapMiB int, readonly bool) string {
    q := url.Values{}
    q.Set("_busy_timeout", "5000")
    q.Set("_journal_mode", "WAL")
    q.Set("_cache_size", strconv.Itoa(-cacheMiB*1024))
    ...
}

// driver_lius.go / driver_pure.go
func dsnPragmas(cacheMiB, mmapMiB int, readonly bool) string {
    return "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&..."
}
```

改完还是慢，顺序检索 p50 有 57 ms，而同样的库用 liustack 打开只要 2.3 ms。第二个坑就在这里，出在查询计划上：

```sql
-- 慢：规划器从 status 索引开始，对每条 active 行去 FTS 里做一次 rowid 查找
select count(*) from mem_fts f join memories m on m.id = f.rowid
where mem_fts match ? and m.status = 'active';
-- SEARCH m USING COVERING INDEX mem_status (status=?)
-- SCAN f VIRTUAL TABLE INDEX 0:=M4

-- 快：CROSS JOIN 把顺序钉死，先跑 FTS，再按 rowid 回表
select count(*) from mem_fts f cross join memories m
where m.id = f.rowid and ...;
-- SCAN f VIRTUAL TABLE INDEX 0:M4
-- SEARCH m USING INTEGER PRIMARY KEY (rowid=?)
```

两个驱动静态链接的 SQLite 版本相同（3.46.1），但规划器对同一句 SQL 给出了不同的连接顺序。2 万条数据下，慢的那个把 30 行的查找变成了 2 万次探测：count 查询 551 ms 对 0.7 ms。

`CROSS JOIN` 在 SQLite 里是「禁止重排」的提示，不是语法糖。代价是必须把连接条件从 `ON` 挪到 `WHERE`，否则语法错误。

> 这两个 bug 加起来，把 cgo 从 4.9 秒 p50 拉回到 2.5 毫秒。如果当时压完就下结论「cgo 也不过如此」，会永久错过一个可用的选项。压测的价值不是给出排名，是让每个候选都跑到它应有的水平再比。

调优扫描的结论是 16 MiB 页缓存 + 64 MiB mmap 窗口：再多涨 rps 收益递减，再大反而回退（虚拟映射的 TLB 与回收开销）。

## 工具面：三个，不是十个
------
> 第一版做了十个工具，接入网关之后客户端一看就皱眉。

工具定义不是调用时才付费，而是每轮对话都常驻在上下文里。实测十个工具的定义是 7515 字节、约 2500 token，而它换来的能力里有相当一部分 agent 从来不会主动调。

更糟的是，`initialize` 返回的 `instructions` 被网关丢掉了——实测 0 字符。那部分说明写了两百多字，等于白写。所以约束必须落在工具描述和 schema 里，不能指望 instructions。

砍到三个：

| 工具 | 覆盖 |
|---|---|
| `mem_save` | 写入、去重、同 slot 取代、`supersedes` 合并 |
| `mem_recall` | 关键词检索、`ids` 取全文、时间线、delta 汇总、profile 画像；`tags` 前置过滤，`offset`/`limit` 分页 |
| `mem_forget` | 软删，`hard=true` 物理删 |

合并的依据是"同一类动作靠参数区分"：检索的四种形态（关键词、取全文、看时间线、看变化）共享同一套返回结构和分页逻辑，拆成四个工具只会让模型去猜该调哪个。

> 运维动作（统计、归档、合并索引、导出）我一度也做成了第四个工具，后来撤掉了。这些动作由定时器和人触发，不该出现在调用方模型的工具表里：多一个能触发导出的工具，就多一份误用与提权的风险，也白白占着每轮都要付的 schema token。它们留在 HTTP 面。

三个工具的定义合计 2289 字节。

## 分页：别让一次检索打爆上下文
------
> 检索类工具最常见的浪费不是查得不准，是返回太多。

一页默认 6 条、上限 20 条，整页还有约 3.5 KB 的硬预算。超了就少给几条并标 `truncated`，而不是把整个结果集塞回去。

返回里带三个数：`total`、`has_more`、`hint`。`hint` 在翻页时直接提示：

```
命中 37 条，本页 6 条。先用这一页；不够就加 tag 或 since 缩小范围，
连续翻页会挤占上下文。
```

这条提示是有用的：agent 拿到 `has_more=true` 的本能反应是继续翻页，而翻到第三页时上下文里堆的大多是低相关结果。明确告诉它"改条件比翻页省"，比让它自己悟更有效。

## 接进网关：一个 header 的事
------
> 已经有 LLM 网关了，记忆服务不该再分发一套 key。

网关在转发 MCP 请求时，把调用者身份写进请求头：

```yaml
transformations:
  request:
    set:
      x-memvault-tenant: apiKey.user
```

服务端只信任回环上的这个头，所以外部请求伪造不了；直连的客户端仍然用自己的 key。

这里有个必须记住的约束：**网关的 MCP 授权规则匹配的是上游原始工具名，客户端看到的是带 target 前缀的名字。** 工具改名之后不同步规则，客户端会直接看不到被挡掉的工具——表现为 `tools/list` 里少几个，不报错。我第一次撞上时以为是网关 bug，查了半天配置。

## 一些数字
------
服务自身的数字（liustack 构建，2 万条语料）：

| 指标 | 值 |
|---|---|
| 常驻内存（3 租户，300 请求后） | 18.6 MB |
| 单条写 p50 | 0.2 ms |
| 并发检索 p50 / p95（8 worker） | 9.6 / 16.4 ms |
| 中文 2 字 / 4 字检索 p50 | 4.2 / 8.7 ms |
| 归档 2000 条 | 336 ms |
| 2 万条库大小（含二元组索引） | 约 50 MB |
| 冷层压缩比（zstd 默认档） | 6.1 : 1 |
| 归档 2000 条后回收 | 21.1 MB → 12.0 MB |

经网关走一遍完整的 MCP 往返（HTTPS → 网关 → 回环 → 记忆服务 → 返回，含一次工具调用）：

| 调用 | p50 |
|---|---|
| 关键词检索 | 1.27 ms |
| 标签过滤 | 1.11 ms |
| 常驻画像 | 1.09 ms |
| 写入一条 | 0.96 ms |

对一台 2 GB 的机器来说，这个开销可以接受。

## 还缺什么
------
- **不做语义检索。** 靠标签、别名和精确关键词。同义改写要靠写入时把别名写进标签，这是有意的取舍：语义检索要带嵌入模型，那是另一个量级的开销。
- **单写者。** SQLite 的写入天然串行，高并发写靠 group commit 提升吞吐，但上限在那里。真到那个量级就该换存储了。
- **冷层没有自动上传。** 目前导出到本地目录，对象存储的对接留了口子没做。
- **指令送达依赖客户端。** `instructions` 被网关丢弃这件事说明不能假设 MCP 客户端会转交它，所以所有约束都写进了 schema。这个约束反过来也有好处：换任何客户端都不会退化。

> 这类小服务的价值不在功能多，在于它稳定地不打扰你。三个工具、十五兆内存、一条定时任务，跑着就行。
