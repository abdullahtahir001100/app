# Zenvora — Unified Remote Device Control, Fleet Monitoring & AI Automation

**Zenvora** is a fast, modern, cross-platform device management and remote control suite for **macOS, Windows, Linux, and Android**. Monitor your entire fleet in real time, control remote desktops at up to 60 FPS, open interactive PTY shells, transfer files, talk through device speakers, and connect any AI assistant via built-in **MCP (Model Context Protocol)** — all from one clean web workspace.

---

## Why Zenvora?

- **60 FPS Remote Desktop & Control:** Stream and control Windows, macOS, Linux, and Android screens with ultra-low latency, multi-display switching, and adaptive quality presets.
- **Unified Device Cockpit:** View live screen, live camera, two-way audio (*Listen* & *Speak to PC*), app usage, history, and an interactive PTY shell side-by-side in a single workspace.
- **Zoomable Fleet Grid:** Watch and manage all connected devices on one interactive multi-screen wall with instant **Start All / Stop All** controls.
- **Interactive PTY Shell:** Full SSH-style terminal with ANSI colors, resize support, and smart command autocomplete.
- **Remote File Manager & Cloud Vault:** Browse folders, preview files, upload/download, search, compress/extract, and save captures directly to your cloud vault.
- **Live Camera & Two-Way Audio:** Inspect local cameras with hardware controls and communicate directly via *Speak to PC*.
- **Activity, App & Browser Insights:** Real-time app usage timelines, browser history, system notifications, and Android phone controls.
- **Built-in MCP Integration:** Generate a personal MCP key in one click and let your AI tools inspect screens, capture camera snapshots, run shell commands, read files, and automate workflows.
- **Bring Your Own Database & Cloud Storage:** Optionally connect your own MongoDB, MySQL, or Cloudinary account directly from Settings.

---

## Platform Tour (Full-Page Screenshots)

### 1. Device Dashboard
Monitor online devices, battery, storage, network status, and pair new endpoints in seconds.
![Device Dashboard](docs/screenshots/dashboard.png)

### 2. Fleet Grid (Multi-Device Live Wall)
Keep eyes on every online machine at once with zoom, pan, search, and one-click Start All / Stop All.
![Fleet Grid](docs/screenshots/fleet.png)

### 3. Unified Device Cockpit
Control screen, camera, microphone/Speak-to-PC, app usage, history, and interactive shell in one view.
![Device Cockpit](docs/screenshots/cockpit.png)

### 4. Remote Screen Monitor
Full-featured remote desktop with quality presets (*Ultra Smooth 60 FPS*, *Crisp Video*, *Studio Ultra*, *Low Bandwidth*) and display controls.
![Remote Screen Monitor](docs/screenshots/screen.png)

### 5. Live Camera Access
Instant camera preview with resolution metrics and live brightness/contrast/zoom adjustments.
![Camera Access](docs/screenshots/camera.png)

### 6. Interactive PTY Shell
Full interactive terminal (`zsh` / `bash` / `PowerShell`) with smart command suggestions and history.
![Interactive PTY Shell](docs/screenshots/shell.png)

### 7. Remote File Manager & Cloud Vault
Browse local drives and folders, preview files inline, and manage cloud-synced captures.
![File Manager](docs/screenshots/files.png)
![Cloud Vault](docs/screenshots/files-cloud.png)

### 8. Devices, Installed Apps & Usage Analytics
Manage paired hardware, inspect installed applications, and track device resource usage.
![Devices](docs/screenshots/devices.png)
![Installed Apps](docs/screenshots/apps.png)
![Usage Analytics](docs/screenshots/usage.png)

### 9. Activity Logs, Notifications & Phone Controls
Searchable activity/browser/app timelines, real-time notification feed, and Android device controls.
![Activity Logs](docs/screenshots/logs.png)
![Notifications](docs/screenshots/notifications.png)
![Phone Controls](docs/screenshots/phone.png)

### 10. System Architecture, MCP Access, Settings & Sign-In
Explore interactive system topology diagrams, generate MCP keys for AI clients, customize settings, and sign in securely.
![System Architecture](docs/screenshots/architecture.png)
![MCP Access](docs/screenshots/mcp-access.png)
![Settings](docs/screenshots/settings.png)
![Login](docs/screenshots/login.png)

---

## Mobile App Tour (Flutter Android App)

The **Zenvora Flutter App** (`zenvora-flutter/`) brings the complete remote control, live streaming, two-way audio, file management, shell, analytics, and MCP management experience to mobile with a fluid, borderless native UI and floating pill navigation.

