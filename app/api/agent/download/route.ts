import { existsSync, readFileSync } from "fs";
import { mkdtemp, readFile, rm, writeFile, mkdir, copyFile } from "fs/promises";
import { execFile } from "child_process";
import { promisify } from "util";
import os from "os";
import path from "path";
import { NextRequest, NextResponse } from "next/server";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function windowsCandidates(): string[] {
  const cwd = process.cwd();
  return [
    process.env.AGENT_BINARY_PATH,
    path.join(cwd, "public", "downloads", "ZenvoraAgent.exe"),
    path.join(cwd, "public", "downloads", "win_32.exe"),
    path.join(cwd, "zenvora_agent", "target", "release", "ZenvoraAgent.exe"),
    path.join(cwd, "zenvora_agent", "target", "release", "deps", "ZenvoraAgent.exe"),
    path.join(cwd, "zenvora_agent", "target", "release", "win_32.exe"),
    path.join(cwd, "zenvora_agent", "target", "release", "deps", "win_32.exe"),
  ].filter(Boolean) as string[];
}

function androidCandidates(flavor: string): string[] {
  const cwd = process.cwd();
  if (flavor === "ultra") {
    return [
      process.env.ANDROID_ULTRA_APK_PATH,
      path.join(cwd, "public", "downloads", "Zenvora-ultra.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "ultra", "release", "android-agent-kotlin-ultra-release.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "ultra", "release", "app-ultra-release.apk"),
    ].filter(Boolean) as string[];
  }
  if (flavor === "lite") {
    return [
      process.env.ANDROID_LITE_APK_PATH,
      path.join(cwd, "public", "downloads", "Zenvora-lite.apk"),
      path.join(cwd, "public", "downloads", "ZenvoraLite.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "lite", "release", "android-agent-kotlin-lite-release.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "lite", "release", "app-lite-release.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "lite", "debug", "android-agent-kotlin-lite-debug.apk"),
      path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "lite", "debug", "app-lite-debug.apk"),
    ].filter(Boolean) as string[];
  }
  return [
    process.env.ANDROID_FULL_APK_PATH,
    process.env.ANDROID_APK_PATH,
    path.join(cwd, "public", "downloads", "Zenvora-full.apk"),
    path.join(cwd, "public", "downloads", "Zenvora.apk"),
    path.join(cwd, "public", "downloads", "ZenvoraAgent.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "full", "release", "android-agent-kotlin-full-release.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "full", "release", "app-full-release.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "enterprise", "release", "android-agent-kotlin-enterprise-release.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "play", "release", "android-agent-kotlin-play-release.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "full", "debug", "android-agent-kotlin-full-debug.apk"),
    path.join(cwd, "android-agent-kotlin", "build", "outputs", "apk", "full", "debug", "app-full-debug.apk"),
  ].filter(Boolean) as string[];
}

function macCandidates(preferPackage = true): string[] {
  const cwd = process.cwd();
  const binaryList = [
    process.env.AGENT_MACOS_BINARY_PATH,
    path.join(cwd, "public", "downloads", "ZenvoraAgent-mac"),
    path.join(cwd, "public", "downloads", "ZenvoraAgent"),
    path.join(cwd, "zenvora_agent", "target", "release", "ZenvoraAgent"),
  ];
  const packageList = [
    path.join(cwd, "public", "downloads", "ZenvoraAgent.dmg"),
    path.join(cwd, "public", "downloads", "ZenvoraAgent-mac.dmg"),
    path.join(cwd, "public", "downloads", "ZenvoraAgent-mac.zip"),
  ];
  return (preferPackage ? [...packageList, ...binaryList] : [...binaryList, ...packageList]).filter(
    Boolean
  ) as string[];
}

function linuxCandidates(): string[] {
  const cwd = process.cwd();
  return [
    process.env.AGENT_LINUX_BINARY_PATH,
    path.join(cwd, "public", "downloads", "ZenvoraAgent-linux"),
    path.join(cwd, "public", "downloads", "ZenvoraAgent"),
    path.join(cwd, "zenvora_agent", "target", "release", "ZenvoraAgent"),
    path.join(cwd, "zenvora_agent", "target", "x86_64-unknown-linux-gnu", "release", "ZenvoraAgent"),
  ].filter(Boolean) as string[];
}

export async function GET(req: NextRequest) {
  const platform = (req.nextUrl.searchParams.get("platform") || "windows").toLowerCase();
  const flavorRaw = (req.nextUrl.searchParams.get("flavor") || "lite").toLowerCase();
  const format = (req.nextUrl.searchParams.get("format") || "").toLowerCase();
  const isAndroid = platform === "android" || platform === "apk";
  const isMac = platform === "mac" || platform === "macos" || platform === "darwin";
  const isLinux = platform === "linux";

  const code = (req.nextUrl.searchParams.get("code") || "").trim();
  const manual = req.nextUrl.searchParams.get("manual") === "1";

  const flavor =
    flavorRaw === "ultra" || flavorRaw === "installer"
      ? "ultra"
      : flavorRaw === "full" || flavorRaw === "play" || flavorRaw === "enterprise"
      ? "full"
      : "lite";

  const preferZip = isMac && format !== "binary";
  let candidates: string[] = [];
  if (isAndroid) {
    candidates = androidCandidates(flavor);
  } else if (isMac) {
    candidates = macCandidates(preferZip);
  } else if (isLinux) {
    candidates = linuxCandidates();
  } else {
    candidates = windowsCandidates();
  }

  const filePath = candidates.find((p) => existsSync(p));

  if (!filePath) {
    return NextResponse.json(
      {
        success: false,
        message: isAndroid
          ? flavor === "lite"
            ? "Lite APK missing. Run: gradlew assembleLiteRelease — copy to public/downloads/Zenvora-lite.apk"
            : "Full APK missing. Run: gradlew assembleFullRelease — copy to public/downloads/Zenvora-full.apk"
          : isMac
          ? "macOS binary not found. Place ZenvoraAgent.dmg in public/downloads/ or build in zenvora_agent."
          : isLinux
          ? "Linux binary not found. Place ZenvoraAgent-linux in public/downloads/ or build in zenvora_agent."
          : "Agent binary not found. Place ZenvoraAgent.exe in public/downloads/ or set AGENT_BINARY_PATH.",
      },
      { status: 404 }
    );
  }

  let data = await readFile(filePath);

  // If Android + bootstrap code provided (Auto-Config APK), inject assets/zenvora_config.json and re-sign
  if (isAndroid && code && !manual) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getTicket } = require("../../../../server/services/bootstrapTicketService");
      const ticket = getTicket(code);
      if (ticket?.token && ticket?.userId) {
        const tmpDir = await mkdtemp(path.join(os.tmpdir(), "zv-apk-"));
        try {
          const workApk = path.join(tmpDir, "app.apk");
          const assetsDir = path.join(tmpDir, "assets");
          await mkdir(assetsDir, { recursive: true });
          await copyFile(filePath, workApk);
          const apiBase = String(ticket.apiBase || req.nextUrl.origin).replace(/\/+$/, "");
          await writeFile(
            path.join(assetsDir, "zenvora_config.json"),
            JSON.stringify({
              pair_token: String(ticket.token),
              pair_user_id: String(ticket.userId),
              api_url: apiBase,
            })
          );
          await execFileAsync("zip", ["-q", "-r", workApk, "assets/zenvora_config.json"], { cwd: tmpDir });

          // Find apksigner & zipalign (Android 11+ / targetSdk 35 requires 4-byte aligned resources.arsc before signing)
          const sdkRoot = process.env.ANDROID_HOME || path.join(os.homedir(), "Library", "Android", "sdk");
          const apksignerPaths = [
            "/usr/bin/apksigner",
            path.join(sdkRoot, "build-tools", "35.0.0", "apksigner"),
            path.join(sdkRoot, "build-tools", "34.0.0", "apksigner"),
            path.join(sdkRoot, "build-tools", "36.0.0", "apksigner"),
          ];
          const zipalignPaths = [
            "/usr/local/bin/zipalign",
            "/usr/bin/zipalign",
            path.join(sdkRoot, "build-tools", "35.0.0", "zipalign"),
            path.join(sdkRoot, "build-tools", "34.0.0", "zipalign"),
            path.join(sdkRoot, "build-tools", "36.0.0", "zipalign"),
          ];
          const apksigner = apksignerPaths.find((p) => existsSync(p));
          const zipalign = zipalignPaths.find((p) => existsSync(p));
          let targetApk = workApk;
          if (zipalign) {
            const alignedApk = path.join(tmpDir, "aligned.apk");
            await execFileAsync(zipalign, ["-f", "-p", "4", workApk, alignedApk]);
            targetApk = alignedApk;
          }
          if (apksigner) {
            const ksPropsPath = path.join(process.cwd(), "android-agent-kotlin", "keystore.properties");
            let ksArgs: string[] = [];
            if (existsSync(ksPropsPath)) {
              const propsRaw = readFileSync(ksPropsPath, "utf8");
              const getProp = (k: string) => propsRaw.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() || "";
              const storeFile = path.resolve(process.cwd(), "android-agent-kotlin", getProp("storeFile"));
              if (existsSync(storeFile)) {
                ksArgs = [
                  "--ks", storeFile,
                  "--ks-pass", `pass:${getProp("storePassword")}`,
                  "--ks-key-alias", getProp("keyAlias"),
                  "--key-pass", `pass:${getProp("keyPassword")}`,
                ];
              }
            }
            if (ksArgs.length === 0) {
              const debugKs = path.join(os.homedir(), ".android", "debug.keystore");
              if (existsSync(debugKs)) {
                ksArgs = ["--ks", debugKs, "--ks-pass", "pass:android", "--ks-key-alias", "androiddebugkey", "--key-pass", "pass:android"];
              }
            }
            if (ksArgs.length > 0) {
              await execFileAsync(apksigner, ["sign", ...ksArgs, targetApk]);
              data = await readFile(targetApk);
            }
          }
        } finally {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn("[AGENT-DOWNLOAD] Auto-config APK injection skipped:", (e as Error).message);
    }
  }

  const isZip = filePath.endsWith(".zip");
  const isDmg = filePath.endsWith(".dmg");
  const filename = isAndroid
    ? flavor === "ultra"
      ? "Zenvora-ultra.apk"
      : flavor === "lite"
      ? "Zenvora-lite.apk"
      : "Zenvora-full.apk"
    : isZip || isDmg
    ? path.basename(filePath)
    : isMac || isLinux
    ? "ZenvoraAgent"
    : "ZenvoraAgent.exe";

  const contentType = isAndroid
    ? "application/vnd.android.package-archive"
    : isDmg
    ? "application/x-apple-diskimage"
    : isZip
    ? "application/zip"
    : "application/octet-stream";

  return new NextResponse(data, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "Content-Length": String(data.byteLength),
    },
  });
}
