"use client";

import { FormEvent, Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { AuthLayout } from "@/components/auth-layout";
import { AlertCircle, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { alertFromApi, alertMsg, Z } from "@/lib/messages";

export default function VerifyOTPPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center">Loading…</div>}>
      <VerifyOTPPageContent />
    </Suspense>
  );
}

function VerifyOTPPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlEmail = (searchParams.get("email") || "").trim();

  const [email, setEmail] = useState(urlEmail);
  const [otp, setOtp] = useState<string[]>(new Array(6).fill(""));
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [formError, setFormError] = useState("");
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    if (urlEmail) {
      setEmail(urlEmail);
      if (typeof window !== "undefined") {
        sessionStorage.setItem("zenvora_reset_email", urlEmail);
      }
    } else if (typeof window !== "undefined") {
      const saved = (sessionStorage.getItem("zenvora_reset_email") || "").trim();
      if (saved) setEmail(saved);
    }
  }, [urlEmail]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const handleChange = (element: HTMLInputElement, index: number) => {
    const value = element.value.replace(/[^0-9]/g, "");
    if (!value) return;

    const newOtp = [...otp];
    newOtp[index] = value.substring(value.length - 1);
    setOtp(newOtp);
    if (formError) setFormError("");

    // Focus next input
    if (index < 5 && inputRefs.current[index + 1]) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, index: number) => {
    if (e.key === "Backspace") {
      const newOtp = [...otp];
      if (otp[index] === "") {
        // Backspace on empty field, focus previous
        if (index > 0 && inputRefs.current[index - 1]) {
          inputRefs.current[index - 1]?.focus();
          newOtp[index - 1] = "";
        }
      } else {
        newOtp[index] = "";
      }
      setOtp(newOtp);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const code = otp.join("");
    if (code.length < 6) {
      alertMsg(Z.INVALID_OTP);
      return;
    }

    if (!email.trim()) {
      const msg = "Email is required.";
      setFormError(msg);
      alertMsg(Z.OTP_RESEND_FAILED, msg);
      return;
    }

    setFormError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), otp: code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const msg = data.message || "Invalid or expired OTP code.";
        setFormError(msg);
        toast.error(msg);
        return;
      }

      // Forward to password reset page with verified code
      router.push(`/reset-password?email=${encodeURIComponent(email.trim())}&otp=${encodeURIComponent(code)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to verify OTP code.";
      setFormError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    const targetEmail = email.trim();
    if (!targetEmail) {
      alertMsg(Z.OTP_RESEND_FAILED, "Please enter your email address first.");
      return;
    }
    if (resending || cooldown > 0) return;

    setResending(true);
    try {
      const res = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: targetEmail })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        alertFromApi(data, Z.OTP_RESEND_FAILED);
        return;
      }
      setOtp(new Array(6).fill(""));
      setFormError("");
      setCooldown(30);
      inputRefs.current[0]?.focus();
      alertMsg(Z.OTP_RESENT);
    } catch (err) {
      alertMsg(Z.OTP_RESEND_FAILED, err instanceof Error ? err.message : undefined);
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthLayout
      title="Secure MFA Verification"
      subtitle={
        email
          ? `We have dispatched a 6-digit access code to ${email}. Enter it to unlock.`
          : "Enter your email and the 6-digit access code sent to your inbox."
      }
    >
      <div className="space-y-6">
        {formError && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-400 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{formError}</span>
          </div>
        )}
        <form onSubmit={submit} className="space-y-6">
          {!urlEmail && (
            <div className="space-y-1.5">
              <Label htmlFor="verify-email" className="text-xs uppercase font-mono tracking-wider text-muted-foreground">
                Account Email
              </Label>
              <input
                id="verify-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                required
                className="w-full h-10 px-3 rounded-xl bg-card border border-border/80 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500/80"
              />
            </div>
          )}
          <div className="space-y-3">
            <Label className="text-xs uppercase font-mono tracking-wider text-muted-foreground block text-center">
              Verification Code (MFA OTP)
            </Label>

            <div className="flex justify-center items-center gap-2">
              {otp.map((data, index) => (
                <input
                  key={index}
                  type="text"
                  name="otp"
                  maxLength={1}
                  value={data}
                  ref={(el) => {
                    inputRefs.current[index] = el;
                  }}
                  onChange={(e) => handleChange(e.target, index)}
                  onKeyDown={(e) => handleKeyDown(e, index)}
                  className="w-12 h-14 text-center text-xl font-bold rounded-xl bg-card border border-border/80 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500/80 transition-all font-mono"
                  required
                />
              ))}
            </div>
          </div>

          <Button
            type="submit"
            className="w-full h-11 bg-foreground text-background hover:bg-foreground/90 rounded-xl font-medium transition-all duration-300 hover-lift shadow-lg relative group"
            disabled={loading}
          >
            {loading ? (
              <span className="flex items-center justify-center gap-2">
                <span className="h-4 w-4 border-2 border-background border-t-transparent rounded-full animate-spin" />
                Validating Token...
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2">
                <ShieldCheck className="w-4 h-4 " />
                Verify Access Code
              </span>
            )}
          </Button>
        </form>

        {/* Resend and back links */}
        <div className="space-y-4 pt-4 border-t border-border/40">
          <div className="text-center">
            <button
              type="button"
              onClick={handleResend}
              disabled={resending || cooldown > 0}
              className="text-xs font-mono text-primary hover:underline disabled:opacity-50 disabled:no-underline cursor-pointer disabled:cursor-not-allowed transition-colors"
            >
              {resending
                ? "Sending new OTP..."
                : cooldown > 0
                  ? `Resend OTP in ${cooldown}s`
                  : "Didn't receive the code? Resend OTP"}
            </button>
          </div>
          <div className="flex items-center justify-between text-xs font-mono">
            <Link href="/login" className="text-muted-foreground hover:underline">
              Back to Login
            </Link>
            <Link href="/" className="text-muted-foreground hover:underline">
              Optimus Home
            </Link>
          </div>
        </div>
      </div>
    </AuthLayout>
  );
}
