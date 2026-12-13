import 'dotenv/config';
import express, { type Request, Response, NextFunction } from "express";
import cookieParser from "cookie-parser";
import path from "path";
import { registerRoutes } from "./routes";
import { registerHealthRoutes } from "./health";
import { setupVite, serveStatic } from "./vite";
import { log } from "./utils";
import { seedDatabase } from "./seed";
import { backgroundWorker } from "./worker";
import { startInboxSyncJob, stopInboxSyncJob } from "./inbox-sync";
import {
  ensureUploadsRoot,
  isImagePath,
  MISSING_MEDIA_PLACEHOLDER_SVG,
  UPLOADS_MISSING_MEDIA,
  UPLOADS_ROOT,
  UPLOADS_URL_PREFIX,
} from "./uploads";

const app = express();

// Trust proxy (nginx) - required for secure cookies behind reverse proxy
app.set('trust proxy', 1);

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}

app.use(express.json({
  limit: '50mb', // Allow larger payloads for base64 file uploads
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ limit: '50mb', extended: false }));
app.use(cookieParser());

// Serve uploaded media files statically. UPLOADS_DIR points this at a
// persistent volume so runtime uploads survive redeploys.
ensureUploadsRoot();
app.use(UPLOADS_URL_PREFIX, express.static(UPLOADS_ROOT));

// Terminate missing-upload requests here. Without this they fall through to the
// SPA catch-all below, which answers index.html with a 200 — the browser gets
// HTML where it expects media, renders a broken image, and nothing shows up in
// the logs. Set UPLOADS_MISSING_MEDIA=placeholder to serve a neutral SVG for
// images instead of a 404.
app.use(UPLOADS_URL_PREFIX, (req, res) => {
  res.set("Cache-Control", "no-store");

  // The request logger only records /api paths, so surface misses here.
  console.warn(`[Uploads] Missing media: ${req.path}`);

  if (UPLOADS_MISSING_MEDIA === "placeholder" && isImagePath(req.path)) {
    return res.status(200).type("image/svg+xml").send(MISSING_MEDIA_PLACEHOLDER_SVG);
  }

  return res.status(404).type("text/plain").send("Not found");
});

app.use((req, res, next) => {
  const start = Date.now();
  // Redact capability tokens from the logged path (tokens are secrets).
  // Phase 4A-3a-2: chat tokens are capability secrets too — `/api/public/chat/
  // <token>/session` would otherwise write the plaintext token to the PM2 log on
  // every bootstrap. `{20,}` keeps the literal `/chat/session`, `/chat/messages`
  // etc. readable; a real token is 43 chars (32 bytes base64url).
  const path = req.path
    .replace(/\/share\/[A-Za-z0-9_-]+/, "/share/[redacted]")
    .replace(/\/chat\/[A-Za-z0-9_-]{20,}/, "/chat/[redacted]");
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  // Seed database with initial data
  try {
    await seedDatabase();
  } catch (error) {
    log(`Seed database error (may be expected if data already exists): ${error}`);
  }

  // Health is registered before the rest so it stays reachable even if a later
  // route setup throws, and so monitoring never waits on domain logic.
  registerHealthRoutes(app);
  registerRoutes(app);

  const server = (app as any).server;

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    res.status(status).json({ message });
    throw err;
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
     const __dirname = path.resolve();
    const clientDist = path.join(__dirname, "client-dist");
    app.use(express.static(clientDist));
    app.get("*", (_, res) => {
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  
  const httpServer = server || app.listen({
    port,
    host: "0.0.0.0",
  }, () => {
    log(`serving on port ${port}`);
    // Start background worker for job processing and daily balance deduction
    backgroundWorker.start();
    // Keep the WHAPI inbox (contacts + history) in sync in the background.
    startInboxSyncJob();
  });

  // Graceful shutdown
  process.on('SIGTERM', () => {
    log('SIGTERM signal received: closing HTTP server');
    backgroundWorker.stop();
    stopInboxSyncJob();
    httpServer.close(() => {
      log('HTTP server closed');
    });
  });
})();
