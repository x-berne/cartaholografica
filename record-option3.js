const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");

// Configuración general
const FPS = 50;
const DURATION_SECONDS = 10;
const TOTAL_FRAMES = FPS * DURATION_SECONDS;
const VIEWPORT = { width: 540, height: 960, scale: 2 };
const OUTPUT_FILE = path.join(__dirname, "demo-option3.mp4");

function findBrowserExecutable() {
  return "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
}

function findFfmpegExecutable() {
  const wingetLink = path.join(
    process.env.LOCALAPPDATA || "",
    "Microsoft\\WinGet\\Links\\ffmpeg.exe"
  );
  if (fs.existsSync(wingetLink)) return wingetLink;
  return "ffmpeg";
}

function launchBrowser(executablePath, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      executablePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${userDataDir}`,
        `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    let stderr = "";
    const onData = (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\r\n]+)/);
      if (match) {
        proc.stderr.off("data", onData);
        resolve({ proc, wsUrl: match[1] });
      }
    };

    proc.stderr.on("data", onData);
    proc.on("error", reject);
    proc.on("exit", (code) => {
      reject(new Error(`El navegador se cerró prematuramente (código ${code}).\n${stderr}`));
    });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (err) => reject(err));
      this.ws.addEventListener("message", (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        }
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    if (this.ws) this.ws.close();
  }
}

