import Koa from "koa";
import Router from "@koa/router";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import child_process from "node:child_process";

const execFileAsync = promisify(child_process.execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = new Koa();
const router = new Router();

const PORT = Number(process.env.PORT || 3000);

const SCRCPY_DIR = path.join(__dirname, "scrcpy");
const SCRCPY_EXE = path.join(SCRCPY_DIR, "scrcpy.exe");
const ADB_EXE = path.join(SCRCPY_DIR, "adb.exe");
const INDEX_HTML = path.join(__dirname, "index.html");

const runningList = new Map(); // packageName -> { name, spawn, startedAt,displayId }

/** ------------------ utils ------------------ */
const ok = (ctx, data = "ok") => {
  ctx.status = 200;
  ctx.body = data;
};

const fail = (ctx, status = 400, message = "Bad Request", detail = undefined) => {
  ctx.status = status;
  ctx.body = { error: message, detail };
};

const normalizeLines = (str = "") =>
  str
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

const sanitizeTitle = (title = "") =>
  String(title)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .trim()
    .slice(0, 80);

const isValidResolution = (v = "") => /^\d{2,5}x\d{2,5}$/.test(v);
const isValidBitRate = (v = "") => /^\d{1,4}(K|M)?$/i.test(v);
const isValidFps = (v = "") => /^\d{1,3}$/.test(v) && Number(v) > 0 && Number(v) <= 240;
const isValidCodec = (v = "") => ["h264", "h265", "av1"].includes(v);
const isValidPackage = (v = "") => /^[a-zA-Z0-9._$]+$/.test(v);

const ensureBinExists = () => {
  if (!fs.existsSync(SCRCPY_EXE)) {
    throw new Error(`scrcpy not found: ${SCRCPY_EXE}`);
  }
  if (!fs.existsSync(ADB_EXE)) {
    throw new Error(`adb not found: ${ADB_EXE}`);
  }
};

const readIndexHtml = () => fs.readFileSync(INDEX_HTML, "utf-8");

const forceStopLauncher = async () => {
  return;
  try {
    await execFileAsync(ADB_EXE, ["shell", "am", "force-stop", "com.miui.home"], {
      windowsHide: true,
      timeout: 5000,
    });
  } catch (e) {
    console.warn("[force-stop launcher] failed:", e.message);
  }
};

const killRunningByPackage = (packageName) => {
  const item = runningList.get(packageName);
  if (!item) return false;
  try {
    item.spawn.kill();
  } catch (_) {}
  runningList.delete(packageName);
  return true;
};

const killAllRunning = () => {
  for (const [pkg, item] of runningList.entries()) {
    try {
      item.spawn.kill();
    } catch (_) {}
    runningList.delete(pkg);
  }
};

/** ------------------ middleware ------------------ */
app.use(async (ctx, next) => {
  const start = Date.now();
  try {
    await next();
  } catch (err) {
    console.error("[Unhandled Error]", err);
    fail(ctx, 500, "Internal Server Error", err?.message);
  } finally {
    const ms = Date.now() - start;
    // console.log(`${ctx.method} ${ctx.url} -> ${ctx.status} (${ms}ms)`);
  }
});

/** ------------------ routes ------------------ */

// index
router.get("/", (ctx) => {
  try {
    ctx.type = "text/html; charset=utf-8";
    ctx.body = readIndexHtml();
  } catch (e) {
    fail(ctx, 500, "Failed to read index.html", e.message);
  }
});

// health
router.get("/api/health", (ctx) => {
  ok(ctx, {
    uptime: process.uptime(),
    runningCount: runningList.size,
    now: Date.now(),
  });
});

// running list
router.get("/api/runningList", (ctx) => {
  ok(
    ctx,
    Array.from(runningList.entries()).map(([packageName, v]) => ({
      packageName,
      name: v.name,
      startedAt: v.startedAt,
    })),
  );
});

// exit app
router.get("/api/exitApp", (ctx) => {
  const pkg = String(ctx.query.package || "").trim();
  if (!pkg) return fail(ctx, 400, "Missing package");
  const exited = killRunningByPackage(pkg);
  ok(ctx, { ok: true, exited });
});

// launch app
router.get("/api/launchApp", (ctx) => {
  const pkg = String(ctx.query.package || "").trim();
  const name = sanitizeTitle(String(ctx.query.name || pkg || "scrcpy"));
  const resolution = String(ctx.query.resolution || "1224x2712").trim();
  const vbr = String(ctx.query.vbr || "8M").trim();
  const fps = String(ctx.query.fps || "60").trim();
  const vcodec = String(ctx.query.vcodec || "h264").trim();

  if (!pkg || !isValidPackage(pkg)) return fail(ctx, 400, "Invalid package");
  if (!isValidResolution(resolution)) return fail(ctx, 400, "Invalid resolution, expect 1080x2400");
  if (!isValidBitRate(vbr)) return fail(ctx, 400, "Invalid vbr, expect 8M / 1024K / 8");
  if (!isValidFps(fps)) return fail(ctx, 400, "Invalid fps, expect 1-240");
  if (!isValidCodec(vcodec)) return fail(ctx, 400, "Invalid vcodec");

  // 如果已运行，先关闭旧实例
  killRunningByPackage(pkg);

  // 不拼接字符串，全部参数数组传递，避免注入风险
  const args = [
    `--new-display=${resolution}`,
    "--stay-awake",
    "--no-audio",
    "--no-vd-system-decorations",
    `--window-title=${name}`,
    `--video-bit-rate=${vbr}`,
    `--video-codec=${vcodec}`,
    `--max-fps=${fps}`,
    `--start-app=${pkg}`,
  ];

  try {
    const spawn = child_process.spawn(SCRCPY_EXE, args, {
      cwd: SCRCPY_DIR,
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    spawn.stdout.on("data", (buf) => {
      const text = String(buf || "").trim();
      const match = text.match(/\(id=(\d+)\)/);
      const displayId = match ? Number(match[1]) : null;
      if (displayId != null) {
        const item = runningList.get(pkg);
        if (item) item.displayId = displayId;
      }
      if (text) console.log(`[scrcpy:${pkg}] ${text}`);
    });

    spawn.stderr.on("data", (buf) => {
      const text = String(buf || "").trim();
      if (text) console.warn(`[scrcpy:${pkg}:err] ${text}`);
    });

    spawn.on("exit", async (code, signal) => {
      const cur = runningList.get(pkg);
      if (cur && cur.spawn === spawn) {
        runningList.delete(pkg);
      }
      console.log(`[scrcpy:${pkg}] exited code=${code}, signal=${signal}`);
      await forceStopLauncher();
    });

    spawn.on("error", (err) => {
      console.error(`[scrcpy:${pkg}] spawn error:`, err.message);
      const cur = runningList.get(pkg);
      if (cur && cur.spawn === spawn) runningList.delete(pkg);
    });

    runningList.set(pkg, {
      name,
      spawn,
      startedAt: Date.now(),
      displayId: null,
    });

    ok(ctx, { ok: true, package: pkg, name });
  } catch (e) {
    fail(ctx, 500, "Failed to launch app", e.message);
  }
});

// app list
router.get("/api/appList", async (ctx) => {
  try {
    const { stdout } = await execFileAsync(SCRCPY_EXE, ["--list-apps"], {
      cwd: SCRCPY_DIR,
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 1024 * 1024 * 10,
    });

    let device = "";
    const list = normalizeLines(stdout)
      .map((line) => {
        if (line.startsWith("[server] INFO: Device: ")) {
          device = line.replace("[server] INFO: Device: ", "").trim();
        }
        return line;
      })
      .filter((line) => /^[\*-]/.test(line))
      .map((line) => {
        const raw = line.replace(/\s\s+/g, "|").split("|");
        return {
          packageName: (raw[1] || "").trim(),
          name: (raw[0] || "").trim(),
        };
      })
      .filter((x) => x.packageName && x.name);

    ok(ctx, { device, list });
  } catch (e) {
    fail(ctx, 500, "Failed to get app list", e.message);
  }
});

// connect check
router.get("/api/connect", async (ctx) => {
  try {
    const { stdout } = await execFileAsync(ADB_EXE, ["devices"], {
      cwd: SCRCPY_DIR,
      windowsHide: true,
      timeout: 8000,
    });

    const lines = normalizeLines(stdout);
    // 第一行通常是 "List of devices attached"
    const devices = lines.slice(1).filter((line) => /\bdevice\b/.test(line));

    if (devices.length > 0) {
      ctx.status = 200;
      ctx.body = { connected: true, devices };
    } else {
      ctx.status = 404;
      ctx.body = { connected: false, devices: [] };
    }
  } catch (e) {
    fail(ctx, 500, "ADB check failed", e.message);
  }
});

app.use(router.routes()).use(router.allowedMethods());

const getDisplays = async function () {
  const stdout = await adbShell(["dumpsys activity activities | grep mVisibleWindowsWithDisplayId"]);
  const result = new Map();
  // 先截取 mVisibleWindowsWithDisplayId:[ ... ] 内部内容（可选，但更稳）
  const rootMatch = stdout.match(/mVisibleWindowsWithDisplayId:\[\s*(.*)\s*\]\s*$/);
  const content = rootMatch ? rootMatch[1] : stdout;
  // 匹配每个 Display{id}:[...]
  const reg = /Display(\d+):\[(.*?)\]/g;
  let m;
  while ((m = reg.exec(content)) !== null) {
    const displayId = Number(m[1]);
    const rawList = m[2].trim();
    // 按空白切分，过滤空字符串
    const arr = rawList ? rawList.split(/\s+/).filter(Boolean) : [];
    result.set(displayId, arr);
  }
  return result;
};

const adbShell = async (args, opts = {}) => {
  const { stdout } = await execFileAsync(ADB_EXE, ["shell", ...args], {
    cwd: SCRCPY_DIR,
    windowsHide: true,
    timeout: opts.timeout ?? 3000,
    maxBuffer: 1024 * 1024 * 5,
  });
  return String(stdout || "");
};

const reconcileDisplaysAndCloseEmpty = async () => {
  if (runningList.size === 0) return;
  let displays;
  try {
    displays = await getDisplays(); // Map<displayId, string[]>
  } catch (e) {
    console.warn("[reconcileDisplays] getDisplays failed:", e.message);
    return;
  }
  for (const [pkg, item] of runningList.entries()) {
    const displayId = item.displayId;
    // 还没拿到 displayId，先跳过
    if (displayId == null) continue;
    const arr = displays.get(displayId);
    const isEmpty = !arr || arr.length === 0;
    if (isEmpty) {
      console.log(`[auto-close] package=${pkg}, displayId=${displayId}, reason=empty visible windows`);
      try {
        item.spawn.kill();
      } catch (_) {}
      runningList.delete(pkg);
    }
  }
};

/** ------------------ startup & shutdown ------------------ */
try {
  ensureBinExists();
  const displayWatchTimer = setInterval(() => {
    reconcileDisplaysAndCloseEmpty().catch((e) => {
      console.warn("[displayWatch] unexpected error:", e.message);
    });
  }, 2000);
} catch (e) {
  console.error("[Startup Error]", e.message);
  process.exit(1);
}

const server = app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});

const shutdown = (signal) => {
  console.log(`\n[${signal}] shutting down...`);
  killAllRunning();
  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });
  clearInterval(displayWatchTimer);
  setTimeout(() => process.exit(1), 3000);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
