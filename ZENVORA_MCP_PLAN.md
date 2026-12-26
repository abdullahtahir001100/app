# Zenvora MCP (Model Context Protocol) — Complete Architecture & Implementation Plan

> **Goal:** Zenvora ke liye ek secure, production-ready **MCP Server** banana taake AI assistants (Antigravity, Claude Desktop, Cursor, Codex, ya custom AI agents) Zenvora ke saare **devices, live agents, remote shell, file manager, screen/camera, telemetry logs, aur admin data** ko safely access aur manage kar sakein.

---

## 1. Architecture Overview

Zenvora me do tarah ke operations hote hain:
1. **Database / REST Operations** (`/api/network/*`, `/api/logs/*`, `/api/media/*`, `/api/admin/*`) — MongoDB/MySQL data, users, device metadata, browser/app history, call/SMS logs, security alerts.
2. **Real-Time Device Operations** (`/ws/gateway` + `/ws/media`) — Live online agents ko command bhejna (`LOCK_SCREEN`, `SHELL`, `FILE_LIST`, `UPDATE_AGENT`, `UNINSTALL_AGENT`, `SCREEN_FRAME`, etc.) aur unka response lena.

Isliye Zenvora MCP Server **Hybrid Bridge** hoga jo REST API + WebSocket Gateway dono se connect karega:

```text
AI Client (Antigravity / Claude / Cursor / Custom AI)
        │
        ├── [Transport 1: stdio]  (Local CLI: node mcp/zenvora-mcp.mjs)
        └── [Transport 2: HTTP/SSE] (Remote: https://<host>/mcp)
                │
                ▼
     ┌─────────────────────┐
     │  Zenvora MCP Core   │  (Auth, RBAC Scopes, Rate Limit, Audit Log)
     └──────────┬──────────┘
                │
       ┌────────┴────────┐
       ▼                 ▼
  REST APIs          WS Gateway (/ws/gateway)
  (DB & Admin)       (Live Agent Commands + Responses)
```

---

## 2. Security & Access Control (Must-Have)

Kyunki Zenvora sensitive device control aur admin data handle karta hai, MCP me strict security hogi:

1. **Dedicated Scoped MCP Token (`ZENVORA_MCP_TOKEN`)**
   - Normal login password ya bypass nahi — user/admin `/settings` (ya `/admin/security`) se **MCP API Key** generate aur revoke kar sakega.
   - Har key ke sath **Permissions / Scopes** attach honge:
     - `read:devices` — devices & live status dekhna
     - `read:logs` — activity, browser, app, call, SMS, notifications
     - `read:files` — files browse & preview karna
     - `write:files` — upload / delete / rename files
     - `exec:shell` — remote shell commands chalana
     - `control:device` — lock screen, restart agent, update agent, input/brightness/volume
     - `control:media` — screen/camera snapshot capture
     - `admin:all` — users, permissions, blocked IPs, security alerts (sirf Master Admin ke liye, PIN verified key issuance)
2. **Admin PIN Protection**
   - `admin:all` scope wali MCP key sirf tab generate ho sakti hai jab Admin ne `/admin-pin` verify kiya ho (`adminUnlocked === true`).
3. **Destructive Action Guardrails**
   - High-risk tools (`uninstall_agent`, `delete_file`, `block_ip`, `run_shell_command`, `lock_device`) par:
     - Explicit confirmation parameter (`confirm: true`) ya policy toggle (`MCP_ALLOW_DESTRUCTIVE=true/false`) hoga.
     - Har MCP tool call `AuditLog` aur `liveLogBus` (`channel: "mcp"`) me record hogi (kaunsi key, kaunsa tool, kaunsa device, kab, aur result).
4. **User Ownership Isolation**
   - Non-admin user ki MCP key sirf **usi user ke apne paired devices** aur data ko access kar sakegi (`requireUserIdOwnership` ke mutabiq).

---

## 3. MCP Tools Catalog (AI Kya Kya Kar Sakega)

### A. Fleet & Device Management
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `list_devices` | User ke saare registered devices + online/offline status, IP, OS, version, location | `GET /api/network/devices` | Low |
| `get_device_details` | Kisi ek device ki full telemetry (CPU, RAM, battery, ISP, timezone, transport) | `GET /api/network/devices/:deviceId` | Low |
| `get_live_agents` | Abhi connected live agents ki list aur WebSocket status | `GET /api/network/live-agents` | Low |
| `lock_device` | Target Windows/Mac/Linux/Android device ki screen lock karna | WS `LOCK_SCREEN` | High |
| `restart_agent` | Remote agent service restart karna | WS `RESTART_AGENT` | Medium |
| `update_agent` | Agent ko latest version par remote update trigger karna | WS `UPDATE_AGENT` | High |
| `uninstall_agent` | Target system se agent + watchdog wipe karna (DB preserved) | WS `UNINSTALL_AGENT` | Critical |

### B. Remote Shell & Diagnostics
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `run_shell_command` | Target device par command execute karke stdout/stderr return karna | WS `SHELL_START` / `SHELL_INPUT` (timeout-bounded) | High |
| `deep_diagnose_device` | Agent self-diagnosis report nikalna | WS `HEAL_DEEP_DIAGNOSE` | Low |

### C. File Manager & Cloud Vault
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `list_files` | Target device ke folder (Desktop, Downloads, Documents, etc.) list karna | WS `FILE_LIST` | Low |
| `read_file_text` | Choti text/code/log files ka content read karna | WS `FILE_READ` / preview | Low |
| `delete_file` | Target device se file delete karna | WS `FILE_DELETE` | High |
| `list_cloud_media` | Cloudinary / Cloud Vault me saved screenshots aur camera captures dekhna | `GET /api/media/list` | Low |

