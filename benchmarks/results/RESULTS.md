
## 2026-11-28T00:12:00.171Z 100k rows, 100 tenants

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5

Idle before load: {"rssMb":105,"cpu":0}

| Scenario | Conn. | Req/s | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | Avg CPU % | DB xact/s | DB backends |
|---|---|---|---|---|---|---|---|---|---|---|
| list newest 50 (RLS, index) | 10 | 1747 | 5 | 14 | 0 | 0 | 137 | 96 | 3156 | 14 |
| filtered (status+qty) | 10 | 1659 | 5 | 12 | 0 | 0 | 138 | 76 | 3340 | 13 |
| keyset page 2 | 10 | 1808 | 5 | 10 | 0 | 0 | 138 | 88 | 3621 | 13 |
| health (baseline) | 10 | 13466 | 0 | 2 | 0 | 0 | 138 | 107 | 304 | 13 |
| list newest 50 (RLS, index) | 100 | 1402 | 69 | 104 | 0 | 0 | 141 | 78 | 2576 | 24 |
| filtered (status+qty) | 100 | 1308 | 73 | 106 | 0 | 0 | 141 | 70 | 2625 | 23 |
| keyset page 2 | 100 | 1506 | 66 | 91 | 0 | 0 | 143 | 85 | 3011 | 23 |
| health (baseline) | 100 | 13810 | 6 | 16 | 0 | 0 | 147 | 109 | 237 | 24 |
| list newest 50 (RLS, index) | 1000 | 1364 | 701 | 838 | 0 | 0 | 160 | 94 | 2525 | 23 |
| filtered (status+qty) | 1000 | 1226 | 763 | 2427 | 0 | 0 | 160 | 81 | 2597 | 23 |
| keyset page 2 | 1000 | 1252 | 727 | 2382 | 0 | 0 | 160 | 92 | 2911 | 24 |
| health (baseline) | 1000 | 12463 | 27 | 58 | 772 | 0 | 160 | 107 | 149 | 23 |

## 2026-11-28T00:14:22.996Z 1M rows, 200 tenants

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5

Idle before load: {"rssMb":105,"cpu":0}

| Scenario | Conn. | Req/s | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | Avg CPU % | DB xact/s | DB backends |
|---|---|---|---|---|---|---|---|---|---|---|
| list newest 50 (RLS, index) | 10 | 1877 | 4 | 13 | 0 | 0 | 138 | 96 | 3396 | 14 |
| filtered (status+qty) | 10 | 1012 | 9 | 19 | 0 | 0 | 138 | 46 | 2183 | 13 |
| keyset page 2 | 10 | 1898 | 5 | 10 | 0 | 0 | 138 | 88 | 3652 | 13 |
| health (baseline) | 10 | 13742 | 0 | 2 | 0 | 0 | 138 | 108 | 333 | 13 |
| list newest 50 (RLS, index) | 100 | 1550 | 62 | 90 | 0 | 0 | 140 | 77 | 2857 | 24 |
| filtered (status+qty) | 100 | 1114 | 87 | 127 | 0 | 0 | 141 | 48 | 2272 | 23 |
| keyset page 2 | 100 | 2124 | 45 | 71 | 0 | 0 | 143 | 92 | 4169 | 23 |
| health (baseline) | 100 | 14640 | 6 | 14 | 0 | 0 | 147 | 109 | 303 | 24 |
| list newest 50 (RLS, index) | 1000 | 1423 | 673 | 1403 | 0 | 0 | 160 | 91 | 2639 | 23 |
| filtered (status+qty) | 1000 | 912 | 983 | 2751 | 0 | 0 | 160 | 60 | 2126 | 23 |
| keyset page 2 | 1000 | 1612 | 592 | 1131 | 0 | 0 | 161 | 101 | 3416 | 24 |
| health (baseline) | 1000 | 12938 | 25 | 62 | 578 | 0 | 162 | 108 | 159 | 23 |

## 2026-11-28T00:18:05.807Z 10M rows, 1000 tenants

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5

Idle before load: {"rssMb":105,"cpu":0}

| Scenario | Conn. | Req/s | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | Avg CPU % | DB xact/s | DB backends |
|---|---|---|---|---|---|---|---|---|---|---|
| list newest 50 (RLS, index) | 10 | 2200 | 4 | 13 | 0 | 0 | 138 | 104 | 3920 | 15 |
| filtered (status+qty) | 10 | 822 | 11 | 22 | 0 | 0 | 139 | 39 | 1957 | 13 |
| keyset page 2 | 10 | 1891 | 4 | 11 | 0 | 0 | 139 | 91 | 3481 | 19 |
| health (baseline) | 10 | 14047 | 0 | 2 | 0 | 0 | 141 | 108 | 459 | 19 |
| list newest 50 (RLS, index) | 100 | 1791 | 55 | 75 | 0 | 0 | 143 | 81 | 3279 | 24 |
| filtered (status+qty) | 100 | 878 | 111 | 153 | 0 | 0 | 143 | 40 | 1917 | 23 |
| keyset page 2 | 100 | 2189 | 44 | 72 | 0 | 0 | 146 | 99 | 4196 | 23 |
| health (baseline) | 100 | 14242 | 6 | 13 | 0 | 0 | 149 | 110 | 350 | 24 |
| list newest 50 (RLS, index) | 1000 | 1500 | 673 | 746 | 0 | 0 | 162 | 95 | 2791 | 23 |
| filtered (status+qty) | 1000 | 727 | 1204 | 2936 | 0 | 0 | 162 | 56 | 1731 | 23 |
| keyset page 2 | 1000 | 1869 | 462 | 1596 | 0 | 0 | 164 | 111 | 3825 | 24 |
| health (baseline) | 1000 | 13833 | 26 | 54 | 894 | 0 | 166 | 110 | 329 | 23 |
