const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");

const FPS = 60;
const DURATION_SECONDS = 6;
const TOTAL_FRAMES = FPS * DURATION_SECONDS;
// 540x960 con deviceScaleFactor 2 genera un video final de 1080x1920 (9:16 Full HD)
// manteniendo la proporción ideal de la carta (380px de ancho CSS) sin tocar index.html
const VIEWPORT = { width: 540, height: 960, scale: 2 };
const OUTPUT_FILE = path.join(__dirname, "demo.mp4");

function findBrowserExecutable() {
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error("No se encontró Chrome ni Edge instalado.");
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
            vt.updateElementPosition();

            // Envolvente suave de entrada y salida al doble de duración (mitad de velocidad)
            const smoothstep = (a, b, x) => {
              const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
              return t * t * (3 - 2 * t);
            };
            const env = smoothstep(0.02, 0.24, p) * (1 - smoothstep(0.76, 0.98, p));

            // Trayectoria orbital a la mitad de velocidad (1 vuelta en 6s en vez de 2 vueltas en 6s)
            const theta = p * Math.PI * 2;
            const radiusX = 0.42 * env;
            const radiusY = 0.42 * env;

            const normX = 0.5 + Math.cos(theta) * radiusX;
            const normY = 0.5 + Math.sin(theta) * radiusY;

            vt.event = {
              clientX: vt.left + normX * vt.width,
              clientY: vt.top + normY * vt.height,
            };
            vt.update();

            // Escala idéntica a activateCard/deactivateCard (1 -> 1.05 -> 1)
            const scale = 1 + 0.05 * env;
            card.style.scale = String(scale);

            // Al volver al reposo en los extremos, suavizar glare y sombra como en deactivateCard()
            if (env < 1) {
              const glare = document.querySelector(".glare");
              glare.style.opacity = String(parseFloat(glare.style.opacity || 0) * env);
              card.style.setProperty("--shadow-alpha", String(parseFloat(card.style.getPropertyValue("--shadow-alpha") || 0) * env));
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
