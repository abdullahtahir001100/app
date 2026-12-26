"use client";

import React, { useEffect, useState, useRef, useCallback } from "react";
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Printer,
  Download,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import { AppSidebar } from "@/components/app-sidebar";
import { ARCHITECTURE_DIAGRAMS } from "@/lib/architecture-diagrams";
import { PremiumGate } from "@/components/premium-card";
import { FullPageLoader } from "@/components/full-page-loader";
import { useFeatureAccess } from "@/hooks/use-feature-access";

let mermaidInitialized = false;

function loadMermaid(): Promise<any> {
  if (typeof window === "undefined") return Promise.reject("SSR");
  if ((window as any).mermaid) return Promise.resolve((window as any).mermaid);

  return new Promise((resolve, reject) => {
    const existing = document.getElementById("zenvora-mermaid-script");
    if (existing) {
      if ((window as any).mermaid) {
        resolve((window as any).mermaid);
      } else {
        existing.addEventListener("load", () => resolve((window as any).mermaid));
        existing.addEventListener("error", (e) => reject(e));
      }
      return;
    }

    const script = document.createElement("script");
    script.id = "zenvora-mermaid-script";
    script.src = "https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js";
    script.async = true;
    script.onload = () => {
      if ((window as any).mermaid) {
        resolve((window as any).mermaid);
      } else {
        reject(new Error("Mermaid object not attached to window"));
      }
    };
    script.onerror = () => reject(new Error("Failed to load Mermaid from CDN"));
    document.head.appendChild(script);
  });
}

