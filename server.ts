import express from "express";
import path from "path";
import dotenv from "dotenv";
import { createApiApp } from "./server/app";

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === "production";

async function startServer() {
  const app = createApiApp();

  // ─── Static assets / Vite dev middleware ─────────────────────────
  if (IS_PROD) {
    const distPath = path.join(process.cwd(), "dist");
    // Hashed bundles are immutable; index.html must never be cached.
    app.use(
      express.static(distPath, {
        maxAge: "1y",
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
        },
      }),
    );
    app.get("*", (_req, res) => res.sendFile(path.join(distPath, "index.html")));
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`\n  Arch Agent → http://localhost:${PORT}`);
    if (!process.env.GEMINI_API_KEY && !process.env.GEMINI_FALLBACK_API_KEY) {
      console.warn("  ⚠  GEMINI_API_KEY missing — chat, titles and cost estimation are disabled.");
    }
    if (!process.env.HUGGINGFACE_API_KEY) {
      console.warn("  ⚠  HUGGINGFACE_API_KEY missing — images use the Pollinations fallback, 3D is disabled.");
    }
    if (!process.env.DATABASE_URL) {
      console.warn("  ⚠  DATABASE_URL missing — sessions persist to browser localStorage only.");
    }
    console.log("");
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