async function main() {
  const browserPath = findBrowserExecutable();
  const ffmpegPath = findFfmpegExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-demo3-"));
  const indexUrl = pathToFileURL(path.join(__dirname, "index.html")).href;

  console.log(`[Opción 3 - Rack Focus Cinemático]`);
  console.log(`Navegador: ${browserPath}`);
  console.log(`FFmpeg: ${ffmpegPath}`);

  const { proc: browserProc, wsUrl } = await launchBrowser(browserPath, userDataDir);
  const cdp = new CDPClient(wsUrl);

  try {
    await cdp.connect();

    const { targetInfos } = await cdp.send("Target.getTargets");
    const pageTarget = targetInfos.find((t) => t.type === "page");
    const { sessionId } = await cdp.send("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: VIEWPORT.width,
        height: VIEWPORT.height,
        deviceScaleFactor: VIEWPORT.scale,
        mobile: false,
      },
      sessionId
    );

    await cdp.send("Page.navigate", { url: indexUrl }, sessionId);

    // Esperar carga de fuentes e imagen
    await cdp.send(
      "Runtime.evaluate",
      {
        expression: `new Promise((resolve) => {
          const checkReady = async () => {
            if (document.readyState !== "complete") {
              window.addEventListener("load", checkReady, { once: true });
              return;
            }
            if (document.fonts && document.fonts.ready) {
              await document.fonts.ready;
            }
            const img = document.querySelector(".card-image img");
            if (img && !img.complete) {
              await new Promise((r) => {
                img.addEventListener("load", r, { once: true });
                img.addEventListener("error", r, { once: true });
              });
            }
            const card = document.querySelector(".your-element");
            card.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            card.vanillaTilt.updateElementPosition();
            window.__baseTiltRect = {
              left: card.vanillaTilt.left,
              top: card.vanillaTilt.top,
              width: card.vanillaTilt.width,
              height: card.vanillaTilt.height,
            };
            card.style.transition = "none";
            document.querySelector(".glare").style.transition = "none";
            document.getAnimations().forEach((anim) => anim.cancel());
            resolve();
          };
          checkReady();
        })`,
        awaitPromise: true,
      },
      sessionId
    );

    const ffmpeg = spawn(
      ffmpegPath,
      [
        "-y",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "-r",
        String(FPS),
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "18",
        "-preset",
        "slow",
        "-movflags",
        "+faststart",
        OUTPUT_FILE,
      ],
      { stdio: ["pipe", "ignore", "pipe"] }
    );

    let ffmpegStderr = "";
    ffmpeg.stderr.on("data", (d) => {
      ffmpegStderr += d.toString();
    });

    const ffmpegExit = new Promise((resolve, reject) => {
      ffmpeg.on("error", reject);
      ffmpeg.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg falló con código ${code}:\n${ffmpegStderr}`));
      });
    });

    console.log(`Renderizando ${TOTAL_FRAMES} cuadros a ${FPS} FPS...`);

    for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
      const progress = frame / TOTAL_FRAMES;

      await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const p = ${progress};
            const card = document.querySelector(".your-element");
            const vt = card.vanillaTilt;
            const base = window.__baseTiltRect;
            vt.left = base.left;
            vt.top = base.top;
            vt.width = base.width;
            vt.height = base.height;

            const clamp01 = (v) => Math.max(0, Math.min(1, v));
            const smoothstep = (a, b, x) => {
              const t = clamp01((x - a) / (b - a));
              return t * t * (3 - 2 * t);
            };
            const smootherstep = (a, b, x) => {
              const t = clamp01((x - a) / (b - a));
              return t * t * t * (t * (t * 6 - 15) + 10);
            };
            const lerp = (a, b, t) => a + (b - a) * t;

            // 1. Entrada y salida (Fade)
            const fadeIn = smoothstep(0.0, 0.04, p);
            const fadeOut = smoothstep(0.96, 0.995, p);
            const opacity = fadeIn * (1 - fadeOut);
            card.style.opacity = String(opacity);

            // 2. Rack Focus cinemático:
            // Arranca fuera de foco (16px), clava el foco a 0px en p ~ 0.20
            // Permanece perfectamente nítido (0px) durante el zoom out y remate
            // y al final sale con desenfoque suave (6px)
            const rackIn = (1 - smootherstep(0.03, 0.20, p)) * 16;
            const rackOut = smootherstep(0.95, 0.995, p) * 6;
            const lensBlur = rackIn + rackOut;
            card.style.filter = lensBlur > 0.1 ? \`blur(\${lensBlur.toFixed(2)}px)\` : "none";

            // 3. Movimiento de zoom:
            // - Push-in inicial de 1.05 a 1.90 (0.0 -> 0.20)
            // - Zoom out elegante de regreso de 1.90 a 1.00 (0.20 -> 0.72)
            const pushInProg = smootherstep(0.0, 0.20, p);
            const zoomOutProg = smootherstep(0.20, 0.72, p);

            let zoom = 1.0;
            if (p < 0.20) {
              zoom = lerp(1.05, 1.90, pushInProg);
            } else {
              zoom = lerp(1.90, 1.00, zoomOutProg);
            }

            // Paneo sutil para acompañar el acercamiento y regreso
            const focusProg = smootherstep(0.10, 0.72, p);
            const focusX = lerp(-0.08, 0.0, focusProg);
            const focusY = lerp(0.12, 0.0, focusProg);
            const panX = -focusX * base.width * zoom;
            const panY = -focusY * base.height * zoom;

            // 4. Inclinación 3D y barrido de brillo
            // Barrido principal durante el zoom y zoom out
            const tiltProg = smootherstep(0.05, 0.68, p);
            // Regreso al centro neutro tras completar el zoom out
            const settleProg = smootherstep(0.68, 0.78, p);

            const sweepX = lerp(0.15, 0.85, tiltProg);
            const sweepY = lerp(0.80, 0.20, tiltProg);

            let normX = lerp(sweepX, 0.5, settleProg);
            let normY = lerp(sweepY, 0.5, settleProg);

            // 5. Remate sutil post-neutro (0.80 -> 0.94)
            // Una vez que regresó a neutro y reposó un instante,
            // realizamos un último remate sutil con un movimiento que reaviva el holo y el glare
            if (p >= 0.80 && p <= 0.94) {
              const accentProg = (p - 0.80) / (0.94 - 0.80);
              const accentCurve = Math.sin(accentProg * Math.PI);
              normX += accentCurve * 0.28;
              normY -= accentCurve * 0.22;
            }

            vt.event = {
              clientX: base.left + normX * base.width,
              clientY: base.top + normY * base.height,
            };
            vt.update();

            card.style.scale = String(zoom);
            card.style.translate = \`\${panX.toFixed(2)}px \${panY.toFixed(2)}px\`;

            // Asentamiento final únicamente en el fade out de cierre
            if (p > 0.96) {
              const envEnd = 1 - smoothstep(0.96, 0.995, p);
              const glare = document.querySelector(".glare");
              glare.style.opacity = String(parseFloat(glare.style.opacity || 0) * envEnd);
              card.style.setProperty(
                "--shadow-alpha",
                String(parseFloat(card.style.getPropertyValue("--shadow-alpha") || 0) * envEnd)
              );
            }
          })()`,
        },
        sessionId
      );

      const { data } = await cdp.send(
        "Page.captureScreenshot",
        { format: "png" },
        sessionId
      );

      const buffer = Buffer.from(data, "base64");
      if (!ffmpeg.stdin.write(buffer)) {
        await new Promise((r) => ffmpeg.stdin.once("drain", r));
      }

      if ((frame + 1) % FPS === 0 || frame === TOTAL_FRAMES - 1) {
        console.log(`Progreso: ${frame + 1}/${TOTAL_FRAMES} cuadros`);
      }
    }

    ffmpeg.stdin.end();
    await ffmpegExit;
    console.log(`Video generado exitosamente en: ${OUTPUT_FILE}`);
  } finally {
    cdp.close();
    browserProc.kill();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});