<table>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/dashboard.jpg" width="250" alt="Mobile Dashboard" />
    </td>
    <td valign="top">
      <h3>1. Home &amp; 3D Swipeable Device Deck</h3>
      <ul>
        <li><strong>3D Vertical Card Stack:</strong> Swipe seamlessly between all paired macOS, Windows, Linux, and Android devices. Your selected card stays locked across tab switches.</li>
        <li><strong>Selection Ring Indicator:</strong> The active device card displays a live ring around its device icon — <strong>Green</strong> when online, <strong>Red</strong> when offline.</li>
        <li><strong>Live Hardware Rings:</strong> Real-time Battery &amp; Storage gauges, quick-launch circles (<em>Camera</em>, <em>Files</em>, <em>Screen</em>), and a 3-dot device actions sheet (Location on Google Maps, Hardware Details, Update Agent, Change PIN).</li>
        <li><strong>Two-Way Audio &amp; Dynamic Equalizer:</strong> Tap the card microphone to <em>Speak to PC</em> or toggle the bottom live equalizer to <em>Listen</em> to the remote device microphone with frequency-reactive bars.</li>
        <li><strong>Context-Aware <code>+</code> Footer Button:</strong> Opens the quick 4-OS Deploy Agent modal (Windows GUI/CLI, Linux CLI, macOS CLI, Android Full/Auto-Config APK) on all pages, or the MCP Token Generator when on the MCP screen.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/screen.jpg" width="250" alt="Mobile Screen Monitor" />
    </td>
    <td valign="top">
      <h3>2. Live Remote Screen Monitor</h3>
      <ul>
        <li><strong>Low-Latency Streaming:</strong> Real-time screen feed with live bottom-left FPS telemetry badge and multi-display slider when a device has more than one monitor.</li>
        <li><strong>Portrait &amp; Landscape Fullscreen:</strong> One-tap orientation toggle, fullscreen mode, and classic 3-dot overlay menu with <em>Hard Stop</em> and <em>Screen Recording</em> (with live recording indicator).</li>
        <li><strong>Integrated Audio &amp; Control Bar:</strong> Toggle <em>Stop</em>, <em>Microphone</em> (listen), <em>Speaker</em> (Speak to PC), and <em>Control</em> directly below the viewport with a live audio frequency equalizer.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/trackball.jpg" width="250" alt="360 Trackball Control" />
    </td>
    <td valign="top">
      <h3>3. 360° Trackball &amp; Remote Input Control</h3>
      <ul>
        <li><strong>Precision 360° Trackball:</strong> Smooth finger-driven cursor movement and tap-to-click for effortless desktop control on mobile screens.</li>
        <li><strong>Instant Desktop Actions:</strong> One-tap <em>Right Click</em>, <em>Scroll Up / Down</em>, remote <em>Keyboard</em> input, instant <em>Lock Screen</em>, <em>Mute</em>, and <em>Fullscreen</em> toggles.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/camera.jpg" width="250" alt="Mobile Live Camera" />
    </td>
    <td valign="top">
      <h3>4. Live Camera &amp; Two-Way Audio</h3>
      <ul>
        <li><strong>High-FPS Camera Feed:</strong> Stream front/rear or desktop webcams with live FPS counter, multi-camera switching, portrait/landscape fullscreen, and recording controls.</li>
        <li><strong>Synchronized Audio Stream:</strong> Persistent two-way audio (<em>Microphone</em> listen + <em>Speaker</em> Speak-to-PC) with live reactive waveform that stays active across screens.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/files.jpg" width="250" alt="Mobile File Manager" />
    </td>
    <td valign="top">
      <h3>5. Remote File Manager (Chunked Streaming)</h3>
      <ul>
        <li><strong>Native Mobile File Explorer UI:</strong> Recent folders carousel, quick-access <em>Explore</em> categories (<em>Photo</em>, <em>Video</em>, <em>Audio</em>, <em>Docs</em>, <em>Desktop</em>, <em>Downloads</em>), and mounted Drives list.</li>
        <li><strong>Thumbnails &amp; Full Video Player:</strong> Generates live image &amp; video thumbnails across macOS, Windows, Linux, and Android agents, with cached 2 MB chunked streaming and an inline seekable video player (play/pause, scrub, volume).</li>
        <li><strong>Universal File Open:</strong> Preview supported files inline or auto-download and open via Android's native app chooser.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/shell.jpg" width="250" alt="Mobile Interactive Shell" />
    </td>
    <td valign="top">
      <h3>6. Termux-Style Interactive Shell</h3>
      <ul>
        <li><strong>Full-Screen Inline Terminal:</strong> Clean, distraction-free terminal matching the app theme with direct inline input at the prompt (no separate input box or keyboard suggestion clutter).</li>
        <li><strong>Quick 3-Dot Shell Menu:</strong> Instant <em>Clear</em>, <em>Last Command</em> recall, and <em>Auto Shell</em> session management.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/activity.jpg" width="250" alt="Mobile Activity Insights" />
    </td>
    <td valign="top">
      <h3>7. Activity, Browser &amp; App Insights</h3>
      <ul>
        <li><strong>Interactive Category Bubbles:</strong> Proportional light-opacity Venn bubbles (<em>Browser</em>, <em>Activity</em>, <em>App Activity</em>) that double as live category filters.</li>
        <li><strong>Cached Official Icons &amp; Deep Links:</strong> Displays cached website favicons and official app logos; tap any browser entry to open the link directly, or tap <em>Search</em> for instant overlay filtering.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/usage.jpg" width="250" alt="Mobile Usage Analytics" />
    </td>
    <td valign="top">
      <h3>8. Screen Time &amp; Usage Analytics</h3>
      <ul>
        <li><strong>Borderless Analytics Dashboard:</strong> Semi-circular screen-time gauge formatted cleanly from seconds up to months/years, top 3 apps breakdown, and active app/session totals.</li>
        <li><strong>Interactive Hourly Activity Cohorts:</strong> Tap any 3-hour cohort bar to inspect exact duration and run counts, followed by a full per-app breakdown with official logos.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/mcp.jpg" width="250" alt="Mobile MCP Insights" />
    </td>
    <td valign="top">
      <h3>9. MCP Insights &amp; Token Manager</h3>
      <ul>
        <li><strong>Device-Scoped MCP Telemetry:</strong> Filter by <em>Month / Week / Year</em> to track Active Tokens, Error Rate, daily Tool Utilization bars, and Top MCP Tools for the currently selected device.</li>
        <li><strong>One-Tap Token Generator:</strong> Tap the floating <code>+</code> button to create named MCP tokens with custom expiry (<code>7d / 30d / 90d / Never</code>) and copy either the raw token or ready-to-paste MCP JSON config.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="270" align="center">
      <img src="docs/screenshots/mobile/notifications.jpg" width="250" alt="Mobile Notifications" />
    </td>
    <td valign="top">
      <h3>10. Real-Time Notifications &amp; Unread Indicator</h3>
      <ul>
        <li><strong>Live Device Feed:</strong> Grouped by date (<em>Today</em>, <em>Yesterday</em>, etc.) with real-time search, <em>All / Unread</em> filter pills, <em>Mark all as read</em>, and per-app badges (WhatsApp, Zenvora, system apps).</li>
        <li><strong>Global Blue-Dot Bell:</strong> Every screen header features a notification bell that shows a subtle blue dot whenever the currently selected device has unread notifications.</li>
      </ul>
    </td>
  </tr>
