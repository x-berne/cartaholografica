const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");

const FPS = 60;
const DURATION_SECONDS = 10;
const TOTAL_FRAMES = FPS * DURATION_SECONDS;
// 540x960 con deviceScaleFactor 2 genera un video final de 1080x1920 (9:16 Full HD)
// manteniendo la proporción ideal de la carta (380px de ancho CSS) sin tocar index.html
const VIEWPORT = { width: 540, height: 960, scale: 2 };
const OUTPUT_FILE = path.join(__dirname, "demo.mp4");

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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-demo-"));
  const indexUrl = pathToFileURL(path.join(__dirname, "index.html")).href;

  console.log(`Usando navegador: ${browserPath}`);
  console.log(`Usando FFmpeg: ${ffmpegPath}`);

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

    // Esperar a que carguen la imagen y las fuentes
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
            // Activar el estado hover usando los listeners originales de index.html
            const card = document.querySelector(".your-element");
            card.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            card.vanillaTilt.updateElementPosition();
            window.__baseTiltRect = {
              left: card.vanillaTilt.left,
              top: card.vanillaTilt.top,
              width: card.vanillaTilt.width,
              height: card.vanillaTilt.height,
            };
            // Desactivar transiciones CSS asíncronas para que el render cuadro a cuadro sea exacto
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

            // 1. Entrada general en disolución (opacity: 0.0 -> 1.0)
            const opacity = smoothstep(0.0, 0.09, p);
            card.style.opacity = String(opacity);

            // 2. Cámara virtual por escenas:
            // - Escena 1 (0.00 -> 0.32): Zoom 500% en Arriba-Centro (focusY = -0.26)
            // - Transición (0.30 -> 0.42): Paneo suave hacia Abajo-Centro (focusY = +0.26)
            // - Escena 2 (0.42 -> 0.64): Zoom 500% en Abajo-Centro (focusY = +0.26)
            // - Escena 3 (0.62 -> 1.00): Zoom Out a cuerpo entero (scale 1.05 -> 1.0, focusY = 0)
            const pan1to2 = smootherstep(0.30, 0.42, p);
            const zoomOut = smootherstep(0.62, 0.78, p);
            const settleEnd = smootherstep(0.90, 0.99, p);

            const focusX = 0;
            const focusYZoomed = lerp(-0.26, 0.26, pan1to2);
            const focusY = lerp(focusYZoomed, 0, zoomOut);

            const activeScale = lerp(1.05, 1.0, settleEnd);
            const zoom = lerp(5.0, activeScale, zoomOut);

            const panX = -focusX * base.width * zoom;
            const panY = -focusY * base.height * zoom;

            // 3. Barridos diagonales de inclinación por escena (coordenadas normalizadas [0, 1])
            // Escena 1: Barrido diagonal cruzando Arriba-Centro
            const s1 = smootherstep(0.01, 0.33, p);
            const x1 = lerp(0.14, 0.86, s1);
            const y1 = lerp(0.10, 0.44, s1);

            // Escena 2: Barrido diagonal inverso cruzando Abajo-Centro
            const s2 = smootherstep(0.35, 0.65, p);
            const x2 = lerp(0.86, 0.14, s2);
            const y2 = lerp(0.56, 0.90, s2);

            // Escena 3: Barrido diagonal limpio de cuerpo entero y regreso al centro
            const s3 = smootherstep(0.66, 0.92, p);
            const x3Sweep = lerp(0.10, 0.90, s3);
            const y3Sweep = lerp(0.12, 0.88, s3);
            const x3 = lerp(x3Sweep, 0.5, settleEnd);
            const y3 = lerp(y3Sweep, 0.5, settleEnd);

            const blend12 = smootherstep(0.31, 0.39, p);
            const blend23 = smootherstep(0.62, 0.70, p);

            const normX = lerp(lerp(x1, x2, blend12), x3, blend23);
            const normY = lerp(lerp(y1, y2, blend12), y3, blend23);

            vt.event = {
              clientX: base.left + normX * base.width,
              clientY: base.top + normY * base.height,
            };
            vt.update();

            card.style.scale = String(zoom);
            card.style.translate = \`\${panX.toFixed(2)}px \${panY.toFixed(2)}px\`;

            // Al asentarse al final, suavizar glare y sombra hacia el reposo
            if (settleEnd > 0) {
              const envEnd = 1 - settleEnd;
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

      if ((frame + 1) % 60 === 0 || frame === TOTAL_FRAMES - 1) {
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
