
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

## 2026-12-27T19:43:16.734Z v0.7.2, 100k rows, reads

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 190 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 10 | 2433 | 2146–2568 | 3 | 8 | 0 | 0 | 196 | 94 |
| next page (cursor) | 10 | 1901 | 1679–2140 | 4 | 9 | 0 | 0 | 196 | 88 |
| one row by id | 10 | 2222 | 1857–2300 | 4 | 8 | 0 | 0 | 196 | 87 |
| filtered, no range index | 10 | 1678 | 1559–1974 | 5 | 10 | 0 | 0 | 196 | 73 |
| health (baseline) | 10 | 13705 | 13651–14025 | 0 | 1 | 0 | 0 | 196 | 110 |
| newest 50 | 100 | 1532 | 1514–1538 | 64 | 86 | 0 | 0 | 203 | 77 |
| next page (cursor) | 100 | 1335 | 1287–1382 | 72 | 103 | 0 | 0 | 203 | 75 |
| one row by id | 100 | 1601 | 1531–1668 | 61 | 82 | 0 | 0 | 203 | 76 |
| filtered, no range index | 100 | 1404 | 1281–1683 | 70 | 91 | 0 | 0 | 203 | 67 |
| health (baseline) | 100 | 13460 | 13400–13813 | 7 | 14 | 0 | 0 | 203 | 111 |
| newest 50 | 1000 | 1364 | 1241–1474 | 702 | 762 | 0 | 0 | 215 | 93 |
| next page (cursor) | 1000 | 1129 | 1050–1209 | 766 | 2733 | 0 | 0 | 215 | 93 |
| one row by id | 1000 | 1390 | 1343–1485 | 634 | 2236 | 0 | 0 | 215 | 95 |
| filtered, no range index | 1000 | 1188 | 1152–1193 | 734 | 2502 | 0 | 0 | 215 | 84 |
| health (baseline) | 1000 | 11744 | 11260–11799 | 21 | 36 | 0 | 0 | 215 | 107 |

## 2026-12-27T19:48:26.488Z v0.7.2, 100k rows, writes

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 188 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| insert one row | 10 | 2411 | 2349–2517 | 3 | 8 | 0 | 0 | 192 | 92 |
| insert one row | 100 | 2586 | 2460–2653 | 38 | 60 | 0 | 0 | 195 | 93 |
| insert one row | 1000 | 2163 | 2032–2200 | 426 | 1703 | 0 | 0 | 212 | 111 |

## 2026-12-27T19:49:35.230Z v0.7.2, 1M rows, reads

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 191 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 10 | 2200 | 1939–2338 | 4 | 8 | 0 | 0 | 197 | 93 |
| next page (cursor) | 10 | 1719 | 1593–1763 | 5 | 9 | 0 | 0 | 197 | 84 |
| one row by id | 10 | 2140 | 2121–2327 | 4 | 8 | 0 | 0 | 197 | 89 |
| filtered, no range index | 10 | 1011 | 1000–1024 | 9 | 17 | 0 | 0 | 197 | 46 |
| health (baseline) | 10 | 13789 | 13393–13861 | 0 | 1 | 0 | 0 | 197 | 110 |
| newest 50 | 100 | 1769 | 1653–1778 | 55 | 74 | 0 | 0 | 203 | 83 |
| next page (cursor) | 100 | 1546 | 1526–1707 | 63 | 93 | 0 | 0 | 203 | 82 |
| one row by id | 100 | 1893 | 1789–1896 | 51 | 72 | 0 | 0 | 203 | 84 |
| filtered, no range index | 100 | 955 | 861–967 | 102 | 133 | 0 | 0 | 203 | 46 |
| health (baseline) | 100 | 13735 | 13521–13809 | 6 | 12 | 0 | 0 | 203 | 110 |
| newest 50 | 1000 | 1388 | 1301–1462 | 712 | 755 | 0 | 0 | 218 | 97 |
| next page (cursor) | 1000 | 1180 | 1170–1195 | 758 | 2462 | 0 | 0 | 218 | 96 |
| one row by id | 1000 | 1392 | 1325–1503 | 623 | 2280 | 0 | 0 | 218 | 95 |
| filtered, no range index | 1000 | 758 | 683–782 | 1198 | 2752 | 0 | 0 | 218 | 63 |
| health (baseline) | 1000 | 11840 | 10924–11911 | 32 | 57 | 0 | 0 | 218 | 109 |

