---
name: skill-observability-pipeline
description: "Build log ingestion and monitoring pipelines from Island Routers to Grafana. Covers Island Router syslog configuration (numeric levels 0-7, UDP/TCP), Promtail/rsyslog receivers, Loki log storage, Grafana dashboards, and alerting for router events."
category: devops
risk: safe
source: community
tags: [observability, grafana, loki, promtail, syslog, monitoring, logging, island-router]
date_added: "2026-04-01"
---

# Island Router Observability Pipeline

Build an end-to-end log ingestion pipeline from Island Routers to Grafana for visualization and alerting.

## When to Use

- Setting up syslog forwarding from Island Routers
- Configuring Promtail or rsyslog as syslog receivers for router logs
- Deploying Loki for log aggregation and querying
- Building Grafana dashboards for Island Router monitoring (link status, VPNs, DHCP, errors)
- Creating alert rules for router events (interface flaps, VPN disconnects, error bursts)

## When NOT to Use

- Router traffic history ETL (use `skill-network-traffic-etl` for subscriber bandwidth / sites visited)
- Real-time packet capture on the router (use `tcpdump` via router CLI)

---

## Architecture Overview

```
┌─────────────────────┐
│ Island Router       │   syslog (UDP/TCP:514 or :1514)
│ (system events)     ├──────────────────────────┐
└─────────────────────┘                          │
                                                 ▼
                               ┌──────────────────────────┐
                               │ Log Receiver             │
                               │ Promtail or rsyslog      │
                               └────────────┬─────────────┘
                                        │ push
                                        ▼
                           ┌──────────────────────────┐
                           │ Loki                      │
                           │ (log storage + query)     │
                           └────────────┬─────────────┘
                                        │ datasource
                                        ▼
                           ┌──────────────────────────┐
                           │ Grafana                   │
                           │ (dashboards + alerts)     │
                           └──────────────────────────┘
```

---

## Step 1: Configure Syslog Source on Island Router

Island Router config commands run from the **global prompt** (never wrap with `configure terminal` or `end`). Syslog severity levels are **numeric 0–7** with Island's own names (0=critical system failure, 1=critical unrecoverable, 2=recoverable error, 3=less severe error, 4=warning, 5=informational, 6=debug, 7=verbose debug). Use 5 unless you need debug output.

### Method A: Island Router SSH CLI

```
syslog server <receiver-ip>
syslog level 5
syslog protocol udp
write memory
```

### Method B: Via `island-axi` CLI

```bash
island-axi configure set-syslog --server-ip <receiver-ip> --port 1514 --level 5 --protocol udp --confirm --device <device-id>
```

### Method C: Via MCP `island_configure`

```json
{
  "device_id": "island-edge-1",
  "action": "set_syslog",
  "params": {
    "server_ip": "<receiver-ip>",
    "port": 1514,
    "level": 5,
    "protocol": "udp"
  },
  "confirmation_phrase": "apply_change"
}
```

---

## Step 2: Set Up the Log Receiver

### Option A: Promtail (recommended for Loki)

Promtail natively pushes to Loki. Install via Docker or binary.

**promtail-config.yaml:**

```yaml
server:
  http_listen_port: 9080

positions:
  filename: /tmp/positions.yaml

clients:
  - url: http://localhost:3100/loki/api/v1/push

scrape_configs:
  # Receive syslog over UDP
  - job_name: syslog
    syslog:
      listen_address: 0.0.0.0:1514
      listen_protocol: udp   # Promtail defaults to tcp
      idle_timeout: 60s
      label_structured_data: true
      labels:
        job: syslog
    relabel_configs:
      - source_labels: [__syslog_message_hostname]
        target_label: host
      - source_labels: [__syslog_message_severity]
        target_label: severity
      - source_labels: [__syslog_message_facility]
        target_label: facility
      - source_labels: [__syslog_message_app_name]
        target_label: app

```

> **Note:** Promtail's syslog receiver reads RFC 5424 messages; messages in the older RFC 3164 format are dropped ("expecting a version value" in the Promtail log).

> **Note:** Promtail listens on port 1514 (not 514) to avoid needing root. Either configure the device to send to 1514, or use iptables to redirect 514 → 1514.

### Option B: rsyslog (traditional receiver)

**`/etc/rsyslog.d/10-remote.conf`:**

```
# Receive UDP syslog on port 514
module(load="imudp")
input(type="imudp" port="514")

# Receive TCP syslog on port 514
module(load="imtcp")
input(type="imtcp" port="514")

# Write remote logs to per-host files
template(name="RemoteLogs" type="string"
  string="/var/log/remote/%HOSTNAME%/%PROGRAMNAME%.log")

if $fromhost-ip != '127.0.0.1' then {
  action(type="omfile" dynaFile="RemoteLogs")
  stop
}
```

Then configure Promtail to tail `/var/log/remote/**/*.log`.

---

## Step 3: Deploy Loki

### Docker Compose (single-node, small scale)

**`docker-compose.yml`:**