const MermaidSvgViewer = React.memo(function MermaidSvgViewer({
  diagramId,
  mermaidCode,
  scale,
  onReadySize,
}: {
  diagramId: string;
  mermaidCode: string;
  scale: number;
  onReadySize?: (w: number, h: number) => void;
}) {
  const [svgContent, setSvgContent] = useState<string>("");
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setBaseSize(null);

    const render = async () => {
      try {
        const mermaid = await loadMermaid();
        if (!mermaidInitialized) {
          mermaid.initialize({
            startOnLoad: false,
            theme: "default",
            themeVariables: {
              fontFamily: "Inter, -apple-system, BlinkMacSystemFont, sans-serif",
              fontSize: "14px",
              primaryColor: "#f4f4f5",
              primaryTextColor: "#18181b",
              primaryBorderColor: "#a1a1aa",
              lineColor: "#52525b",
              secondaryColor: "#fafafa",
              tertiaryColor: "#f4f4f5",
              background: "#ffffff",
              mainBkg: "#ffffff",
              nodeBorder: "#d4d4d8",
              clusterBkg: "#fafafa",
              clusterBorder: "#d4d4d8",
            },
            securityLevel: "loose",
            flowchart: { curve: "basis", useMaxWidth: false, htmlLabels: true },
            sequence: { useMaxWidth: false, showSequenceNumbers: true },
            er: { useMaxWidth: false },
            state: { useMaxWidth: false },
          });
          mermaidInitialized = true;
        }

        const renderId = `zen-svg-${diagramId.replace(/[^a-zA-Z0-9_-]/g, "")}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const { svg } = await mermaid.render(renderId, mermaidCode);

        if (!cancelled) {
          setSvgContent(svg);
          setLoading(false);
        }
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message || "Failed to render diagram");
          setLoading(false);
        }
      }
    };

    void render();
    return () => {
      cancelled = true;
    };
  }, [diagramId, mermaidCode]);

  // Measure natural vector viewBox size once SVG is mounted
  useEffect(() => {
    if (!svgContent || !containerRef.current) return;
    const svgEl = containerRef.current.querySelector("svg");
    if (!svgEl) return;

    svgEl.style.maxWidth = "none";
    svgEl.style.maxHeight = "none";

    const vb = svgEl.viewBox?.baseVal;
    let w = vb && vb.width > 0 ? vb.width : svgEl.getBoundingClientRect().width;
    let h = vb && vb.height > 0 ? vb.height : svgEl.getBoundingClientRect().height;
    if (!w || w < 100) w = 1100;
    if (!h || h < 80) h = 700;

    setBaseSize({ w, h });
    onReadySize?.(w, h);
  }, [svgContent, onReadySize]);

  // Apply crisp vector width/height directly on the <svg> (never pixelated CSS scale!)
  useEffect(() => {
    if (!containerRef.current || !baseSize) return;
    const svgEl = containerRef.current.querySelector("svg");
    if (!svgEl) return;
    svgEl.style.width = `${Math.round(baseSize.w * scale)}px`;
    svgEl.style.height = `${Math.round(baseSize.h * scale)}px`;
  }, [baseSize, scale]);

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-24 text-muted-foreground font-mono text-xs">
        <RefreshCw className="w-4 h-4 animate-spin" />
        <span>Rendering vector diagram…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6 rounded-xl border border-destructive/30 bg-destructive/10 text-destructive text-xs text-center max-w-md mx-auto">
        {error}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      id={`mermaid-container-${diagramId}`}
      className="flex items-center justify-center select-none pointer-events-none"
      dangerouslySetInnerHTML={{ __html: svgContent }}
    />
  );
});

export default function ArchitecturePage() {
  const { allowed, loading } = useFeatureAccess("architecture");
  const [activeIndex, setActiveIndex] = useState(0);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const sliderRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const dragRef = useRef<{ active: boolean; startX: number; startY: number; panX: number; panY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    panX: 0,
    panY: 0,
  });

  const activeDiagram = ARCHITECTURE_DIAGRAMS[activeIndex] || ARCHITECTURE_DIAGRAMS[0];
  const activeTab = activeDiagram.id;

  const fitToViewport = useCallback((svgW: number, svgH: number) => {
    const vp = viewportRef.current;
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    const pad = 48;
    const fitW = (rect.width - pad) / svgW;
    const fitH = (rect.height - pad) / svgH;
    // Pick a crisp readable default scale (at least 0.55, capped at 1.15)
    const initial = Math.min(1.15, Math.max(0.55, Number(Math.min(fitW, fitH).toFixed(2))));
    setScale(initial);
    setPan({ x: 0, y: 0 });
  }, []);

  const selectDiagram = (idx: number) => {
    const clamped = (idx + ARCHITECTURE_DIAGRAMS.length) % ARCHITECTURE_DIAGRAMS.length;
    setActiveIndex(clamped);
    setPan({ x: 0, y: 0 });
  };

  const scrollSlider = (dir: -1 | 1) => {
    sliderRef.current?.scrollBy({ left: dir * 240, behavior: "smooth" });
  };

  // Non-passive wheel + Safari gesture listeners so two-finger pinch zooms ONLY the diagram, never the whole page!
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const curScale = scaleRef.current;
      // Pinch-to-zoom sends ctrlKey=true with smaller deltaY; regular scroll also zooms smoothly
      const intensity = e.ctrlKey ? 0.012 : 0.0025;
      const factor = Math.exp(-e.deltaY * intensity);
      const next = Math.min(5, Math.max(0.25, Number((curScale * factor).toFixed(3))));
      if (next === curScale) return;

      const rect = vp.getBoundingClientRect();
      const px = e.clientX - rect.left - rect.width / 2;
      const py = e.clientY - rect.top - rect.height / 2;
      const ratio = next / curScale;

      setPan((prev) => ({
        x: px - (px - prev.x) * ratio,
        y: py - (py - prev.y) * ratio,
      }));
      setScale(next);
    };

    const preventGesture = (e: Event) => {
      e.preventDefault();
    };

    vp.addEventListener("wheel", onWheel, { passive: false });
    vp.addEventListener("gesturestart", preventGesture, { passive: false });
    vp.addEventListener("gesturechange", preventGesture, { passive: false });
    vp.addEventListener("gestureend", preventGesture, { passive: false });

    return () => {
      vp.removeEventListener("wheel", onWheel);
      vp.removeEventListener("gesturestart", preventGesture);
      vp.removeEventListener("gesturechange", preventGesture);
      vp.removeEventListener("gestureend", preventGesture);
    };
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    setIsDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    setPan({
      x: dragRef.current.panX + (e.clientX - dragRef.current.startX),
      y: dragRef.current.panY + (e.clientY - dragRef.current.startY),
    });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current.active = false;
    setIsDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const resetView = () => {
    const svgEl = document.getElementById(`mermaid-container-${activeTab}`)?.querySelector("svg");
    if (svgEl) {
      const vb = svgEl.viewBox?.baseVal;
      if (vb && vb.width > 0 && vb.height > 0) {
        fitToViewport(vb.width, vb.height);
        return;
      }
    }
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const downloadSvg = () => {
    const svg = document.getElementById(`mermaid-container-${activeTab}`)?.querySelector("svg");
    if (!svg) return;
    const svgData = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `zenvora_${activeTab}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const downloadPng = () => {
    const svg = document.getElementById(`mermaid-container-${activeTab}`)?.querySelector("svg");
    if (!svg) return;
    const svgData = new XMLSerializer().serializeToString(svg);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const img = new Image();
    const vb = svg.viewBox?.baseVal;
    const w = vb && vb.width > 0 ? vb.width : svg.getBoundingClientRect().width || 1200;
    const h = vb && vb.height > 0 ? vb.height : svg.getBoundingClientRect().height || 800;
    const factor = 2;
    canvas.width = Math.round(w * factor);
    canvas.height = Math.round(h * factor);

    img.onload = () => {
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const a = document.createElement("a");
      a.href = canvas.toDataURL("image/png");
      a.download = `zenvora_${activeTab}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    };
    img.src = "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svgData)));
  };

  if (loading) {
    return <FullPageLoader message="Verifying architecture access…" />;
  }

  if (!allowed) {
    return (
      <div className="min-h-screen bg-background text-foreground flex">
        <AppSidebar />
        <main className="sidebar-aware-main flex-1 flex items-center justify-center p-6">
          <PremiumGate
            featureKey="architecture"
            title="System Architecture"
            description="Interactive system topology and protocol flow diagrams."
            price="$49.99/mo"
            features={[
              "Interactive Mermaid architecture diagrams with SVG/PNG export",
              "End-to-end protocol & streaming topology",
            ]}
            onUnlocked={() => window.location.reload()}
          />
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground flex">
      <AppSidebar />

      <main className="sidebar-aware-main flex-1 min-w-0 w-full h-screen flex flex-col p-3 md:p-5 gap-3 overflow-hidden">
        {/* Diagram Slider Bar + Small Action Buttons (No Header) */}
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-2.5 py-2 no-print">
          <button
            type="button"
            onClick={() => scrollSlider(-1)}
            className="h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-lg border border-border bg-background text-muted-foreground hover:text-foreground transition"
            title="Scroll Left"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>

          <div
            ref={sliderRef}
            className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar"
          >
            {ARCHITECTURE_DIAGRAMS.map((diag, idx) => {
              const isActive = idx === activeIndex;
              return (
                <button
                  key={diag.id}
                  type="button"
                  onClick={() => selectDiagram(idx)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs whitespace-nowrap transition border ${
                    isActive
                      ? "bg-foreground text-background border-foreground font-semibold"
                      : "bg-background text-muted-foreground border-border hover:text-foreground"
                  }`}
                >
                  <span className="font-mono text-[10px] opacity-75">{diag.number}.</span>
                  <span>{diag.title}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => scrollSlider(1)}
            className="h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-lg border border-border bg-background text-muted-foreground hover:text-foreground transition"
            title="Scroll Right"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>

          <div className="h-4 w-px bg-border mx-0.5 hidden sm:block" />

          {/* Compact Zoom & Export Action Buttons */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setScale((s) => Math.max(0.25, Number((s - 0.2).toFixed(2))))}
              className="h-7 px-2 inline-flex items-center justify-center rounded-lg border border-border bg-background text-xs hover:bg-muted transition"
              title="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono w-10 text-center text-muted-foreground select-none">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(5, Number((s + 0.2).toFixed(2))))}
              className="h-7 px-2 inline-flex items-center justify-center rounded-lg border border-border bg-background text-xs hover:bg-muted transition"
              title="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={resetView}
              className="h-7 px-2 inline-flex items-center justify-center rounded-lg border border-border bg-background text-xs hover:bg-muted transition"
              title="Fit / Reset View"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>

            <div className="h-4 w-px bg-border mx-0.5" />

            <button
              type="button"
              onClick={downloadSvg}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg border border-border bg-background text-[11px] font-medium hover:bg-muted transition"
              title="Download SVG"
            >
              <Download className="w-3 h-3" />
              <span>SVG</span>
            </button>
            <button
              type="button"
              onClick={downloadPng}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg border border-border bg-background text-[11px] font-medium hover:bg-muted transition"
              title="Download PNG"
            >
              <Download className="w-3 h-3" />
              <span>PNG</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg bg-foreground text-background text-[11px] font-medium hover:opacity-90 transition"
              title="Print"
            >
              <Printer className="w-3 h-3" />
              <span>Print</span>
            </button>
          </div>
        </div>

        {/* Interactive Vector Zoom + Drag Diagram Viewport */}
        <div
          ref={viewportRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={resetView}
          className={`diagram-viewport flex-1 relative rounded-xl border border-border bg-card overflow-hidden flex items-center justify-center touch-none select-none ${
            isDragging ? "cursor-grabbing" : "cursor-grab"
          }`}
          style={{
            backgroundImage: "radial-gradient(circle, rgba(120,120,120,0.16) 1px, transparent 1px)",
            backgroundSize: "18px 18px",
          }}
        >
          <div className="absolute top-3 left-3 z-10 px-2.5 py-1 rounded-md border border-border bg-background/90 backdrop-blur text-[11px] font-medium text-foreground pointer-events-none no-print">
            {activeDiagram.fullTitle}
          </div>

          <div
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
              transition: isDragging ? "none" : "transform 0.06s ease-out",
            }}
            className="p-6"
          >
            <MermaidSvgViewer
              key={activeDiagram.id}
              diagramId={activeDiagram.id}
              mermaidCode={activeDiagram.mermaid}
              scale={scale}
              onReadySize={fitToViewport}
            />
          </div>
        </div>
      </main>

      <style jsx global>{`
        .no-scrollbar::-webkit-scrollbar {
          display: none;
        }
        .no-scrollbar {
          -ms-overflow-style: none;
          scrollbar-width: none;
        }
        @media print {
          @page {
            size: A4 landscape;
            margin: 10mm;
          }
          .no-print {
            display: none !important;
          }
          .diagram-viewport {
            overflow: visible !important;
            border: none !important;
          }
        }
      `}</style>
    </div>
  );
}
