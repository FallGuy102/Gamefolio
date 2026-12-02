import { aiConfigForRequest, aiErrorResponse, aiJson } from "@/app/lib/ai-drafts";

export function GET(request: Request) {
  try {
    const config = aiConfigForRequest(request);
    return aiJson({
      resource: config.resource,
      resource_name: "Gamefolio",
      authorization_servers: [config.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["openid"],
    });
  } catch (error) {
    return aiErrorResponse(error);
  }
}
