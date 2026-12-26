"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Fuse from "fuse.js";
import { RotateCcw, Trash2 } from "lucide-react";
import "xterm/css/xterm.css";

type DispatchFn = (
  action: string,
  payload?: Record<string, unknown>,
  target?: string
) => { ok: boolean; reason?: string };

type SubscribeFn = (
  listener: (event: { type: string; data?: ArrayBuffer | Blob; packet?: Record<string, unknown> }) => void
) => () => void;

type CommandSuggestion = { cmd: string; source: "learned" | "builtin"; hits: number };

const LEARNED_STORAGE_KEY = "zenvora_shell_learned_commands_v1";
const UNIX_BUILTIN_COMMANDS = [
  "ls -la", "pwd", "whoami", "cd ", "cat ", "mkdir -p ", "rm -rf ", "grep -rn ",
  "ps aux", "kill -9 ", "lsof -i :3000", "df -h", "ifconfig", "curl -sS ",
  "git status", "git pull", "npm run build", "cargo build",
];
const WIN_BUILTIN_COMMANDS = [
  "dir", "cd ", "whoami", "ipconfig", "tasklist", "netstat -ano", "systeminfo",
  "ping ", "cls", "type ", "mkdir ",
];

function detectShellForPlatform(platform?: string): string {
  const p = String(platform || "").toLowerCase();
  if (p.includes("mac") || p.includes("darwin")) return "zsh";
  if (p.includes("win")) return "powershell";
  if (p.includes("linux")) return "bash";
  return "";
}