### D. Screen & Camera (Snapshot / Control)
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `capture_screen_snapshot` | Target device ki current screen ka 1 image frame capture karke AI ko dikhana (`image` content) | WS `SCREEN_START` → 1 frame → `SCREEN_STOP` | Medium |
| `capture_camera_snapshot` | Target device ke camera se 1 frame capture karna | WS `CAMERA_START` → 1 frame → `CAMERA_STOP` | High |
| `set_device_volume_brightness` | System volume ya display brightness adjust karna | WS `SET_VOLUME` / `SET_BRIGHTNESS` | Low |

### E. Telemetry, Logs & Phone Data
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `get_activity_logs` | Window/app activity logs filter by `deviceId` & date | `GET /api/logs/activity` | Low |
| `get_browser_history` | Browser history aur top visited domains | `GET /api/logs/browser-history`, `/top-domains` | Low |
| `get_app_history` | App usage history aur top apps | `GET /api/logs/app-history`, `/top-apps` | Low |
| `get_notifications` | Captured system/phone notifications | `GET /api/notifications` | Low |
| `get_phone_calls_sms` | Android call logs aur SMS history | `GET /api/logs/call-logs`, `/sms` | Low |

### F. Admin & Security (Admin Scope Only)
| Tool Name | Description | Source / Action | Risk |
|---|---|---|---|
| `admin_get_stats` | Total users, online users, devices, storage analytics | `GET /api/admin/stats`, `/storage-analytics` | Low |
| `admin_list_users` | Saare users aur unke roles/status dekhna | `GET /api/admin/users`, `/online-users` | Low |
| `admin_security_alerts` | Recent security alerts aur blocked IPs dekhna | `GET /api/admin/security/alerts`, `/blocked-ips` | Low |
| `admin_block_ip` / `admin_unblock_ip` | Kisi IP ko block ya unblock karna | `POST/DELETE /api/admin/security/blocked-ips` | High |
| `admin_update_permissions` | Kisi user ke page permissions update karna | `PUT /api/admin/permissions/:userId` | High |

---

## 4. MCP Resources & Prompts

### Resources (Read-Only Live Context)
- `zenvora://devices` — Fleet summary JSON (online/offline counts, OS breakdown, versions)
- `zenvora://devices/{deviceId}` — Specific device hardware, network & health profile
- `zenvora://alerts/security` — Latest security events
- `zenvora://logs/live` — Recent live gateway/agent/MCP logs

### Reusable Prompts (AI Workflows)
- `fleet-health-check` — Saare devices check karke offline/outdated/high-CPU devices ki report banana
- `investigate-device` — Kisi ek device ke recent logs, browser/app activity, aur security alerts summarize karna
- `security-audit` — Admin security alerts, failed logins, aur blocked IPs analyze karna

---

## 5. Technical Implementation Structure

New files jo project me add hongi:

1. **Database & Auth**
   - `server/models/McpToken.js` — Hashed MCP API tokens, userId, scopes, label, lastUsedAt, expiresAt, revokedAt.
   - `server/routes/mcpAuth.js` — `GET/POST/DELETE /api/mcp/tokens` (Dashboard UI se key create/revoke karne ke liye).
2. **WS Request/Response Correlation Helper**
   - `server/services/mcpGatewayBridge.js` — Server-side helper jo `dispatchToDevice` ya internal WS client ke zariye live agent ko command bheje aur matching `sys_ack` / `file_result` / `shell_output` / frame promise ke sath return kare (timeout handling ke sath).
3. **MCP Server Core**
   - `mcp/server.mjs` — Shared MCP tool/resource/prompt registry (`@modelcontextprotocol/sdk` + `zod`).
   - `mcp/stdio.mjs` — Local `stdio` entrypoint (Antigravity / Claude Desktop / Cursor ke liye).
   - `server/routes/mcpHttp.js` — Streamable HTTP `/mcp` endpoint in `server.js` (remote AI clients ke liye, `Authorization: Bearer <ZENVORA_MCP_TOKEN>`).
4. **Dashboard UI**
   - `/settings` (ya `/admin/security`) me **MCP Access & AI Integration** card:
     - Generate / Revoke MCP Token with scope checkboxes (Read-Only vs Full Control)
     - Copy-paste ready JSON config for Antigravity / Claude Desktop / Cursor (`stdio` aur `http` dono)
     - Live MCP Audit Log viewer.

---

## 6. Step-by-Step Build Phases

- **Phase 1 — Dependencies & Token Auth:**
  - `@modelcontextprotocol/sdk` install karna (`zod` already installed hai).
  - `McpToken` model + `/api/mcp/tokens` API + Bearer token verification middleware + `AuditLog` integration.
- **Phase 2 — Read-Only MCP Tools & Resources:**
  - `list_devices`, `get_device_details`, `get_live_agents`, `get_activity_logs`, `get_browser_history`, `get_app_history`, `list_cloud_media`, `admin_*` read tools.
  - `stdio` transport test with local client.
- **Phase 3 — Live Agent Bridge (Interactive Control):**
  - `mcpGatewayBridge.js` banana taake `run_shell_command`, `list_files`, `read_file_text`, `lock_device`, `capture_screen_snapshot`, `update_agent` real-time response return kar sakein.
- **Phase 4 — Remote HTTP `/mcp` Endpoint & Settings UI:**
  - `server.js` me `/mcp` Streamable HTTP route mount karna.
  - `/settings` me MCP Key Generator + ready config snippet UI add karna.
- **Phase 5 — Verification & Hardening:**
  - Non-admin isolation test, revoked token test, destructive confirmation test, aur Antigravity/Claude client ke sath end-to-end live test.
