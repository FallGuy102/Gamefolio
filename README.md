# Gamefolio

Apple 风格的游戏设计灵感库。项目使用标准 Next.js App Router，可部署到
Vercel；Supabase 提供邮箱密码登录、PostgreSQL 数据库、行级权限和私有图片存储。

## 本地运行

1. 复制 `.env.example` 为 `.env.local`。
2. 在 Supabase Dashboard 的 Project Settings > API 中填入项目 URL、
   Publishable key 和 Secret key。Secret key 只能放在服务端环境变量中。
3. 打开 Supabase SQL Editor，运行
   `supabase/migrations/20260728000000_initial_schema.sql`。
4. 在 Supabase Authentication > URL Configuration 中加入：
   - Site URL: `http://localhost:3000`
   - Redirect URL: `http://localhost:3000/auth/confirm`
5. 在 Authentication > Users 中预先创建允许登录的邮箱账户和密码。应用只提供
   登录接口，不提供公开注册。
6. 安装依赖并运行：

```bash
npm install
npm run dev
```

## 部署到 Vercel

1. 在 Vercel Import Git Repository 中选择 `FallGuy102/Gamefolio`。
2. Framework Preset 保持 Next.js，Root Directory 保持 `./`。
3. 添加 `.env.example` 中的三个 Supabase 环境变量。
4. 点击 Deploy。
5. 部署成功后，把 Supabase 的 Site URL 改成 Vercel 生产网址，并把
   `https://你的域名/auth/confirm` 添加到 Redirect URLs。

如果需要 IGDB 实时搜索，再单独添加 `IGDB_CLIENT_ID` 和
`IGDB_CLIENT_SECRET`。没有它们时，手动创建游戏档案仍可使用。

## 工作原理

- 浏览器加载 Vercel 上的 Next.js 页面，并通过 Supabase Auth 获取登录会话。
- Next.js API 使用登录 Cookie 验证用户；数据库 RLS 再按 `auth.uid()` 限制每行数据。
- 条目、游戏和图片说明存入 PostgreSQL；原始图片存入私有 Storage bucket。
- 公开分享只保存随机令牌的 SHA-256 哈希。只读分享接口在服务端验证令牌后，
  只返回对应条目。
- 离线文字草稿保存在浏览器 IndexedDB，恢复网络后再提交同步。

## 验证

```bash
npm run lint
npm run build
npm test
```

## 接入 Gamefolio MCP

ChatGPT 连接使用 `https://你的域名/mcp`。首次 OAuth 授权只开放私有灵感草稿
（`create_idea_draft`），已连接用户不会自动获得新增权限。
应用新迁移并部署后，在 Gamefolio 登录并打开 `/oauth/consent`，选择「开启资料库权限」。
随后可通过 MCP 搜索和读取自己的条目、新建灵感或复盘、编辑与收藏、管理游戏档案与分享。
`create_entry` 默认设为已完成，也可指定为草稿。创建时每条记录使用独立的
`requestId`，重试沿用原值；修改前重新读取条目版本。

删除条目和公开分享必须打开 MCP 返回的确认链接，在 Gamefolio 登录并确认；
链接 10 分钟内有效、只能使用一次。关闭资料库权限立即禁用新增工具，
「撤销授权」则断开整个连接。MCP 可以读取条目的图片信息，原图与账号设置仍在网页内管理。

1. 在启用 OAuth Server 前，先运行
   `supabase/migrations/20261202185402_ai_draft_permissions.sql`。
   它限制 OAuth 令牌访问资料库及图片，并添加只允许后端调用的草稿写入函数。
   如需完整的资料库工具，再运行 `supabase/migrations/20261202200514_ai_library_permissions.sql`。
2. 在 Supabase Authentication 中启用 OAuth 2.1 Server，将 Site URL 设为正式站点，
   Authorization Path 设为 `/oauth/consent`。保持动态客户端注册关闭。
   使用支持 OAuth 资源绑定的 Auth 版本，并确认 OAuth 客户端令牌受限于 OAuth 端点。
3. 先为 Vercel 生产环境设置 `GAMEFOLIO_AI_ORIGIN` 并部署，使 MCP 可被发现。
   按 [ChatGPT 自定义 MCP 指南](https://developers.openai.com/api/docs/guides/custom-mcp-server)
   创建使用 OAuth 的连接。将连接管理页显示的**准确回调地址**登记为 Supabase
   OAuth 客户端的回调。使用手动注册的机密客户端，把客户端 ID 和密钥填入连接的 OAuth 配置。
4. 在 Vercel 生产环境设置 `GAMEFOLIO_AI_CLIENT_ID`、
   `GAMEFOLIO_AI_REDIRECT_URI` 并部署。Site URL 与 `GAMEFOLIO_AI_ORIGIN`
   应是同一个正式 HTTPS 域名；回调地址应与第 3 步完全一致，且不带查询参数。
   OAuth 客户端密钥放在 ChatGPT 的连接配置里，Supabase Secret key 保留在 Gamefolio 服务端。
5. 在 ChatGPT 中连接 Gamefolio，用已有账号登录并同意授权。保存一条测试草稿，
   打开返回的链接确认内容与账号归属。随后可在站点的 `/oauth/consent` 撤销授权。

如需直接调用，可使用 `POST /api/ai/entries`，携带同一个为 `/mcp` 资源签发的
OAuth Bearer 令牌和 `Content-Type: application/json`。请求示例：

```json
{
  "requestId": "f83b6eff-2d46-4929-a5b1-bb8396faecb0",
  "title": "把关系储存在动作里",
  "body": "在日常中反复出现的协作动作，可以用一次迟到的回应表现角色变化。",
  "designTheme": "叙事设计",
  "tags": ["角色关系", "行为叙事"],
  "referenceLinks": [{ "title": "参考资料", "url": "https://example.com/notes" }]
}
```

创建成功返回 `201`，相同请求重试返回 `200` 和原条目链接。同一个请求编号提交
不同内容返回 `409`。如果授权总是返回 `401`，检查令牌的 `aud` 是否包含正式
站点的完整 `/mcp` URL，以及已登记的客户端和权限迁移是否生效。
