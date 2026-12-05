import express, { type Request, type Response } from "express";
import compression from "compression";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import {
  ARCHITECT_SYSTEM_INSTRUCTION,
  SUPPORT_SYSTEM_INSTRUCTION,
  SURVEYOR_SYSTEM_INSTRUCTION,
  PROMPT_ENGINEER_INSTRUCTION,
  TITLE_INSTRUCTION,
  COST_SCHEMA,
  buildCostPrompt,
  CHAT_MODEL,
  FALLBACK_MODELS,
} from "./prompts";
import {
  isDatabaseConfigured,
  listSessions,
  upsertSessions,
  deleteSessionById,
} from "./db";

dotenv.config();

type ChatTurn = { role: "user" | "model"; text: string };

/** Drop empty turns and make sure history starts with a user turn (Gemini rejects otherwise). */
function toContents(history: unknown): { role: "user" | "model"; parts: { text: string }[] }[] {
  if (!Array.isArray(history)) return [];
  const turns = (history as ChatTurn[])
    .filter((m) => m && typeof m.text === "string" && m.text.trim() !== "")
    .map((m) => ({
      role: m.role === "model" ? ("model" as const) : ("user" as const),
      parts: [{ text: String(m.text) }],
    }));
  while (turns.length > 0 && turns[0].role === "model") turns.shift();
  return turns;
}

/**
 * Serialises image fetches.
 *
 * The keyless fallback provider rate-limits to roughly one request per client
 * IP: generating four variants at once reliably returned 429 for three of
 * them, so three of four cards came back empty. The limit is per-IP and the
 * server *is* the IP, so the queue belongs here, not in the browser.
 */
