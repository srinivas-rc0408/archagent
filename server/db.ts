import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

export interface StoredCostItem {
  material: string;
  specification: string;
  quantity: string;
  unitPrice: number;
  total: number;
  category: "Material" | "Labor" | "Contingency";
}

export interface StoredCostBreakdown {
  items: StoredCostItem[];
  totalEstimate: string;
  currency: string;
}

export interface StoredMessage {
  role: "user" | "model";
  parts: { text: string }[];
}

export interface StoredProjectSession {
  id: string;
  title: string;
  messages: StoredMessage[];
  designPrompt: string | null;
  designImage: string | null;
  designImages: string[];
  design3DModel: string | null;
  costBreakdown: StoredCostBreakdown | null;
  timestamp: number;
}

let cachedUrl = "";
let cachedSql: NeonQueryFunction<false, false> | null = null;
let schemaPromise: Promise<void> | null = null;

export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL?.trim() || "";
  return url.startsWith("postgres://") || url.startsWith("postgresql://");
}

function getSql(): NeonQueryFunction<false, false> | null {
  const url = process.env.DATABASE_URL?.trim() || "";
  if (!url) return null;
  if (!cachedSql || cachedUrl !== url) {
    cachedUrl = url;
    cachedSql = neon(url);
    schemaPromise = null;
  }
  return cachedSql;
}

async function ensureSchema(sql: NeonQueryFunction<false, false>): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await sql`
        CREATE TABLE IF NOT EXISTS project_sessions (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL DEFAULT 'default',
          title TEXT NOT NULL DEFAULT 'New Project',
          messages JSONB NOT NULL DEFAULT '[]'::jsonb,
          design_prompt TEXT,
          design_image TEXT,
          design_images JSONB NOT NULL DEFAULT '[]'::jsonb,
          design_3d_model TEXT,
          cost_breakdown JSONB,
          timestamp BIGINT NOT NULL
        )
      `;
      await sql`
        ALTER TABLE project_sessions
          ADD COLUMN IF NOT EXISTS client_id TEXT NOT NULL DEFAULT 'default'
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_project_sessions_client_ts
          ON project_sessions (client_id, timestamp DESC)
      `;
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

function stripInlinePayloads(session: StoredProjectSession): StoredProjectSession {
  const isInline = (u: string | null) => typeof u === "string" && u.startsWith("data:");
  return {
    ...session,
    designImages: Array.isArray(session.designImages)
      ? session.designImages.filter((u) => typeof u === "string" && !isInline(u))
      : [],
    designImage: isInline(session.designImage) ? null : session.designImage ?? null,
    design3DModel: isInline(session.design3DModel) ? null : session.design3DModel ?? null,
  };
}

export async function listSessions(clientId: string, limit = 30): Promise<StoredProjectSession[]> {
  const sql = getSql();
  if (!sql) return [];
  await ensureSchema(sql);

  const rows = await sql`
    SELECT
      id,
      title,
      messages,
      design_prompt,
      design_image,
      design_images,
      design_3d_model,
      cost_breakdown,
      timestamp
    FROM project_sessions
    WHERE client_id = ${clientId}
    ORDER BY timestamp DESC
    LIMIT ${limit}
  `;

  return rows.map((row: Record<string, any>) => ({
    id: String(row.id),
    title: typeof row.title === "string" ? row.title : "New Project",
    messages: Array.isArray(row.messages) ? row.messages : [],
    designPrompt: row.design_prompt ?? null,
    designImage: row.design_image ?? null,
    designImages: Array.isArray(row.design_images) ? row.design_images : [],
    design3DModel: row.design_3d_model ?? null,
    costBreakdown: row.cost_breakdown ?? null,
    timestamp: Number(row.timestamp) || Date.now(),
  }));
}

export async function upsertSessions(
  clientId: string,
  sessions: StoredProjectSession[],
): Promise<number> {
  const sql = getSql();
  if (!sql || sessions.length === 0) return 0;
  await ensureSchema(sql);

  const cleaned = sessions
    .filter((s) => s && typeof s.id === "string" && s.id.trim().length > 0)
    .slice(0, 30)
    .map(stripInlinePayloads);

  await Promise.all(
    cleaned.map((s) =>
      sql`
        INSERT INTO project_sessions (
          id,
          client_id,
          title,
          messages,
          design_prompt,
          design_image,
          design_images,
          design_3d_model,
          cost_breakdown,
          timestamp
        ) VALUES (
          ${s.id},
          ${clientId},
          ${s.title || "New Project"},
          ${JSON.stringify(s.messages ?? [])}::jsonb,
          ${s.designPrompt ?? null},
          ${s.designImage ?? null},
          ${JSON.stringify(s.designImages ?? [])}::jsonb,
          ${s.design3DModel ?? null},
          ${s.costBreakdown ? JSON.stringify(s.costBreakdown) : null}::jsonb,
          ${Math.trunc(Number(s.timestamp) || Date.now())}
        )
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          messages = EXCLUDED.messages,
          design_prompt = EXCLUDED.design_prompt,
          design_image = EXCLUDED.design_image,
          design_images = EXCLUDED.design_images,
          design_3d_model = EXCLUDED.design_3d_model,
          cost_breakdown = EXCLUDED.cost_breakdown,
          timestamp = EXCLUDED.timestamp
        WHERE project_sessions.client_id = EXCLUDED.client_id
      `,
    ),
  );

  return cleaned.length;
}

export async function deleteSessionById(clientId: string, id: string): Promise<void> {
  const sql = getSql();
  if (!sql || !id.trim()) return;
  await ensureSchema(sql);
  await sql`DELETE FROM project_sessions WHERE id = ${id} AND client_id = ${clientId}`;
}