```yaml
services:
  loki:
    image: grafana/loki:3.4.0
    ports:
      - "3100:3100"
    volumes:
      - ./loki-config.yaml:/etc/loki/config.yaml
      - loki-data:/loki
    command: -config.file=/etc/loki/config.yaml
    restart: unless-stopped

  promtail:
    image: grafana/promtail:3.4.0
    volumes:
      - ./promtail-config.yaml:/etc/promtail/config.yaml
      - /var/log:/var/log:ro
    command: -config.file=/etc/promtail/config.yaml
    depends_on: [loki]
    restart: unless-stopped
    ports:
      - "1514:1514/udp"   # syslog receiver

  grafana:
    image: grafana/grafana:11.5.0
    ports:
      - "3000:3000"
    volumes:
      - grafana-data:/var/lib/grafana
    restart: unless-stopped
    environment:
      GF_SECURITY_ADMIN_PASSWORD: "${GRAFANA_ADMIN_PASSWORD:-changeme}"

volumes:
  loki-data:
  grafana-data:
```

### Loki Config (small-scale / Raspberry Pi)

**`loki-config.yaml`:**

```yaml
auth_enabled: false

server:
  http_listen_port: 3100

common:
  ring:
    instance_addr: 127.0.0.1
    kvstore:
      store: inmemory
  replication_factor: 1
  path_prefix: /loki

schema_config:
  configs:
    - from: 2024-01-01
      store: tsdb
      object_store: filesystem
      schema: v13
      index:
        prefix: index_
        period: 24h

storage_config:
  filesystem:
    directory: /loki/chunks

limits_config:
  retention_period: 30d
  ingestion_rate_mb: 4
  ingestion_burst_size_mb: 6

compactor:
  working_directory: /loki/compactor
  retention_enabled: true
```

---

## Step 4: Configure Grafana Data Source

After Grafana is running (http://\<host\>:3000):

1. Navigate to **Configuration → Data Sources → Add data source**
2. Select **Loki**
3. Set URL to `http://loki:3100` (if Docker Compose) or `http://localhost:3100`
4. Click **Save & Test**

### Provisioning (automated)

**`grafana/provisioning/datasources/loki.yaml`:**

```yaml
apiVersion: 1
datasources:
  - name: Loki
    type: loki
    access: proxy
    url: http://loki:3100
    isDefault: true
```

---

## Step 5: Build Dashboards

### Essential LogQL Queries

| Purpose | Query |
|---|---|
| All logs from a host | `{host="island-router"}` |
| Error-level only | `{host="island-router"} \|= "error"` |
| VPN events | `{host="island-router"} \|~ "(?i)vpn"` |
| Interface state changes | `{host="island-router"} \|~ "(?i)(link up\|link down\|interface)"` |
| DHCP events | `{host="island-router"} \|~ "(?i)dhcp"` |
| Rate of errors per minute | `rate({severity="err"} [1m])` |

### Dashboard Panel Suggestions

| Panel | Visualization | Query |
|---|---|---|
| Log volume by host | Time series | `sum(rate({job="syslog"} [5m])) by (host)` |
| Error rate | Stat | `sum(rate({severity=~"err\|crit\|alert\|emerg"} [5m]))` |
| Recent logs | Logs panel | `{job="syslog"} \| line_format "{{.host}}: {{.msg}}"` |
| Top talkers | Bar gauge | `topk(5, sum(rate({job="syslog"} [1h])) by (host))` |

---

## Step 6: Configure Alerts

### Grafana Alert Rule Example

In Grafana UI: **Alerting → Alert Rules → New Alert Rule**

| Field | Value |
|---|---|
| Query | `count_over_time({host="island-router", severity="err"} [5m])` |
| Condition | `> 5` |
| Evaluate every | `1m` |
| For | `5m` |
| Summary | `High error rate on router` |

### Contact Points

Configure notification channels: email, Slack webhook, PagerDuty, etc.

---

## Raspberry Pi Considerations

| Concern | Mitigation |
|---|---|
| Limited RAM (1-4 GB) | Use Loki's `ingestion_rate_mb: 4` and short retention |
| SD card wear | Mount data volumes on USB SSD |
| CPU spikes on queries | Keep dashboards simple, avoid regex-heavy LogQL |
| ARM architecture | Use `grafana/loki:3.4.0` (multi-arch images available) |
| Port 514 requires root | Use Promtail on 1514 + iptables redirect, or run as root |

### iptables Redirect (port 514 → 1514)

```bash
sudo iptables -t nat -A PREROUTING -p udp --dport 514 -j REDIRECT --to-port 1514
sudo iptables-save > /etc/iptables/rules.v4
```

---

## Verification Checklist

After deploying the pipeline:

- [ ] Syslog source sends to receiver IP:port (verify with `tcpdump -i any port 514`)
- [ ] Promtail/rsyslog receives logs (check Promtail targets at `http://<host>:9080/targets`)
- [ ] Loki ingests logs (`curl http://localhost:3100/ready`)
- [ ] Grafana connects to Loki data source (Save & Test succeeds)
- [ ] LogQL queries return results in Explore view
- [ ] Dashboard panels show data
- [ ] Alert rules fire on test conditions
- [ ] Logs survive a container restart (volumes mounted)