</table>

> **Also included in the Mobile App:** Dedicated **Phone Page** (selected-device Call Logs, Contacts &amp; SMS synced live via WebSocket &amp; persisted in DB) and grouped **Settings Page** (local profile photo, 2-code Pairing Token manager with conflict detection, SQL/MongoDB &amp; Cloudinary configuration, and secure Logout).

---

## Dual-Engine Server Architecture (Rust &amp; Node.js Separation)

Zenvora is engineered with a **clean dual-backend architecture** so you can run either the ultra-fast **Rust Engine** or the full-featured **Node.js Engine** — or run both side-by-side behind Next.js:

| Layer | Rust Engine (`zenvora-rust/`) | Node.js Engine (`server.js` + `server/`) |
| :--- | :--- | :--- |
| **Default Port** | `3001` (`0.0.0.0:3001`) | `3000` (`0.0.0.0:3000`, Next.js + Express) |
| **Runtime &amp; Stack** | **Rust** (Axum + Tokio + SQLx + Deadpool Redis) | **Node.js** (Express + Next.js + `ws` + Mongoose / MySQL2) |
| **Primary Databases** | PostgreSQL + Redis (sub-millisecond sessions, bootstrap tickets &amp; pub/sub) | MongoDB and/or MySQL (switchable via `DATABASE_PROVIDER` or Settings UI) |
| **Media &amp; Audio Relay** | Zero-copy binary WebSocket relay (`/ws/media`) for 60 FPS video &amp; near-0ms two-way audio | Full binary media relay (`/ws/media`) + Cloudinary cloud capture pipeline |
| **MCP Core Endpoint** | `POST /api/mcp` — 50+ tools, `initialize` instructions, pairing/CLI/GUI tools &amp; `download_file_chunked` | `POST /mcp` — Full MCP SDK parity with identical onboarding, pairing, CLI/GUI &amp; chunked download tools |
| **Best For** | Maximum throughput, lowest CPU/RAM footprint, zero-jitter live audio &amp; high-FPS screen streaming | All-in-one single-process deployment with Web UI, MongoDB/MySQL flexibility, and rapid customization |

