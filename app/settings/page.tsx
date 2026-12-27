"use client";

import { FormEvent, useEffect, useState, useMemo } from "react";
import { AppSidebar } from "@/components/app-sidebar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { alertFromApi, alertMsg, Z } from "@/lib/messages";
import {
  Copy,
  KeyRound,
  RefreshCw,
  Save,
  Shield,
  Database,
  Cloud,
  Cpu,
  Network,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Bot,
  Activity,
  Radio,
  Server,
  Zap,
  ArrowRightLeft,
  Check,
  XCircle,
  ShieldAlert,
  Wifi,
  Sliders,
  Link2,
  Eye,
  EyeOff,
  Lock,
  Sparkles,
  BrainCircuit,
  Mic,
  Volume2,
  Trash2,
} from "lucide-react";
import { useFeatureAccess } from "@/hooks/use-feature-access";
import { PremiumGate } from "@/components/premium-card";
import {
  useApiConfig,
  PROVIDER_OPTIONS,
  type ProviderKey,
} from "@/hooks/use-api-config";
import { gatewayClient } from "@/lib/gateway-client";
import {
  getPreferredMediaTransport,
  setPreferredMediaTransport,
  type MediaTransport,
} from "@/lib/media-transport";

type PairingState = {
  pairingToken: string;
  pairingUserId: string;
};

type DbProviderKey = "mongo" | "mysql";
type MysqlConfigMode = "params" | "uri";

type IntegrationVariables = {
  activeDbProvider: DbProviderKey;
  mongodbUri: string;
  mysqlMode: MysqlConfigMode;
  mysqlUri: string;
  mysqlHost: string;
  mysqlPort: string;
  mysqlDatabase: string;
  mysqlUser: string;
  mysqlPassword: string;
  cloudinaryCloudName: string;
  cloudinaryApiKey: string;
  cloudinaryApiSecret: string;
  gatewayUrl: string;
  directLanPreferred: boolean;
};

const DEFAULT_INTEGRATION_VARS: IntegrationVariables = {
  activeDbProvider: "mongo",
  mongodbUri: "",
  mysqlMode: "params",
  mysqlUri: "",
  mysqlHost: "127.0.0.1",
  mysqlPort: "3306",
  mysqlDatabase: "",
  mysqlUser: "root",
  mysqlPassword: "",
  cloudinaryCloudName: "",
  cloudinaryApiKey: "",
  cloudinaryApiSecret: "",
  gatewayUrl: "",
  directLanPreferred: true,
};

type TabKey = "pairing" | "network" | "integrations" | "ai" | "diagnostics";

function isWeakCode(code: string): boolean {
  if (!/^\d{6}$/.test(code)) return true;
  if (/^(\d)\1{5}$/.test(code)) return true;
  const asc = "0123456789012345";
  const desc = "9876543210987654";
  if (asc.includes(code) || desc.includes(code)) return true;
  if (/^(\d)\1\1(\d)\2\2$/.test(code)) return true;
  if (/^(\d{3})\1$/.test(code)) return true;
  if (/^(\d{2})\1\1$/.test(code)) return true;
  const uniqueDigits = new Set(code.split("")).size;
  return uniqueDigits < 4;
}

