import "server-only";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AI_CONSENT_PATH, AiDraftError, type AiResourceConfig, type authenticateAi,
} from "@/app/lib/ai-drafts";
import { parseReferenceLink, safeReferenceUrl } from "@/app/lib/reference-links";
import { authenticatedUser, isUuid } from "@/app/lib/server";
import { createAdminClient } from "@/app/lib/supabase/admin";

export const AI_ACTION_PATH = "/oauth/library-action";
type AiIdentity = Awaited<ReturnType<typeof authenticateAi>>;

const uuid = z.uuid();
const title = z.string().trim().min(1).max(160);
const type = z.enum(["idea", "review"]);
const status = z.enum(["complete", "draft"]);
const gameId = uuid.nullable();
const page = {
  query: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(30).default(20),
  offset: z.number().int().min(0).max(100000).default(0),
};
const safeUrl = (max: number) => z.string().trim().max(max).refine((value) => {
  const uri = /^https?:\/\//i.test(value) ? URL.parse(value) : null;
  return Boolean(uri && !uri.username && !uri.password);
}, "必须是有效的 HTTP 或 HTTPS 链接");
const entryFields = {
  type, title, status, gameId,
  body: z.string().trim().max(30000),
  designTheme: z.string().trim().max(80).nullable(),
  favorite: z.boolean(),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).transform((tags) =>
    [...new Set(tags.map((tag) => tag.replace(/^#+/, "").trim()).filter(Boolean))].sort()),
  sections: z.array(z.strictObject({
    kind: z.enum(["impression", "pros", "cons", "highlights", "lessons", "improvements", "summary"]),
    content: z.string().trim().min(1).max(15000),
  })).max(7).refine((sections) => new Set(sections.map(({ kind }) => kind)).size === sections.length,
    "复盘模块不能重复"),
  referenceLinks: z.array(z.strictObject({
    title: z.string().trim().max(160).default(""),
    url: safeUrl(2048).transform((url) => new URL(url).href),
  })).max(12),
};
const gameFields = {
  name: title,
  coverUrl: safeUrl(500).nullable(),
  developer: z.string().trim().max(160).nullable(),
  genres: z.array(z.string().trim().min(1).max(80)).max(12),
  platforms: z.array(z.string().trim().min(1).max(80)).max(12),
};
const target = z.strictObject({ id: uuid });
const createEntry = z.strictObject(entryFields).partial().extend({
  requestId: uuid.describe("每条新记录的唯一请求编号，重试时沿用。"),
  type: type.default("idea"), title, status: status.default("complete"),
});
const updateEntry = z.strictObject(entryFields).partial().extend({
  id: uuid,
  version: z.number().int().min(1).max(2147483646).describe("get_entry 返回的当前版本，不可猜测。"),
}).refine((input) => Object.keys(input).length > 2, "至少提供一个修改字段");
const createGame = z.strictObject(gameFields).partial().extend({ name: title, requestId: uuid });
const updateGame = z.strictObject(gameFields).partial().extend({ id: uuid })
  .refine((input) => Object.keys(input).length > 1, "至少提供一个修改字段");

export async function normalBrowserSession() {
  const { supabase, user } = await authenticatedUser();
  if (!user || user.is_anonymous) return { supabase, user: null };
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  return { supabase, user: claims?.sub === user.id && claims.client_id == null ? user : null };
}

export async function libraryConfirmation(userId: string, intentId: string, confirm: boolean) {
  const { data, error } = await createAdminClient().rpc("gamefolio_ai_library_confirmation", {
    p_user_id: userId, p_intent_id: intentId, p_confirm: confirm,
  });
  if (error) console.error("AI library confirmation failed:", error.code);
  return error ? null : data;
}

async function operation(name: string, input: unknown, identity: AiIdentity, config: AiResourceConfig) {
  const { data, error } = await createAdminClient().rpc("gamefolio_ai_library", {
    p_user_id: identity.userId, p_session_id: identity.sessionId, p_client_id: identity.clientId,
    p_action: name, p_input: input,
  });
  if (error?.code === "PT404" || data?.outcome === "not_found") {
    throw new AiDraftError(404, "在当前资料库里找不到这条记录或关联游戏。");
  }
  if (error || !data) {
    console.error("AI library operation failed:", name, error?.code);
    throw new AiDraftError(500, "暂时无法访问资料库。");
  }
  if (data.outcome === "unauthorized") {
    throw new AiDraftError(403, `资料库权限未开启或已撤销，请在 Gamefolio 管理 AI 授权：${config.origin}${AI_CONSENT_PATH}`);
  }
  if (data.outcome === "conflict") {
    throw new AiDraftError(409, "记录已更新或请求编号已使用。请先重新读取，不要覆盖其他修改。");
  }
  if (data.outcome !== "ok") throw new AiDraftError(500, "无法确认操作结果。");

  if (name === "search_entries" || name === "list_games") {
    const key = name === "list_games" ? "games" : "entries";
    const { limit, offset } = pageInput.parse(input);
    const rows = data[key] as unknown[];
    return { [key]: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  }
  if (name === "get_entry") {
    const { referenceLinks, ...entry } = data.entry;
    const links = (referenceLinks as string[]).flatMap((content) => {
      const link = parseReferenceLink({ kind: "reference-link", content, position: 0 });
      const url = URL.parse(safeReferenceUrl(link.url) ?? "");
      return url && !url.username && !url.password ? [{ title: link.title, url: url.href }] : [];
    });
    return { entry: { ...entry, referenceLinks: links, url: `${config.origin}/entries/${entry.id}` } };
  }
  if (typeof data.intentId === "string" && isUuid(data.intentId)) {
    return { confirmationRequired: true, confirmationUrl: `${config.origin}${AI_ACTION_PATH}?intent=${data.intentId}` };
  }
  if (name === "get_share") {
    return { url: typeof data.shareId === "string" && isUuid(data.shareId) ? `${config.origin}/s/${data.shareId}` : null };
  }
  if (typeof data.id === "string" && isUuid(data.id)) {
    const url = `${config.origin}/${name.endsWith("_game") ? "games" : "entries"}/${data.id}`;
    return { id: data.id, url, version: data.version, status: data.status, replayed: data.replayed === true };
  }
  return { ok: true };
}

const pageInput = z.object(page);

export function registerAiLibraryTools(server: McpServer, identity: AiIdentity, config: AiResourceConfig) {
  const register = (
    name: string, title: string, description: string, inputSchema: z.ZodType,
    hints: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean },
  ) => server.registerTool(name, {
    title, description, inputSchema,
    annotations: { openWorldHint: false, ...hints },
    _meta: { securitySchemes: [{ type: "oauth2", scopes: ["openid"] }] },
  }, async (input) => {
    try {
      const result = await operation(name, input, identity, config);
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      if (!(error instanceof AiDraftError)) console.error("MCP library tool failed:", name);
      return {
        isError: true,
        content: [{ type: "text", text: error instanceof AiDraftError ? error.message : "操作失败，请稍后重试。" }],
      };
    }
  });
  const read = { readOnlyHint: true };
  const add = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
  const edit = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
  register("search_entries", "搜索资料库", "按关键词、条目类型、状态、收藏或游戏筛选自己的 Gamefolio 条目。使用 nextOffset 翻页。",
    z.strictObject({ ...page, type: type.optional(), status: status.optional(),
      favorite: z.boolean().optional(), gameId: uuid.optional() }), read);
  register("get_entry", "读取条目", "读取自己的条目正文、版本、收藏、标签、复盘模块、参考链接和图片信息。", target, read);
  register("create_entry", "创建 Gamefolio 条目", "创建私有灵感或游戏复盘，默认已完成。可同时收藏、添加链接、标签或关联游戏。", createEntry, add);
  register("update_entry", "编辑、收藏或更改状态", "只修改传入字段。用 get_entry 读取当前版本；提供列表字段时会替换该列表。可设 favorite 为 true 或 false。",
    updateEntry, edit);
  register("list_games", "查找游戏档案", "查询自己的游戏档案；可按名称搜索。", z.strictObject(page), read);
  register("create_game", "新建游戏档案", "创建私有手动游戏档案；重试使用相同 requestId。", createGame, add);
  register("update_game", "编辑游戏档案", "只修改传入的游戏字段。先用 list_games 找到本人档案。", updateGame, edit);
  register("delete_entry", "发起删除条目", "仅在用户明确要求删除时使用。返回 Gamefolio 确认链接；用户打开并确认后才会永久删除。",
    target, edit);
  register("share_entry", "发起公开分享", "仅在用户明确要求公开分享时使用。返回 Gamefolio 确认链接；用户同意后才生成公开链接。",
    target, { ...edit, openWorldHint: true });
  register("get_share", "查看已公开的分享链接", "只读取已经由用户公开的分享地址；没有链接时返回 null，不会公开条目。", target, read);
  register("revoke_share", "撤销公开分享", "撤销指定条目的公开链接及待确认的公开分享。只在用户要求停止分享时使用。",
    target, { ...edit, idempotentHint: true });
}
