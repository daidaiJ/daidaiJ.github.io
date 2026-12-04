---
title: "TCP 重传率排查实践：从内核计数器到出口限速"
slug: tcp-retrans-tuning-practice
description: "从 nstat 增量与 TCP 计数器对齐开始，定位跨境路径丢包、BBR 在 5Mbps 带宽上限上的过冲，并用 fq 出口限速和本地 DNS 候选池把重传率压到 0.1% 以下。"
date: 2026-12-04T21:53:05+08:00
lastmod: 2026-12-04T21:53:05+08:00
draft: false
toc: true
hidden: false
weight: false
musicid: 5264842
qqmusic: 
categories:
    - 技术笔记
tags:
    - tcp
    - bbr
    - dns
    - linux
    - 网络调优
image: https://picsum.photos/seed/83fee8ff/800/600
---
# TCP 重传率排查实践：从内核计数器到出口限速
------
> 监控面板显示重传率 2.3%、每分钟几百次超时，本机却看不到任何丢包。最后一层层拆下来，发现是两个独立问题叠在一起：跨境路径丢包，以及 BBR 在低延迟路径上把 5Mbps 的云带宽上限冲爆。这篇记录排查顺序、几个容易误判的计数器，以及最后的限速和选路方案。

## 先把指标对齐
------
`netstat -s` 的累计值最容易骗人。机器跑了一周多，累计重传 3.4%，但最近 5 分钟只有 0.49%；面板上的 2.3% 和 300 次/分钟，得先确认是哪个计数器、什么窗口。

我习惯先抓两组增量：

```bash
nstat -az > /tmp/n1
sleep 60
nstat -az > /tmp/n2
awk 'NR==FNR{a[$1]=$2;next} ($1 in a){d=$2-a[$1]; if(d) printf "%-38s %d\n",$1,d}' /tmp/n1 /tmp/n2 \
  | grep -E 'TcpOutSegs|TcpRetransSegs|TCPTimeouts|TCPFastRetrans|TCPLostRetransmit|TCPLossProbes'
```

几个计数器要分开看：

- `TcpRetransSegs / TcpOutSegs`：按段的重传率，适合和监控面板对齐。
- `TCPTimeouts`：RTO 超时，和 `TCPFastRetrans` 不是一回事；快速重传多、RTO 少，说明路径有丢包但 SACK/dup ACK 还能救。
- `TCPLostRetransmit`：重传包本身又丢了，通常意味着路径持续丢包，或者发送速率超过某个硬上限。
- `ss -tin` 里的 `bytes_retrans / bytes_acked`：按字节的视角，和按段的比例可能差很多。

> 这台机器上，按段是 0.49%，按活跃连接的字节算是 2.5%。面板如果读的是后者，和 2.3% 就对上了。指标没对齐之前，调参没有意义。

## 本机协议栈先排除
------
重传是端到端结果，但先要证明本机没在丢包。按顺序看四个地方：

```bash
ss -s
ip -s link show
tc -s qdisc show dev eth0
cat /proc/net/sockstat
nstat -az | grep -E 'Prune|Drop|Overflow|Backlog'
```

这台机器上：网卡 RX/TX 错误和 dropped 都是 0，qdisc 没有 dropped/overlimits，conntrack 用量很低，`PruneCalled`/`RcvPruned` 也是 0。BBR + fq 已经开着，SACK、timestamps、window scaling 都是默认开启。

本机这一层没有发现可调项。很多时候到这一步就可以停了，但这次不是本机的问题。

## 路径：用两种证据交叉
------
先 ping 两个方向：

```bash
ping -c 50 -i 0.2 -q "$DOMESTIC_TARGET"
ping -c 50 -i 0.2 -q "$OVERSEAS_EDGE"
```

结果是国内目标 0% 丢包、5ms 左右；海外边缘 14–15% 丢包、147ms。再用 `ss -tin` 看真正跑流量的 socket：

```bash
ss -tin | grep -A1 "$UPSTREAM_IP"
```

`bytes_retrans` 约 5.6%，`rtt` 147ms，`minrtt` 也在这个量级。ICMP 和 TCP 两个视角互相印证，方向就定了：丢包发生在跨境路径，不在本机。

> ICMP 可能被限速，单看 ping 会误判。TCP 的 `bytes_retrans` 更贴近业务真实体验；两个一起看，基本不会跑偏。

## 换边缘：DNS 缓存解决不了路由
------
DNS 返回的是美西边缘。同一个域名，换一个亚太边缘做 `curl --resolve`，同样的页面从 1.3–2.1s 降到 0.30–0.36s，TLS 握手从 285–850ms 降到 130ms 左右，50 个 ping 0% 丢包、60ms。

```bash
curl -o /dev/null -sS \
  --resolve "$HOST:443:$EDGE_IP" \
  -w 'connect=%{time_connect} tls=%{time_appconnect} total=%{time_total}\n' \
  "https://$HOST/"
```

这里有个容易走偏的点：**本地 DNS 缓存不会改变解析结果指向哪个边缘**。缓存只是把同一个 A 记录存得更久；如果记录本身指向拥堵的美西边缘，缓存越久，错得越久。真正有用的是“选哪个 A 记录”，不是“查得多快”。

> 这也是后来上 SmartDNS 的原因：候选池 + 测速 + 缓存，缓存是附带能力，选路才是目的。

## 新问题：BBR 把 5Mbps 上限冲爆
------
切到亚太边缘后，RTT 从 147ms 降到 61ms，但重传反而涨了：3 分钟 1,284/18,465 段，约 7%；按字节 15.6%。`ss -tin` 里 BBR 的估算很夸张：