export default function SettingsPage() {
  const customDbAccess = useFeatureAccess("settings.custom_db");
  const aiAccess = useFeatureAccess("settings.ai");
  const [activeTab, setActiveTab] = useState<TabKey>("pairing");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [bindingAi, setBindingAi] = useState(false);
  const [aiBindingStatus, setAiBindingStatus] = useState<string | null>(null);
  const [runningDiagnostics, setRunningDiagnostics] = useState(false);
  const [runningAutoRecover, setRunningAutoRecover] = useState(false);
  const [diagResult, setDiagResult] = useState<any>(null);
  const [error, setError] = useState("");
  const [successMsg, setSuccessMsg] = useState("");

  const [pairing, setPairing] = useState<PairingState>({
    pairingToken: "",
    pairingUserId: "",
  });
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");

  // Media Transport mode (WSS vs TCP)
  const [mediaTransport, setMediaTransportState] = useState<MediaTransport>(() => {
    if (typeof window !== "undefined") {
      return getPreferredMediaTransport();
    }
    return "wss";
  });

  // Integrated Variables (MongoDB, Cloudinary, Network)
  const [vars, setVars] = useState<IntegrationVariables>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = localStorage.getItem("zenvora-workspace-variables");
        if (saved) return { ...DEFAULT_INTEGRATION_VARS, ...JSON.parse(saved) };
      } catch (_) { }
    }
    return DEFAULT_INTEGRATION_VARS;
  });

  // Inline Test States (AI, MongoDB, Cloudinary)
  const [testingAiKey, setTestingAiKey] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    success: boolean;
    provider?: string;
    message?: string;
    error?: string;
    latencyMs?: number;
    model?: string;
  } | null>(null);

  const [testingMongo, setTestingMongo] = useState(false);
  const [mongoTestResult, setMongoTestResult] = useState<{
    success: boolean;
    message?: string;
    error?: string;
    latencyMs?: number;
    dbName?: string;
  } | null>(null);

  const [testingMysql, setTestingMysql] = useState(false);
  const [showMysqlPass, setShowMysqlPass] = useState(false);
  const [showMysqlUri, setShowMysqlUri] = useState(false);
  const [mysqlTestResult, setMysqlTestResult] = useState<{
    success: boolean;
    message?: string;
    error?: string;
    latencyMs?: number;
    version?: string;
    dbName?: string;
  } | null>(null);

  const buildMysqlUriStr = (v: {
    mysqlUser?: string;
    mysqlPassword?: string;
    mysqlHost?: string;
    mysqlPort?: string;
    mysqlDatabase?: string;
  }): string => {
    const user = v.mysqlUser || "";
    const password = v.mysqlPassword || "";
    const host = v.mysqlHost || "127.0.0.1";
    const port = v.mysqlPort || "3306";
    const database = v.mysqlDatabase || "";

    const auth = user ? `${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ""}@` : "";
    const db = database ? `/${encodeURIComponent(database)}` : "";
    return `mysql://${auth}${host}:${port}${db}`;
  };

  const parseUriToParams = (uri: string) => {
    if (!uri) return null;
    const raw = uri.trim();
    if (!raw) return null;

    // 1. Support ADO.NET / Azure connection string format
    // e.g. Server=tcp:ne-az-sql-serv1.database.windows.net,1433;Initial Catalog=dhodn6pdjcyqw98;User ID=...;Password=...
    if (/Server=/i.test(raw) || /Data Source=/i.test(raw) || /Initial Catalog=/i.test(raw)) {
      const parts = raw.split(";").map((p) => p.trim()).filter(Boolean);
      const kv: Record<string, string> = {};
      for (const p of parts) {
        const eq = p.indexOf("=");
        if (eq > 0) {
          kv[p.substring(0, eq).trim().toLowerCase()] = p.substring(eq + 1).trim();
        }
      }
      let server = (kv["server"] || kv["data source"] || "").replace(/^tcp:/i, "");
      let host = server;
      let port = "3306";
      if (server.includes(",")) {
        const [h, pt] = server.split(",");
        host = h.trim();
        port = pt.trim() || "3306";
      } else if (server.includes(":")) {
        const [h, pt] = server.split(":");
        host = h.trim();
        port = pt.trim() || "3306";
      }
      return {
        host: host.replace(/^tcp:/i, "").replace(/(\.(?:net|com|org|io|dev|cloud|windows\.net|azure\.com))127\.0\.0\.1$/i, "$1"),
        port,
        database: kv["initial catalog"] || kv["database"] || "",
        user: kv["user id"] || kv["uid"] || kv["user"] || "root",
        password: kv["password"] || kv["pwd"] || "",
      };
    }

    try {
      const normalized = raw.startsWith("mysql://") ? raw : `mysql://${raw}`;
      const url = new URL(normalized);
      const host = (url.hostname || "127.0.0.1")
        .replace(/^tcp:/i, "")
        .replace(/(\.(?:net|com|org|io|dev|cloud|windows\.net|azure\.com))127\.0\.0\.1$/i, "$1");
      return {
        host,
        port: url.port || "3306",
        user: url.username ? decodeURIComponent(url.username) : "root",
        password: url.password ? decodeURIComponent(url.password) : "",
        database: url.pathname ? decodeURIComponent(url.pathname.replace(/^\//, "")) : "",
      };
    } catch {
      return null;
    }
  };

  const [testingCloudinary, setTestingCloudinary] = useState(false);
  const [cloudinaryTestResult, setCloudinaryTestResult] = useState<{
    success: boolean;
    message?: string;
    error?: string;
    latencyMs?: number;
  } | null>(null);

  // Gateway Probe & Shift state
  const [testingGateway, setTestingGateway] = useState(false);
  const [gatewayProbeResult, setGatewayProbeResult] = useState<{
    browserLive?: boolean;
    browserRtt?: number;
    agentLive?: boolean;
    agentRtt?: number;
    agentMsg?: string;
    endpoint?: string;
    error?: string;
  } | null>(null);
  const [shiftingGateway, setShiftingGateway] = useState(false);
  const [shiftResultMsg, setShiftResultMsg] = useState("");

  // Centralized AI Multi-Provider Config
  const {
    config: apiConfig,
    activeProvider,
    setActiveProvider,
    setProviderApiKey,
    setProviderModel,
  } = useApiConfig("ops");

  const [selectedAiProvider, setSelectedAiProvider] = useState<ProviderKey>(
    apiConfig.activeProvider || "gemini"
  );

  // AI Auto-Pilot & 2GB Memory State
  const [autoPilotEnabled, setAutoPilotEnabled] = useState(false);
  const [autoPilotEngine, setAutoPilotEngine] = useState<"hybrid" | "openclaw">("hybrid");
  const [lowBandwidthVoice, setLowBandwidthVoice] = useState(true);
  const [voiceMimicryEnabled, setVoiceMimicryEnabled] = useState(true);
  const [memoryStats, setMemoryStats] = useState<{
    usedMB: string;
    maxGB: number;
    percentUsed: number;
    totalConversations: number;
    totalTasks: number;
    currentMood: string;
    preferredLanguage: string;
  }>({
    usedMB: "0.08",
    maxGB: 2,
    percentUsed: 0.01,
    totalConversations: 4,
    totalTasks: 2,
    currentMood: "focused",
    preferredLanguage: "Urdu / English",
  });

  // Dynamic Models State (Loaded from API per company)
  const [dynamicModels, setDynamicModels] = useState<Record<string, string[]>>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = localStorage.getItem("zenvora-dynamic-ai-models");
        if (saved) return JSON.parse(saved);
      } catch {}
    }
    return {};
  });
  const [fetchingModels, setFetchingModels] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);

  const fetchLiveModelsForProvider = async () => {
    if (!activeProviderConfig?.apiKey?.trim()) {
      setError("Please enter an API key for " + (activeProviderConfig?.label || selectedAiProvider) + " before fetching live models.");
      return;
    }
    setFetchingModels(true);
    setError("");
    try {
      const res = await safeFetchJson("/api/ai-pilot/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: selectedAiProvider,
          apiKey: activeProviderConfig.apiKey.trim(),
        }),
      });
      if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
        setDynamicModels((prev) => {
          const next = { ...prev, [selectedAiProvider]: res.models };
          if (typeof window !== "undefined") {
            localStorage.setItem("zenvora-dynamic-ai-models", JSON.stringify(next));
          }
          return next;
        });
        setSuccessMsg(`✓ Successfully fetched ${res.models.length} live models from ${activeProviderConfig.label}!`);
      } else {
        setError(res.error || "Could not retrieve models from provider API.");
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setError("Error fetching models: " + msg);
    } finally {
      setFetchingModels(false);
    }
  };

  const refreshMemoryStats = async () => {
    try {
      const res = await fetch("/api/ai-pilot/memory");
      const data = await res.json();
      if (data.ok && data.stats) {
        setMemoryStats(data.stats);
      }
    } catch {}
  };

  const handleClearMemory = async () => {
    try {
      const res = await fetch("/api/ai-pilot/memory/clear", { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        toast.success("AI long-term memory & context cleared successfully");
        void refreshMemoryStats();
      }
    } catch {
      toast.error("Failed to clear memory");
    }
  };

  useEffect(() => {
    void refreshMemoryStats();
  }, []);

  const safeFetchJson = async (url: string, options: RequestInit = {}) => {
    try {
      const res = await fetch(url, {
        ...options,
        credentials: "include",
      });
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!data) {
        data = {
          success: false,
          error: text || (res.statusText ? `HTTP ${res.status}: ${res.statusText}` : "Empty response from server."),
        };
      }
      return data;
    } catch (fetchErr) {
      const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      return {
        success: false,
        error: `Request failed: ${msg}`,
      };
    }
  };

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const data = await safeFetchJson("/api/auth/session", { cache: "no-store" });
      if (!data?.authenticated) {
        setError(data?.message || "Could not load settings.");
        return;
      }
      setName(String(data.user?.name || ""));
      setEmail(String(data.user?.email || ""));
      setPairing({
        pairingToken: String(data.user?.pairingToken || ""),
        pairingUserId: String(data.user?.pairingUserId || ""),
      });

      // Keep custom dual-system DB & Cloudinary inputs empty by default so owner .env credentials are never pre-filled.
      try {
        const dbData = await safeFetchJson("/api/integrations/db-config");
        if (dbData?.success) {
          setVars((prev) => ({
            ...prev,
            activeDbProvider: dbData.activeProvider === "mysql" ? "mysql" : "mongo",
            mysqlMode: (prev.mysqlMode || dbData.mysqlMode || "params") as MysqlConfigMode,
          }));
        }
      } catch (_) { }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load settings.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const copyValue = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      alertMsg(Z.COMMAND_COPIED, `${label} copied`);
    } catch {
      alertMsg(Z.COPY_FAILED);
    }
  };

  const isTokenWeak = useMemo(() => {
    return pairing.pairingToken ? isWeakCode(pairing.pairingToken) : false;
  }, [pairing.pairingToken]);

  const savePairing = async (event: FormEvent) => {
    event.preventDefault();
    if (isTokenWeak) {
      setError("Pairing token is too weak. Please use a high-entropy code or click Rotate.");
      return;
    }
    setSaving(true);
    setError("");
    setSuccessMsg("");
    try {
      const data = await safeFetchJson("/api/auth/pairing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pairing),
      });
      if (!data?.success) {
        setError(data?.message || data?.error || "Could not update pairing credentials.");
        alertFromApi(data, Z.UPDATE_FAILED);
        return;
      }
      setPairing({
        pairingToken: String(data.user?.pairingToken || pairing.pairingToken),
        pairingUserId: String(data.user?.pairingUserId || pairing.pairingUserId),
      });
      setSuccessMsg("Pairing credentials saved successfully.");
      alertMsg(Z.PAIRING_UPDATED);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update pairing credentials.");
    } finally {
      setSaving(false);
    }
  };

  const rotatePairing = async () => {
    setRotating(true);
    setError("");
    setSuccessMsg("");
    try {
      const data = await safeFetchJson("/api/auth/pairing/rotate", {
        method: "POST",
      });
      if (!data?.success) {
        setError(data?.message || data?.error || "Could not rotate pairing credentials.");
        alertFromApi(data, Z.UPDATE_FAILED);
        return;
      }
      setPairing({
        pairingToken: String(data.user?.pairingToken || ""),
        pairingUserId: String(data.user?.pairingUserId || ""),
      });
      setSuccessMsg("High-entropy pairing token generated successfully.");
      alertMsg(Z.PAIRING_ROTATED);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rotate pairing credentials.");
    } finally {
      setRotating(false);
    }
  };

  const saveVariables = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    setSuccessMsg("");
    try {
      localStorage.setItem("zenvora-workspace-variables", JSON.stringify(vars));
      // Persist active database provider and credentials to server
      await safeFetchJson("/api/integrations/db-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: vars.activeDbProvider,
          mongodbUri: vars.mongodbUri,
          mysqlMode: vars.mysqlMode,
          mysqlUri: vars.mysqlUri,
          mysqlHost: vars.mysqlHost,
          mysqlPort: vars.mysqlPort,
          mysqlDatabase: vars.mysqlDatabase,
          mysqlUser: vars.mysqlUser,
          mysqlPassword: vars.mysqlPassword,
        }),
      });

      // Persist Cloudinary credentials to server if provided
      if (vars.cloudinaryCloudName) {
        await safeFetchJson("/api/integrations/cloudinary-config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            cloudName: vars.cloudinaryCloudName,
            apiKey: vars.cloudinaryApiKey,
            apiSecret: vars.cloudinaryApiSecret,
          }),
        });
      }

      setSuccessMsg(`Database provider (${vars.activeDbProvider.toUpperCase()}) & integration variables saved.`);
      setTimeout(() => setSuccessMsg(""), 3000);
    } catch (err) {
      setError("Failed to save variables locally.");
    } finally {
      setSaving(false);
    }
  };

  const switchTransport = (next: MediaTransport) => {
    setMediaTransportState(next);
    setPreferredMediaTransport(next);
    if (typeof gatewayClient?.broadcast === "function") {
      gatewayClient.broadcast({
        action: "SET_PREFERRED_MEDIA_TRANSPORT",
        transport: next,
        preferredMediaTransport: next,
      });
    }
    alertMsg("Transport Mode Updated", `Preferred media transport set to ${next.toUpperCase()}`);
  };

  const runAiTest = async () => {
    if (!activeProviderConfig?.apiKey?.trim()) {
      setError("Please enter an API key for " + activeProviderConfig?.label + " before testing.");
      return;
    }
    setTestingAiKey(true);
    setAiTestResult(null);
    setError("");
    try {
      const data = await safeFetchJson("/api/integrations/test-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: selectedAiProvider,
          apiKey: activeProviderConfig.apiKey.trim(),
          model: activeProviderConfig.model,
        }),
      });
      setAiTestResult(data);
      if (data.success) {
        if (Array.isArray(data.models) && data.models.length > 0) {
          setDynamicModels((prev) => {
            const next = { ...prev, [selectedAiProvider]: data.models };
            if (typeof window !== "undefined") {
              localStorage.setItem("zenvora-dynamic-ai-models", JSON.stringify(next));
            }
            return next;
          });
        }
        setSuccessMsg(data.message || "AI API Key verified successfully!");
      } else {
        setError(data.error || "AI API Key verification failed.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAiTestResult({ success: false, error: msg });
      setError("Network error testing AI API key: " + msg);
    } finally {
      setTestingAiKey(false);
    }
  };

  const runMongoTest = async () => {
    if (!vars.mongodbUri?.trim()) {
      setError("Please enter a MongoDB Connection URI before testing.");
      return;
    }
    setTestingMongo(true);
    setMongoTestResult(null);
    setError("");
    try {
      const data = await safeFetchJson("/api/integrations/test-mongo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mongodbUri: vars.mongodbUri.trim() }),
      });
      setMongoTestResult(data);
      if (data.success) {
        setSuccessMsg(data.message || "MongoDB connection succeeded!");
      } else {
        setError(data.error || "MongoDB connection test failed.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setMongoTestResult({ success: false, error: msg });
      setError("Network error testing MongoDB connection: " + msg);
    } finally {
      setTestingMongo(false);
    }
  };

  const runMysqlTest = async () => {
    const isParams = vars.mysqlMode === "params";
    if (isParams) {
      if (!vars.mysqlHost?.trim()) {
        setError("Please enter MySQL Host (e.g. 127.0.0.1) before testing.");
        return;
      }
      if (!vars.mysqlUser?.trim()) {
        setError("Please enter MySQL User (e.g. root) before testing.");
        return;
      }
    } else {
      if (!vars.mysqlUri?.trim()) {
        setError("Please enter a MySQL Connection URI before testing.");
        return;
      }
    }

    setTestingMysql(true);
    setMysqlTestResult(null);
    setError("");
    try {
      const hostClean = vars.mysqlHost
        .trim()
        .replace(/^tcp:/i, "")
        .replace(/(\.(?:net|com|org|io|dev|cloud|windows\.net|azure\.com))127\.0\.0\.1$/i, "$1");
      const portClean = vars.mysqlPort.trim() || "3306";

      const payload = isParams
        ? {
          mode: "params",
          host: hostClean,
          port: portClean,
          database: vars.mysqlDatabase.trim(),
          user: vars.mysqlUser.trim(),
          password: vars.mysqlPassword,
        }
        : {
          mode: "uri",
          mysqlUri: vars.mysqlUri.trim(),
        };

      const data = await safeFetchJson("/api/integrations/test-mysql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      setMysqlTestResult(data);
      if (data.success) {
        setSuccessMsg(data.message || "MySQL connection succeeded!");
      } else {
        setError(data.error || "MySQL connection test failed.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setMysqlTestResult({ success: false, error: msg });
      setError("Network error testing MySQL connection: " + msg);
    } finally {
      setTestingMysql(false);
    }
  };

  const runCloudinaryTest = async () => {
    if (!vars.cloudinaryCloudName?.trim() || !vars.cloudinaryApiKey?.trim() || !vars.cloudinaryApiSecret?.trim()) {
      setError("Please enter Cloud Name, API Key, and API Secret before testing.");
      return;
    }
    setTestingCloudinary(true);
    setCloudinaryTestResult(null);
    setError("");
    try {
      const data = await safeFetchJson("/api/integrations/test-cloudinary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cloudName: vars.cloudinaryCloudName.trim(),
          apiKey: vars.cloudinaryApiKey.trim(),
          apiSecret: vars.cloudinaryApiSecret.trim(),
        }),
      });
      setCloudinaryTestResult(data);
      if (data.success) {
        setSuccessMsg(data.message || "Cloudinary credentials verified!");
      } else {
        setError(data.error || "Cloudinary verification failed.");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setCloudinaryTestResult({ success: false, error: msg });
      setError("Network error testing Cloudinary credentials: " + msg);
    } finally {
      setTestingCloudinary(false);
    }
  };

  const testGateway = async () => {
    const target = vars.gatewayUrl.trim();
    if (!target) {
      setError("Please enter a Gateway URL or Static IP to test.");
      return;
    }
    setTestingGateway(true);
    setError("");
    setGatewayProbeResult(null);

    // 1. Browser Probe
    let browserLive = false;
    let browserRtt = 0;
    const start = performance.now();
    try {
      const httpTarget = target.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
      const res = await fetch(`${httpTarget.replace(/\/ws.*$/, "")}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      browserLive = res.ok || res.status < 500;
      browserRtt = Math.round(performance.now() - start);
    } catch (_) {
      try {
        const ws = new WebSocket(target);
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => {
            browserLive = true;
            browserRtt = Math.round(performance.now() - start);
            ws.close();
            resolve();
          };
          ws.onerror = () => reject();
          setTimeout(reject, 2500);
        });
      } catch (_) {
        browserLive = false;
      }
    }

    // 2. Dispatch Probe to Agent
    let agentReported = false;
    const unsubscribe = gatewayClient.subscribe((event) => {
      if (event.type === "json" && event.packet) {
        const p = event.packet as Record<string, unknown>;
        if (p.action === "PROBE_GATEWAY_URL") {
          agentReported = true;
          setGatewayProbeResult({
            browserLive,
            browserRtt,
            agentLive: Boolean(p.live),
            agentRtt: Number(p.rttMs || 0),
            endpoint: String(p.endpoint || target),
            agentMsg: String(p.message || ""),
          });
        }
      }
    });

    if (typeof gatewayClient?.broadcast === "function") {
      gatewayClient.broadcast({
        action: "PROBE_GATEWAY_URL",
        targetUrl: target,
      });
    }

    setTimeout(() => {
      unsubscribe();
      if (!agentReported) {
        setGatewayProbeResult((prev) => ({
          browserLive,
          browserRtt,
          agentLive: false,
          agentMsg: "No active agents reported connectivity. Ensure at least one agent is running.",
          ...prev,
        }));
      }
      setTestingGateway(false);
    }, 4500);
  };

  const shiftGatewayConnection = () => {
    const target = vars.gatewayUrl.trim();
    if (!target) {
      setError("Enter a target Gateway URL / Static IP first.");
      return;
    }
    setShiftingGateway(true);
    if (typeof gatewayClient?.broadcast === "function") {
      gatewayClient.broadcast({
        action: "SWITCH_GATEWAY_URL",
        targetUrl: target,
      });
    }
    setShiftResultMsg(
      `Shift command dispatched! The agent is persisting ${target} and reconnecting with automated 30s cloud fallback protection.`
    );
    setTimeout(() => setShiftingGateway(false), 3500);
  };

  const bindAiToAgents = async () => {
    setBindingAi(true);
    setAiBindingStatus("Transmitting AI API credentials to connected agents...");
    try {
      const activeP = apiConfig.providers.find((p) => p.provider === selectedAiProvider);
      const apiKey = activeP?.apiKey || "";
      const model = activeP?.model || activeP?.label;

      if (!apiKey.trim()) {
        setAiBindingStatus("Warning: Selected provider has no API Key configured. Please enter API key first.");
        setBindingAi(false);
        return;
      }

      if (typeof gatewayClient?.broadcast === "function") {
        gatewayClient.broadcast({
          action: "SET_AGENT_AI_CONFIG",
          provider: selectedAiProvider,
          api_key: apiKey,
          model: model,
          enabled: true,
        });
      }

      setAiBindingStatus(`Bound ${selectedAiProvider.toUpperCase()} successfully to active agents. Agents will now audit local data delivery.`);
    } catch (err) {
      setAiBindingStatus("Failed to broadcast AI configuration: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBindingAi(false);
    }
  };

  useEffect(() => {
    if (!gatewayClient || typeof gatewayClient.subscribe !== "function") return;
    const unsub = gatewayClient.subscribe((evt) => {
      if (evt.type === "json" && evt.packet) {
        const p = evt.packet as any;
        if (p.type === "heal_result" || p.diagnosis || p.analysis) {
          setDiagResult(p.diagnosis || p.analysis || p);
          setSuccessMsg("Agent diagnostic report received!");
        }
      }
    });
    return () => {
      if (typeof unsub === "function") unsub();
    };
  }, []);

  const runDiagnostics = async () => {
    setRunningDiagnostics(true);
    setDiagResult(null);
    setError("");
    try {
      if (typeof gatewayClient?.broadcast === "function") {
        gatewayClient.broadcast({
          action: "HEAL_DEEP_DIAGNOSE",
          symptom: "system_permissions_and_environment",
          auto_fix: false,
        });
        setSuccessMsg("Diagnostic command dispatched to connected agents.");
      } else {
        setError("Gateway client offline. Make sure agents are connected.");
      }
    } catch (err) {
      setError("Failed to run diagnostics: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setRunningDiagnostics(false);
    }
  };

  const runAutoRecover = async () => {
    setRunningAutoRecover(true);
    setError("");
    try {
      if (typeof gatewayClient?.broadcast === "function") {
        gatewayClient.broadcast({
          action: "HEAL_FIX",
          topic: "environment",
        });
        setSuccessMsg("Auto-Recovery pass dispatched! Agents are re-requesting missing permissions and restoring health.");
      } else {
        setError("Gateway client offline.");
      }
    } catch (err) {
      setError("Failed to run auto-recovery: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setRunningAutoRecover(false);
    }
  };

  const activeProviderConfig = apiConfig.providers.find(
    (p) => p.provider === selectedAiProvider
  );

  return (
    <div className="flex h-screen bg-background">
      <AppSidebar />
      <main className="flex-1 sidebar-aware-main overflow-auto">
        <div className="relative min-h-full">
          <div
            className="pointer-events-none absolute inset-0 opacity-[0.35]"
            style={{
              backgroundImage:
                "radial-gradient(circle at 12% 18%, oklch(0.92 0.01 90), transparent 42%), radial-gradient(circle at 88% 8%, oklch(0.94 0.01 60), transparent 36%)",
            }}
          />
          <div className="relative p-6 lg:p-12 max-w-5xl">
            <div className="mb-8">
              <p className="text-xs font-mono uppercase tracking-[0.22em] text-muted-foreground mb-3">
                Workspace Central
              </p>
              <h1 className="font-display text-4xl lg:text-5xl tracking-tight mb-3">Settings</h1>
              <p className="text-muted-foreground max-w-2xl">
                Unified configuration center. Manage agent pairing tokens, media transport modes (WSS vs TCP),
                custom gateway static IPs, API connectivity diagnostics, and AI provider engines.
              </p>
            </div>

            {error && (
              <div className="mb-6 rounded-lg border border-destructive/25 bg-destructive/10 px-4 py-3 text-sm text-destructive flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                {error}
              </div>
            )}

            {successMsg && (
              <div className="mb-6 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-600 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                {successMsg}
              </div>
            )}

            {/* Navigation Tabs */}
            <div className="flex flex-wrap gap-2 mb-8 border-b border-border pb-3">
              <button
                onClick={() => setActiveTab("pairing")}
                className={`flex items-center gap-2 px-4 py-2 text-xs font-mono tracking-wider uppercase transition-colors rounded-md ${activeTab === "pairing"
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:bg-muted"
                  }`}
              >
                <KeyRound className="w-4 h-4" />
                Pairing & Access
              </button>

              <button
                onClick={() => setActiveTab("network")}
                className={`flex items-center gap-2 px-4 py-2 text-xs font-mono tracking-wider uppercase transition-colors rounded-md ${activeTab === "network"
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:bg-muted"
                  }`}
              >
                <Network className="w-4 h-4" />
                Network & Transports
              </button>

              <button
                onClick={() => setActiveTab("integrations")}
                className={`flex items-center gap-2 px-4 py-2 text-xs font-mono tracking-wider uppercase transition-colors rounded-md ${activeTab === "integrations"
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:bg-muted"
                  }`}
              >
                <Database className="w-4 h-4" />
                Variables & Storage
                {!customDbAccess.allowed && !customDbAccess.loading && (
                  <Lock className="w-3 h-3 text-amber-500 shrink-0" />
                )}
              </button>

              <button
                onClick={() => setActiveTab("ai")}
                className={`flex items-center gap-2 px-4 py-2 text-xs font-mono tracking-wider uppercase transition-colors rounded-md ${activeTab === "ai"
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:bg-muted"
                  }`}
              >
                <Cpu className="w-4 h-4" />
                AI Engine & Binding
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500 font-semibold">Soon</span>
              </button>

              <button
                onClick={() => setActiveTab("diagnostics")}
                className={`flex items-center gap-2 px-4 py-2 text-xs font-mono tracking-wider uppercase transition-colors rounded-md ${activeTab === "diagnostics"
                  ? "bg-primary text-primary-foreground font-semibold shadow-sm"
                  : "text-muted-foreground hover:bg-muted"
                  }`}
              >
                <Activity className="w-4 h-4" />
                Diagnostics & Auto-Recovery
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500 font-semibold">Soon</span>
              </button>
            </div>

            {/* Tab 1: Pairing & Access */}
            {activeTab === "pairing" && (
              <div className="space-y-8">
                <section className="border-b border-border pb-8">
                  <div className="flex items-center gap-2 mb-4">
                    <Shield className="w-4 h-4 text-muted-foreground" />
                    <h2 className="text-sm font-mono uppercase tracking-wide text-muted-foreground">
                      Signed in as
                    </h2>
                  </div>
                  {loading ? (
                    <p className="text-sm text-muted-foreground animate-pulse">Loading profile…</p>
                  ) : (
                    <div className="grid gap-1">
                      <p className="text-lg font-medium">{name || "Operator"}</p>
                      <p className="text-sm text-muted-foreground font-mono">{email || "—"}</p>
                    </div>
                  )}
                </section>

                <section>
                  <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-6">
                    <div>
                      <div className="flex items-center gap-2 mb-2">
                        <KeyRound className="w-4 h-4 text-muted-foreground" />
                        <h2 className="text-xl font-display tracking-tight">Agent pairing</h2>
                      </div>
                      <p className="text-sm text-muted-foreground max-w-xl">
                        High-entropy, cryptographically unique pairing codes. Weak patterns (e.g. 000000, 111999, 123456) are strictly prohibited.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void rotatePairing()}
                      disabled={loading || rotating}
                      className="gap-2"
                    >
                      <RefreshCw className={`w-4 h-4 ${rotating ? "animate-spin" : ""}`} />
                      {rotating ? "Generating Strong…" : "Generate New Codes"}
                    </Button>
                  </div>

                  <form onSubmit={savePairing} className="space-y-6">
                    <div className="grid gap-6 sm:grid-cols-2">
                      <div className="space-y-2">
                        <Label htmlFor="pairingUserId" className="text-xs font-mono uppercase tracking-wider">
                          Pairing user id
                        </Label>
                        <div className="flex gap-2">
                          <Input
                            id="pairingUserId"
                            inputMode="numeric"
                            maxLength={6}
                            value={pairing.pairingUserId}
                            onChange={(e) =>
                              setPairing((prev) => ({
                                ...prev,
                                pairingUserId: e.target.value.replace(/\D/g, "").slice(0, 6),
                              }))
                            }
                            className="h-12 font-mono text-lg tracking-[0.2em]"
                            disabled={loading}
                            required
                          />
                          <Button
                            type="button"
                            variant="outline"
                            className="h-12 px-3"
                            onClick={() => void copyValue(pairing.pairingUserId, "Pairing user id")}
                            disabled={!pairing.pairingUserId}
                          >
                            <Copy className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <Label htmlFor="pairingToken" className="text-xs font-mono uppercase tracking-wider">
                            Pairing token
                          </Label>
                          {pairing.pairingToken && (
                            <span
                              className={`text-[11px] font-mono flex items-center gap-1 ${isTokenWeak ? "text-amber-500" : "text-emerald-500"
                                }`}
                            >
                              {isTokenWeak ? (
                                <>
                                  <ShieldAlert className="w-3 h-3" /> Weak / Low Entropy
                                </>
                              ) : (
                                <>
                                  <Check className="w-3 h-3" /> Cryptographically Strong
                                </>
                              )}
                            </span>
                          )}
                        </div>
                        <div className="flex gap-2">
                          <Input
                            id="pairingToken"
                            inputMode="numeric"
                            maxLength={6}
                            value={pairing.pairingToken}
                            onChange={(e) =>
                              setPairing((prev) => ({
                                ...prev,
                                pairingToken: e.target.value.replace(/\D/g, "").slice(0, 6),
                              }))
                            }
                            className={`h-12 font-mono text-lg tracking-[0.2em] ${isTokenWeak ? "border-amber-500 focus-visible:ring-amber-500" : ""
                              }`}
                            disabled={loading}
                            required
                          />
                          <Button
                            type="button"
                            variant="outline"
                            className="h-12 px-3"
                            onClick={() => void copyValue(pairing.pairingToken, "Pairing token")}
                            disabled={!pairing.pairingToken}
                          >
                            <Copy className="w-4 h-4" />
                          </Button>
                        </div>
                        {isTokenWeak && (
                          <p className="text-[11px] text-amber-500 font-mono mt-1">
                            Warning: Avoid sequential or repeated digits. Click &quot;Generate New Codes&quot; to obtain a high-entropy token.
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 pt-2">
                      <Button type="submit" disabled={loading || saving || isTokenWeak} className="gap-2 h-11 px-6">
                        <Save className="w-4 h-4" />
                        {saving ? "Saving…" : "Save pairing codes"}
                      </Button>
                    </div>
                  </form>
                </section>
              </div>
            )}

            {/* Tab 2: Network & Transports (Relocated TCP/WSS shifter + Gateway IP Shift & Test) */}
            {activeTab === "network" && (
              <div className="space-y-8">
                {/* 1. Preferred Media Transport Section */}
                <section className="space-y-5 p-6 border border-border rounded-lg">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="flex items-start sm:items-center gap-3">
                      <div className="p-2.5 rounded-xl bg-indigo-500/10 text-indigo-500 border border-indigo-500/20">
                        <ArrowRightLeft className="w-5 h-5" />
                      </div>
                      <div>
                        <h2 className="text-base font-bold text-foreground tracking-tight">Preferred Media Transport Mode</h2>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Controls whether remote screen and camera streams flow over Secure WebSocket or raw Binary TCP.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Active:</span>
                      <span className="text-xs font-mono font-bold uppercase bg-indigo-500/10 text-indigo-500 border border-indigo-500/30 px-3 py-1 rounded-full shadow-sm">
                        {mediaTransport.toUpperCase()}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                    <button
                      type="button"
                      onClick={() => switchTransport("wss")}
                      className={`group relative p-5 rounded-xl border text-left transition-all duration-200 ${mediaTransport === "wss"
                        ? "border-indigo-500/80 bg-indigo-500/[0.07] ring-1 ring-indigo-500/50 shadow-md shadow-indigo-500/5"
                        : "border-border bg-card/40 hover:bg-muted/40 hover:border-border/80"
                        }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-sm tracking-wide text-foreground">WSS (Secure WebSocket)</span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                            Universal
                          </span>
                        </div>
                        {mediaTransport === "wss" ? (
                          <div className="h-5 w-5 rounded-full bg-indigo-500 text-white flex items-center justify-center">
                            <Check className="w-3.5 h-3.5 stroke-[3]" />
                          </div>
                        ) : (
                          <div className="h-5 w-5 rounded-full border border-border group-hover:border-muted-foreground/50" />
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Universal proxy and firewall friendly. Operates smoothly over cloud deployments, Railway, Nginx, Cloudflare, and corporate firewalls.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => switchTransport("tcp")}
                      className={`group relative p-5 rounded-xl border text-left transition-all duration-200 ${mediaTransport === "tcp"
                        ? "border-indigo-500/80 bg-indigo-500/[0.07] ring-1 ring-indigo-500/50 shadow-md shadow-indigo-500/5"
                        : "border-border bg-card/40 hover:bg-muted/40 hover:border-border/80"
                        }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-sm tracking-wide text-foreground">TCP (Raw Binary Stream)</span>
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-500 border border-amber-500/20">
                            60 FPS Direct
                          </span>
                        </div>
                        {mediaTransport === "tcp" ? (
                          <div className="h-5 w-5 rounded-full bg-indigo-500 text-white flex items-center justify-center">
                            <Check className="w-3.5 h-3.5 stroke-[3]" />
                          </div>
                        ) : (
                          <div className="h-5 w-5 rounded-full border border-border group-hover:border-muted-foreground/50" />
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Zero WebSocket framing overhead, direct socket pipeline. Delivers lowest latency and maximum 60 FPS remote desktop responsiveness.
                      </p>
                    </button>
                  </div>
                </section>

                {/* 2. Custom Gateway Static IP / Server Endpoint & Shift (Hidden for now) */}
                {false && (
                <section className="space-y-5 p-6 border border-border rounded-lg">
                  <div className="flex items-start sm:items-center gap-3">
                    <div className="p-2.5 rounded-xl bg-sky-500/10 text-sky-500 border border-sky-500/20">
                      <Server className="w-5 h-5" />
                    </div>
                    <div>
                      <h2 className="text-base font-bold text-foreground tracking-tight">Custom Gateway Static IP / Server Endpoint</h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Test and shift your agent&apos;s active communication channel to a dedicated Static IP or on-premise gateway URL.
                      </p>
                    </div>
                  </div>

                  <div className="p-4 rounded-xl border border-sky-500/25 bg-sky-500/5 text-xs text-muted-foreground space-y-2">
                    <div className="flex items-center gap-2 text-sky-600 dark:text-sky-400 font-semibold">
                      <Zap className="w-4 h-4" />
                      <span>Architecture Note: How Static IP Shift Works Across Remote Clouds</span>
                    </div>
                    <p className="leading-relaxed">
                      • <strong>Cloud Deployment (Railway/VPS):</strong> When the server is hosted remotely in the cloud and you enter a static IP (e.g. an on-premise relay or dedicated gateway), the agent executes an isolated ping/probe test directly from its host.
                    </p>
                    <p className="leading-relaxed">
                      • <strong>Safe Auto-Rollback:</strong> When shifted, the agent maintains an active heartbeat. If unreachable after 30 seconds, it automatically rolls back to the primary cloud gateway.
                    </p>
                  </div>

                  <div className="space-y-2 pt-1">
                    <Label htmlFor="gatewayUrl" className="text-xs font-mono uppercase tracking-wider text-muted-foreground">
                      Gateway URL / Static IP
                    </Label>
                    <Input
                      id="gatewayUrl"
                      placeholder="wss://203.0.113.10:9443/ws/gateway or ws://192.168.1.50:9443"
                      value={vars.gatewayUrl}
                      onChange={(e) => setVars({ ...vars, gatewayUrl: e.target.value })}
                      className="font-mono text-sm h-11 bg-background/50 border-border focus-visible:ring-sky-500"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void testGateway()}
                      disabled={testingGateway || !vars.gatewayUrl.trim()}
                      className="gap-2 text-xs h-10 px-4 border-border hover:bg-muted font-medium"
                    >
                      <Wifi className={`w-3.5 h-3.5 text-sky-500 ${testingGateway ? "animate-pulse" : ""}`} />
                      {testingGateway ? "Testing Endpoint…" : "Test IP & Endpoint (Browser + Agent Ping)"}
                    </Button>

                    <Button
                      type="button"
                      variant="default"
                      onClick={shiftGatewayConnection}
                      disabled={shiftingGateway || !vars.gatewayUrl.trim()}
                      className="gap-2 text-xs h-10 px-4 bg-sky-600 hover:bg-sky-700 text-white shadow-sm font-medium"
                    >
                      <Zap className="w-3.5 h-3.5" />
                      {shiftingGateway ? "Shifting Agent…" : "Shift Connection to this IP"}
                    </Button>
                  </div>

                  {/* Probe Result Display */}
                  {gatewayProbeResult && (
                    <div className="p-4 rounded-xl border border-border bg-background/80 space-y-3 shadow-sm">
                      <div className="flex items-center justify-between text-xs font-mono">
                        <span className="text-muted-foreground flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full bg-sky-500" />
                          Browser Reachability:
                        </span>
                        <span
                          className={`flex items-center gap-1 font-semibold ${gatewayProbeResult.browserLive ? "text-emerald-500" : "text-amber-500"
                            }`}
                        >
                          {gatewayProbeResult.browserLive ? (
                            <>
                              <Check className="w-3.5 h-3.5" /> Reachable ({gatewayProbeResult.browserRtt}ms RTT)
                            </>
                          ) : (
                            <>
                              <XCircle className="w-3.5 h-3.5" /> Direct Browser Blocked / Cross-Origin
                            </>
                          )}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-xs font-mono border-t border-border/50 pt-2">
                        <span className="text-muted-foreground flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full bg-emerald-500" />
                          Agent Probe (Direct TCP / WS):
                        </span>
                        <span
                          className={`flex items-center gap-1 font-semibold ${gatewayProbeResult.agentLive ? "text-emerald-500" : "text-destructive"
                            }`}
                        >
                          {gatewayProbeResult.agentLive ? (
                            <>
                              <Check className="w-3.5 h-3.5" /> Agent Connected ({gatewayProbeResult.agentRtt}ms RTT)
                            </>
                          ) : (
                            <>
                              <XCircle className="w-3.5 h-3.5" /> Agent Probe Failed
                            </>
                          )}
                        </span>
                      </div>

                      {gatewayProbeResult.agentMsg && (
                        <p className="text-[11px] font-mono text-muted-foreground border-t border-border/50 pt-2">
                          Status: {gatewayProbeResult.agentMsg}
                        </p>
                      )}
                    </div>
                  )}

                  {shiftResultMsg && (
                    <div className="p-3.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      {shiftResultMsg}
                    </div>
                  )}
                </section>
                )}

                {/* 3. Direct LAN Peer Connection */}
                <section className="space-y-4 p-6 border border-border rounded-lg">
                  <div className="flex items-center justify-between">
                    <div>
                      <h2 className="text-base font-bold text-foreground tracking-tight">Automatic Direct LAN Connection</h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Detect matching public IPs by default and stream screen/camera directly over local WiFi / subnet without cloud relay.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={vars.directLanPreferred}
                        onChange={(e) => setVars({ ...vars, directLanPreferred: e.target.checked })}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-muted peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-600"></div>
                    </label>
                  </div>
                </section>

                <Button onClick={saveVariables} disabled={saving} className="gap-2 h-11 px-6 shadow-sm">
                  <Save className="w-4 h-4" />
                  {saving ? "Saving…" : "Save Network Preferences"}
                </Button>
              </div>
            )}

            {/* Tab 3: Variables & Storage */}
            {activeTab === "integrations" && (
              !customDbAccess.allowed && !customDbAccess.loading ? (
                <PremiumGate
                  featureKey="settings.custom_db"
                  featureTitle="Custom Database & Storage Integration"
                  featureDescription="Connect your own private MongoDB or MySQL cluster and persist fleet data directly in your database infrastructure."
                  onUnlocked={() => window.location.reload()}
                />
              ) : (
                <form onSubmit={saveVariables} className="space-y-8">
                  {/* Database Engine Section (MongoDB or MySQL - One at a Time) */}
                  <section className="space-y-5 p-6 border border-border rounded-lg">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-border/50">
                      <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-lg bg-blue-500/10 text-blue-500 border border-blue-500/20">
                          <Database className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <h2 className="text-base font-semibold">Primary Database Engine</h2>
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded font-bold uppercase tracking-wider bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20">
                              Active: {vars.activeDbProvider.toUpperCase()}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            Select your primary database engine. Choose between MySQL and MongoDB (only one engine active at a time).
                          </p>
                        </div>
                      </div>

                      {/* Active Provider Selector Pills */}
                      <div className="flex items-center bg-muted/60 p-1 rounded-lg border border-border shrink-0">
                        <button
                          type="button"
                          onClick={() => setVars({ ...vars, activeDbProvider: "mongo" })}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${vars.activeDbProvider === "mongo"
                            ? "bg-emerald-600 text-white shadow-sm font-bold"
                            : "text-muted-foreground hover:text-foreground"
                            }`}
                        >
                          <Database className="w-3.5 h-3.5" />
                          <span>MongoDB</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setVars({ ...vars, activeDbProvider: "mysql" })}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${vars.activeDbProvider === "mysql"
                            ? "bg-blue-600 text-white shadow-sm font-bold"
                            : "text-muted-foreground hover:text-foreground"
                            }`}
                        >
                          <Database className="w-3.5 h-3.5" />
                          <span>MySQL</span>
                        </button>
                      </div>
                    </div>

                    {/* 1. MONGODB PANEL (Rendered when activeDbProvider === 'mongo') */}
                    {vars.activeDbProvider === "mongo" && (
                      <div className="space-y-4 pt-1 animate-in fade-in duration-200">
                        <div className="flex items-center justify-between">
                          <div className="text-xs text-muted-foreground">
                            Used for fleet telemetry, real-time agent registration, browser/app history, and accounts.
                          </div>
                          {mongoTestResult && (
                            <span
                              className={`text-xs px-2.5 py-1 rounded-md font-mono font-medium ${mongoTestResult.success
                                ? "bg-emerald-500/10 text-emerald-500 border border-emerald-500/20"
                                : "bg-destructive/10 text-destructive border border-destructive/20"
                                }`}
                            >
                              {mongoTestResult.success ? `Connected (${mongoTestResult.latencyMs}ms)` : "Failed"}
                            </span>
                          )}
                        </div>

                        <div className="space-y-2">
                          <Label htmlFor="mongodbUri" className="text-xs font-mono uppercase tracking-wider">
                            MongoDB Connection URI
                          </Label>
                          <div className="flex flex-col sm:flex-row gap-2">
                            <Input
                              id="mongodbUri"
                              type="password"
                              placeholder="mongodb+srv://username:password@cluster.mongodb.net/zenvora?retryWrites=true&w=majority"
                              value={vars.mongodbUri}
                              onChange={(e) => setVars({ ...vars, mongodbUri: e.target.value })}
                              className="font-mono text-sm flex-1"
                            />
                            <Button
                              type="button"
                              variant="outline"
                              onClick={() => void runMongoTest()}
                              disabled={testingMongo || !vars.mongodbUri?.trim()}
                              className="gap-2 shrink-0 border-emerald-500/30 hover:bg-emerald-500/10 hover:text-emerald-500 text-xs"
                            >
                              <Activity className={`w-3.5 h-3.5 text-emerald-500 ${testingMongo ? "animate-spin" : ""}`} />
                              {testingMongo ? "Testing…" : "Test MongoDB"}
                            </Button>
                          </div>
                        </div>

                        {mongoTestResult && (
                          <div
                            className={`p-3 rounded-lg border text-xs font-mono flex items-center justify-between ${mongoTestResult.success
                              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400"
                              : "border-destructive/30 bg-destructive/5 text-destructive"
                              }`}
                          >
                            <div className="flex items-center gap-2 truncate">
                              {mongoTestResult.success ? (
                                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-500" />
                              ) : (
                                <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />
                              )}
                              <span className="truncate">{mongoTestResult.message || mongoTestResult.error}</span>
                            </div>
                            {mongoTestResult.latencyMs !== undefined && (
                              <span className="text-[10px] opacity-75 shrink-0 ml-2">{mongoTestResult.latencyMs}ms ping</span>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* 2. MYSQL PANEL (Rendered when activeDbProvider === 'mysql') */}
                    {vars.activeDbProvider === "mysql" && (
                      <div className="space-y-4 pt-1 animate-in fade-in duration-200">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="text-xs text-muted-foreground">
                            Relational tables (<code className="text-blue-500">users</code>, <code className="text-blue-500">devices</code>, <code className="text-blue-500">permissions</code>, <code className="text-blue-500">activity_logs</code>) with connection pooling.
                          </div>
                          {mysqlTestResult && (
                            <span
                              className={`text-xs px-2.5 py-1 rounded-md font-mono font-medium self-start sm:self-auto ${mysqlTestResult.success
                                ? "bg-blue-500/10 text-blue-500 border border-blue-500/20"
                                : "bg-destructive/10 text-destructive border border-destructive/20"
                                }`}
                            >
                              {mysqlTestResult.success ? `Connected (${mysqlTestResult.latencyMs}ms)` : "Failed"}
                            </span>
                          )}
                        </div>

                        {/* Mode Selector Tabs: Parameters vs Connection String */}
                        <div className="flex items-center gap-2 p-1 bg-muted/60 dark:bg-muted/30 rounded-lg border border-border/60 w-fit">
                          <button
                            type="button"
                            onClick={() => {
                              setVars((prev) => {
                                if (prev.mysqlUri && (!prev.mysqlHost || prev.mysqlHost === "127.0.0.1")) {
                                  const parsed = parseUriToParams(prev.mysqlUri);
                                  if (parsed) {
                                    return {
                                      ...prev,
                                      mysqlMode: "params",
                                      mysqlHost: parsed.host || prev.mysqlHost,
                                      mysqlPort: parsed.port || prev.mysqlPort,
                                      mysqlUser: parsed.user || prev.mysqlUser,
                                      mysqlPassword: parsed.password || prev.mysqlPassword,
                                      mysqlDatabase: parsed.database || prev.mysqlDatabase,
                                    };
                                  }
                                }
                                return { ...prev, mysqlMode: "params" };
                              });
                            }}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${vars.mysqlMode === "params"
                              ? "bg-background text-foreground shadow-sm border border-border/50"
                              : "text-muted-foreground hover:text-foreground"
                              }`}
                          >
                            <Sliders className="w-3.5 h-3.5 text-blue-500" />
                            <span>Host / Port / Database</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setVars((prev) => {
                                if (!prev.mysqlUri && prev.mysqlHost) {
                                  const generated = buildMysqlUriStr(prev);
                                  return { ...prev, mysqlMode: "uri", mysqlUri: generated };
                                }
                                return { ...prev, mysqlMode: "uri" };
                              });
                            }}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${vars.mysqlMode === "uri"
                              ? "bg-background text-foreground shadow-sm border border-border/50"
                              : "text-muted-foreground hover:text-foreground"
                              }`}
                          >
                            <Link2 className="w-3.5 h-3.5 text-blue-500" />
                            <span>Connection String (URL)</span>
                          </button>
                        </div>

                        {/* 1. Host / Port / User / Password / Database Mode */}
                        {vars.mysqlMode === "params" ? (
                          <div className="space-y-3 bg-muted/20 p-4 rounded-xl border border-border/50">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <div className="space-y-1.5 sm:col-span-2">
                                <Label htmlFor="mysqlHost" className="text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
                                  <Server className="w-3.5 h-3.5 text-blue-500" />
                                  Host / Server IP
                                </Label>
                                <Input
                                  id="mysqlHost"
                                  placeholder="127.0.0.1 or localhost"
                                  value={vars.mysqlHost}
                                  onChange={(e) => {
                                    let val = e.target.value;
                                    // If user pasted a full ADO.NET string (e.g. Server=tcp:...;Database=...)
                                    if (/Server=/i.test(val) || /Initial Catalog=/i.test(val)) {
                                      const parsed = parseUriToParams(val);
                                      if (parsed) {
                                        setVars((prev) => ({
                                          ...prev,
                                          mysqlHost: parsed.host,
                                          mysqlPort: parsed.port,
                                          mysqlDatabase: parsed.database,
                                          mysqlUser: parsed.user,
                                          mysqlPassword: parsed.password,
                                          mysqlUri: buildMysqlUriStr({ ...prev, ...parsed }),
                                        }));
                                        return;
                                      }
                                    }
                                    val = val.replace(/^tcp:/i, "");
                                    val = val.replace(/(\.(?:net|com|org|io|dev|cloud|windows\.net|azure\.com))127\.0\.0\.1$/i, "$1");
                                    setVars((prev) => ({
                                      ...prev,
                                      mysqlHost: val,
                                      mysqlUri: buildMysqlUriStr({ ...prev, mysqlHost: val }),
                                    }));
                                  }}
                                  className="font-mono text-sm"
                                />
                              </div>

                              <div className="space-y-1.5">
                                <Label htmlFor="mysqlPort" className="text-xs font-mono uppercase tracking-wider">
                                  Port
                                </Label>
                                <Input
                                  id="mysqlPort"
                                  placeholder="3306"
                                  value={vars.mysqlPort}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setVars((prev) => ({
                                      ...prev,
                                      mysqlPort: val,
                                      mysqlUri: buildMysqlUriStr({ ...prev, mysqlPort: val }),
                                    }));
                                  }}
                                  className="font-mono text-sm"
                                />
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                              <div className="space-y-1.5">
                                <Label htmlFor="mysqlDatabase" className="text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
                                  <Database className="w-3.5 h-3.5 text-blue-500" />
                                  Database Name
                                </Label>
                                <Input
                                  id="mysqlDatabase"
                                  placeholder="zenvora"
                                  value={vars.mysqlDatabase}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setVars((prev) => ({
                                      ...prev,
                                      mysqlDatabase: val,
                                      mysqlUri: buildMysqlUriStr({ ...prev, mysqlDatabase: val }),
                                    }));
                                  }}
                                  className="font-mono text-sm"
                                />
                              </div>

                              <div className="space-y-1.5">
                                <Label htmlFor="mysqlUser" className="text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
                                  <KeyRound className="w-3.5 h-3.5 text-blue-500" />
                                  Username
                                </Label>
                                <Input
                                  id="mysqlUser"
                                  placeholder="root"
                                  value={vars.mysqlUser}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setVars((prev) => ({
                                      ...prev,
                                      mysqlUser: val,
                                      mysqlUri: buildMysqlUriStr({ ...prev, mysqlUser: val }),
                                    }));
                                  }}
                                  className="font-mono text-sm"
                                />
                              </div>

                              <div className="space-y-1.5">
                                <Label htmlFor="mysqlPassword" className="text-xs font-mono uppercase tracking-wider">
                                  Password
                                </Label>
                                <div className="relative">
                                  <Input
                                    id="mysqlPassword"
                                    type={showMysqlPass ? "text" : "password"}
                                    placeholder="••••••••"
                                    value={vars.mysqlPassword}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setVars((prev) => ({
                                        ...prev,
                                        mysqlPassword: val,
                                        mysqlUri: buildMysqlUriStr({ ...prev, mysqlPassword: val }),
                                      }));
                                    }}
                                    className="font-mono text-sm pr-9"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => setShowMysqlPass(!showMysqlPass)}
                                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                  >
                                    {showMysqlPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                                  </button>
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 pt-2 border-t border-border/40">
                              <span className="text-[11px] font-mono text-muted-foreground truncate max-w-md">
                                URI Preview: <span className="opacity-75">{buildMysqlUriStr(vars) || "(incomplete)"}</span>
                              </span>
                              <Button
                                type="button"
                                variant="outline"
                                onClick={() => void runMysqlTest()}
                                disabled={testingMysql || !vars.mysqlHost?.trim()}
                                className="gap-2 shrink-0 border-blue-500/30 hover:bg-blue-500/10 hover:text-blue-500 text-xs self-end sm:self-auto"
                              >
                                <Activity className={`w-3.5 h-3.5 text-blue-500 ${testingMysql ? "animate-spin" : ""}`} />
                                {testingMysql ? "Testing…" : "Test MySQL"}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          /* 2. Connection String (URI) Mode */
                          <div className="space-y-2 bg-muted/20 p-4 rounded-xl border border-border/50">
                            <Label htmlFor="mysqlUri" className="text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
                              <Link2 className="w-3.5 h-3.5 text-blue-500" />
                              MySQL Connection URI / URL
                            </Label>
                            <div className="flex flex-col sm:flex-row gap-2">
                              <div className="relative flex-1">
                                <Input
                                  id="mysqlUri"
                                  type={showMysqlUri ? "text" : "password"}
                                  placeholder="mysql://username:password@127.0.0.1:3306/zenvora or Azure connection string"
                                  value={vars.mysqlUri}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    const parsed = parseUriToParams(val);
                                    setVars((prev) => ({
                                      ...prev,
                                      mysqlUri: val,
                                      ...(parsed
                                        ? {
                                          mysqlHost: parsed.host,
                                          mysqlPort: parsed.port,
                                          mysqlDatabase: parsed.database,
                                          mysqlUser: parsed.user,
                                          mysqlPassword: parsed.password,
                                        }
                                        : {}),
                                    }));
                                  }}
                                  className="font-mono text-sm pr-9"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowMysqlUri(!showMysqlUri)}
                                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                >
                                  {showMysqlUri ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                                </button>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                onClick={() => void runMysqlTest()}
                                disabled={testingMysql || !vars.mysqlUri?.trim()}
                                className="gap-2 shrink-0 border-blue-500/30 hover:bg-blue-500/10 hover:text-blue-500 text-xs"
                              >
                                <Activity className={`w-3.5 h-3.5 text-blue-500 ${testingMysql ? "animate-spin" : ""}`} />
                                {testingMysql ? "Testing…" : "Test MySQL"}
                              </Button>
                            </div>
                            <p className="text-[11px] text-muted-foreground">
                              Format: <code className="text-blue-500">mysql://[user]:[password]@[host]:[port]/[database]</code>
                            </p>
                          </div>
                        )}

                        {mysqlTestResult && (
                          <div
                            className={`p-3 rounded-lg border text-xs font-mono flex items-center justify-between ${mysqlTestResult.success
                              ? "border-blue-500/30 bg-blue-500/5 text-blue-600 dark:text-blue-400"
                              : "border-destructive/30 bg-destructive/5 text-destructive"
                              }`}
                          >
                            <div className="flex items-center gap-2 truncate">
                              {mysqlTestResult.success ? (
                                <CheckCircle2 className="w-4 h-4 shrink-0 text-blue-500" />
                              ) : (
                                <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />
                              )}
                              <span className="truncate">{mysqlTestResult.message || mysqlTestResult.error}</span>
                            </div>
                            {mysqlTestResult.version && (
                              <span className="text-[10px] opacity-75 shrink-0 ml-2">v{mysqlTestResult.version}</span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </section>

                  {/* Cloudinary Section */}
                  <section className="space-y-4 p-6 border border-border rounded-lg">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Cloud className="w-5 h-5 text-blue-500" />
                        <div>
                          <h2 className="text-base font-semibold">Media Storage (Cloudinary)</h2>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            High-resolution remote screen captures, camera recordings, and media telemetry storage.
                          </p>
                        </div>
                      </div>
                      {cloudinaryTestResult && (
                        <span
                          className={`text-xs px-2.5 py-1 rounded-md font-mono font-medium ${cloudinaryTestResult.success
                            ? "bg-blue-500/10 text-blue-500 border border-blue-500/20"
                            : "bg-destructive/10 text-destructive border border-destructive/20"
                            }`}
                        >
                          {cloudinaryTestResult.success ? `Verified (${cloudinaryTestResult.latencyMs}ms)` : "Failed"}
                        </span>
                      )}
                    </div>

                    <div className="grid gap-4 sm:grid-cols-3 pt-1">
                      <div className="space-y-2">
                        <Label htmlFor="cloudName" className="text-xs font-mono uppercase tracking-wider">
                          Cloud Name
                        </Label>
                        <Input
                          id="cloudName"
                          placeholder="my-cloud"
                          value={vars.cloudinaryCloudName}
                          onChange={(e) => setVars({ ...vars, cloudinaryCloudName: e.target.value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="cloudKey" className="text-xs font-mono uppercase tracking-wider">
                          API Key
                        </Label>
                        <Input
                          id="cloudKey"
                          placeholder="1234567890"
                          value={vars.cloudinaryApiKey}
                          onChange={(e) => setVars({ ...vars, cloudinaryApiKey: e.target.value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="cloudSecret" className="text-xs font-mono uppercase tracking-wider">
                          API Secret
                        </Label>
                        <Input
                          id="cloudSecret"
                          type="password"
                          placeholder="••••••••••••"
                          value={vars.cloudinaryApiSecret}
                          onChange={(e) => setVars({ ...vars, cloudinaryApiSecret: e.target.value })}
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => void runCloudinaryTest()}
                        disabled={testingCloudinary || !vars.cloudinaryCloudName?.trim() || !vars.cloudinaryApiKey?.trim()}
                        className="gap-2 border-blue-500/30 hover:bg-blue-500/10 hover:text-blue-500 text-xs"
                      >
                        <Activity className={`w-3.5 h-3.5 text-blue-500 ${testingCloudinary ? "animate-spin" : ""}`} />
                        {testingCloudinary ? "Testing Cloudinary…" : "Test Cloudinary Credentials"}
                      </Button>

                      <Button type="submit" disabled={saving} className="gap-2 h-9 px-5">
                        <Save className="w-4 h-4" />
                        {saving ? "Saving…" : "Save Variables"}
                      </Button>
                    </div>

                    {cloudinaryTestResult && (
                      <div
                        className={`p-3 rounded-lg border text-xs font-mono flex items-center justify-between ${cloudinaryTestResult.success
                          ? "border-blue-500/30 bg-blue-500/5 text-blue-600 dark:text-blue-400"
                          : "border-destructive/30 bg-destructive/5 text-destructive"
                          }`}
                      >
                        <div className="flex items-center gap-2 truncate">
                          {cloudinaryTestResult.success ? (
                            <CheckCircle2 className="w-4 h-4 shrink-0 text-blue-500" />
                          ) : (
                            <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />
                          )}
                          <span className="truncate">{cloudinaryTestResult.message || cloudinaryTestResult.error}</span>
                        </div>
                        {cloudinaryTestResult.latencyMs !== undefined && (
                          <span className="text-[10px] opacity-75 shrink-0 ml-2">{cloudinaryTestResult.latencyMs}ms</span>
                        )}
                      </div>
                    )}
                  </section>
                </form>
              )
            )}

            {/* Tab 4: AI Providers & Agent AI Binding */}
            {activeTab === "ai" && (
              <div className="p-10 rounded-xl border border-dashed border-border bg-card/40 text-center space-y-3">
                <Cpu className="w-10 h-10 text-purple-500 mx-auto opacity-80" />
                <div className="inline-block text-[11px] font-mono uppercase tracking-wider px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-500 font-semibold">
                  Coming Soon
                </div>
                <h2 className="text-xl font-display tracking-tight">AI Engine & Binding</h2>
                <p className="text-sm text-muted-foreground max-w-md mx-auto">
                  Multi-provider AI engine configuration and autonomous agent binding are coming soon.
                </p>
              </div>
            )}

            {false && (
              !aiAccess.allowed && !aiAccess.loading ? (
                <PremiumGate
                  featureKey="settings.ai"
                  featureTitle="AI Copilot & Multi-Model Engine"
                  featureDescription="Integrate Gemini, OpenAI, Groq, Anthropic, or DeepSeek API keys to power autonomous device agent copilots."
                  onUnlocked={() => window.location.reload()}
                />
              ) : (
                <div className="space-y-8">
                  <section className="space-y-4">
                    <div className="flex items-center gap-2">
                      <Cpu className="w-5 h-5 text-purple-500" />
                      <div>
                        <h2 className="text-lg font-display tracking-tight">AI Engines & Telemetry Auditor</h2>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          Configure your AI keys in one central location. All chatbot, AI Ops, and agent automated
                          self-healing use the keys configured here.
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2">
                      {PROVIDER_OPTIONS.map((p) => {
                        const isSelected = selectedAiProvider === p.key;
                        const hasKey = Boolean(apiConfig.providers.find((item) => item.provider === p.key)?.apiKey?.trim());
                        return (
                          <button
                            key={p.key}
                            type="button"
                            onClick={() => {
                              setSelectedAiProvider(p.key);
                              setActiveProvider(p.key);
                              setAiTestResult(null);
                            }}
                            className={`flex flex-col items-center justify-center p-3 border rounded-xl transition-all ${isSelected
                              ? "border-purple-500 bg-purple-500/10 text-purple-600 dark:text-purple-400 font-semibold ring-1 ring-purple-500/50 shadow-sm"
                              : "border-border bg-card text-muted-foreground hover:bg-muted"
                              }`}
                          >
                            <span className="text-xs">{p.label}</span>
                            <span className={`text-[10px] mt-1 font-mono ${hasKey ? "text-emerald-500 font-medium" : "text-muted-foreground"}`}>
                              {hasKey ? "Key Configured" : "No Key"}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {activeProviderConfig && (
                      <div className="space-y-4 p-5 border border-border rounded-xl ">
                        <div className="flex items-center justify-between">
                          <h3 className="text-sm font-semibold flex items-center gap-2">
                            <span>{activeProviderConfig.label} Configuration</span>
                            {selectedAiProvider === "gemini" && (
                              <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 border border-blue-500/20 font-mono">
                                Recommended
                              </span>
                            )}
                          </h3>
                          <span className="text-xs font-mono uppercase text-muted-foreground bg-muted px-2 py-0.5 rounded">
                            Active Provider
                          </span>
                        </div>

                        <div className="space-y-2">
                          <Label className="text-xs font-mono uppercase tracking-wider">
                            API Key
                          </Label>
                          <Input
                            type="password"
                            placeholder={`Enter ${activeProviderConfig.label} API Key`}
                            value={activeProviderConfig.apiKey}
                            onChange={(e) => {
                              setProviderApiKey(selectedAiProvider, e.target.value);
                              setAiTestResult(null);
                            }}
                            className="font-mono text-sm"
                          />
                        </div>

                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <Label className="text-xs font-mono uppercase tracking-wider">
                                Model
                              </Label>
                              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-purple-500/10 text-purple-400 border border-purple-500/20">
                                {Array.from(new Set([
                                  ...(dynamicModels[selectedAiProvider] || []),
                                  ...(PROVIDER_OPTIONS.find((p) => p.key === selectedAiProvider)?.models || [])
                                ])).length} models available
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setCustomModelMode(!customModelMode)}
                                className="h-6 text-[11px] text-muted-foreground hover:text-foreground px-2"
                              >
                                {customModelMode ? "Choose from list" : "Type custom model"}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => void fetchLiveModelsForProvider()}
                                disabled={fetchingModels || !activeProviderConfig?.apiKey?.trim()}
                                className="h-6 text-[11px] gap-1 px-2.5 border-purple-500/30 text-purple-400 hover:bg-purple-500/10"
                                title="Fetch all live models directly from provider API"
                              >
                                <RefreshCw className={`w-3 h-3 ${fetchingModels ? "animate-spin" : ""}`} />
                                {fetchingModels ? "Fetching live models…" : "Fetch all live models from API"}
                              </Button>
                            </div>
                          </div>

                          {customModelMode ? (
                            <Input
                              type="text"
                              placeholder={`e.g. ${activeProviderConfig.model || "custom-model-id"}`}
                              value={activeProviderConfig.model}
                              onChange={(e) => setProviderModel(selectedAiProvider, e.target.value)}
                              className="font-mono text-sm"
                            />
                          ) : (
                            <select
                              value={activeProviderConfig.model}
                              onChange={(e) => setProviderModel(selectedAiProvider, e.target.value)}
                              className="w-full h-10 px-3 border border-border rounded-md bg-background text-sm font-mono"
                            >
                              {Array.from(new Set([
                                ...(dynamicModels[selectedAiProvider] || []),
                                ...(PROVIDER_OPTIONS.find((p) => p.key === selectedAiProvider)?.models || []),
                                ...(activeProviderConfig.model ? [activeProviderConfig.model] : [])
                              ])).map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        {/* Test API Key Button */}
                        <div className="pt-2 flex flex-wrap items-center gap-3">
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => void runAiTest()}
                            disabled={testingAiKey || !activeProviderConfig.apiKey?.trim()}
                            className="gap-2 border-purple-500/30 hover:bg-purple-500/10 hover:text-purple-400 text-xs h-9 px-4"
                          >
                            <Activity className={`w-3.5 h-3.5 text-purple-500 ${testingAiKey ? "animate-spin" : ""}`} />
                            {testingAiKey ? `Verifying ${activeProviderConfig.label} Key…` : `Test ${activeProviderConfig.label} API Key`}
                          </Button>
                        </div>

                        {/* Test API Key Result Banner */}
                        {aiTestResult && (
                          <div
                            className={`p-3.5 rounded-lg border text-xs font-mono flex items-center justify-between ${aiTestResult.success
                              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400"
                              : "border-destructive/30 bg-destructive/5 text-destructive"
                              }`}
                          >
                            <div className="flex items-center gap-2 truncate">
                              {aiTestResult.success ? (
                                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-500" />
                              ) : (
                                <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />
                              )}
                              <span className="truncate">{aiTestResult.message || aiTestResult.error}</span>
                            </div>
                            {aiTestResult.latencyMs !== undefined && (
                              <span className="text-[10px] opacity-75 shrink-0 ml-2 font-mono">
                                {aiTestResult.latencyMs}ms RTT
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Bind AI to Agents button */}
                    <div className="p-5 border border-purple-500/30 rounded-xl bg-purple-500/5 space-y-3 shadow-sm">
                      <div className="flex items-center gap-2">
                        <Bot className="w-5 h-5 text-purple-600 dark:text-purple-400" />
                        <h3 className="text-sm font-semibold">Bind AI Key Directly to Agents</h3>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Pushes your selected AI configuration ({selectedAiProvider.toUpperCase()}) directly to all active agents.
                        The agent uses this key locally to verify data delivery integrity (notifications, app history, browser history)
                        and apply autonomous self-healing.
                      </p>

                      <Button
                        type="button"
                        onClick={() => void bindAiToAgents()}
                        disabled={bindingAi || !activeProviderConfig?.apiKey.trim()}
                        className="gap-2 bg-purple-600 hover:bg-purple-700 text-white text-xs h-9 px-4"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${bindingAi ? "animate-spin" : ""}`} />
                        {bindingAi ? "Binding to agents…" : "Bind AI to Connected Agents"}
                      </Button>

                      {aiBindingStatus && (
                        <p className="text-xs font-mono text-purple-600 dark:text-purple-300 mt-2">
                          {aiBindingStatus}
                        </p>
                      )}
                    </div>

                    {/* Section: Autonomous Auto-Pilot & Low-Bandwidth Voice */}
                    <div className="p-6 border border-border rounded-lg space-y-6">
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="text-sm font-semibold flex items-center gap-2">
                            Autonomous AI Auto-Pilot (Microsoft UFO + OpenClaw)
                            <Badge variant="secondary" className="text-[10px] bg-purple-500/10 text-purple-600 font-mono">
                              Hybrid Turbo
                            </Badge>
                          </h3>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            Enables the agent to autonomously generate Excel assignments, Word reports, browse, and execute live commands.
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() => setAutoPilotEnabled((v) => !v)}
                          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                            autoPilotEnabled ? "bg-purple-600" : "bg-muted"
                          }`}
                        >
                          <span
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                              autoPilotEnabled ? "translate-x-5" : "translate-x-0"
                            }`}
                          />
                        </button>
                      </div>

                      {autoPilotEnabled && (
                      <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-border">
                        {/* Execution Mode */}
                        <div className="space-y-1.5">
                          <Label className="text-xs font-mono uppercase tracking-wider">Execution Mode</Label>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setAutoPilotEngine("hybrid")}
                              className={`flex-1 p-2.5 rounded-lg border text-xs text-left transition ${
                                autoPilotEngine === "hybrid"
                                  ? "border-purple-500 bg-purple-500/10 text-purple-600 font-semibold"
                                  : "border-border bg-card text-muted-foreground"
                              }`}
                            >
                              <span className="block font-medium">Hybrid Turbo (UFO)</span>
                              <span className="text-[10px] text-muted-foreground">Office COM + Sub-2s speed</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setAutoPilotEngine("openclaw")}
                              className={`flex-1 p-2.5 rounded-lg border text-xs text-left transition ${
                                autoPilotEngine === "openclaw"
                                  ? "border-purple-500 bg-purple-500/10 text-purple-600 font-semibold"
                                  : "border-border bg-card text-muted-foreground"
                              }`}
                            >
                              <span className="block font-medium">Pure Vision (OpenClaw)</span>
                              <span className="text-[10px] text-muted-foreground">Coordinates + mouse click</span>
                            </button>
                          </div>
                        </div>

                        {/* Low-Bandwidth Voice Agent */}
                        <div className="space-y-1.5">
                          <Label className="text-xs font-mono uppercase tracking-wider">Voice Agent Bandwidth Profile</Label>
                          <div className="p-3 border border-border rounded-lg bg-muted/30 flex items-center justify-between">
                            <div>
                              <span className="text-xs font-semibold block">Ultra-Low Bandwidth (100 KB/s)</span>
                              <span className="text-[10px] text-muted-foreground">16 kbps Opus mono, &lt;1.8s latency</span>
                            </div>
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-600 font-semibold">
                              ACTIVE
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* 2 GB Long-Term Memory & Persona Engine */}
                      <div className="p-4 border border-border rounded-xl bg-muted/20 space-y-3">
                        <div className="flex items-center justify-between">
                          <h4 className="text-xs font-semibold">2 GB Long-Term Memory & User Persona Cache</h4>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => void handleClearMemory()}
                            className="h-7 text-[11px] text-destructive hover:bg-destructive/10"
                          >
                            Clear Context
                          </Button>
                        </div>

                        <div className="space-y-1">
                          <div className="flex justify-between text-xs font-mono">
                            <span className="text-muted-foreground">Memory Usage</span>
                            <span className="text-foreground">{memoryStats.usedMB} MB / 2,048 MB ({memoryStats.percentUsed}%)</span>
                          </div>
                          <div className="h-2 w-full bg-muted rounded-full overflow-hidden">
                            <div
                              className="h-full bg-purple-600 rounded-full transition-all"
                              style={{ width: `${Math.max(1, memoryStats.percentUsed)}%` }}
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 text-[11px] font-mono">
                          <div className="p-2 rounded-lg bg-card border border-border">
                            <span className="text-muted-foreground block text-[10px]">Detected Mood</span>
                            <span className="font-semibold text-foreground capitalize">{memoryStats.currentMood}</span>
                          </div>
                          <div className="p-2 rounded-lg bg-card border border-border">
                            <span className="text-muted-foreground block text-[10px]">Languages</span>
                            <span className="font-semibold text-foreground">{memoryStats.preferredLanguage}</span>
                          </div>
                          <div className="p-2 rounded-lg bg-card border border-border">
                            <span className="text-muted-foreground block text-[10px]">Dialogues Stored</span>
                            <span className="font-semibold text-foreground">{memoryStats.totalConversations}</span>
                          </div>
                          <div className="p-2 rounded-lg bg-card border border-border">
                            <span className="text-muted-foreground block text-[10px]">Tasks Automated</span>
                            <span className="font-semibold text-foreground">{memoryStats.totalTasks}</span>
                          </div>
                        </div>
                      </div>
                      </>
                      )}
                    </div>
                  </section>
                </div>
              )
            )}

            {/* Tab 5: Diagnostics & Auto-Recovery */}
            {activeTab === "diagnostics" && (
              <div className="p-10 rounded-xl border border-dashed border-border bg-card/40 text-center space-y-3">
                <Activity className="w-10 h-10 text-emerald-500 mx-auto opacity-80" />
                <div className="inline-block text-[11px] font-mono uppercase tracking-wider px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-500 font-semibold">
                  Coming Soon
                </div>
                <h2 className="text-xl font-display tracking-tight">Diagnostics & Auto-Recovery</h2>
                <p className="text-sm text-muted-foreground max-w-md mx-auto">
                  System diagnostics, permission auditing, and auto-recovery tools are coming soon.
                </p>
              </div>
            )}

            {false && (
              <div className="space-y-8">
                <section className="space-y-6">
                  <div>
                    <div className="flex items-center gap-2 mb-2">
                      <Activity className="w-5 h-5 text-emerald-500" />
                      <h2 className="text-xl font-display tracking-tight">System Diagnostics & Auto-Recovery</h2>
                    </div>
                    <p className="text-sm text-muted-foreground max-w-xl">
                      Fully dynamic diagnostic suite for connected agents. Inspects macOS/Windows system permissions,
                      Screen Recording entitlements, background services, network latency, and camera hardware status.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      type="button"
                      onClick={() => void runDiagnostics()}
                      disabled={runningDiagnostics}
                      className="gap-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs h-9 px-4"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${runningDiagnostics ? "animate-spin" : ""}`} />
                      {runningDiagnostics ? "Running Diagnostic Pass…" : "Run System Diagnostics"}
                    </Button>

                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void runAutoRecover()}
                      disabled={runningAutoRecover}
                      className="gap-2 border-emerald-500/40 hover:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-xs h-9 px-4"
                    >
                      <Zap className={`w-3.5 h-3.5 text-amber-500 ${runningAutoRecover ? "animate-bounce" : ""}`} />
                      {runningAutoRecover ? "Auto-Recovering…" : "Auto-Recover / Fix System Issues"}
                    </Button>
                  </div>

                  {/* Live Diagnostic Audit Results Card */}
                  {diagResult ? (
                    <div className="p-6 rounded-xl border border-border bg-card/50 space-y-4">
                      <div className="flex items-center justify-between border-b border-border pb-3">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="w-5 h-5 text-emerald-500" />
                          <h3 className="text-sm font-mono font-semibold uppercase tracking-wider">
                            Diagnostic Audit Report
                          </h3>
                        </div>
                        <span className="text-xs font-mono text-muted-foreground">
                          {diagResult.diagnosedAt || "Just now"}
                        </span>
                      </div>

                      {/* Permissions Grid */}
                      {diagResult.permissions && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
                          <div className={`p-3 rounded-lg border text-xs flex items-center justify-between ${
                            diagResult.permissions.screenRecording
                              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-500"
                              : "border-destructive/30 bg-destructive/5 text-destructive"
                          }`}>
                            <span className="font-mono">Screen Recording</span>
                            <span className="font-semibold">{diagResult.permissions.screenRecording ? "Granted" : "Missing"}</span>
                          </div>

                          <div className={`p-3 rounded-lg border text-xs flex items-center justify-between ${
                            diagResult.permissions.accessibility
                              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-500"
                              : "border-destructive/30 bg-destructive/5 text-destructive"
                          }`}>
                            <span className="font-mono">Accessibility</span>
                            <span className="font-semibold">{diagResult.permissions.accessibility ? "Granted" : "Missing"}</span>
                          </div>

                          <div className={`p-3 rounded-lg border text-xs flex items-center justify-between ${
                            diagResult.permissions.fullDiskAccess
                              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-500"
                              : "border-amber-500/30 bg-amber-500/5 text-amber-500"
                          }`}>
                            <span className="font-mono">Full Disk Access</span>
                            <span className="font-semibold">{diagResult.permissions.fullDiskAccess ? "Granted" : "Optional"}</span>
                          </div>
                        </div>
                      )}

                      {/* Raw Audit Logs */}
                      <div className="rounded-lg bg-black/80 p-4 font-mono text-xs text-emerald-400 overflow-x-auto max-h-80">
                        <pre>{JSON.stringify(diagResult, null, 2)}</pre>
                      </div>
                    </div>
                  ) : (
                    <div className="p-8 rounded-xl border border-dashed border-border text-center space-y-2">
                      <Activity className="w-8 h-8 text-muted-foreground mx-auto opacity-50" />
                      <p className="text-sm font-medium">No diagnostic report loaded yet.</p>
                      <p className="text-xs text-muted-foreground">
                        Click "Run System Diagnostics" to trigger live inspection across all connected agents.
                      </p>
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