## 2026-12-27T19:54:45.277Z v0.7.2, 1M rows, writes

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 189 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| insert one row | 10 | 2592 | 2455–2601 | 3 | 8 | 0 | 0 | 190 | 95 |
| insert one row | 100 | 2502 | 2432–2580 | 38 | 63 | 0 | 0 | 196 | 97 |
| insert one row | 1000 | 2268 | 2196–2315 | 396 | 1729 | 0 | 0 | 214 | 117 |

## 2026-12-27T19:55:54.670Z v0.7.2, 10M rows, reads

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 191 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 10 | 2615 | 2463–2641 | 3 | 6 | 0 | 0 | 196 | 97 |
| next page (cursor) | 10 | 1853 | 1687–1867 | 5 | 9 | 0 | 0 | 196 | 88 |
| one row by id | 10 | 2070 | 1967–2123 | 4 | 8 | 0 | 0 | 196 | 85 |
| filtered, no range index | 10 | 793 | 785–801 | 12 | 22 | 0 | 0 | 196 | 37 |
| health (baseline) | 10 | 14031 | 14000–14060 | 0 | 1 | 0 | 0 | 196 | 110 |
| newest 50 | 100 | 2565 | 2297–2693 | 37 | 59 | 0 | 0 | 203 | 101 |
| next page (cursor) | 100 | 1726 | 1678–1749 | 55 | 107 | 0 | 0 | 203 | 89 |
| one row by id | 100 | 1808 | 1699–2029 | 54 | 74 | 0 | 0 | 203 | 81 |
| filtered, no range index | 100 | 852 | 830–866 | 115 | 169 | 0 | 0 | 203 | 38 |
| health (baseline) | 100 | 13756 | 13592–13759 | 6 | 13 | 0 | 0 | 203 | 110 |
| newest 50 | 1000 | 1848 | 1831–1954 | 476 | 2329 | 0 | 0 | 221 | 115 |
| next page (cursor) | 1000 | 1264 | 1203–1280 | 718 | 2345 | 0 | 0 | 221 | 97 |
| one row by id | 1000 | 1442 | 1325–1444 | 616 | 2240 | 0 | 0 | 221 | 94 |
| filtered, no range index | 1000 | 667 | 631–698 | 1317 | 2654 | 0 | 0 | 221 | 53 |
| health (baseline) | 1000 | 12677 | 12404–13163 | 45 | 86 | 0 | 0 | 221 | 111 |

## 2026-12-27T20:01:06.540Z v0.7.2, 10M rows, writes

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 191 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| insert one row | 10 | 2312 | 2260–2374 | 3 | 9 | 0 | 0 | 192 | 93 |
| insert one row | 100 | 2764 | 2642–2798 | 35 | 51 | 0 | 0 | 197 | 97 |
| insert one row | 1000 | 2419 | 2417–2427 | 391 | 1662 | 0 | 0 | 214 | 115 |

## 2026-12-27T20:02:16.063Z v0.1 again (comparison 1), 10M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 144 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 2710 | 2643–2750 | 36 | 49 | 0 | 0 | 158 | 106 |
| next page (cursor) | 100 | 2003 | 1842–2088 | 49 | 69 | 0 | 0 | 158 | 94 |
| one row by id | 100 | 1868 | 1720–1914 | 52 | 74 | 0 | 0 | 157 | 82 |
| filtered, no range index | 100 | 835 | 834–856 | 117 | 151 | 0 | 0 | 157 | 38 |
| insert one row | 100 | 2769 | 2710–2866 | 34 | 54 | 0 | 0 | 157 | 98 |

## 2026-12-27T20:04:05.197Z v0.7.2 (comparison 1), 10M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 188 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 2634 | 2618–2730 | 36 | 55 | 0 | 0 | 203 | 103 |
| next page (cursor) | 100 | 1865 | 1729–2070 | 53 | 76 | 0 | 0 | 204 | 88 |
| one row by id | 100 | 1719 | 1661–1866 | 57 | 79 | 0 | 0 | 204 | 82 |
| filtered, no range index | 100 | 810 | 765–819 | 121 | 157 | 0 | 0 | 204 | 36 |
| insert one row | 100 | 2676 | 2676–2680 | 35 | 55 | 0 | 0 | 204 | 96 |

