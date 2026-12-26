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
3. Ask your AI assistant to list devices, take screenshots, capture camera snapshots, record clips, run shell commands, or manage files.

---

## Self-Hosting with Docker (All-in-One)

Deploy the complete Zenvora server (Web App + MongoDB + MySQL + Media Processing + Agent Binaries) in a single container:

```bash
git clone https://github.com/abdullahtahir001100/app.git
cd app
# Add your .env file with PORT, JWT_SECRET, NEXTAUTH_SECRET, and your server URL
docker compose up -d --build
```

Open **`http://localhost:3000`** (or your server domain/IP) to create your account and start pairing devices.