const SLOTS = 1;
let active = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(job: () => Promise<T>): Promise<T> {
  if (active >= SLOTS) await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
  try {
    return await job();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/**
 * Fetch an image within a strict 50s total time budget (staying below Vercel's 60s timeout).
 * In keyless mode, only retries short waits that fit comfortably inside the remaining budget.
 */
async function fetchImage(
  url: string,
  headers?: Record<string, string>,
  isKeyless = true,
  attempts = 3,
): Promise<globalThis.Response> {
  const deadline = Date.now() + 45_000;
  let lastStatus = 0;

  for (let i = 0; i < attempts; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 2_000) break;

    try {
      const r = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(Math.min(remaining, 35_000)),
      });
      if (r.ok) return r;

      lastStatus = r.status;
      if (r.status === 402) {
        const body = await r.text().catch(() => "");
        const match = body.match(/Retry after (\d+)s/i);
        const timeLeft = deadline - Date.now();
        if (match && i < attempts - 1) {
          const waitMs = (Number(match[1]) + 1) * 1000;
          // Only sleep if both the wait and a follow-up fetch fit under the 50s cap.
          if (waitMs > 0 && timeLeft - waitMs >= 8_000) {
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            continue;
          }
        }
        return new Response(body, { status: r.status, headers: r.headers });
      }
      if (r.status !== 429 && r.status < 500) return r; // not worth retrying

      const backoff = isKeyless
        ? Math.min(2500 * (i + 1), Math.max(0, deadline - Date.now() - 8_000))
        : 1500 * 2 ** i + Math.random() * 800;
      if (backoff <= 500 || deadline - Date.now() - backoff < 8_000) break;
      await new Promise((resolve) => setTimeout(resolve, backoff));
    } catch (err) {
      if (i === attempts - 1 || deadline - Date.now() < 8_000) throw err;
      const wait = Math.min(900 * 2 ** i, Math.max(500, deadline - Date.now() - 8_000));
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  throw new Error(`provider returned ${lastStatus || 504} within time budget`);
}

export function createApiApp() {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
  const GEMINI_FALLBACK_API_KEY = process.env.GEMINI_FALLBACK_API_KEY || "";
  const HF_API_KEY = process.env.HUGGINGFACE_API_KEY || "";

  const geminiKeys = [GEMINI_API_KEY, GEMINI_FALLBACK_API_KEY].filter(Boolean);
  // One client per configured key; falls back across keys and models if rate-limited.
  const clients = geminiKeys.map((apiKey) => new GoogleGenAI({ apiKey }));
  const models = Array.from(new Set([CHAT_MODEL, ...FALLBACK_MODELS]));
  // Avoid hammering Hugging Face on every image variant after an explicit 402/billing exhaustion.
  let hfPausedUntil = 0;

  async function withGeminiClient<T>(
    fn: (client: GoogleGenAI, model: string) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (const model of models) {
      for (let i = 0; i < clients.length; i++) {
        try {
          return await fn(clients[i], model);
        } catch (err: any) {
          lastError = err;
          if (err?.name === "AbortError") throw err;
          console.warn(
            `[AI] Gemini (${model}, key #${i + 1}) failed (${err?.status || err?.message}); trying fallback.`,
          );
        }
      }
    }
    throw lastError;
  }

  function requireAI(res: Response): boolean {
    if (clients.length > 0) return true;
    res.status(503).json({
      error: "GEMINI_API_KEY is not configured. Copy .env.example to .env and add your key.",
    });
    return false;
  }

  /** Stream a Gemini response to the browser as Server-Sent Events. */
  async function streamChat(req: Request, res: Response, systemInstruction: string) {
    if (!requireAI(res)) return;

    const contents = toContents(req.body?.history);
    if (contents.length === 0) {
      res.status(400).json({ error: "history must contain at least one user message" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    // Abort the upstream call only if the client disconnects before the response finishes.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const stream = await withGeminiClient((client, model) =>
        client.models.generateContentStream({
          model,
          contents,
          config: { systemInstruction, abortSignal: controller.signal },
        }),
      );

      for await (const chunk of stream) {
        if (controller.signal.aborted) break;
        const text = chunk.text;
        if (text) res.write(`data: ${JSON.stringify({ text })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
    } catch (err: any) {
      if (!controller.signal.aborted) {
        console.error("[AI] stream failed:", err?.message || err);
        res.write(`data: ${JSON.stringify({ error: err?.message || "Stream failed" })}\n\n`);
      }
    } finally {
      res.end();
    }
  }

  const app = express();

  app.use(
    compression({
      // Images and SSE are already compressed or must flush immediately;
      // buffering either through gzip is worse than skipping it.
      filter: (req, res) => {
        const type = String(res.getHeader("Content-Type") || "");
        if (type.startsWith("image/") || type.includes("event-stream")) return false;
        return compression.filter(req, res);
      },
    }),
  );
  app.use(express.json({ limit: "8mb" }));

  // ─── Status ──────────────────────────────────────────────────────
  app.get("/api/status", (_req, res) => {
    res.json({
      gemini: clients.length > 0,
      huggingface: !!HF_API_KEY,
      images: true, // Pollinations fallback needs no key
      database: isDatabaseConfigured(),
      environment: process.env.NODE_ENV || "development",
    });
  });

  const getClientId = (req: Request): string => {
    const raw = req.header("x-client-id")?.trim() || "";
    return raw ? raw.slice(0, 128) : "default";
  };

  // ─── Sessions (Neon PostgreSQL) ──────────────────────────────────
  app.get("/api/sessions", async (req, res) => {
    if (!isDatabaseConfigured()) {
      return res.json({ enabled: false, sessions: [] });
    }
    try {
      const sessions = await listSessions(getClientId(req), 30);
      return res.json({ enabled: true, sessions });
    } catch (e: any) {
      console.error("[DB] listSessions failed:", e?.message || e);
      return res.status(500).json({ error: "Database read failed.", enabled: true, sessions: [] });
    }
  });

  app.post("/api/sessions", async (req, res) => {
    if (!isDatabaseConfigured()) {
      return res.json({ ok: false, enabled: false });
    }
    const { sessions } = req.body ?? {};
    if (!Array.isArray(sessions)) {
      return res.status(400).json({ error: "sessions array is required" });
    }
    try {
      const count = await upsertSessions(getClientId(req), sessions);
      return res.json({ ok: true, enabled: true, count });
    } catch (e: any) {
      console.error("[DB] upsertSessions failed:", e?.message || e);
      return res.status(500).json({ error: "Database sync failed." });
    }
  });

  app.delete("/api/sessions/:id", async (req, res) => {
    if (!isDatabaseConfigured()) {
      return res.json({ ok: false, enabled: false });
    }
    try {
      await deleteSessionById(getClientId(req), req.params.id);
      return res.json({ ok: true, enabled: true });
    } catch (e: any) {
      console.error("[DB] deleteSessionById failed:", e?.message || e);
      return res.status(500).json({ error: "Database delete failed." });
    }
  });

  // ─── Chat (streamed) ─────────────────────────────────────────────
  app.post("/api/chat", (req, res) => streamChat(req, res, ARCHITECT_SYSTEM_INSTRUCTION));
  app.post("/api/support", (req, res) => streamChat(req, res, SUPPORT_SYSTEM_INSTRUCTION));

  // ─── Project title ───────────────────────────────────────────────
  app.post("/api/title", async (req, res) => {
    if (!requireAI(res)) return;
    try {
      const contents = toContents(req.body?.history);
      contents.push({
        role: "user",
        parts: [
          {
            text: "Generate a concise, professional project title for this architectural design conversation. Return ONLY the title string, no quotes or punctuation.",
          },
        ],
      });
      const response = await withGeminiClient((client, model) =>
        client.models.generateContent({
          model,
          contents,
          config: { systemInstruction: TITLE_INSTRUCTION, maxOutputTokens: 64 },
        }),
      );
      res.json({ title: response.text?.trim().replace(/^["'#\s*-]+|["'\s]+$/g, "") || "New Project" });
    } catch (e: any) {
      console.warn("[AI] title generation failed:", e?.message);
      res.json({ title: "New Project" });
    }
  });

  // ─── Prompt enhancement ──────────────────────────────────────────
  app.post("/api/enhance", async (req, res) => {
    const { prompt, style } = req.body ?? {};
    if (!prompt?.trim()) return res.json({ prompt: prompt || "" });
    if (clients.length === 0) return res.json({ prompt }); // degrade to the raw prompt, never fail the render

    try {
      const response = await withGeminiClient((client, model) =>
        client.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: `User Wish: ${prompt}\nStyle: ${style || "modern"}` }] }],
          config: { systemInstruction: PROMPT_ENGINEER_INSTRUCTION, maxOutputTokens: 320 },
        }),
      );
      res.json({ prompt: response.text?.trim() || prompt });
    } catch (e: any) {
      console.warn("[AI] prompt enhancement failed:", e?.message);
      res.json({ prompt });
    }
  });

  // ─── Cost estimation (schema-constrained JSON) ───────────────────
  app.post("/api/cost", async (req, res) => {
    if (!requireAI(res)) return;
    const { prompt, constraints } = req.body ?? {};
    if (!prompt?.trim()) return res.status(400).json({ error: "prompt is required" });

    try {
      const response = await withGeminiClient((client, model) =>
        client.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: buildCostPrompt(prompt, constraints) }] }],
          config: {
            systemInstruction: SURVEYOR_SYSTEM_INSTRUCTION,
            // Schema-constrained output removes the markdown-fence/JSON.parse failure mode.
            responseMimeType: "application/json",
            responseSchema: COST_SCHEMA,
          },
        }),
      );

      const raw = response.text?.trim() || "";
      const parsed = JSON.parse(raw.replace(/^```json\s*|\s*```$/g, ""));
      res.json(parsed);
    } catch (e: any) {
      console.error("[AI] cost estimation failed:", e?.message);
      res.status(502).json({ error: "Failed to generate the cost breakdown. Please try again." });
    }
  });

  // ─── Image generation ────────────────────────────────────────────
  const RENDER_SUFFIX =
    "high-end architectural photography, 8k visualization, cinematic lighting, sharp materials, professional architectural render, global illumination, photorealistic, no people, wide angle.";

  const SIZE_PX: Record<string, number> = { "1K": 1024, "2K": 1440, "4K": 2048 };

  app.post("/api/generate-image", async (req, res) => {
    const { prompt, seed, size } = req.body ?? {};
    if (!prompt?.trim()) return res.status(400).json({ error: "prompt is required" });

    const useSeed = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 999999);
    const px = SIZE_PX[size as string] ?? SIZE_PX["1K"];
    const fullPrompt = `${prompt}, ${RENDER_SUFFIX}`;

    // ── Primary: Hugging Face FLUX.1-schnell (via fal-ai router) ──
    if (HF_API_KEY && Date.now() >= hfPausedUntil) {
      const timeout = AbortSignal.timeout(45_000);
      try {
        const response = await fetch(
          "https://router.huggingface.co/fal-ai/fal-ai/flux/schnell",
          {
            method: "POST",
            signal: timeout,
            headers: {
              Authorization: `Bearer ${HF_API_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              prompt: fullPrompt,
              seed: useSeed,
              image_size: { width: px, height: px },
              num_inference_steps: 4,
            }),
          },
        );

        const contentType = response.headers.get("content-type") || "";
        if (response.ok && contentType.includes("image")) {
          const arrayBuffer = await response.arrayBuffer();
          if (arrayBuffer.byteLength > 1000) {
            const base64 = Buffer.from(arrayBuffer).toString("base64");
            return res.json({
              imageUrl: `data:${contentType};base64,${base64}`,
              provider: "huggingface",
            });
          }
        } else if (response.ok && contentType.includes("application/json")) {
          const payload = (await response.json()) as { images?: { url?: string }[] };
          const remoteUrl = payload?.images?.[0]?.url;
          if (remoteUrl) {
            const imgRes = await fetch(remoteUrl, { signal: AbortSignal.timeout(20_000) });
            const imgCt = imgRes.headers.get("content-type") || "image/jpeg";
            if (imgRes.ok) {
              const base64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");
              return res.json({
                imageUrl: `data:${imgCt};base64,${base64}`,
                provider: "huggingface",
              });
            }
          }
        }
        if (response.status === 402 || response.status === 401 || response.status === 403) {
          hfPausedUntil = Date.now() + 5 * 60_000;
        }
        console.warn(`[Image] HF returned ${response.status}; falling back.`);
      } catch (hfErr: any) {
        console.warn("[Image] HF unavailable:", hfErr?.message);
      }
    }

    // ── Fallback: Pollinations (keyed or keyless) ──
    const pollinationsKey = process.env.POLLINATIONS_API_KEY?.trim() || "";
    const encoded = encodeURIComponent(fullPrompt);
    return res.json({
      imageUrl: `/api/image?p=${encoded}&seed=${useSeed}&px=${px}`,
      provider: "pollinations",
      keyless: !pollinationsKey,
    });
  });

  // Streams a generated image back through our own origin.
  app.get("/api/image", async (req, res) => {
    const prompt = typeof req.query.p === "string" ? req.query.p : "";
    if (!prompt) return res.status(400).json({ error: "p is required" });

    const seed = Number(req.query.seed) || Math.floor(Math.random() * 999999);
    const px = Number(req.query.px) || 1024;
    const pollinationsKey = process.env.POLLINATIONS_API_KEY?.trim() || "";
    const upstream = pollinationsKey
      ? `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?model=flux&seed=${seed}&width=${px}&height=${px}&nologo=true`
      : `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?seed=${seed}&width=${px}&height=${px}&nologo=true`;
    const headers = pollinationsKey ? { Authorization: `Bearer ${pollinationsKey}` } : undefined;

    try {
      const r = await withSlot(() => fetchImage(upstream, headers, !pollinationsKey));
      if (!r.ok || !r.body) throw new Error(`provider returned ${r.status}`);

      res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (e: any) {
      console.warn("[Image] proxy failed:", e?.message);
      if (!res.headersSent) res.status(502).json({ error: "Image provider unavailable." });
      else res.end();
    }
  });

  // ─── 3D synthesis via TRELLIS ────────────────────────────────────
  app.post("/api/generate-3d", async (req, res) => {
    if (!HF_API_KEY) {
      return res.status(503).json({
        error: "HUGGINGFACE_API_KEY is not configured, so 3D mesh synthesis is unavailable.",
      });
    }

    const { prompt, imageUrl } = req.body ?? {};
    if (!prompt?.trim()) return res.status(400).json({ error: "prompt is required" });

    try {
      const response = await fetch(
        "https://router.huggingface.co/hf-inference/models/JeffreyXiang/TRELLIS",
        {
          method: "POST",
          signal: AbortSignal.timeout(120_000),
          headers: {
            Authorization: `Bearer ${HF_API_KEY}`,
            "Content-Type": "application/json",
            "X-Wait-For-Model": "true",
          },
          body: JSON.stringify({
            inputs: {
              prompt: `${prompt}, 4k texture resolution, physically based rendering (PBR), high-poly architectural mesh.`,
              image: imageUrl,
            },
            parameters: { sampling_steps: 50, guidance_scale: 7.5 },
          }),
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        if (response.status === 402) {
          return res.status(402).json({
            error: "Hugging Face Inference Providers require pre-paid credits or PRO for 3D mesh synthesis.",
          });
        }
        if (response.status === 400 || response.status === 404 || response.status === 410) {
          return res.status(502).json({
            error: "3D mesh synthesis model is unavailable on hf-inference. Use 'Enter Room' for interactive 3D panorama.",
          });
        }
        throw new Error(`TRELLIS returned ${response.status}: ${detail.slice(0, 120)}`);
      }

      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        return res.json(await response.json());
      }

      const base64 = Buffer.from(await response.arrayBuffer()).toString("base64");
      return res.json({
        modelUrl: `data:model/gltf-binary;base64,${base64}`,
        engine: "Neural Synthesis (TRELLIS)",
      });
    } catch (e: any) {
      console.error("[3D] synthesis failed:", e?.message);
      res.status(502).json({ error: "3D synthesis failed. The rendering cluster is busy." });
    }
  });

  return app;
}