## 2026-12-27T20:05:54.698Z v0.1 again (comparison 2), 10M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 135 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 2340 | 2239–2383 | 41 | 64 | 0 | 0 | 149 | 100 |
| next page (cursor) | 100 | 1662 | 1636–1747 | 58 | 85 | 0 | 0 | 149 | 88 |
| one row by id | 100 | 1627 | 1515–1749 | 60 | 77 | 0 | 0 | 147 | 78 |
| filtered, no range index | 100 | 731 | 699–754 | 134 | 178 | 0 | 0 | 148 | 38 |
| insert one row | 100 | 2407 | 2270–2554 | 39 | 65 | 0 | 0 | 148 | 92 |

## 2026-12-27T20:07:44.441Z v0.7.2 (comparison 2), 10M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1). 3 × 6 s per cell, median run.

RSS before load: 191 MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 2694 | 2657–2719 | 35 | 62 | 0 | 0 | 203 | 104 |
| next page (cursor) | 100 | 1902 | 1870–1916 | 52 | 72 | 0 | 0 | 203 | 90 |
| one row by id | 100 | 1814 | 1789–1983 | 54 | 75 | 0 | 0 | 203 | 82 |
| filtered, no range index | 100 | 813 | 802–820 | 122 | 153 | 0 | 0 | 204 | 37 |
| insert one row | 100 | 2729 | 2715–2813 | 34 | 63 | 0 | 0 | 204 | 98 |

## 2026-12-27T20:12:59.713Z v0.7.2 release image, default docker compose (128 MB shared_buffers, DB_POOL_MAX=10), 1M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL 17.12. 2 × 6 s per cell, median run.

RSS before load: – MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 1181 | 1130–1181 | 79 | 128 | 0 | 0 | – | – |
| next page (cursor) | 100 | 1147 | 1084–1147 | 82 | 120 | 0 | 0 | – | – |
| one row by id | 100 | 1349 | 1321–1349 | 69 | 140 | 0 | 0 | – | – |
| insert one row | 100 | 1294 | 1261–1294 | 72 | 127 | 0 | 0 | – | – |

## 2026-12-27T21:56:23.573Z v0.7.2 image (Alpine), default docker compose (384 MB app, 128 MB shared_buffers, DB_POOL_MAX=10), 1M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL ?. 3 × 6 s per cell, median run.

RSS before load: – MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 1046 | 1043–1118 | 90 | 144 | 0 | 0 | – | – |
| next page (cursor) | 100 | 991 | 954–1030 | 95 | 147 | 0 | 0 | – | – |
| one row by id | 100 | 1226 | 1187–1233 | 76 | 129 | 0 | 0 | – | – |
| insert one row | 100 | 1201 | 1166–1218 | 77 | 174 | 0 | 0 | – | – |

## 2026-12-27T21:57:53.491Z Debian image after v0.7.2, default docker compose (384 MB app, 128 MB shared_buffers, DB_POOL_MAX=10), 1M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL ?. 3 × 6 s per cell, median run.

RSS before load: – MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 100 | 1923 | 1710–1924 | 49 | 75 | 0 | 0 | – | – |
| next page (cursor) | 100 | 1678 | 1651–1711 | 56 | 90 | 0 | 0 | – | – |
| one row by id | 100 | 2137 | 2106–2219 | 44 | 76 | 0 | 0 | – | – |
| insert one row | 100 | 1806 | 1730–1898 | 52 | 85 | 0 | 0 | – | – |

## 2026-12-27T21:59:22.526Z Debian image after v0.7.2, 1000 connections, default docker compose (384 MB app, 128 MB shared_buffers, DB_POOL_MAX=10), 1M rows

Host: 4 vCPU (Intel(R) Xeon(R) Processor @ 2.10GHz), 16 GB RAM, linux/x64, Node v22.23.5, PostgreSQL ?. 3 × 6 s per cell, median run.

RSS before load: – MB

| Scenario | Conn. | Req/s | Range | p50 ms | p99 ms | Errors | Non-2xx | Peak RSS MB | CPU % |
|---|---|---|---|---|---|---|---|---|---|
| newest 50 | 1000 | 1559 | 1500–1610 | 606 | 900 | 0 | 0 | – | – |
| insert one row | 1000 | 1500 | 1373–1639 | 599 | 1086 | 0 | 0 | – | – |
