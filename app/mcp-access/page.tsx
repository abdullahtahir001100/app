"use client";

import { useEffect, useState } from "react";
import { AppSidebar } from "@/components/app-sidebar";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Cpu,
  KeyRound,
  Copy,
  Check,
  Trash2,
  RefreshCw,
  Clock,
  Plus,
  X,
  ShieldCheck,
  ChevronDown,
  ChevronRight,
} from "lucide-react";

type McpTokenRow = {
  id: string;
  label: string;
  prefix: string;
  token?: string | null;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
  expiresAt?: string | null;
  createdAt?: string;
};

const EXPIRY_PRESETS: Array<{ label: string; days: number | null }> = [
  { label: "7 Days", days: 7 },
  { label: "30 Days", days: 30 },
  { label: "90 Days", days: 90 },
  { label: "1 Year", days: 365 },
  { label: "No Expiration", days: null },
];

function formatExpiry(expiresAt?: string | null): string {
  if (!expiresAt) return "Never expires";
  const ts = new Date(expiresAt).getTime();
  if (Number.isNaN(ts)) return "Never expires";
  const diffDays = Math.ceil((ts - Date.now()) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return "Expired";
  return `${new Date(expiresAt).toLocaleDateString()} (${diffDays}d left)`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.top = "-9999px";
    el.style.left = "-9999px";
    document.body.appendChild(el);
    el.focus();
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export default function UserMcpPage() {
  const [tokens, setTokens] = useState<McpTokenRow[]>([]);
  const [loading, setLoading] = useState(false);

  // Create Modal State
  const [showModal, setShowModal] = useState(false);
  const [label, setLabel] = useState("My MCP Key");
  const [expiryDays, setExpiryDays] = useState<number | null>(30);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Newly created secret shown inside modal
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [createdExpiresAt, setCreatedExpiresAt] = useState<string | null>(null);
  const [showConfigInModal, setShowConfigInModal] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedConfig, setCopiedConfig] = useState(false);
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null);

  const loadTokens = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/mcp/tokens", { credentials: "include" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setTokens(Array.isArray(data.tokens) ? data.tokens : []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTokens();
  }, []);

  const openCreateModal = () => {
    setError(null);
    setCreatedSecret(null);
    setCreatedExpiresAt(null);
    setShowConfigInModal(false);
    setCopiedKey(false);
    setCopiedConfig(false);
    setLabel("My MCP Key");
    setExpiryDays(30);
    setShowModal(true);
  };

  const handleGenerate = async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/mcp/tokens", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: label.trim() || "My MCP Key",
          expiresInDays: expiryDays,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.message || "Failed to generate MCP key.");
        return;
      }
      setCreatedSecret(data.token || null);
      setCreatedExpiresAt(data.record?.expiresAt || null);
      await loadTokens();
    } catch (e: any) {
      setError(e?.message || "Network error while generating MCP key.");
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (id: string) => {
    await fetch(`/api/mcp/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
      credentials: "include",
    }).catch(() => {});
    await loadTokens();
  };

  const copyRowKey = async (row: McpTokenRow) => {
    const text = row.token || row.prefix;
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedRowId(row.id);
      setTimeout(() => setCopiedRowId((cur) => (cur === row.id ? null : cur)), 2000);
    }
  };

  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://192.168.100.29:3000";
  const snippet = createdSecret
    ? JSON.stringify(
        {
          mcpServers: {
            zenvora: {
              url: `${origin}/mcp`,
              headers: {
                Authorization: `Bearer ${createdSecret}`,
              },
            },
          },
        },
        null,
        2
      )
    : "";

  return (
    <div className="min-h-screen bg-background text-foreground flex">
      <AppSidebar />
      <main className="sidebar-aware-main flex-1 min-w-0 w-full p-4 md:p-8 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl border border-border bg-card">
              <Cpu className="w-6 h-6 text-primary" />
            </div>
            <div>
              <h1 className="text-2xl font-display tracking-tight">MCP Keys</h1>
              <p className="text-xs text-muted-foreground">
                Endpoint: <code className="font-mono">{origin}/mcp</code> • Permissions sync automatically from your account.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void loadTokens()} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
            <Button size="sm" onClick={openCreateModal}>
              <Plus className="w-4 h-4 mr-1.5" />
              Create MCP Key
            </Button>
          </div>
        </div>

        <Card className="border border-border bg-card rounded-xl overflow-hidden w-full">
          <div className="px-6 py-4 border-b border-border flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-primary" />
              <h2 className="text-sm font-semibold">Your MCP Keys ({tokens.length})</h2>
            </div>
            <span className="text-[11px] text-muted-foreground">
              Hover over a key to reveal it, click to copy.
            </span>
          </div>

          {tokens.length === 0 ? (
            <div className="p-12 text-center space-y-3">
              <p className="text-sm text-muted-foreground">No MCP keys yet.</p>
              <Button size="sm" onClick={openCreateModal}>
                <Plus className="w-4 h-4 mr-1.5" />
                Create MCP Key
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/30 border-b border-border font-mono text-[11px] uppercase text-muted-foreground">
                  <tr>
                    <th className="px-6 py-3 font-medium">Name</th>
                    <th className="px-6 py-3 font-medium">Key (Hover to view • Click to copy)</th>
                    <th className="px-6 py-3 font-medium">Status</th>
                    <th className="px-6 py-3 font-medium">Expires</th>
                    <th className="px-6 py-3 font-medium">Created</th>
                    <th className="px-6 py-3 font-medium">Last Used</th>
                    <th className="px-6 py-3 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {tokens.map((t) => {
                    const isDeactivated = Boolean(t.revokedAt);
                    const isExpired =
                      !isDeactivated && t.expiresAt && new Date(t.expiresAt).getTime() < Date.now();
                    const isCopied = copiedRowId === t.id;
                    const displayKey = t.token || (t.prefix ? `${t.prefix}••••••••` : "zmcp_••••••••");
                    return (
                      <tr
                        key={t.id}
                        className={isDeactivated || isExpired ? "opacity-60 bg-muted/10" : "hover:bg-muted/20"}
                      >
                        <td className="px-6 py-3.5 font-medium text-foreground whitespace-nowrap">
                          {t.label}
                        </td>
                        <td className="px-6 py-3.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => void copyRowKey(t)}
                            title="Hover to reveal • Click to copy"
                            className="group w-64 inline-flex items-center justify-between gap-2 px-2.5 py-1 rounded-md border border-border bg-muted/30 hover:bg-muted/60 transition-colors font-mono text-[11px] cursor-pointer overflow-hidden"
                          >
                            <span className="flex-1 min-w-0 truncate text-left inline group-hover:hidden tracking-wider text-muted-foreground">
                              zv_mcp_••••••••••••••••••••
                            </span>
                            <span className="flex-1 min-w-0 truncate text-left hidden group-hover:inline text-foreground select-all">
                              {displayKey}
                            </span>
                            {isCopied ? (
                              <Check className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5 shrink-0 text-muted-foreground opacity-70 group-hover:opacity-100" />
                            )}
                          </button>
                        </td>
                        <td className="px-6 py-3.5 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                              isDeactivated || isExpired
                                ? "bg-muted text-muted-foreground"
                                : "bg-emerald-500/10 text-emerald-400"
                            }`}
                          >
                            {isDeactivated ? "Deactivated" : isExpired ? "Expired" : "Active"}
                          </span>
                        </td>
                        <td className="px-6 py-3.5 font-mono text-muted-foreground whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" /> {formatExpiry(t.expiresAt)}
                          </span>
                        </td>
                        <td className="px-6 py-3.5 font-mono text-muted-foreground whitespace-nowrap">
                          {t.createdAt ? new Date(t.createdAt).toLocaleString() : "—"}
                        </td>
                        <td className="px-6 py-3.5 font-mono text-muted-foreground whitespace-nowrap">
                          {t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : "Never"}
                        </td>
                        <td className="px-6 py-3.5 text-right whitespace-nowrap">
                          <Button
                            size="sm"
                            variant="destructive"
                            className="h-7 text-xs"
                            onClick={() => void handleDelete(t.id)}
                          >
                            <Trash2 className="w-3 h-3 mr-1" /> Delete
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </main>

      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm p-4">
          <Card className="w-full max-w-md bg-card border border-border rounded-2xl shadow-2xl p-6 relative space-y-5">
            <button
              type="button"
              onClick={() => setShowModal(false)}
              className="absolute top-4 right-4 p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground"
            >
              <X className="w-4 h-4" />
            </button>

            {!createdSecret ? (
              <>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-primary/10 border border-primary/20 text-primary">
                    <KeyRound className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-semibold">Create a new MCP key</h3>
                    <p className="text-xs text-muted-foreground">
                      Previous active key will be deactivated automatically.
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                    Name your key
                  </Label>
                  <Input
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="My MCP Key"
                    className="h-9 text-xs font-mono"
                  />
                </div>

                <div className="space-y-2">
                  <Label className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                    Accessible Duration (Expiration)
                  </Label>
                  <div className="grid grid-cols-3 gap-2">
                    {EXPIRY_PRESETS.map((preset) => {
                      const active = expiryDays === preset.days;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => setExpiryDays(preset.days)}
                          className={`px-2.5 py-2 rounded-lg text-xs font-mono border transition-colors ${
                            active
                              ? "border-primary bg-primary/10 text-primary font-semibold"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {error && (
                  <div className="p-2.5 rounded-lg text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400">
                    {error}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
                  <Button variant="outline" size="sm" onClick={() => setShowModal(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" disabled={creating} onClick={() => void handleGenerate()}>
                    {creating ? "Creating…" : "Create key"}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400">
                    <ShieldCheck className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-semibold">API key created</h3>
                    <p className="text-xs text-muted-foreground font-mono">
                      {formatExpiry(createdExpiresAt)}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                    Your MCP Key
                  </Label>
                  <div className="flex items-center gap-2 p-2 rounded-xl border border-border bg-muted/30">
                    <code className="flex-1 font-mono text-xs truncate px-1 select-all">
                      {createdSecret}
                    </code>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 px-2.5 text-xs shrink-0"
                      onClick={async () => {
                        if (await copyToClipboard(createdSecret)) {
                          setCopiedKey(true);
                          setTimeout(() => setCopiedKey(false), 2000);
                        }
                      }}
                    >
                      {copiedKey ? <Check className="w-3.5 h-3.5 mr-1 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
                      {copiedKey ? "Copied" : "Copy"}
                    </Button>
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-muted/20 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowConfigInModal((v) => !v)}
                    className="w-full flex items-center justify-between px-3 py-2.5 text-xs font-medium hover:bg-muted/30 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {showConfigInModal ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                      Client JSON Config
                    </span>
                    <span
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (await copyToClipboard(snippet)) {
                          setCopiedConfig(true);
                          setTimeout(() => setCopiedConfig(false), 2000);
                        }
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-primary hover:underline"
                    >
                      {copiedConfig ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      {copiedConfig ? "Copied JSON" : "Copy JSON"}
                    </span>
                  </button>
                  {showConfigInModal && (
                    <pre className="p-3 border-t border-border bg-background font-mono text-[11px] overflow-x-auto max-h-40">
                      {snippet}
                    </pre>
                  )}
                </div>

                <div className="flex justify-end pt-2 border-t border-border">
                  <Button size="sm" onClick={() => setShowModal(false)}>
                    Done
                  </Button>
                </div>
              </>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
