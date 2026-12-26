"use client";

import { AppSidebar } from "@/components/app-sidebar";
import { Card } from "@/components/ui/card";
import { Sparkles, Clock } from "lucide-react";

export default function AgentOpsComingSoonPage() {
  return (
    <div className="min-h-screen bg-background text-foreground flex">
      <AppSidebar />
      <main className="sidebar-aware-main flex-1 min-w-0 flex items-center justify-center p-6">
        <Card className="w-full max-w-md border border-border bg-card rounded-2xl p-8 text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-xl border border-border bg-muted/40 flex items-center justify-center">
            <Sparkles className="w-6 h-6 text-primary" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-2xl font-display tracking-tight">Agent Ops</h1>
            <p className="text-sm text-muted-foreground">
              This workspace is currently being upgraded.
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/30 px-3 py-1 text-xs font-mono text-muted-foreground">
            <Clock className="w-3.5 h-3.5" /> Coming Soon
          </div>
        </Card>
      </main>
    </div>
  );
}