### Switching Between Rust &amp; Node.js Engines
- **Web Dashboard &amp; Next.js Proxy:** Next.js runs on port `3000` and can proxy API/WebSocket traffic directly to the Rust engine on port `3001`, or handle all routes natively in Node.js (`server.js`) when Rust is stopped.
- **Flutter Mobile App &amp; Agents:** Point `ServerConfig` / `ZENVORA_API_URL` &amp; `ZENVORA_GATEWAY_URL` to `:3001` (Rust) or `:3000` (Node.js).
- **One-Command IP &amp; Port Migration:** Whenever your LAN/WAN IP or port changes, run `./scripts/switch-ip.sh` to automatically update `.env`, Next.js, Rust server, Node server, Flutter app, Android Kotlin agent, and rebuild all targets consistently.

---

## Transport Layer: WebSocket (`WS` / `WSS`) &amp; Raw `TCP`

Zenvora separates **control signaling** from **high-bandwidth media** and supports both WebSocket and raw TCP transports:

1. **Control Gateway (`/ws/gateway` — `WS` / `WSS`):**
   - Persistent multiplexed control channel between agents, web dashboards, and the Flutter app.
   - Carries device heartbeats, telemetry (battery, storage, IP, geo), shell PTY I/O, chunked file operations (`FILE_LIST_DIR`, `FILE_DOWNLOAD`, `FILE_VIDEO_THUMB`, `FILE_IMAGE_THUMB`), remote mouse/keyboard events, notifications, and live Phone/Activity sync.
   - Automatically upgrades to **`WSS` (TLS)** behind HTTPS reverse proxies or Cloudflare/ngrok tunnels for secure WAN access.
2. **Binary Media Relay (`/ws/media` — `WS` / `WSS`):**
   - Dedicated binary frame pipe for live Screen Monitor video, Camera streams, and two-way PCM/Opus voice (*Listen* &amp; *Speak to PC*), keeping heavy media frames completely isolated from control latency.
3. **Optional Raw `TCP` Control Gateway (`ENABLE_CONTROL_TCP=1`):**
   - Implemented in `server/control/tcpGateway.js` using Zenvora's length-prefixed binary framing (`server/protocol/zvframe.js`).
   - Eliminates HTTP/WebSocket upgrade overhead for direct LAN or private-VPN agent deployments; toggleable cleanly alongside the WebSocket gateway via `ENABLE_CONTROL_TCP` and `PREFERRED_MEDIA_TRANSPORT` (`wss` / `tcp`).

---

## Network Topology Diagram
![Public IP Decision Flow](docs/diagrams/02_public_ip_decision_flow.svg)

---

## Quick Start: Connect a Device in 60 Seconds

### 1. macOS
1. Sign in to your Zenvora Dashboard and click **Pair Device → macOS**.
2. Copy the one-line terminal installer and run it in **Terminal**.
3. Grant the prompted macOS permissions in **System Settings → Privacy & Security**:
   - **Screen & System Audio Recording** (for Remote Desktop)
   - **Accessibility** (for Remote Mouse & Keyboard)
   - **Camera & Microphone** (for Camera & Audio)
4. Your Mac appears **Online** automatically in the Dashboard and Fleet Grid.

### 2. Windows
1. Click **Pair Device → Windows** in the Dashboard.
2. Run the PowerShell installer or download `ZenvoraAgent.exe`.
3. The lightweight background service connects automatically with watchdog auto-recovery.

### 3. Linux
1. Click **Pair Device → Linux** in the Dashboard.
2. Run the terminal installer command to set up `ZenvoraAgent-linux` and auto-start it as a background service.

### 4. Android
1. Click **Pair Device → Android** in the Dashboard to download the APK (`Zenvora-full.apk` or `Zenvora-lite.apk`).
2. Install on your Android device, enter your pairing code, and enable **Screen Capture**, **Accessibility**, and **Notification** access.

---

## Connect Your AI Tools via MCP

1. Open **MCP Access** (`/mcp-access`) in the sidebar and click **Generate Key**.
2. Paste the generated snippet into **Cursor**, **Claude Desktop**, or any MCP-compatible client:
   ```json
   {
     "mcpServers": {
       "zenvora": {
         "url": "https://your-zenvora-domain/mcp",
         "headers": {
           "Authorization": "Bearer YOUR_MCP_KEY"
         }
       }
     }
   }
   ```
