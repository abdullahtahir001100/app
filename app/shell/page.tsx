"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Fuse from "fuse.js";
import { ArrowLeft, ExternalLink, Trash2, MonitorSmartphone, RotateCcw, Sparkles } from "lucide-react";
import { useGateway } from "@/hooks/use-gateway";
import { AppSidebar } from "@/components/app-sidebar";
import { PremiumGate } from "@/components/premium-card";
import { FullPageLoader } from "@/components/full-page-loader";
import { useFeatureAccess } from "@/hooks/use-feature-access";
import { PeerStatusBadge } from "@/components/peer-status-badge";
import { PeerDirectTransport } from "@/lib/peer-direct-transport";
import "xterm/css/xterm.css";

type ShellEngine = "auto" | "zsh" | "bash" | "cmd" | "powershell";

type CommandSuggestion = {
  cmd: string;
  source: "learned" | "builtin";
  hits: number;
};

const LEARNED_STORAGE_KEY = "zenvora_shell_learned_commands_v1";

const UNIX_BUILTIN_COMMANDS = [
  "ls -la",
  "pwd",
  "whoami",
  "cd ",
  "cat ",
  "mkdir -p ",
  "rm -rf ",
  "cp -r ",
  "mv ",
  "chmod +x ",
  "grep -rn ",
  "find . -name ",
  "tail -f ",
  "ps aux",
  "kill -9 ",
  "lsof -i :3000",
  "df -h",
  "du -sh *",
  "ifconfig",
  "curl -sS ",
  "ssh ",
  "git status",
  "git pull",
  "git add .",
  "git commit -m \"\"",
  "git push",
  "git log --oneline -n 10",
  "npm install",
  "npm run dev",
  "npm run build",
  "npm start",
  "cargo build",
  "cargo run",
  "cargo check",
  "docker ps",
  "docker compose up -d",
  "brew install ",
  "brew services list",
  "python3 ",
  "pm2 list",
  "clear",
];

const WIN_BUILTIN_COMMANDS = [
  "dir",
  "cd ",
  "whoami",
  "ipconfig /all",
  "netstat -ano",
  "tasklist",
  "taskkill /F /PID ",
  "systeminfo",
  "powershell ",
  "Get-Process",
  "Get-Service",
  "git status",
  "npm install",
  "npm run dev",
  "npm run build",
  "cargo build",
  "cls",
];