```text
bbr:(bw:27~34Mbps, pacing_gain:1.25)
pacing_rate 34~56Mbps
delivery_rate 1~4Mbps
retrans:0/2126
```

路径本身 0% 丢包，云带宽上限是 5Mbps。BBR 把短时突发当成了可用带宽，按 27–34Mbps 排队发送，云侧 policer 只能丢。RTT 越低，BBR 越容易把窗口撑大，这个问题在低延迟路径上反而更明显。

> 这是这次最反直觉的一段：换到更好的线路，重传率从 0.5% 涨到 7%。线路变好只解决了“路径丢包”，没有解决“发送速率超过硬上限”。

## 出口限速：把丢包点搬回本机
------
与其让云侧 policer 随机丢，不如在本机先排好队。用 `fq` 的 `maxrate` 把出口压到 4.8Mbps，给 5Mbps 留 4% 余量：

```bash
tc qdisc replace dev eth0 root fq \
  maxrate 4800kbit limit 2000 flow_limit 200
tc -s qdisc show dev eth0
```

`fq` 在这里做的是 pacing，不是硬丢：包按 4.8Mbps 的节奏发，队列满之前不会丢。3 分钟后：

- qdisc `dropped 0`、`overlimits 0`；
- `TcpRetransSegs` 9/11,694，约 0.077%；
- BBR 估算回落到 4.6Mbps，`delivery_rate` 4.58Mbps，RTT 62–71ms；
- 最近 60 秒 0 重传。

限速要持久化，`tc` 规则重启就没了。用一个 oneshot：

```ini
[Unit]
Description=Shape eth0 egress below the cloud bandwidth cap
After=network-online.target
Wants=network-online.target
Before=llm-gateway.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/tc qdisc replace dev eth0 root fq maxrate 4800kbit limit 2000 flow_limit 200

[Install]
WantedBy=multi-user.target
```

`4800kbit` 是给 5Mbps 上限留余量；如果带宽套餐变了，这个值要一起改。`fq` 的 `limit/flow_limit` 也别照抄，按 BDP 和并发流数量估一下。

## DNS 动态选路：候选池、测速、缓存
------
固定写一条 hosts 能救急，但 IP 变了要手动改。更稳的做法是把候选边缘交给一个本地 DNS 选择器：

- 候选实例：只维护 `域名 -> 候选 IP 列表`，不测速；
- 选择器：对候选做 `tcp:443` 测速，`response-mode fastest-ip` 只返回最快的一个；
- 候选组里同时放公共 DNS 做兜底，候选实例挂了也能解析到原来的边缘。

配置骨架大概是这样（域名和 IP 用占位符）：

```text
# selector
bind 127.0.0.1:53
cache-size 32768
speed-check-mode tcp:443
response-mode fastest-ip
server 127.0.0.1:5354 -group candidates -exclude-default-group
server $PUBLIC_DNS -group candidates
nameserver /$UPSTREAM_HOST/candidates

# candidates
bind 127.0.0.1:5354
address /$UPSTREAM_HOST/$APAC_EDGE_IP,$US_EDGE_IP
```

把系统解析指到本地，保留公共 DNS 做 fallback：

```bash
printf 'nameserver 127.0.0.1\n' > /etc/resolv.conf.head
```

验证分两步：正常时 `dig` 应该只返回亚太边缘；把候选实例停掉、清缓存，应该能回落到公共 DNS 返回的地址，而不是 SERVFAIL。这个故障演练比看配置文件有用。

> 长连接只解析一次。DNS 轮换、TTL 过期，影响的都是新连接；已经在跑的 HTTP/2 连接不会因为解析变了就迁移。所以“动态选路”要配合连接重建策略一起看，不能指望它立刻切换。

## 结果
------
| 阶段 | 重传（按段） | RTT | 说明 |
|---|---:|---:|---|
| 原美西边缘 | 0.49%（5 分钟） | 147ms | 路径丢包 14–15% |
| 亚太边缘、未限速 | 6.95%（3 分钟） | 61ms | BBR 过冲 5Mbps 上限 |
| 亚太边缘 + 4.8Mbps 限速 | 0.077%（3 分钟） | 62–71ms | qdisc 0 丢包，60 秒 0 重传 |

限速生效后又跑了几分钟，网关请求都是 200，窗口内没有 RTO 超时。重传率从面板上的 2.3% 降到 0.1% 以下。

## 方法论
------
这次真正有用的不是某个 sysctl，而是排查顺序：

1. **先对齐指标**：累计值、按段/按字节、RTO/快速重传分开；确认面板读的是哪个计数器。
2. **从本机往上排**：网卡、qdisc、conntrack、TCP 内存裁剪，先证明本机没丢包。
3. **路径用两种证据**：ICMP 看方向，`ss -tin` 的 `bytes_retrans` 看业务真实情况。
4. **一次只改一个变量**：换边缘、限速、DNS 选路分开验证；每次都用增量计数器对比。
5. **低 RTT 不等于高吞吐**：先找硬上限（带宽 policer、窗口、并发），再谈拥塞控制。
6. **BBR 在 policed link 上要配 shaper**：`fq maxrate` 比换 cubic 更直接；限速值留 3–5% 余量。
7. **DNS 缓存和 DNS 选路是两件事**：缓存解决解析延迟，选路解决“连到哪个边缘”。
8. **持久化和回滚**：tc 用 systemd oneshot，resolv.conf 用 head 文件，改之前留备份。
9. **脱敏**：文章、日志、截图里不要出现真实 IP、上游供应商和个人信息；用占位符和相对描述。

> 重传率高的时候，先问“丢包发生在哪一层”，再问“该调哪个参数”。本机协议栈、跨境路径、云带宽 policer、DNS 边缘，四层里任何一层都能把重传打上去；参数只占其中一层。
