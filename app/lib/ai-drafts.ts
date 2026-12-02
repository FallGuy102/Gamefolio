import "server-only";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { safeReferenceUrl } from "@/app/lib/reference-links";
import { isUuid, sha256 } from "@/app/lib/server";
import { createAdminClient } from "@/app/lib/supabase/admin";

export const AI_CONSENT_PATH = "/oauth/consent";
export const AI_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
export const AI_TOOL_NAME = "create_idea_draft";

function aiResourceConfig() {
  const { GAMEFOLIO_AI_ORIGIN, NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY } = process.env;
  if (!GAMEFOLIO_AI_ORIGIN || !NEXT_PUBLIC_SUPABASE_URL ||
      !NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) return null;

  const origin = URL.parse(GAMEFOLIO_AI_ORIGIN);
  if (!origin || origin.href !== `${origin.origin}/` ||
      (origin.protocol !== "https:" &&
       !(process.env.VERCEL !== "1" && origin.protocol === "http:" &&
         ["localhost", "127.0.0.1"].includes(origin.hostname)))) return null;

  const supabaseUrl = NEXT_PUBLIC_SUPABASE_URL.replace(/\/+$/, "");
  return {
    origin: origin.origin,
    resource: `${origin.origin}/mcp`,
    metadataUrl: `${origin.origin}${AI_RESOURCE_METADATA_PATH}`,
    issuer: `${supabaseUrl}/auth/v1`,
    supabaseUrl,
    publishableKey: NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  };
}

export function aiConfig() {
  const resource = aiResourceConfig();
  const clientId = process.env.GAMEFOLIO_AI_CLIENT_ID;
  const callback = URL.parse(process.env.GAMEFOLIO_AI_REDIRECT_URI ?? "");
  if (!resource || !clientId || !isUuid(clientId) || !callback ||
      callback.protocol !== "https:" || callback.username || callback.password ||
      callback.search || callback.hash) return null;
  return { ...resource, clientId, callback: callback.href };
}

export type AiConfig = NonNullable<ReturnType<typeof aiConfig>>;
export type AiResourceConfig = NonNullable<ReturnType<typeof aiResourceConfig>>;

export function safeOAuthCallback(value: string, config: AiConfig) {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.hash &&
    `${url.origin}${url.pathname}` === config.callback ? url.href : null;
}

export class AiDraftError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export function aiJson(body: unknown, status = 200, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers: responseHeaders });
}

export function aiErrorResponse(error: unknown, config?: AiResourceConfig) {
  if (error instanceof AiDraftError) {
    const challenge = error.status === 401 && config
      ? { "WWW-Authenticate": `Bearer resource_metadata="${config.metadataUrl}", scope="openid"` }
      : undefined;
    return aiJson({ error: error.message }, error.status, challenge);
  }
  console.error("AI draft request failed unexpectedly");
  return aiJson({ error: "暂时无法保存草稿" }, 500);
}

export function aiConfigForRequest(request: Request) {
  const config = aiResourceConfig();
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (!config || host !== new URL(config.origin).host) {
    throw new AiDraftError(503, "当前站点尚未启用 AI 草稿接口");
  }
  return config;
}

export async function authenticateAi(request: Request, resource: AiResourceConfig) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([\w.-]+)$/i)?.[1];
  if (!token || token.length > 8192) {
    throw new AiDraftError(401, "请先连接并授权 Gamefolio");
  }
  const config = aiConfig();
  if (!config || config.resource !== resource.resource) {
    throw new AiDraftError(503, "当前站点尚未配置 AI 登录授权");
  }

  const supabase = createClient(config.supabaseUrl, config.publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data } = await supabase.auth.getClaims(token);
  const claims = data?.claims;
  if (!claims || claims.iss !== config.issuer || claims.client_id !== config.clientId ||
      claims.role !== "authenticated" || claims.is_anonymous === true ||
      ![claims.aud].flat().includes(config.resource) ||
      typeof claims.sub !== "string" || !isUuid(claims.sub) ||
      typeof claims.session_id !== "string" || !isUuid(claims.session_id) ||
      typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000 ||
      (typeof claims.scope === "string" && !claims.scope.split(/\s+/).includes("openid")) ||
      (typeof claims.nbf === "number" && claims.nbf > Date.now() / 1000)) {
    throw new AiDraftError(401, "Gamefolio 授权无效或已过期");
  }

  return { userId: claims.sub, sessionId: claims.session_id, clientId: config.clientId };
}

const referenceLink = z.strictObject({
  title: z.string().trim().max(160).default(""),
  url: z.string().trim().max(2048).refine((value) => {
    const url = /^https?:\/\//i.test(value) ? URL.parse(value) : null;
    return Boolean(url && !url.username && !url.password && safeReferenceUrl(value));
  }, "参考链接必须是有效的 HTTP 或 HTTPS 地址"),
});

export const aiDraftSchema = z.strictObject({
  requestId: z.uuid().describe("每条草稿使用独立 UUID，重试时沿用原值。"),
  title: z.string().trim().min(1).max(160).describe("简明的灵感标题"),
  body: z.string().trim().min(1).max(30000).describe("用户确认要保存的灵感正文"),
  designTheme: z.string().trim().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
  referenceLinks: z.array(referenceLink).max(12).optional(),
});

type AiIdentity = Awaited<ReturnType<typeof authenticateAi>>;

export async function saveAiDraft(input: unknown, identity: AiIdentity, config: AiResourceConfig) {
  const parsed = aiDraftSchema.safeParse(input);
  if (!parsed.success) throw new AiDraftError(400, "草稿格式不正确，请检查标题、正文、标签和参考链接");

  const { requestId, title, body, designTheme, tags, referenceLinks } = parsed.data;
  const draft = {
    title,
    body,
    designTheme: designTheme ?? "",
    tags: [...new Set((tags ?? []).map((tag) => tag.replace(/^#+/, "").trim()).filter(Boolean))].sort(),
    referenceLinks: (referenceLinks ?? []).map((link) => ({
      title: link.title,
      url: safeReferenceUrl(link.url)!,
    })),
  };
  const { data, error } = await createAdminClient().rpc("gamefolio_create_ai_draft", {
    p_user_id: identity.userId,
    p_session_id: identity.sessionId,
    p_client_id: identity.clientId,
    p_request_id: requestId,
    p_payload_hash: await sha256(JSON.stringify(draft)),
    p_draft: draft,
  });
  if (error) {
    console.error("AI draft RPC failed:", error.code);
    throw new AiDraftError(500, "暂时无法保存草稿");
  }
  if (data?.outcome === "unauthorized") throw new AiDraftError(401, "Gamefolio 授权已失效");
  if (data?.outcome === "conflict") throw new AiDraftError(409, "此请求编号已用于其他草稿内容");
  if (data?.outcome === "deleted") throw new AiDraftError(410, "这条草稿已被删除");
  if (!["created", "replayed"].includes(data?.outcome) ||
      typeof data?.id !== "string" || !isUuid(data.id)) {
    throw new AiDraftError(500, "无法确认草稿是否已保存");
  }
  return {
    id: data.id as string,
    url: `${config.origin}/entries/${data.id}`,
    status: "draft",
    replayed: data.outcome === "replayed",
  };
}