function loadLearnedCommands(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(LEARNED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveLearnedCommand(cmd: string, prev: Record<string, number>): Record<string, number> {
  const clean = cmd.trim();
  if (!clean || clean.length < 2) return prev;
  const next = { ...prev, [clean]: (prev[clean] || 0) + 1 };
  try {
    localStorage.setItem(LEARNED_STORAGE_KEY, JSON.stringify(next));
  } catch { }
  return next;
}

function newShellId() {
  return `shell-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function ShellPage() {
  const { allowed, loading } = useFeatureAccess("shell");
  const router = useRouter();
  const searchParams = useSearchParams();
  const termContainerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<import("xterm").Terminal | null>(null);
  const fitAddonRef = useRef<import("@xterm/addon-fit").FitAddon | null>(null);
  const selectedDeviceRef = useRef("");
  const ptyStartedRef = useRef(false);
  const currentLineRef = useRef("");

  const initialShellIdRef = useRef<string | null>(null);
  const urlShellId = searchParams.get("shellId");
  if (!initialShellIdRef.current) {
    initialShellIdRef.current = urlShellId || newShellId();
  }
  const shellId = urlShellId || initialShellIdRef.current;

  const [selectedDevice, setSelectedDevice] = useState(searchParams.get("device") || "");
  const [status, setStatus] = useState("Connecting SSH PTY…");
  const [isPtyLive, setIsPtyLive] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const execTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showDevicePicker, setShowDevicePicker] = useState(false);
  const devicePickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showDevicePicker) return;
    const onPointerDown = (e: MouseEvent) => {
      if (devicePickerRef.current && !devicePickerRef.current.contains(e.target as Node)) {
        setShowDevicePicker(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [showDevicePicker]);

  const markExecuting = () => {
    setIsExecuting(true);
    if (execTimerRef.current) clearTimeout(execTimerRef.current);
    execTimerRef.current = setTimeout(() => setIsExecuting(false), 900);
  };
  const [shellEngine, setShellEngine] = useState<ShellEngine>("auto");

  // VS Code / Copilot-style non-AI learned autocomplete state
  const [typedLine, setTypedLine] = useState("");
  const [learnedMap, setLearnedMap] = useState<Record<string, number>>(() => loadLearnedCommands());
  const [selectedSuggestIdx, setSelectedSuggestIdx] = useState(0);
  const [dismissedForLine, setDismissedForLine] = useState(false);

  const { isConnected, devices, dispatch, resolveTarget, subscribe, ensureConnected } = useGateway();
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;
  const devicesRef = useRef(devices);
  devicesRef.current = devices;

  useEffect(() => {
    ensureConnected();
  }, [ensureConnected]);
  const selectedDeviceOption = devices.find((d) => d.value === selectedDevice);
  const isWindowsTarget = selectedDeviceOption?.platform === "windows";

  const suggestionPool = useMemo<CommandSuggestion[]>(() => {
    const builtins = isWindowsTarget ? WIN_BUILTIN_COMMANDS : UNIX_BUILTIN_COMMANDS;
    const map = new Map<string, CommandSuggestion>();
    for (const [cmd, hits] of Object.entries(learnedMap)) {
      map.set(cmd, { cmd, source: "learned", hits });
    }
    for (const cmd of builtins) {
      if (!map.has(cmd)) {
        map.set(cmd, { cmd, source: "builtin", hits: 0 });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.source !== b.source) return a.source === "learned" ? -1 : 1;
      return b.hits - a.hits;
    });
  }, [learnedMap, isWindowsTarget]);

  const fuse = useMemo(
    () =>
      new Fuse(suggestionPool, {
        keys: ["cmd"],
        threshold: 0.4,
        ignoreLocation: true,
      }),
    [suggestionPool]
  );

  const suggestions = useMemo<CommandSuggestion[]>(() => {
    const q = typedLine.trimStart();
    if (!q || dismissedForLine) return [];
    const lower = q.toLowerCase();
    const prefixMatches = suggestionPool.filter(
      (item) => item.cmd.toLowerCase().startsWith(lower) && item.cmd !== q
    );
    const fuzzyMatches = fuse
      .search(q)
      .map((r) => r.item)
      .filter((item) => item.cmd !== q && !prefixMatches.some((p) => p.cmd === item.cmd));
    return [...prefixMatches, ...fuzzyMatches].slice(0, 6);
  }, [typedLine, dismissedForLine, suggestionPool, fuse]);

  const suggestionsRef = useRef<CommandSuggestion[]>([]);
  suggestionsRef.current = suggestions;
  const selectedSuggestIdxRef = useRef(0);
  selectedSuggestIdxRef.current = selectedSuggestIdx;

  useEffect(() => {
    setSelectedSuggestIdx(0);
  }, [typedLine]);

  const sendControl = useCallback(
    (action: string, payload: Record<string, unknown>, targetOverride?: string) => {
      const target = targetOverride || selectedDeviceRef.current || resolveTarget();
      if (!target) return false;
      try {
        const direct = PeerDirectTransport.get(target);
        if (direct.isDirectReady()) {
          if (direct.sendDirectControl(action, payload)) return true;
        }
      } catch { }
      return dispatch(action, payload, target).ok;
    },
    [dispatch, resolveTarget]
  );

  const applySuggestion = useCallback(
    (suggestion: CommandSuggestion, execute = false) => {
      const cur = currentLineRef.current;
      let payload = "";
      if (suggestion.cmd.toLowerCase().startsWith(cur.toLowerCase())) {
        payload = suggestion.cmd.slice(cur.length);
      } else {
        // Replace current line in PTY using Ctrl+U then new command
        payload = "\x15" + suggestion.cmd;
      }
      if (execute && !suggestion.cmd.endsWith(" ")) {
        payload += "\r";
        setLearnedMap((prev) => saveLearnedCommand(suggestion.cmd, prev));
        currentLineRef.current = "";
        setTypedLine("");
      } else {
        currentLineRef.current = suggestion.cmd;
        setTypedLine(suggestion.cmd);
      }
      setDismissedForLine(true);
      sendControl("PTY_INPUT", { shellId, data: payload });
      termRef.current?.focus();
    },
    [sendControl, shellId]
  );

  const applySuggestionRef = useRef(applySuggestion);
  applySuggestionRef.current = applySuggestion;

  const startPtySession = useCallback(
    (targetDevice?: string, engineOverride?: ShellEngine) => {
      const target = targetDevice || selectedDeviceRef.current || resolveTarget();
      if (!target) return;
      const dev = devicesRef.current.find((d) => d.value === target);
      if (dev?.platform === "android") {
        ptyStartedRef.current = true;
        setIsPtyLive(true);
        setStatus(`Android Shell ready · ${target}`);
        termRef.current?.write("\r\n\x1b[32mandroid$\x1b[0m ");
        return;
      }
      const cols = termRef.current?.cols || 100;
      const rows = termRef.current?.rows || 30;
      const engine = engineOverride ?? shellEngine;
      const ok = sendControl(
        "PTY_START",
        {
          shellId,
          cols,
          rows,
          shell: engine === "auto" ? "" : engine,
        },
        target
      );
      if (ok) {
        ptyStartedRef.current = true;
        setStatus(`SSH PTY active · ${target}`);
      }
    },
    [resolveTarget, sendControl, shellEngine, shellId]
  );

  // Initialize xterm.js once allowed
  useEffect(() => {
    if (!allowed || loading || !termContainerRef.current) return;
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed || !termContainerRef.current) return;

      const term = new Terminal({
        cursorBlink: true,
        fontSize: 14,
        lineHeight: 1.4,
        fontFamily: '"JetBrains Mono", "Fira Code", Consolas, monospace',
        scrollback: 5000,
        convertEol: false,
        theme: {
          background: "#f8fafc",
          foreground: "#0f172a",
          cursor: "#0ea5e9",
          cursorAccent: "#ffffff",
          selectionBackground: "#bae6fd",
          black: "#0f172a",
          red: "#dc2626",
          green: "#059669",
          yellow: "#d97706",
          blue: "#2563eb",
          magenta: "#7c3aed",
          cyan: "#0891b2",
          white: "#475569",
          brightBlack: "#64748b",
          brightRed: "#ef4444",
          brightGreen: "#10b981",
          brightYellow: "#f59e0b",
          brightBlue: "#3b82f6",
          brightMagenta: "#8b5cf6",
          brightCyan: "#06b6d4",
          brightWhite: "#0f172a",
        },
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(termContainerRef.current);
      fitAddon.fit();

      termRef.current = term;
      fitAddonRef.current = fitAddon;

      term.writeln("\x1b[34mZenvora Interactive SSH Shell\x1b[0m");
      term.writeln("\x1b[90mPersistent PTY + Auto-Learned Suggestions (Tab to autocomplete, ↑↓ to pick).\x1b[0m\r\n");

      // Intercept Tab / Esc / Up / Down when autocomplete popup is open
      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const activeList = suggestionsRef.current;
        if (activeList.length > 0) {
          if (ev.key === "Tab") {
            ev.preventDefault();
            const pick = activeList[selectedSuggestIdxRef.current] || activeList[0];
            if (pick) applySuggestionRef.current(pick, false);
            return false;
          }
          if (ev.key === "Escape") {
            ev.preventDefault();
            setDismissedForLine(true);
            return false;
          }
          if (ev.key === "ArrowDown") {
            ev.preventDefault();
            setSelectedSuggestIdx((i) => (i + 1) % activeList.length);
            return false;
          }
          if (ev.key === "ArrowUp") {
            ev.preventDefault();
            setSelectedSuggestIdx((i) => (i - 1 + activeList.length) % activeList.length);
            return false;
          }
        }
        return true;
      });

      term.onData((data) => {
        if (!ptyStartedRef.current) {
          startPtySession();
        }
        const curTarget = selectedDeviceRef.current;
        const curDev = devicesRef.current.find((d) => d.value === curTarget);
        const isAndroid = curDev?.platform === "android";

        // Track typed line for learned-command autocomplete
        if (data === "\r" || data === "\n") {
          const ran = currentLineRef.current.trim();
          if (ran) {
            setLearnedMap((prev) => saveLearnedCommand(ran, prev));
          }
          currentLineRef.current = "";
          setTypedLine("");
          setDismissedForLine(false);
          if (isAndroid) {
            term.write("\r\n");
            if (ran) {
              markExecuting();
              sendControl("SHELL_EXECUTE", { command: ran }, curTarget);
            } else {
              term.write("\x1b[32mandroid$\x1b[0m ");
            }
            return;
          }
        } else if (data === "\x7f" || data === "\b") {
          if (isAndroid && currentLineRef.current.length > 0) {
            term.write("\b \b");
          }
          currentLineRef.current = currentLineRef.current.slice(0, -1);
          setTypedLine(currentLineRef.current);
          setDismissedForLine(false);
          if (isAndroid) return;
        } else if (data === "\x03" || data === "\x15") {
          currentLineRef.current = "";
          setTypedLine("");
          setDismissedForLine(false);
          if (isAndroid) {
            term.write("^C\r\n\x1b[32mandroid$\x1b[0m ");
            return;
          }
        } else if (data.length === 1 && data >= " " && data <= "~") {
          currentLineRef.current += data;
          setTypedLine(currentLineRef.current);
          setDismissedForLine(false);
          if (isAndroid) {
            term.write(data);
            return;
          }
        } else if (!data.startsWith("\x1b") && data.length > 1 && !data.includes("\r") && !data.includes("\n")) {
          // Paste text
          currentLineRef.current += data;
          setTypedLine(currentLineRef.current);
          setDismissedForLine(false);
          if (isAndroid) {
            term.write(data);
            return;
          }
        }
        if (isAndroid) return;
        sendControl("PTY_INPUT", { shellId, data });
      });

      resizeObserver = new ResizeObserver(() => {
        try {
          fitAddon.fit();
          if (ptyStartedRef.current) {
            sendControl("PTY_RESIZE", {
              shellId,
              cols: term.cols,
              rows: term.rows,
            });
          }
        } catch { }
      });
      resizeObserver.observe(termContainerRef.current);
      term.focus();

      if (selectedDeviceRef.current && isConnectedRef.current) {
        startPtySession(selectedDeviceRef.current);
      }
    })();

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      if (ptyStartedRef.current && selectedDeviceRef.current) {
        sendControl("PTY_CLOSE", { shellId }, selectedDeviceRef.current);
        ptyStartedRef.current = false;
      }
      termRef.current?.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, loading, shellId]);

  // Auto-select online device
  useEffect(() => {
    if (devices.length === 0) return;
    const knownIds = devices.map((d) => d.value);
    if (selectedDeviceRef.current && knownIds.includes(selectedDeviceRef.current)) {
      return;
    }
    const requested = searchParams.get("device") || "";
    if (requested && knownIds.includes(requested)) {
      selectedDeviceRef.current = requested;
      setSelectedDevice(requested);
      return;
    }
    const online = devices.find((d) => d.status === "online");
    const next = (online || devices[0]).value;
    selectedDeviceRef.current = next;
    setSelectedDevice(next);
  }, [devices, searchParams]);

  // Start PTY when device & gateway are ready
  useEffect(() => {
    selectedDeviceRef.current = selectedDevice;
    if (!selectedDevice || !isConnected || !termRef.current) return;
    if (!ptyStartedRef.current) {
      startPtySession(selectedDevice);
    }
  }, [selectedDevice, isConnected, startPtySession]);

  // Stream PTY output chunks into xterm.js
  useEffect(() => {
    const handlePacket = (packet: Record<string, unknown>) => {
      const shellPayload = (packet.shell as Record<string, unknown> | undefined) ?? {};
      const packetShellId = String(shellPayload.shellId || "");
      if (packetShellId && packetShellId !== shellId) return;

      if (packet.type === "sys_error" && packet.action === "PTY_START") {
        const msg = String(packet.message || "PTY failed to start");
        termRef.current?.writeln(`\r\n\x1b[31m[error] ${msg}\x1b[0m`);
        setStatus(msg);
        setIsPtyLive(false);
        return;
      }

      if (packet.type === "shell_output_chunk") {
        const chunk = String(shellPayload.chunk || packet.chunk || "");
        if (chunk) {
          termRef.current?.write(chunk);
          setIsPtyLive(true);
          markExecuting();
        }
        return;
      }

      if (packet.type === "shell_output") {
        if (shellPayload.pty) {
          const running = shellPayload.running !== false;
          setIsPtyLive(running);
          setStatus(String(packet.message || (running ? "SSH PTY connected" : "PTY closed")));
          if (!running) {
            ptyStartedRef.current = false;
            termRef.current?.writeln("\r\n\x1b[33m[session closed — click Restart or type to reconnect]\x1b[0m");
          }
          return;
        }
        const stdout = String(shellPayload.stdout || packet.stdout || "");
        const stderr = String(shellPayload.stderr || packet.stderr || "");
        if (stdout || stderr) markExecuting();
        if (stdout) termRef.current?.write(stdout.replace(/\n/g, "\r\n") + "\r\n");
        if (stderr) termRef.current?.write(`\x1b[31m${stderr.replace(/\n/g, "\r\n")}\x1b[0m\r\n`);
        const curDev = devicesRef.current.find((d) => d.value === selectedDeviceRef.current);
        if (curDev?.platform === "android") {
          termRef.current?.write("\x1b[32mandroid$\x1b[0m ");
        }
      }
    };

    const unsubGateway = subscribe((event) => {
      if (event.type === "json") {
        handlePacket(event.packet as Record<string, unknown>);
      }
    });

    let unsubDirect: (() => void) | undefined;
    if (selectedDevice) {
      try {
        unsubDirect = PeerDirectTransport.get(selectedDevice).onMessage((data) => {
          handlePacket(data as Record<string, unknown>);
        });
      } catch { }
    }

    return () => {
      unsubGateway();
      unsubDirect?.();
    };
  }, [subscribe, selectedDevice, shellId]);

  const handleClear = () => {
    termRef.current?.clear();
    termRef.current?.focus();
  };

  const handleRestartPty = () => {
    if (selectedDeviceRef.current) {
      sendControl("PTY_CLOSE", { shellId }, selectedDeviceRef.current);
    }
    ptyStartedRef.current = false;
    setIsPtyLive(false);
    currentLineRef.current = "";
    setTypedLine("");
    termRef.current?.clear();
    termRef.current?.writeln("\x1b[34mReconnecting SSH PTY session…\x1b[0m");
    startPtySession(selectedDeviceRef.current);
    termRef.current?.focus();
  };

  const switchEngine = (engine: ShellEngine) => {
    setShellEngine(engine);
    if (selectedDeviceRef.current) {
      sendControl("PTY_CLOSE", { shellId }, selectedDeviceRef.current);
    }
    ptyStartedRef.current = false;
    setIsPtyLive(false);
    currentLineRef.current = "";
    setTypedLine("");
    termRef.current?.clear();
    startPtySession(selectedDeviceRef.current, engine);
    termRef.current?.focus();
  };

  const openNewWindow = () => {
    const device = selectedDeviceRef.current || selectedDevice;
    const id = newShellId();
    const url = `/shell?device=${encodeURIComponent(device)}&shellId=${encodeURIComponent(id)}`;
    window.open(url, `zenvora-shell-${id}`, "noopener,noreferrer,width=980,height=640");
  };

  const handleDeviceSelect = (deviceValue: string) => {
    setShowDevicePicker(false);
    if (selectedDeviceRef.current === deviceValue) {
      termRef.current?.focus();
      return;
    }
    if (selectedDeviceRef.current && selectedDeviceRef.current !== deviceValue) {
      const prevDev = devicesRef.current.find((d) => d.value === selectedDeviceRef.current);
      if (prevDev?.platform !== "android") {
        sendControl("PTY_CLOSE", { shellId }, selectedDeviceRef.current);
      }
    }
    ptyStartedRef.current = false;
    setIsPtyLive(false);
    currentLineRef.current = "";
    setTypedLine("");
    selectedDeviceRef.current = deviceValue;
    setSelectedDevice(deviceValue);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `/shell?device=${encodeURIComponent(deviceValue)}`);
    }
    termRef.current?.clear();
    termRef.current?.writeln(`\x1b[34mSwitching shell to ${deviceValue}…\x1b[0m`);
    startPtySession(deviceValue);
    termRef.current?.focus();
  };

  if (loading) {
    return <FullPageLoader message="Verifying shell terminal permissions…" />;
  }

  if (!allowed) {
    return (
      <div className="flex h-screen bg-background">
        <AppSidebar />
        <main className="flex-1 sidebar-aware-main overflow-auto p-6 flex items-center justify-center">
          <PremiumGate featureKey="shell" onUnlocked={() => window.location.reload()} />
        </main>
      </div>
    );
  }

  const topSuggestion = suggestions[selectedSuggestIdx] || suggestions[0] || null;
  const ghostSuffix =
    topSuggestion &&
      typedLine &&
      topSuggestion.cmd.toLowerCase().startsWith(typedLine.toLowerCase())
      ? topSuggestion.cmd.slice(typedLine.length)
      : "";

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#f5f7fb] text-slate-800">
      <div className="flex flex-1 flex-col min-h-0 p-4 gap-2">
        <div className="relative flex flex-1 flex-col min-h-0 rounded-xl border border-slate-200 bg-white shadow-[0_10px_40px_rgba(15,23,42,0.06)]">
          {/* Top toolbar */}
          <div className="relative z-30 flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white/90 px-3 py-2 rounded-t-xl backdrop-blur">
            <div className="flex items-center gap-2">
              <span
                title={
                  !isConnected || selectedDeviceOption?.status === "offline"
                    ? "Offline"
                    : isExecuting
                      ? "Executing (Full Speed)"
                      : isPtyLive || selectedDeviceOption?.status === "online"
                        ? "Online"
                        : "Slow / Standby"
                }
                className={`h-2.5 w-2.5 rounded-full ${!isConnected || selectedDeviceOption?.status === "offline"
                    ? "bg-rose-500"
                    : isExecuting
                      ? "bg-purple-500 animate-pulse"
                      : isPtyLive || selectedDeviceOption?.status === "online"
                        ? "bg-emerald-500"
                        : "bg-amber-400 animate-pulse"
                  }`}
              />
              <span className="text-xs font-semibold text-slate-800">
                {selectedDeviceOption?.label || selectedDevice || "Select device"}
              </span>
              <span className="text-[11px] font-mono text-slate-500 hidden sm:inline">
                · {status}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <PeerStatusBadge deviceId={selectedDevice} localIp={selectedDeviceOption?.localIp} />
              {isWindowsTarget ? (
                <div className="flex overflow-hidden rounded-md border border-slate-200 bg-white text-[11px] font-semibold">
                  <button
                    type="button"
                    onClick={() => switchEngine("cmd")}
                    className={`px-2.5 py-1 transition ${shellEngine === "cmd" || shellEngine === "auto"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                      }`}
                  >
                    CMD
                  </button>
                  <button
                    type="button"
                    onClick={() => switchEngine("powershell")}
                    className={`px-2.5 py-1 transition ${shellEngine === "powershell"
                        ? "bg-blue-700 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                      }`}
                  >
                    PowerShell
                  </button>
                </div>
              ) : (
                <div className="flex overflow-hidden rounded-md border border-slate-200 bg-white text-[11px] font-semibold">
                  <button
                    type="button"
                    onClick={() => switchEngine("zsh")}
                    className={`px-2.5 py-1 transition ${shellEngine === "zsh" || shellEngine === "auto"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                      }`}
                  >
                    ZSH
                  </button>
                  <button
                    type="button"
                    onClick={() => switchEngine("bash")}
                    className={`px-2.5 py-1 transition ${shellEngine === "bash"
                        ? "bg-blue-700 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                      }`}
                  >
                    Bash
                  </button>
                </div>
              )}

              <button
                onClick={handleRestartPty}
                className="flex h-7 w-7 items-center justify-center rounded-sm text-slate-600 transition hover:bg-slate-100"
                title="Reconnect SSH PTY"
                aria-label="Reconnect SSH PTY"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={openNewWindow}
                className="flex h-7 w-7 items-center justify-center rounded-sm text-slate-600 transition hover:bg-slate-100"
                aria-label="Open new shell window"
                title="Open new shell window"
              >
                <ExternalLink className="h-4 w-4" />
              </button>
              <button
                onClick={() => router.push("/dashboard")}
                className="flex h-7 w-7 items-center justify-center rounded-sm text-slate-600 transition hover:bg-slate-100"
                aria-label="Back"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <div ref={devicePickerRef} className="relative">
                <button
                  type="button"
                  onClick={() => setShowDevicePicker((prev) => !prev)}
                  className="flex h-7 items-center gap-1.5 rounded-sm border border-slate-200 px-2.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100"
                  aria-label="Select device"
                >
                  <MonitorSmartphone className="h-3.5 w-3.5" />
                  <span className="max-w-[140px] truncate">{selectedDeviceOption?.label || selectedDevice || "Select Device"}</span>
                </button>
                {showDevicePicker && (
                  <div className="absolute right-0 top-9 z-50 min-w-[240px] rounded-md border border-slate-200 bg-white p-1.5 shadow-lg">
                    {devices.length === 0 ? (
                      <div className="px-2 py-1 text-xs text-slate-500">No devices found</div>
                    ) : (
                      devices.map((device) => (
                        <button
                          key={device.value}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeviceSelect(device.value);
                          }}
                          className={`flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition hover:bg-slate-100 ${selectedDevice === device.value
                              ? "bg-slate-100 text-slate-900 font-medium"
                              : "text-slate-600"
                            }`}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${device.status === "online" ? "bg-emerald-500" : "bg-rose-400"
                                }`}
                            />
                            <span className="truncate">{device.label || device.value}</span>
                          </span>
                          {selectedDevice === device.value && <span className="text-[10px]">✓</span>}
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
              <button
                onClick={handleClear}
                className="flex h-7 w-7 items-center justify-center rounded-sm text-slate-600 transition hover:bg-slate-100"
                aria-label="Clear"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Real xterm.js SSH PTY canvas + VS Code-style autocomplete popup */}
          <div
            className="relative flex-1 min-h-0 w-full bg-[#f8fafc] p-3"
            onClick={() => termRef.current?.focus()}
          >
            <div ref={termContainerRef} className="h-full w-full" />

            {suggestions.length > 0 && (
              <div className="absolute bottom-10 left-4 z-30 w-80 max-w-[90vw] overflow-hidden rounded-lg border border-slate-200 bg-white/95 shadow-xl backdrop-blur">
                <div className="flex items-center justify-between border-b border-slate-100 px-2.5 py-1 text-[10px] font-medium text-slate-500">
                  <span className="flex items-center gap-1">
                    <Sparkles className="h-3 w-3 text-sky-500" />
                    Suggestions (↑↓ · Tab to fill)
                  </span>
                  {ghostSuffix && (
                    <span className="font-mono text-sky-600 truncate max-w-[130px]">
                      +{ghostSuffix}
                    </span>
                  )}
                </div>
                <div className="max-h-44 overflow-y-auto py-1">
                  {suggestions.map((item, idx) => (
                    <button
                      key={item.cmd}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySuggestion(item, false);
                      }}
                      className={`flex w-full items-center justify-between px-2.5 py-1.5 text-left font-mono text-xs transition ${idx === selectedSuggestIdx
                          ? "bg-sky-50 text-sky-900 font-semibold"
                          : "text-slate-700 hover:bg-slate-50"
                        }`}
                    >
                      <span className="truncate">{item.cmd}</span>
                      <span
                        className={`ml-2 shrink-0 rounded px-1.5 py-0.5 text-[9px] font-sans ${item.source === "learned"
                            ? "bg-emerald-100 text-emerald-700"
                            : "bg-slate-100 text-slate-500"
                          }`}
                      >
                        {item.source === "learned" ? `used ${item.hits}×` : "cli"}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
