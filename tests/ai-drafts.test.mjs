import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("AI clients discover Gamefolio, authenticate and write only a validated draft", async (t) => {
  const userId = "770ee382-1c24-44ba-9fc8-2d574106be05";
  const sessionId = "822827af-ed36-42fa-a142-753385782090";
  const clientId = "9da94a5b-c2e8-4555-bc42-8ae522fd7540";
  const requestId = "f83b6eff-2d46-4929-a5b1-bb8396faecb0";
  const authorizationId = "Ab3dEfGh12_JkLmNo-34PqRsTu56VwXy";
  const entryId = "e1254d3e-80f2-4c5d-8904-61026113a897";
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "local-test-key", alg: "ES256" };
  const writes = [];
  const authorizationLookups = [];
  let outcome = "created";
  const callback = "https://chatgpt.com/connector/oauth/test";
  let consentCallback = callback;
  const browserUser = { id: userId, aud: "authenticated", role: "authenticated", email: "tester@example.com",
    app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
  const database = await listen(t, async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url.startsWith("/auth/v1/oauth/")) authorizationLookups.push(request.url);
    if (request.url === "/auth/v1/.well-known/jwks.json") {
      response.end(JSON.stringify({ keys: [jwk] }));
    } else if (request.url === "/rest/v1/rpc/gamefolio_create_ai_draft") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      writes.push({ body: JSON.parse(Buffer.concat(chunks).toString()), key: request.headers.apikey });
      response.end(JSON.stringify({ outcome, id: entryId }));
    } else if (request.url === "/auth/v1/token?grant_type=password") {
      response.end(JSON.stringify({
        access_token: jwt({ aud: "authenticated", client_id: undefined }),
        refresh_token: "mock-browser-refresh-token", expires_in: 300, token_type: "bearer", user: browserUser,
      }));
    } else if (request.url === "/auth/v1/user" && request.headers.authorization) {
      response.end(JSON.stringify(browserUser));
    } else if (request.url === `/auth/v1/oauth/authorizations/${authorizationId}` && request.headers.authorization) {
      response.end(JSON.stringify({
        authorization_id: authorizationId, client: { id: clientId, name: "ChatGPT test" },
        user: { id: userId }, redirect_uri: consentCallback, scope: "openid", resource,
      }));
    } else {
      response.statusCode = 401;
      response.end("{}");
    }
  });

  let handler;
  const origin = await listen(t, (request, response) => handler(request, response));
  const resource = `${origin}/mcp`;
  Object.assign(process.env, {
    GAMEFOLIO_AI_ORIGIN: origin,
    GAMEFOLIO_AI_CLIENT_ID: clientId,
    GAMEFOLIO_AI_REDIRECT_URI: callback,
    NEXT_PUBLIC_SUPABASE_URL: database,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    SUPABASE_SECRET_KEY: "test-service-key",
  });
  const { default: next } = await import("next");
  const app = next({ dev: false, hostname: "127.0.0.1", port: Number(new URL(origin).port) });
  await app.prepare();
  t.after(() => app.close());
  handler = app.getRequestHandler();

  function jwt(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const head = encode({ alg: "ES256", typ: "JWT", kid: jwk.kid });
    const payload = encode({
      iss: `${database}/auth/v1`, aud: ["authenticated", resource], sub: userId,
      session_id: sessionId, client_id: clientId, role: "authenticated", scope: "openid",
      exp: now + 300, iat: now, ...overrides,
    });
    const signature = sign("sha256", Buffer.from(`${head}.${payload}`), {
      key: privateKey, dsaEncoding: "ieee-p1363",
    });
    return `${head}.${payload}.${signature.toString("base64url")}`;
  }

  function post(path, body, token, headers = {}) {
    return fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  const draft = {
    requestId, title: "测试灵感", body: "草稿正文", designTheme: "叙事设计",
    tags: ["#动作", "叙事", "动作"],
    referenceLinks: [{ title: "参考", url: "https://example.com/notes" }],
  };
  const metadataPath = "/.well-known/oauth-protected-resource/mcp";
  const metadata = await fetch(origin + metadataPath);
  assert.equal(metadata.status, 200);
  assert.deepEqual((await metadata.json()).authorization_servers, [`${database}/auth/v1`]);

  const consentPath = `/oauth/consent?authorization_id=${authorizationId}`;
  const consent = await fetch(origin + consentPath, { redirect: "manual" });
  assert.equal(consent.status, 307);
  assert.equal(new URL(consent.headers.get("location"), origin).searchParams.get("next"),
    consentPath);
  const login = await post("/auth/password", { email: browserUser.email, password: "local-test", next: consentPath });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).next, consentPath);
  const cookie = login.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  const screen = await fetch(origin + consentPath, { headers: { Cookie: cookie } });
  assert.ok((await screen.text()).includes("允许创建草稿"), "an opaque Supabase authorization ID should display the consent prompt");
  consentCallback = "https://example.com/unregistered";
  const unregistered = await fetch(origin + consentPath, { headers: { Cookie: cookie } });
  assert.doesNotMatch(await unregistered.text(), /允许创建草稿/);
  const authorizationLookupCount = authorizationLookups.length;
  for (const invalidPath of [
    "/oauth/consent?authorization_id=",
    "/oauth/consent?authorization_id=invalid%2Fsegment",
    `/oauth/consent?authorization_id=${"a".repeat(129)}`,
    `${consentPath}&authorization_id=${authorizationId}`,
  ]) {
    const invalid = await fetch(origin + invalidPath, { headers: { Cookie: cookie } });
    assert.ok((await invalid.text()).includes("授权请求已失效或来源不匹配"));
  }
  assert.equal(authorizationLookups.length, authorizationLookupCount);

  const rejected = await post("/api/ai/entries", draft);
  assert.equal(rejected.status, 401);
  assert.ok(rejected.headers.get("www-authenticate").includes(origin + metadataPath));
  for (const token of [
    jwt().replace(/\.[^.]+$/, ".invalid-signature"),
    jwt({ client_id: undefined }),
    jwt({ client_id: requestId }),
    jwt({ aud: "authenticated" }),
    jwt({ iss: "https://example.com/auth/v1" }),
    jwt({ exp: 1 }),
    jwt({ scope: "profile" }),
  ]) {
    assert.equal((await post("/api/ai/entries", draft, token)).status, 401);
  }
  for (const body of [
    { ...draft, status: "complete" },
    { ...draft, userId: requestId },
    { ...draft, referenceLinks: [{ url: "javascript:alert(1)" }] },
    { ...draft, body: " " },
  ]) {
    assert.equal((await post("/api/ai/entries", body, jwt())).status, 400);
  }
  assert.equal(writes.length, 0);

  const created = await post("/api/ai/entries", draft, jwt());
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("location"), `${origin}/entries/${entryId}`);
  assert.equal((await created.json()).status, "draft");
  assert.equal(writes[0].key, "test-service-key");
  assert.equal(writes[0].body.p_user_id, userId);
  assert.equal(writes[0].body.p_session_id, sessionId);
  assert.equal(writes[0].body.p_client_id, clientId);
  assert.deepEqual(writes[0].body.p_draft.tags, ["动作", "叙事"]);

  outcome = "replayed";
  const retry = await post("/api/ai/entries", draft, jwt());
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).replayed, true);
  assert.equal(writes[0].body.p_payload_hash, writes[1].body.p_payload_hash);
  outcome = "conflict";
  assert.equal((await post("/api/ai/entries", { ...draft, title: "另一个标题" }, jwt())).status, 409);

  const rpc = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });
  const initialize = rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
  });
  assert.equal((await post("/mcp", initialize)).status, 401);
  const initialized = await post("/mcp", initialize, jwt());
  assert.equal(initialized.status, 200);
  assert.equal((await initialized.json()).result.serverInfo.name, "gamefolio");
  const tools = await post("/mcp", rpc("tools/list", {}), jwt());
  assert.deepEqual((await tools.json()).result.tools.map((tool) => tool.name), ["create_idea_draft"]);

  const call = rpc("tools/call", { name: "create_idea_draft", arguments: draft });
  outcome = "created";
  const called = await post("/mcp", call, jwt());
  assert.equal((await called.json()).result.structuredContent.id, entryId);
  outcome = "unauthorized";
  assert.equal((await post("/api/ai/entries", draft, jwt())).status, 401);
  const revoked = await post("/mcp", call, jwt());
  assert.equal((await revoked.json()).result.isError, true);
});
