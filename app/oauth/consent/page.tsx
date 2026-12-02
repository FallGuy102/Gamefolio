import Link from "next/link";
import { redirect } from "next/navigation";
import { aiConfig, AI_CONSENT_PATH, safeOAuthCallback, type AiConfig } from "@/app/lib/ai-drafts";
import { normalBrowserSession } from "@/app/lib/ai-library";
import { authenticatedUser } from "@/app/lib/server";

export const metadata = { title: "Gamefolio AI 授权", robots: { index: false, follow: false } };

function isAuthorizationId(value: unknown): value is string {
  // Supabase's authorization_id is an opaque string used as a URL path segment.
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !/[^A-Za-z0-9_-]/.test(value);
}

function consentUrl(id?: string) {
  return id ? `${AI_CONSENT_PATH}?authorization_id=${encodeURIComponent(id)}` : AI_CONSENT_PATH;
}

async function loadAuthorization(id: string, config: AiConfig) {
  const { supabase, user } = await authenticatedUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(consentUrl(id))}`);
  const { data } = await supabase.auth.oauth.getAuthorizationDetails(id);
  if (!data) return null;
  if ("redirect_url" in data) {
    const url = safeOAuthCallback(data.redirect_url, config);
    if (url) redirect(url);
    return null;
  }
  if (data.client.id !== config.clientId || data.user.id !== user.id ||
      data.redirect_uri !== config.callback ||
      ("resource" in data && data.resource !== config.resource)) return null;
  return { supabase, data, email: user.email };
}

async function decide(id: string, approve: boolean) {
  "use server";
  const config = aiConfig();
  if (!config || !isAuthorizationId(id)) redirect(AI_CONSENT_PATH);
  const authorization = await loadAuthorization(id, config);
  if (!authorization) redirect(`${consentUrl(id)}&error=1`);

  const oauth = authorization.supabase.auth.oauth;
  const { data } = approve
    ? await oauth.approveAuthorization(id, { skipBrowserRedirect: true })
    : await oauth.denyAuthorization(id, { skipBrowserRedirect: true });
  const url = data && safeOAuthCallback(data.redirect_url, config);
  redirect(url || `${consentUrl(id)}&error=1`);
}

async function revoke() {
  "use server";
  const config = aiConfig();
  if (!config) redirect(AI_CONSENT_PATH);
  const { supabase, user } = await normalBrowserSession();
  if (!user) redirect(`/login?next=${encodeURIComponent(AI_CONSENT_PATH)}`);
  const library = await supabase.from("gamefolio_ai_library_grants").delete()
    .eq("user_id", user.id).eq("client_id", config.clientId);
  const { error } = await supabase.auth.oauth.revokeGrant({ clientId: config.clientId });
  redirect(`${AI_CONSENT_PATH}?${error || (library.error && library.error.code !== "PGRST205") ? "error=1" : "revoked=1"}`);
}

async function setLibraryAccess(enabled: boolean) {
  "use server";
  const config = aiConfig();
  if (!config) redirect(AI_CONSENT_PATH);
  const { supabase, user } = await normalBrowserSession();
  if (!user) redirect(`/login?next=${encodeURIComponent(AI_CONSENT_PATH)}`);
  if (enabled) {
    const { data } = await supabase.auth.oauth.listGrants();
    if (!data?.some(({ client }) => client.id === config.clientId)) redirect(`${AI_CONSENT_PATH}?error=1`);
  }
  const grants = supabase.from("gamefolio_ai_library_grants");
  const { error } = enabled
    ? await grants.upsert({ user_id: user.id, client_id: config.clientId }, { ignoreDuplicates: true })
    : await grants.delete().eq("user_id", user.id).eq("client_id", config.clientId);
  redirect(`${AI_CONSENT_PATH}${error ? "?error=1" : ""}`);
}

export default async function AiConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string | string[]; error?: string; revoked?: string }>;
}) {
  const { authorization_id: requestedId, error, revoked } = await searchParams;
  const hasAuthorizationRequest = requestedId !== undefined;
  const id = isAuthorizationId(requestedId) ? requestedId : null;
  const config = aiConfig();
  const authorization = config && id ? await loadAuthorization(id, config) : null;
  let connection = null;
  let connectionError = false;
  let libraryEnabled = false;
  let libraryAvailable = false;
  if (config && !hasAuthorizationRequest) {
    const { supabase, user } = await normalBrowserSession();
    if (!user) redirect(`/login?next=${encodeURIComponent(AI_CONSENT_PATH)}`);
    const [grants, library] = await Promise.all([
      supabase.auth.oauth.listGrants(),
      supabase.from("gamefolio_ai_library_grants").select("client_id")
        .eq("user_id", user.id).eq("client_id", config.clientId).maybeSingle(),
    ]);
    connection = grants.data?.find(({ client }) => client.id === config.clientId) ?? null;
    connectionError = Boolean(grants.error);
    libraryEnabled = !!library.data;
    libraryAvailable = !library.error;
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <p className="login-eyebrow">Gamefolio</p>
        <h1>{hasAuthorizationRequest ? "授权 AI 保存灵感" : "管理 AI 授权"}</h1>
        {!config ? <p className="login-intro">此站点尚未启用 AI 连接。</p>
          : authorization && id ? (
            <>
              <p className="login-intro">
                「{authorization.data.client.name || "AI 助手"}」请求在你的账号下创建私有灵感草稿。
                此授权不包括读取或修改已有条目。连接后，可另外在 Gamefolio 开启资料库权限。
              </p>
              <p className="login-intro">当前账号：{authorization.email}</p>
              <p className="login-intro">此连接请求的身份资料权限：{authorization.data.scope}</p>
              <form className="login-form">
                <button formAction={decide.bind(null, id, true)}>允许创建草稿</button>
                <button formAction={decide.bind(null, id, false)}>拒绝</button>
              </form>
            </>
          ) : hasAuthorizationRequest ? <p className="login-intro">授权请求已失效或来源不匹配。请从可信的连接重新发起。</p>
          : connection ? (
            <>
              <p className="login-intro">
                「{connection.client.name || "AI 助手"}」已连接，{libraryEnabled ? "资料库权限已开启。" : "目前只能创建私有灵感草稿。"}
              </p>
              <p className="login-intro">
                开启资料库权限后，AI 可以读取你的私有灵感与复盘，创建、编辑、收藏条目，管理游戏档案与分享。
                删除条目和生成公开链接仍须你在 Gamefolio 确认。
              </p>
              {libraryAvailable ? (
                <form className="login-form" action={setLibraryAccess.bind(null, !libraryEnabled)}>
                  <button>{libraryEnabled ? "关闭资料库权限" : "开启资料库权限"}</button>
                </form>
              ) : <p className="login-intro">资料库权限暂不可用。</p>}
              <form className="login-form" action={revoke}><button>撤销授权</button></form>
            </>
          ) : <p className="login-intro">{connectionError ? "暂时无法读取连接状态。" : "当前没有已授权的 AI 连接。"}</p>}
        {error && <p className="login-error" role="alert">操作失败，请重新发起授权或稍后重试。</p>}
        {revoked && <p className="login-message" role="status">已撤销 AI 授权。</p>}
        <p className="login-intro"><Link href={hasAuthorizationRequest ? AI_CONSENT_PATH : "/"}>{hasAuthorizationRequest ? "管理已授权的连接" : "返回灵感库"}</Link></p>
      </section>
    </main>
  );
}
