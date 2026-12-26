"use client";

import { useEffect, useMemo, useState } from "react";
import { AppSidebar } from "@/components/app-sidebar";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Cpu,
  RefreshCw,
  Trash2,
  Search,
  ChevronDown,
  ChevronRight,
  KeyRound,
  ScrollText,
  Power,
  PowerOff,
  Calendar,
  X,
} from "lucide-react";

type AdminTokenRow = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  userRole: string;
  label: string;
  prefix: string;
  scopes: string[];
  allowDestructive: boolean;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
};

type AdminMcpLogRow = {
  _id: string;
  userId: string;
  userEmail?: string;
  tokenId?: string;
  tokenLabel?: string;
  toolName: string;
  deviceId?: string | null;
  requestArgs?: unknown;
  responsePayload?: unknown;
  status: "ok" | "error";
  errorMessage?: string | null;
  durationMs?: number;
  transport?: string;
  createdAt: string;
};

type TabKey = "keys" | "logs";

export default function AdminManageMcpPage() {
  const [activeTab, setActiveTab] = useState<TabKey>("keys");
  const [stats, setStats] = useState({
    totalTokens: 0,
    activeTokens: 0,
    totalCalls: 0,
    errorCalls: 0,
    calls24h: 0,
  });
  const [tokens, setTokens] = useState<AdminTokenRow[]>([]);
  const [logs, setLogs] = useState<AdminMcpLogRow[]>([]);
  const [loading, setLoading] = useState(false);

  // Keys Tab Filters
  const [keySearch, setKeySearch] = useState("");
  const [keyStatusFilter, setKeyStatusFilter] = useState<"all" | "active" | "deactivated">("all");
  const [keyDateFrom, setKeyDateFrom] = useState("");
  const [keyDateTo, setKeyDateTo] = useState("");

  // Logs Tab Filters
  const [logSearch, setLogSearch] = useState("");
  const [logStatusFilter, setLogStatusFilter] = useState<"all" | "ok" | "error">("all");
  const [logDateFrom, setLogDateFrom] = useState("");
  const [logDateTo, setLogDateTo] = useState("");
  const [logTokenFilter, setLogTokenFilter] = useState<{ id: string; label: string } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const loadOverview = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: "250" });
      if (logStatusFilter !== "all") params.set("status", logStatusFilter);
      if (logSearch.trim()) params.set("q", logSearch.trim());
      if (logDateFrom) params.set("from", logDateFrom);
      if (logDateTo) params.set("to", logDateTo);
      if (logTokenFilter?.id) params.set("tokenId", logTokenFilter.id);

      const res = await fetch(`/api/mcp/admin/overview?${params.toString()}`, {
        credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.stats) setStats(data.stats);
        setTokens(Array.isArray(data.tokens) ? data.tokens : []);
        setLogs(Array.isArray(data.logs) ? data.logs : []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOverview();
  }, [logStatusFilter, logDateFrom, logDateTo, logTokenFilter]);

  const filteredTokens = useMemo(() => {
    const q = keySearch.trim().toLowerCase();
    const fromTs = keyDateFrom ? new Date(keyDateFrom).getTime() : null;
    const toTs = keyDateTo
      ? (() => {
          const d = new Date(keyDateTo);
          d.setHours(23, 59, 59, 999);
          return d.getTime();
        })()
      : null;

    return tokens.filter((t) => {
      const isDeactivated = Boolean(t.revokedAt);
      if (keyStatusFilter === "active" && isDeactivated) return false;
      if (keyStatusFilter === "deactivated" && !isDeactivated) return false;

      const createdTs = new Date(t.createdAt).getTime();
      if (fromTs && !Number.isNaN(fromTs) && createdTs < fromTs) return false;
      if (toTs && !Number.isNaN(toTs) && createdTs > toTs) return false;

      if (q) {
        const hay = `${t.label} ${t.prefix} ${t.userEmail} ${t.userName} ${t.userRole}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tokens, keySearch, keyStatusFilter, keyDateFrom, keyDateTo]);

  const toggleDestructive = async (id: string, next: boolean) => {
    await fetch(`/api/mcp/admin/tokens/${encodeURIComponent(id)}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowDestructive: next }),
    }).catch(() => {});
    await loadOverview();
  };

  const toggleActive = async (id: string, nextActive: boolean) => {
    await fetch(`/api/mcp/admin/tokens/${encodeURIComponent(id)}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: nextActive }),
    }).catch(() => {});
    await loadOverview();
  };

  const deleteToken = async (id: string) => {
    await fetch(`/api/mcp/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "include",
    }).catch(() => {});
    await loadOverview();
  };

  const clearLogs = async () => {
    if (!confirm("Clear all saved MCP request & reply logs?")) return;
    await fetch("/api/mcp/admin/logs", {
      method: "DELETE",
      credentials: "include",
    }).catch(() => {});
    await loadOverview();
  };

  const openLogsForToken = (t: AdminTokenRow) => {
    setLogTokenFilter({ id: t.id, label: `${t.label} (${t.userEmail || t.userName})` });
    setActiveTab("logs");
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex">
      <AppSidebar />
      <main className="sidebar-aware-main flex-1 min-w-0 w-full p-4 md:p-8 space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl border border-border bg-card">
              <Cpu className="w-6 h-6 text-primary" />
            </div>
            <div>
              <h1 className="text-2xl font-display tracking-tight">Manage MCP</h1>
              <p className="text-xs text-muted-foreground">
                Manage all MCP keys across users, activate/deactivate, delete, and inspect all MCP requests &amp; replies.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void loadOverview()} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
            {activeTab === "logs" && (
              <Button variant="destructive" size="sm" onClick={() => void clearLogs()}>
                <Trash2 className="w-3.5 h-3.5 mr-1.5" />
                Clear All Logs
              </Button>
            )}
          </div>
        </div>

        {/* Summary Stats */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <Card className="p-4 border border-border bg-card rounded-xl">
            <div className="text-[11px] font-mono text-muted-foreground uppercase">Active Keys</div>
            <div className="text-2xl font-bold mt-1">{stats.activeTokens}</div>
          </Card>
          <Card className="p-4 border border-border bg-card rounded-xl">
            <div className="text-[11px] font-mono text-muted-foreground uppercase">Total Keys</div>
            <div className="text-2xl font-bold mt-1">{stats.totalTokens}</div>
          </Card>
          <Card className="p-4 border border-border bg-card rounded-xl">
            <div className="text-[11px] font-mono text-muted-foreground uppercase">Total Requests</div>
            <div className="text-2xl font-bold mt-1">{stats.totalCalls}</div>
          </Card>
          <Card className="p-4 border border-border bg-card rounded-xl">
            <div className="text-[11px] font-mono text-muted-foreground uppercase">Last 24h</div>
            <div className="text-2xl font-bold mt-1">{stats.calls24h}</div>
          </Card>
          <Card className="p-4 border border-border bg-card rounded-xl">
            <div className="text-[11px] font-mono text-muted-foreground uppercase">Errors / Denied</div>
            <div className="text-2xl font-bold mt-1 text-rose-400">{stats.errorCalls}</div>
          </Card>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-2 border-b border-border pb-3">
          <button
            type="button"
            onClick={() => setActiveTab("keys")}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-mono uppercase tracking-wider rounded-lg border transition-colors ${
              activeTab === "keys"
                ? "border-primary bg-primary/10 text-primary font-semibold"
                : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            MCP Keys ({tokens.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("logs")}
            className={`inline-flex items-center gap-2 px-4 py-2 text-xs font-mono uppercase tracking-wider rounded-lg border transition-colors ${
              activeTab === "logs"
                ? "border-primary bg-primary/10 text-primary font-semibold"
                : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            <ScrollText className="w-3.5 h-3.5" />
            All Logs ({stats.totalCalls})
          </button>
        </div>

        {/* TAB 1: ALL MCP KEYS */}
        {activeTab === "keys" && (
          <Card className="border border-border bg-card rounded-xl overflow-hidden w-full">
            {/* Filters Bar */}
            <div className="p-4 border-b border-border flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                  <Input
                    value={keySearch}
                    onChange={(e) => setKeySearch(e.target.value)}
                    placeholder="Search user, key name, prefix..."
                    className="h-8 pl-8 text-xs w-60"
                  />
                </div>
                {(["all", "active", "deactivated"] as const).map((st) => (
                  <Button
                    key={st}
                    size="sm"
                    variant={keyStatusFilter === st ? "default" : "outline"}
                    className="h-8 text-xs uppercase font-mono"
                    onClick={() => setKeyStatusFilter(st)}
                  >
                    {st}
                  </Button>
                ))}
              </div>

              {/* Date Range Picker */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1 text-muted-foreground font-mono text-[11px]">
                  <Calendar className="w-3.5 h-3.5" /> Date:
                </span>
                <Input
                  type="date"
                  value={keyDateFrom}
                  onChange={(e) => setKeyDateFrom(e.target.value)}
                  className="h-8 text-xs font-mono w-36"
                />
                <span className="text-muted-foreground">to</span>
                <Input
                  type="date"
                  value={keyDateTo}
                  onChange={(e) => setKeyDateTo(e.target.value)}
                  className="h-8 text-xs font-mono w-36"
                />
                {(keyDateFrom || keyDateTo) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    onClick={() => {
                      setKeyDateFrom("");
                      setKeyDateTo("");
                    }}
                  >
                    <X className="w-3.5 h-3.5" />
                  </Button>
                )}
              </div>
            </div>

            {filteredTokens.length === 0 ? (
              <div className="p-10 text-center text-xs text-muted-foreground">
                No MCP keys match the selected filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-muted/30 border-b border-border font-mono text-[11px] uppercase text-muted-foreground">
                    <tr>
                      <th className="px-5 py-3 font-medium">User</th>
                      <th className="px-5 py-3 font-medium">Key Name / Prefix</th>
                      <th className="px-5 py-3 font-medium">Status</th>
                      <th className="px-5 py-3 font-medium">Destructive</th>
                      <th className="px-5 py-3 font-medium">Created</th>
                      <th className="px-5 py-3 font-medium">Last Used</th>
                      <th className="px-5 py-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredTokens.map((t) => {
                      const isDeactivated = Boolean(t.revokedAt);
                      return (
                        <tr
                          key={t.id}
                          className={isDeactivated ? "opacity-70 bg-muted/10" : "hover:bg-muted/20"}
                        >
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <div className="font-medium text-foreground">{t.userName}</div>
                            <div className="font-mono text-[10px] text-muted-foreground">
                              {t.userEmail} ({t.userRole})
                            </div>
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <div className="font-medium text-foreground">{t.label}</div>
                            <div className="font-mono text-[11px] text-muted-foreground">{t.prefix}••••••••</div>
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                                isDeactivated
                                  ? "bg-muted text-muted-foreground"
                                  : "bg-emerald-500/10 text-emerald-400"
                              }`}
                            >
                              {isDeactivated ? "Deactivated" : "Active"}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <Switch
                              checked={t.allowDestructive}
                              onCheckedChange={(v) => void toggleDestructive(t.id, v)}
                            />
                          </td>
                          <td className="px-5 py-3.5 font-mono text-muted-foreground whitespace-nowrap">
                            {new Date(t.createdAt).toLocaleString()}
                          </td>
                          <td className="px-5 py-3.5 font-mono text-muted-foreground whitespace-nowrap">
                            {t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : "Never"}
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => openLogsForToken(t)}
                              >
                                <ScrollText className="w-3 h-3 mr-1" /> Logs
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={() => void toggleActive(t.id, isDeactivated)}
                              >
                                {isDeactivated ? (
                                  <>
                                    <Power className="w-3 h-3 mr-1 text-emerald-400" /> Activate
                                  </>
                                ) : (
                                  <>
                                    <PowerOff className="w-3 h-3 mr-1 text-amber-400" /> Deactivate
                                  </>
                                )}
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                className="h-7 text-xs"
                                onClick={() => void deleteToken(t.id)}
                              >
                                <Trash2 className="w-3 h-3 mr-1" /> Delete
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {/* TAB 2: FULL-PAGE ALL MCP REQUEST & REPLY LOGS */}
        {activeTab === "logs" && (
          <Card className="border border-border bg-card rounded-xl overflow-hidden w-full">
            <div className="p-4 border-b border-border flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
                  <Input
                    value={logSearch}
                    onChange={(e) => setLogSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void loadOverview();
                    }}
                    placeholder="Filter tool, email, device, key..."
                    className="h-8 pl-8 text-xs w-60"
                  />
                </div>
                <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => void loadOverview()}>
                  Search
                </Button>
                {(["all", "ok", "error"] as const).map((st) => (
                  <Button
                    key={st}
                    size="sm"
                    variant={logStatusFilter === st ? "default" : "outline"}
                    className="h-8 text-xs uppercase font-mono"
                    onClick={() => setLogStatusFilter(st)}
                  >
                    {st}
                  </Button>
                ))}
                {logTokenFilter && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-primary/10 border border-primary/20 text-primary text-xs font-mono">
                    Key: {logTokenFilter.label}
                    <button
                      type="button"
                      onClick={() => setLogTokenFilter(null)}
                      className="hover:text-foreground"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                )}
              </div>

              {/* Date Range Picker */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1 text-muted-foreground font-mono text-[11px]">
                  <Calendar className="w-3.5 h-3.5" /> Date:
                </span>
                <Input
                  type="date"
                  value={logDateFrom}
                  onChange={(e) => setLogDateFrom(e.target.value)}
                  className="h-8 text-xs font-mono w-36"
                />
                <span className="text-muted-foreground">to</span>
                <Input
                  type="date"
                  value={logDateTo}
                  onChange={(e) => setLogDateTo(e.target.value)}
                  className="h-8 text-xs font-mono w-36"
                />
                {(logDateFrom || logDateTo) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    onClick={() => {
                      setLogDateFrom("");
                      setLogDateTo("");
                    }}
                  >
                    <X className="w-3.5 h-3.5" />
                  </Button>
                )}
              </div>
            </div>

            {logs.length === 0 ? (
              <div className="p-12 text-center text-xs text-muted-foreground">
                No MCP request or reply logs found for the selected filters.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {logs.map((log) => {
                  const open = expandedId === log._id;
                  return (
                    <div key={log._id} className="bg-card">
                      <button
                        type="button"
                        onClick={() => setExpandedId(open ? null : log._id)}
                        className="w-full flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 text-left text-xs hover:bg-muted/20 transition-colors"
                      >
                        <div className="flex flex-wrap items-center gap-2 font-mono">
                          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] uppercase ${
                              log.status === "ok"
                                ? "bg-emerald-500/10 text-emerald-400"
                                : "bg-rose-500/10 text-rose-400"
                            }`}
                          >
                            {log.status}
                          </span>
                          <span className="font-semibold text-foreground">{log.toolName}</span>
                          <span className="text-muted-foreground">{log.userEmail || log.userId}</span>
                          {log.tokenLabel && (
                            <span className="px-1.5 py-0.5 rounded bg-muted/50 text-[10px]">
                              Key: {log.tokenLabel}
                            </span>
                          )}
                          {log.deviceId && (
                            <span className="px-1.5 py-0.5 rounded bg-muted text-[10px]">{log.deviceId}</span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {log.transport || "http"} • {log.durationMs ?? 0}ms •{" "}
                          {new Date(log.createdAt).toLocaleString()}
                        </div>
                      </button>
                      {open && (
                        <div className="px-5 py-4 border-t border-border bg-muted/10 grid grid-cols-1 lg:grid-cols-2 gap-4 text-[11px] font-mono">
                          <div>
                            <div className="text-muted-foreground mb-1.5">Request Args:</div>
                            <pre className="p-3 rounded-lg bg-background border border-border overflow-x-auto max-h-72">
                              {JSON.stringify(log.requestArgs ?? {}, null, 2)}
                            </pre>
                          </div>
                          <div>
                            <div className="text-muted-foreground mb-1.5">Full Reply / Response:</div>
                            <pre className="p-3 rounded-lg bg-background border border-border overflow-x-auto max-h-72 whitespace-pre-wrap break-all">
                              {typeof log.responsePayload === "string"
                                ? log.responsePayload
                                : JSON.stringify(log.responsePayload ?? log.errorMessage ?? null, null, 2)}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        )}
      </main>
    </div>
  );
}
