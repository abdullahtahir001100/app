# Zenvora — Enterprise Device Management, Remote Control & MCP Platform

Zenvora is a full-stack remote device management, real-time telemetry, media streaming, and **Model Context Protocol (MCP)** automation platform built with **Next.js 16**, **Node.js / Express**, **WebSockets**, **MongoDB + MySQL**, **Cloudinary**, and a native **Rust Agent** (`zenvora_agent`) for macOS, Windows, and Linux alongside **Kotlin Android** agents.

---

## Table of Contents
1. [Architecture Overview](#architecture-overview)
2. [Core Software Features](#core-software-features)
3. [Screenshots](#screenshots)
4. [Server Installation & Setup](#server-installation--setup)
   - [Option A: All-in-One Docker Container (Recommended)](#option-a-all-in-one-docker-container-recommended)
   - [Option B: Manual Local / VPS Setup](#option-b-manual-local--vps-setup)
5. [Agent Installation & Setup (macOS / Linux / Windows / Android)](#agent-installation--setup)
6. [MCP Server & Automation Setup](#mcp-server--automation-setup)
7. [Dual Database & Cloudinary Replication](#dual-database--cloudinary-replication)

---

## Architecture Overview

```mermaid
flowchart LR
    subgraph Agents["Managed Devices"]
        MAC["macOS Rust Agent"]
        WIN["Windows Rust Agent"]
        LNX["Linux Rust Agent"]
        AND["Android Kotlin Agent"]
    end

    subgraph Server["Zenvora Server (Port 3000)"]
        WS["WebSocket Gateway (/ws/gateway, /ws/media, /ws/control)"]
        API["Next.js App + Express REST API"]
        MCP["MCP Streamable HTTP (/mcp) + Temp Media (/mcp/media)"]
        SYNC["Dual Sync Manager (Per-User + Admin Master)"]
    end

    subgraph Storage["Databases & Media"]
        UDB["User Custom DB (MongoDB / MySQL)"]
        MDB["Admin Master DB (MongoDB / MySQL)"]
        UCLD["User Cloudinary"]
        MCLD["Admin Master Cloudinary"]
    end

    Agents <--> WS
    WS <--> API
    WS <--> MCP
    API --> SYNC
    SYNC --> UDB
    SYNC --> MDB
    SYNC --> UCLD
    SYNC --> MCLD
```

### Network & Public IP Decision Flow
![Public IP Decision Flow](docs/diagrams/02_public_ip_decision_flow.png)

---

## Core Software Features

- **Real-Time Fleet Grid (`/fleet`):**
  - Multi-device live screen wall with manual **Start All** / **Stop All** controls, zoom/pan viewport, search, and online/offline filtering.
- **Device Cockpit (`/cockpit`):**
  - Single-device command center combining live screen control, interactive SSH-style **PTY Shell** (`xterm.js` + `Fuse.js` command suggestions), audio/Speak-to-PC talkback, and quick controls.
- **Live Screen, Camera & Two-Way Audio (`/screen`, `/camera`, `/mic`):**
  - Low-latency JPEG binary streaming over `/ws/media` with dynamic quality/FPS tuning, multi-display switching, camera switching, and browser-to-PC speaker talkback (`0x0B` PCM relay + hardware rate resampling).
- **Interactive PTY Shell (`/shell`):**
  - Full interactive pseudo-terminal (`PTY_START`, `PTY_INPUT`, `PTY_RESIZE`, `PTY_CLOSE`) with ANSI rendering, command history, and autocomplete.
- **Remote File Manager (`/files`, `/files/cloud`):**
  - Browse drives/directories, preview files, upload/download chunks, rename/move/copy/delete, compress/extract, and cloud vault storage.
- **Zenvora MCP Server (`/mcp`, `/mcp-access`, `/admin/mcp`):**
  - 33+ MCP tools giving any MCP-compatible AI client controlled, audited access to devices, PTY shell, file manager, live screenshots (`take_screenshot`), warm-exposed camera photos (`capture_camera`), fast temporary screen/camera recordings (`record_screen`, `record_camera` with one-time signed `/mcp/media/:clipId?consume=1&dt=...` downloads), and live automation rules (`create_automation_rule` for URL/app triggers & scheduled intervals).
- **Security, RBAC & Multi-Tenant Replication (`/admin/security`, `/admin/users`, `/admin/permissions`):**
  - Admin PIN lock, per-page RBAC permissions, origin validation, gateway rate limiting, audit logs, and per-user isolated DB/Cloudinary configs with optional Admin Dual-Mode replication.

---

## Screenshots

### Authentication & Core Device Control
#### Login
![Login](docs/screenshots/login.png)

#### Device Dashboard
![Dashboard](docs/screenshots/dashboard.png)

#### Devices Management
![Devices](docs/screenshots/devices.png)

#### Fleet Grid (Multi-Device Live Wall)
![Fleet Grid](docs/screenshots/fleet.png)

#### Device Cockpit (Screen + Camera + Audio + PTY Shell)
![Cockpit](docs/screenshots/cockpit.png)

#### Remote Screen Monitor
![Screen Monitor](docs/screenshots/screen.png)

#### Camera Access
![Camera Access](docs/screenshots/camera.png)

#### Interactive PTY Shell
![Shell Control](docs/screenshots/shell.png)

---

### Files, Telemetry & Mobile
#### File Manager
![File Manager](docs/screenshots/files.png)

#### Cloud Vault
![Cloud Vault](docs/screenshots/files-cloud.png)

#### Installed Apps
![Apps](docs/screenshots/apps.png)

#### Activity & Browser Logs
![Logs](docs/screenshots/logs.png)

#### Notifications
![Notifications](docs/screenshots/notifications.png)

#### Phone / Android Controls
![Phone Controls](docs/screenshots/phone.png)

---

### MCP, Settings & Operations
#### MCP Access & Token Management
![MCP Access](docs/screenshots/mcp-access.png)

#### User Settings (Transport, Personal DB, Personal Cloudinary)
![Settings](docs/screenshots/settings.png)

#### Usage & Resource Analytics
![Usage](docs/screenshots/usage.png)

#### Agent Ops
![Agent Ops](docs/screenshots/ops.png)

---

### Admin Console
#### Admin Security, Master DB/Cloudinary & Dual Replication
![Admin Security](docs/screenshots/admin-security.png)

#### Admin Users
![Admin Users](docs/screenshots/admin-users.png)

#### Admin Devices
![Admin Devices](docs/screenshots/admin-devices.png)

#### Admin Permissions (RBAC)
![Admin Permissions](docs/screenshots/admin-permissions.png)

#### Admin Online Users
![Admin Online Users](docs/screenshots/admin-online-users.png)

#### Admin MCP Management & Logs
![Admin MCP](docs/screenshots/admin-mcp.png)

#### Admin Audit & System Logs
![Admin Logs](docs/screenshots/admin-logs.png)

---

## Server Installation & Setup

### Option A: All-in-One Docker Container (Recommended)
Everything runs inside **one single container** — Node.js 20, Next.js production build, `ffmpeg` (for MCP recordings), **MongoDB 7.0 (`127.0.0.1:27017`)**, **MariaDB/MySQL (`127.0.0.1:3306`)**, and the compiled **Linux Rust Agent (`ZenvoraAgent-linux`)**.

1. **Create `.env`** (never commit `.env` to git):
   ```env
   PORT=3000
   JWT_SECRET=change-this-to-a-strong-random-secret
   NEXTAUTH_SECRET=change-this-to-another-strong-secret
   NEXTAUTH_URL=http://YOUR_SERVER_IP:3000/
   NEXT_PUBLIC_APP_URL=http://YOUR_SERVER_IP:3000/
   NEXT_PUBLIC_API_URL=http://YOUR_SERVER_IP:3000/
   NEXT_PUBLIC_GATEWAY_URL=ws://YOUR_SERVER_IP:3000/ws/gateway
   NEXT_PUBLIC_MEDIA_URL=ws://YOUR_SERVER_IP:3000/ws/media
   ZENVORA_API_URL=http://YOUR_SERVER_IP:3000/
   ZENVORA_GATEWAY_URL=ws://YOUR_SERVER_IP:3000/ws/gateway
   ```
2. **Build and start the container:**
   ```bash
   docker compose up -d --build
   ```
3. **Verify logs & health:**
   ```bash
   docker compose logs -f zenvora
   ```
   Open `http://YOUR_SERVER_IP:3000` in your browser.

---

### Option B: Manual Local / VPS Setup
**Prerequisites:** Node.js `>= 20`, MongoDB (and/or MySQL), `ffmpeg`, Rust toolchain (optional, for rebuilding `zenvora_agent`).

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure `.env`** with your `MONGODB_URI`, `JWT_SECRET`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_GATEWAY_URL`, `NEXT_PUBLIC_MEDIA_URL`, and optional `CLOUDINARY_*` / `MYSQL_*` keys.
3. **Build & start production server:**
   ```bash
   npm run build
   npm start
   ```
   Server listens on `http://0.0.0.0:3000`.

---

## Agent Installation & Setup

### 1. macOS Agent (`ZenvoraAgent-mac`)
1. From the Zenvora Dashboard (`/dashboard` -> **Pair Device** -> **macOS**), copy the generated CLI install command (includes your one-time bootstrap ticket).
2. Run the command in **Terminal** on the target Mac. It installs:
   - `/Applications/Zenvora.app/Contents/MacOS/ZenvoraAgent`
   - `/Applications/Zenvora.app/Contents/MacOS/zenvora_supervisor`
   - `~/Library/LaunchAgents/com.zenvora.agent.plist` (auto-start on login)
3. **Required macOS Permissions** (**System Settings -> Privacy & Security**):
   - **Screen & System Audio Recording** -> Enable **Zenvora**
   - **Accessibility** -> Enable **Zenvora** (for remote mouse/keyboard control)
   - **Camera & Microphone** -> Allow when prompted
   - **Files & Folders / Full Disk Access** -> Enable if using remote File Manager across protected folders
4. **Rebuild macOS binary from source (on macOS):**
   ```bash
   cd zenvora_agent
   cargo build --release
   cp target/release/ZenvoraAgent ../public/downloads/ZenvoraAgent-mac
   ```
5. **Logs & Uninstall (macOS):**
   - Logs: `/tmp/zenvora_agent.out` and `/tmp/zenvora_agent.err`
   - Clean uninstall:
     ```bash
     launchctl bootout gui/$(id -u)/com.zenvora.agent 2>/dev/null || true
     pkill -9 -f "ZenvoraAgent|zenvora_supervisor" 2>/dev/null || true
     rm -rf /Applications/Zenvora.app ~/.zenvora ~/Library/Application\ Support/Zenvora ~/Library/LaunchAgents/com.zenvora.agent.plist /tmp/zenvora_agent.*
     ```

### 2. Linux Agent (`ZenvoraAgent-linux`)
1. From `/dashboard` -> **Pair Device** -> **Linux**, copy the CLI command and run it in terminal.
2. Or compile directly on Linux:
   ```bash
   cd zenvora_agent
   cargo build --release
   cp target/release/ZenvoraAgent ../public/downloads/ZenvoraAgent-linux
   ```

### 3. Windows Agent (`ZenvoraAgent.exe`)
1. From `/dashboard` -> **Pair Device** -> **Windows**, download `ZenvoraAgent.exe` or run the pairing command in PowerShell.
2. The agent installs with its watchdog supervisor and connects over `/ws/gateway`, `/ws/media`, and `/ws/control`.

### 4. Android Agent (`Zenvora-full.apk` / `Zenvora-lite.apk`)
1. Download the APK from `/dashboard` -> **Pair Device** -> **Android** (or `/api/agent/download?platform=android&flavor=full`).
2. Install the APK, enter your pairing code/server URL, and grant **Accessibility**, **Notification Listener**, and **Screen Capture (MediaProjection)** permissions.

---

## MCP Server & Automation Setup

1. Open **`/mcp-access`** in Zenvora Dashboard and click **Generate Key** (creates a `zv_mcp_...` bearer token scoped to your account permissions).
2. Add the server config to your MCP client (Cursor, Claude Desktop, Codex, etc.):
   ```json
   {
     "mcpServers": {
       "zenvora": {
         "url": "http://YOUR_SERVER_IP:3000/mcp",
         "headers": {
           "Authorization": "Bearer zv_mcp_YOUR_TOKEN_HERE"
         }
       }
     }
   }
   ```
3. **Available MCP Capabilities:**
   - **Device & Control:** `list_devices`, `get_device_details`, `lock_device`, `control_agent_lifecycle`, `send_agent_command`
   - **PTY Shell:** `run_shell_command` (executes command via interactive PTY and returns exact `output` + `exitCode`)
   - **Media & Recordings:** `take_screenshot`, `capture_camera` (with auto-exposure warm-up), `record_screen`, `record_camera` (saved temporarily as MP4 and auto-deleted after download via `?consume=1`)
   - **Automation Rules:** `create_automation_rule` (`url_match`, `app_open`, `interval`), `list_automation_rules`, `get_automation_captures`, `delete_automation_rule`
   - **File Manager:** `list_files`, `read_file`, `write_file`, `search_files`, `create_directory`, `delete_file`
   - **Telemetry & Admin:** `get_activity_logs`, `get_browser_history`, `get_app_history`, `get_notifications`, `get_phone_calls_sms`, `admin_db_collections`, `admin_db_query`, `admin_list_users`, `admin_update_user_permissions`, `admin_security_overview`, `admin_codebase_read`

---

## Dual Database & Cloudinary Replication

- **User Settings (`/settings`):**
  - Users can connect their own personal **MongoDB** or **MySQL** database and personal **Cloudinary** account. These are saved per-user (`UserIntegrationConfig`) and never overwrite `.env`.
- **Admin Security (`/admin/security`):**
  - Admin configures **Master DB**, **Master Cloudinary** (persisted to `.env`), and the **Dual Database Replication Policy** toggle:
    - **Dual Mode ENABLED:** User data & uploads write to **both** the user's personal DB/Cloudinary and the Admin Master DB/Cloudinary.
    - **Dual Mode DISABLED:** User data & uploads go **only** to the user's personal DB/Cloudinary.
