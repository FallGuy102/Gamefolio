import {
  aiConfigForRequest, AiDraftError, aiErrorResponse, aiJson,
  authenticateAi, saveAiDraft, type AiResourceConfig,
} from "@/app/lib/ai-drafts";

export async function POST(request: Request) {
  let config: AiResourceConfig | undefined;
  try {
    config = aiConfigForRequest(request);
    const identity = await authenticateAi(request, config);
    if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
      throw new AiDraftError(415, "请使用 application/json");
    }
    const input: unknown = await request.json().catch(() => {
      throw new AiDraftError(400, "无法解析 JSON");
    });
    const draft = await saveAiDraft(input, identity, config);
    return aiJson(draft, draft.replayed ? 200 : 201, { Location: draft.url });
  } catch (error) {
    return aiErrorResponse(error, config);
  }
}