3. Ask your AI assistant to list devices, get pairing instructions (`get_pairing_info` / `get_zenvora_guide`), generate live one-line CLI installers (`generate_install_cli`), fetch Windows GUI or Android Full/Auto-Config APK links (`get_gui_download_links`), take screenshots, capture camera snapshots, run shell commands, or download any file in byte-range chunks (`download_file_chunked`).

---

## Self-Hosting with Docker (All-in-One)

Deploy the complete Zenvora server (Web App + MongoDB + MySQL + Media Processing + Agent Binaries) in a single container:

```bash
git clone https://github.com/abdullahtahir001100/app.git
cd app
# Create .env using the template below, then start:
docker compose up -d --build
```

Open **`http://localhost:3000`** (or your server domain/IP) to create your account and start pairing devices.

---

## Environment Configuration (`.env` Reference)

Create a `.env` file in the project root. Replace the placeholders with your own values:

### Required Variables
```env
# --- Server & Public URLs ---
PORT=3000
NODE_ENV=production
NEXTAUTH_URL=http://YOUR_SERVER_IP:3000/
NEXT_PUBLIC_APP_URL=http://YOUR_SERVER_IP:3000/
NEXT_PUBLIC_API_URL=http://YOUR_SERVER_IP:3000/
NEXT_PUBLIC_GATEWAY_URL=ws://YOUR_SERVER_IP:3000/ws/gateway
NEXT_PUBLIC_MEDIA_URL=ws://YOUR_SERVER_IP:3000/ws/media
ZENVORA_API_URL=http://YOUR_SERVER_IP:3000/
ZENVORA_GATEWAY_URL=ws://YOUR_SERVER_IP:3000/ws/gateway

# --- Security & Authentication ---
JWT_SECRET=replace-with-a-long-random-secret
NEXTAUTH_SECRET=replace-with-another-long-random-secret
JWT_EXPIRES=7d
ADMIN_EMAIL=admin@yourdomain.com
DEFAULT_ADMIN_EMAIL=admin@yourdomain.com
DEFAULT_ADMIN_PASSWORD=change-this-password
ADMIN_UNLOCK_PIN=123456

# --- Primary Database ---
DATABASE_PROVIDER=mongo
MONGODB_URI=mongodb://127.0.0.1:27017/zenvora
```

### Optional Variables (Add Only If Needed)
```env
# --- CORS & Reverse Proxy / Tunnel ---
CORS_ORIGINS=http://YOUR_SERVER_IP:3000,https://your-domain.com
TUNNEL_URL=https://your-domain.com

# --- MySQL / MariaDB or PostgreSQL (Optional Alternative / Dual DB) ---
MYSQL_CONFIG_MODE=uri
MYSQL_URL=mysql://user:password@127.0.0.1:3306/zenvora
MYSQL_DATABASE=zenvora
MYSQL_PASSWORD=
POSTGRES_URL=

# --- Cloud Media Storage (Cloudinary) ---
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=

# --- Google OAuth Sign-In ---
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=http://YOUR_SERVER_IP:3000/api/auth/google

# --- Email / OTP (SMTP) ---
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=
SMTP_PASS=

# --- Optional AI Pilot Keys (Not required for MCP tools) ---
GEMINI_API_KEY=
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
GROQ_API_KEY=
DEEPSEEK_API_KEY=
OPENROUTER_API_KEY=

# --- WebSocket & Transport Tuning ---
PREFERRED_MEDIA_TRANSPORT=wss
WS_HEARTBEAT_MS=25000
WS_CONNECTION_TIMEOUT_MS=30000
ENABLE_CONTROL_TCP=0

# --- Custom Agent Download URLs / Paths ---
ZENVORA_AGENT_DOWNLOAD_URL=http://YOUR_SERVER_IP:3000/api/agent/download
NEXT_PUBLIC_AGENT_DOWNLOAD_URL=http://YOUR_SERVER_IP:3000/api/agent/download
NEXT_PUBLIC_ANDROID_APK_URL=http://YOUR_SERVER_IP:3000/api/agent/download?platform=android&flavor=full
NEXT_PUBLIC_ANDROID_FULL_APK_URL=http://YOUR_SERVER_IP:3000/api/agent/download?platform=android&flavor=full
NEXT_PUBLIC_ANDROID_LITE_APK_URL=http://YOUR_SERVER_IP:3000/api/agent/download?platform=android&flavor=lite
```