function loadLearned(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(LEARNED_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveLearned(cmd: string, prev: Record<string, number>): Record<string, number> {
  const clean = cmd.trim();
  if (!clean || clean.length < 2 || clean.length > 160) return prev;
  const next = { ...prev, [clean]: (prev[clean] || 0) + 1 };
  try {
    localStorage.setItem(LEARNED_STORAGE_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function ShellPanel({
  deviceId,
  platform,
  subscribe,
  dispatch,
}: {
  deviceId: string;
  platform?: string;
  subscribe: SubscribeFn;
  dispatch: DispatchFn;
}) {
  const shellId = useMemo(
    () => `cockpit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    []
  );
  const autoShell = useMemo(() => detectShellForPlatform(platform), [platform]);
  const [status, setStatus] = useState("Connecting SSH PTY…");
  const [learnedMap, setLearnedMap] = useState<Record<string, number>>(() => loadLearned());
  const [typedLine, setTypedLine] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const [suggestIdx] = useState(0);

  const termContainerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import("xterm").Terminal | null>(null);
  const fitRef = useRef<import("@xterm/addon-fit").FitAddon | null>(null);
  const ptyStartedRef = useRef(false);
  const currentLineRef = useRef("");

  const suggestionPool = useMemo<CommandSuggestion[]>(() => {
    const map = new Map<string, CommandSuggestion>();
    Object.entries(learnedMap).forEach(([cmd, hits]) => map.set(cmd, { cmd, source: "learned", hits }));
    const builtins = String(platform || "").toLowerCase().includes("win")
      ? WIN_BUILTIN_COMMANDS
      : UNIX_BUILTIN_COMMANDS;
    builtins.forEach((cmd) => {
      if (!map.has(cmd)) map.set(cmd, { cmd, source: "builtin", hits: 0 });
    });
    return Array.from(map.values()).sort((a, b) => b.hits - a.hits);
  }, [learnedMap, platform]);

  const fuse = useMemo(() => new Fuse(suggestionPool, { keys: ["cmd"], threshold: 0.4, ignoreLocation: true }), [suggestionPool]);

  const suggestions = useMemo(() => {
    const q = typedLine.trimStart();
    if (!q || dismissed) return [];
    const lower = q.toLowerCase();
    const prefix = suggestionPool.filter((i) => i.cmd.toLowerCase().startsWith(lower) && i.cmd !== q);
    const fuzzy = fuse.search(q).map((r) => r.item).filter((i) => i.cmd !== q && !prefix.some((p) => p.cmd === i.cmd));
    return [...prefix, ...fuzzy].slice(0, 5);
  }, [typedLine, dismissed, suggestionPool, fuse]);

  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const suggestIdxRef = useRef(suggestIdx);
  suggestIdxRef.current = suggestIdx;

  const startPty = useCallback(() => {
    if (!deviceId) return;
    const ok = dispatch(
      "PTY_START",
      {
        shellId,
        cols: termRef.current?.cols || 90,
        rows: termRef.current?.rows || 24,
        shell: autoShell,
      },
      deviceId
    ).ok;
    if (ok) {
      ptyStartedRef.current = true;
      setStatus(`SSH PTY active${autoShell ? ` · ${autoShell}` : ""}`);
    }
  }, [autoShell, deviceId, dispatch, shellId]);

  const applySuggestion = useCallback(
    (s: CommandSuggestion, exec = false) => {
      const cur = currentLineRef.current;
      let payload = s.cmd.toLowerCase().startsWith(cur.toLowerCase()) ? s.cmd.slice(cur.length) : "\x15" + s.cmd;
      if (exec && !s.cmd.endsWith(" ")) {
        payload += "\r";
        setLearnedMap((p) => saveLearned(s.cmd, p));
        currentLineRef.current = "";
        setTypedLine("");
      } else {
        currentLineRef.current = s.cmd;
        setTypedLine(s.cmd);
      }
      setDismissed(true);
      dispatch("PTY_INPUT", { shellId, data: payload }, deviceId);
      termRef.current?.focus();
    },
    [deviceId, dispatch, shellId]
  );

  const applyRef = useRef(applySuggestion);
  applyRef.current = applySuggestion;

  useEffect(() => {
    if (!termContainerRef.current) return;
    let disposed = false;
    let ro: ResizeObserver | null = null;

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("xterm"), import("@xterm/addon-fit")]);
      if (disposed || !termContainerRef.current) return;

      const term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        lineHeight: 1.35,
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
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(termContainerRef.current);
      try { fit.fit(); } catch {}
      termRef.current = term;
      fitRef.current = fit;

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const list = suggestionsRef.current;
        if (list.length > 0) {
          if (ev.key === "Tab") {
            ev.preventDefault();
            const pick = list[suggestIdxRef.current] || list[0];
            if (pick) applyRef.current(pick, false);
            return false;
          }
          if (ev.key === "Escape") {
            ev.preventDefault();
            setDismissed(true);
            return false;
          }
        }
        return true;
      });

      term.onData((data) => {
        if (!ptyStartedRef.current) startPty();
        if (data === "\r" || data === "\n") {
          const ran = currentLineRef.current.trim();
          if (ran) setLearnedMap((p) => saveLearned(ran, p));
          currentLineRef.current = "";
          setTypedLine("");
          setDismissed(false);
        } else if (data === "\x7f" || data === "\b") {
          currentLineRef.current = currentLineRef.current.slice(0, -1);
          setTypedLine(currentLineRef.current);
          setDismissed(false);
        } else if (data === "\x03" || data === "\x15") {
          currentLineRef.current = "";
          setTypedLine("");
        } else if (data.length === 1 && data >= " " && data <= "~") {
          currentLineRef.current += data;
          setTypedLine(currentLineRef.current);
          setDismissed(false);
        }
        dispatch("PTY_INPUT", { shellId, data }, deviceId);
      });

      ro = new ResizeObserver(() => {
        try {
          fit.fit();
          if (ptyStartedRef.current && term.cols && term.rows) {
            dispatch("PTY_RESIZE", { shellId, cols: term.cols, rows: term.rows }, deviceId);
          }
        } catch {}
      });
      ro.observe(termContainerRef.current);
      startPty();
    })();

    return () => {
      disposed = true;
      ro?.disconnect();
      if (ptyStartedRef.current && deviceId) {
        dispatch("PTY_CLOSE", { shellId }, deviceId);
      }
      termRef.current?.dispose();
      termRef.current = null;
      ptyStartedRef.current = false;
    };
  }, [deviceId, dispatch, shellId, startPty]);

  useEffect(() => {
    return subscribe((event) => {
      if (event.type !== "json" || !event.packet) return;
      const p = event.packet as Record<string, unknown>;
      const t = String(p.type || "");
      const shellPayload = (p.shell as Record<string, unknown> | undefined) ?? {};
      const pktShellId = String(p.shellId || shellPayload.shellId || "");
      if (pktShellId && pktShellId !== shellId) return;

      if (t === "sys_error" && p.action === "PTY_START") {
        const msg = String(p.message || "PTY failed to start");
        termRef.current?.writeln(`\r\n\x1b[31m[error] ${msg}\x1b[0m`);
        setStatus(msg);
        ptyStartedRef.current = false;
        return;
      }

      if (t === "shell_output_chunk" || t === "pty_output") {
        const chunk = String(shellPayload.chunk || p.chunk || p.data || p.output || "");
        if (chunk) termRef.current?.write(chunk);
        return;
      }

      if (t === "shell_output") {
        if (shellPayload.pty) {
          const running = shellPayload.running !== false;
          setStatus(String(p.message || (running ? `SSH PTY active${autoShell ? ` · ${autoShell}` : ""}` : "PTY closed")));
          if (!running) {
            ptyStartedRef.current = false;
            termRef.current?.writeln("\r\n\x1b[33m[session closed — click Reconnect or type]\x1b[0m");
          }
          return;
        }
        const stdout = String(shellPayload.stdout || p.stdout || "");
        const stderr = String(shellPayload.stderr || p.stderr || "");
        if (stdout) termRef.current?.write(stdout.replace(/\n/g, "\r\n") + "\r\n");
        if (stderr) termRef.current?.write(`\x1b[31m${stderr.replace(/\n/g, "\r\n")}\x1b[0m\r\n`);
      } else if (t === "pty_exit") {
        setStatus("PTY exited");
        ptyStartedRef.current = false;
      }
    });
  }, [autoShell, shellId, subscribe]);

  return (
    <div className="flex h-full flex-col bg-card text-foreground relative">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
        <span className="font-mono text-[11px] text-muted-foreground">{status}</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => startPty()}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
          >
            <RotateCcw className="h-3 w-3" /> Reconnect
          </button>
          <button
            type="button"
            onClick={() => termRef.current?.clear()}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
          >
            <Trash2 className="h-3 w-3" /> Clear
          </button>
        </div>
      </div>

      <div
        className="relative flex-1 min-h-0 bg-[#f8fafc] p-1"
        onMouseDown={(e) => {
          e.stopPropagation();
          termRef.current?.focus();
        }}
      >
        <div ref={termContainerRef} className="h-full w-full" />
        {suggestions.length > 0 && (
          <div className="absolute bottom-2 left-2 right-2 z-20 rounded-lg border border-border bg-card/95 p-1 shadow-lg backdrop-blur">
            {suggestions.map((s, idx) => (
              <button
                key={s.cmd}
                type="button"
                onClick={() => applySuggestion(s, true)}
                className={`flex w-full items-center justify-between rounded px-2.5 py-1 text-left font-mono text-[11px] ${
                  idx === suggestIdx ? "bg-primary/10 text-primary" : "text-foreground hover:bg-muted"
                }`}
              >
                <span>{s.cmd}</span>
                <span className="text-[10px] uppercase text-muted-foreground">{s.source}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
