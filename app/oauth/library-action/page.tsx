import Link from "next/link";
import { redirect } from "next/navigation";
import { AI_CONSENT_PATH } from "@/app/lib/ai-drafts";
import { AI_ACTION_PATH, libraryConfirmation, normalBrowserSession } from "@/app/lib/ai-library";
import { isUuid } from "@/app/lib/server";

export const metadata = {
  title: "确认 Gamefolio AI 操作",
  robots: { index: false, follow: false },
  referrer: "no-referrer" as const,
};

async function confirm(intent: string) {
  "use server";
  if (!isUuid(intent)) redirect(AI_ACTION_PATH);
  const { user, supabase } = await normalBrowserSession();
  const url = `${AI_ACTION_PATH}?intent=${intent}`;
  if (!user) redirect(`/login?next=${encodeURIComponent(url)}`);
  const result = await libraryConfirmation(user.id, intent, true);
  if (result?.outcome !== "ok") redirect(`${url}&failed=1`);

  if (result.action === "share_entry" && typeof result.shareId === "string" && isUuid(result.shareId)) {
    redirect(`/s/${result.shareId}`);
  }
  if (result.action === "delete_entry") {
    if (Array.isArray(result.imagePaths) && result.imagePaths.length) {
      try {
        const { error } = await supabase.storage.from("entry-images").remove(result.imagePaths);
        if (error) console.error("Could not clean up deleted entry images");
      } catch {
        console.error("Could not clean up deleted entry images");
      }
    }
    redirect("/library");
  }
  redirect(`${url}&failed=1`);
}

export default async function LibraryActionPage({
  searchParams,
}: {
  searchParams: Promise<{ intent?: string | string[]; failed?: string }>;
}) {
  const { intent, failed } = await searchParams;
  const id = typeof intent === "string" && isUuid(intent) ? intent : null;
  let details = null;
  if (id && !failed) {
    const { user } = await normalBrowserSession();
    if (!user) redirect(`/login?next=${encodeURIComponent(`${AI_ACTION_PATH}?intent=${id}`)}`);
    const result = await libraryConfirmation(user.id, id, false);
    if (result?.outcome === "ok") details = result;
  }
  const removing = details?.action === "delete_entry";
  return (
    <main className="login-page">
      <section className="login-card">
        <p className="login-eyebrow">Gamefolio</p>
        <h1>{details ? (removing ? "永久删除条目？" : "公开分享条目？") : "无法确认 AI 操作"}</h1>
        {details && id ? (
          <>
            <p className="login-intro">条目：{details.title}</p>
            <p className="login-intro">
              {removing ? "确认后将删除该条目及其图片和分享，此操作无法撤销。"
                : "确认后，任何拿到链接的人都能查看此条目及其中的图片；你可以随时撤销链接。"}
            </p>
            <form className="login-form" action={confirm.bind(null, id)}>
              <button>{removing ? "确认永久删除" : "确认公开分享"}</button>
            </form>
          </>
        ) : <p className="login-intro">请求可能已失效、已被使用，或条目有新修改。请从可信的连接重新发起。</p>}
        <p className="login-intro"><Link href={details ? "/library" : AI_CONSENT_PATH}>
          {details ? "不执行，返回资料库" : "管理 AI 授权"}
        </Link></p>
      </section>
    </main>
  );
}
