import { afterAll, beforeAll, expect, it } from "vitest";
import { createLocalDatabase, migrateDatabase, seedCoreDatabase } from "@urmotiv/database";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { AgentAccess, canAutoReview } from "../src/agent-access";
import { DatabaseDataStore } from "../src/database-store";
import { seedDatabaseDemoData, databaseDemoUserIds as ids } from "../src/database-demo";
const db = createLocalDatabase(),
  access = new AgentAccess(db),
  store = new DatabaseDataStore(db);
let app: Awaited<ReturnType<typeof createApp>>;
const origin = "http://localhost:5173";
async function login(userId: string) {
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/auth/demo-login",
    headers: { origin },
    payload: { userId },
  });
  expect(r.statusCode).toBe(200);
  return String(r.headers["set-cookie"]).split(";")[0]!;
}
beforeAll(async () => {
  await migrateDatabase(db);
  await seedCoreDatabase(db);
  await seedDatabaseDemoData(db);
  app = await createApp({
    store,
    agentAccess: access,
    demoAuthEnabled: true,
    demoUserIds: Object.values(ids),
  });
});
afterAll(async () => {
  await app?.close();
  await db.close();
});
it("学习门槛不能由低置信度、少量案例或不确定判断绕过", () => {
  const examples = Array.from({ length: 10 }, () => ({ matched: true }));
  expect(canAutoReview(true, examples, false, 0.95)).toBe(true);
  expect(canAutoReview(false, examples, false, 1)).toBe(false);
  expect(canAutoReview(true, examples, true, 1)).toBe(false);
  expect(canAutoReview(true, examples.slice(1), false, 1)).toBe(false);
  expect(canAutoReview(true, examples, false, 0.9)).toBe(false);
  expect(
    canAutoReview(true, [...examples.slice(2), { matched: false }, { matched: false }], false, 1),
  ).toBe(false);
});
it("令牌仅限外接接口，轮换/过期/撤销及账号停用均失效", async () => {
  const cookie = await login(ids.author),
    headers = { cookie, origin };
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/me/agent/token",
    headers,
    payload: {},
  });
  expect(created.statusCode).toBe(200);
  const authorization = `Bearer ${created.json().token}`;
  expect(
    (await app.inject({ url: "/api/v1/agent/skill", headers: { authorization } })).statusCode,
  ).toBe(200);
  expect((await app.inject({ url: "/api/v1/me", headers: { authorization } })).statusCode).toBe(
    401,
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/me/agent/token",
        headers: { authorization },
        payload: {},
      })
    ).statusCode,
  ).toBe(401);
  expect((await app.inject({ url: "/api/v1/agent/context", headers: { cookie } })).statusCode).toBe(
    401,
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/me/agent/token",
        headers: { cookie, origin: "https://bad.example" },
        payload: {},
      })
    ).statusCode,
  ).toBe(403);
  await access.issue(ids.author, ids.author);
  expect(
    (await app.inject({ url: "/api/v1/agent/context", headers: { authorization } })).statusCode,
  ).toBe(401);
  const next = await access.issue(ids.author, ids.author);
  await db.execute(
    sql`UPDATE agent_tokens SET expires_at=now()-interval '1 second' WHERE user_id=${BigInt(ids.author)}`,
  );
  expect(await access.authenticate(next.token)).toBeUndefined();
  const last = await access.issue(ids.author, ids.author);
  await db.execute(sql`UPDATE users SET disabled_at=now() WHERE id=${BigInt(ids.author)}`);
  expect(
    (
      await app.inject({
        url: "/api/v1/agent/context",
        headers: { authorization: `Bearer ${last.token}` },
      })
    ).statusCode,
  ).toBe(401);
  await db.execute(sql`UPDATE users SET disabled_at=NULL WHERE id=${BigInt(ids.author)}`);
  await app.inject({ method: "DELETE", url: "/api/v1/me/agent/token", headers });
  expect(await access.authenticate(last.token)).toBeUndefined();
});
it("人工确认学习、撤回保留历史、越权及旧轮次拒绝", async () => {
  const authorCookie = await login(ids.author),
    reviewCookie = await login(ids.reviewer);
  const author = await access.issue(ids.author, ids.author),
    reviewer = await access.issue(ids.reviewer, ids.reviewer);
  const ah = { authorization: `Bearer ${author.token}` },
    rh = { authorization: `Bearer ${reviewer.token}` },
    human = { cookie: reviewCookie, origin };
  const draft = await app.inject({
    method: "POST",
    url: "/api/v1/agent/problems",
    headers: ah,
    payload: {
      title: "合成接入测试",
      type: "traditional",
      tagIds: ["algorithm.implementation"],
      content: {
        basicStatement: "给定整数输出自身。",
        basicSolution: "原样输出。",
        background: "",
        statement: "",
        inputFormat: "",
        outputFormat: "",
        constraints: "",
        solution: "",
        hints: "",
      },
    },
  });
  expect(draft.statusCode).toBe(200);
  let p = draft.json();
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: `/api/v1/agent/problems/${p.id}`,
        headers: ah,
        payload: { expectedRevision: p.revision },
      })
    ).statusCode,
  ).toBe(404);
  const submitted = await app.inject({
    method: "POST",
    url: `/api/v1/agent/problems/${p.id}/submit`,
    headers: ah,
    payload: { expectedRevision: p.revision },
  });
  expect(submitted.statusCode).toBe(200);
  p = submitted.json();
  const review = {
    verdict: "approve",
    codeforcesDifficulty: 1200,
    qualityLevel: 3,
    originalityLevel: 3,
    thinkingLevel: 2,
    codingLevel: 1,
    tagIds: ["algorithm.implementation"],
    improvements: "补充边界说明。",
    privateNote: "",
    expectedRound: p.reviewRound,
  };
  const proposal = { review, expectedRevision: p.revision, uncertain: true, confidence: 0.99 };
  const result = await app.inject({
    method: "POST",
    url: `/api/v1/agent/problems/${p.id}/reviews`,
    headers: rh,
    payload: proposal,
  });
  expect(result.statusCode).toBe(200);
  expect(result.json().needsHuman).toBe(true);
  const state = await app.inject({ url: "/api/v1/me/agent", headers: human });
  expect(state.statusCode).toBe(200);
  const example = state.json().examples[0];
  expect(example.final_review).toBeNull();
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/me/agent/feedback/${example.id}`,
        headers: { cookie: authorCookie, origin },
        payload: { review, feedback: "" },
      })
    ).statusCode,
  ).toBe(404);
  const confirm = await app.inject({
    method: "POST",
    url: `/api/v1/me/agent/feedback/${example.id}`,
    headers: human,
    payload: { review, feedback: "偏好简洁的基础构思。" },
  });
  expect(confirm.statusCode).toBe(200);
  expect((await access.state(ids.reviewer)).examples[0]?.matched).toBe(true);
  const withdraw = () =>
    app.inject({
      method: "POST",
      url: `/api/v1/problems/${p.id}/reviews/withdraw`,
      headers: human,
      payload: { expectedRound: p.reviewRound },
    });
  expect((await withdraw()).statusCode).toBe(200);
  expect((await withdraw()).statusCode).toBe(404);
  const history = await db.query<{ is_active: boolean }>(
    sql`SELECT is_active FROM review_opinions WHERE reviewer_user_id=${BigInt(ids.reviewer)}`,
  );
  expect(history.some((x) => !x.is_active)).toBe(true);
  const current = await app.inject({ url: `/api/v1/agent/problems/${p.id}`, headers: rh });
  const renewed = await app.inject({
    method: "POST",
    url: `/api/v1/agent/problems/${p.id}/reviews`,
    headers: rh,
    payload: { ...proposal, expectedRevision: current.json().revision },
  });
  expect(renewed.statusCode).toBe(200);
  expect(renewed.json().needsHuman).toBe(true);
  const renewedState = await access.state(ids.reviewer);
  expect(renewedState.examples).toHaveLength(1);
  expect(renewedState.examples[0]?.final_review).toBeNull();
  expect(renewedState.examples[0]?.matched).toBeNull();
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/me/agent/feedback/${example.id}`,
        headers: human,
        payload: { review, feedback: "撤回后重新确认" },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/v1/problems/${p.id}/reviews/withdraw`,
        headers: human,
        payload: { expectedRound: 99 },
      })
    ).statusCode,
  ).toBe(409);
});

it("机器人接入保留硬限制，普通账号不能管理其他账号令牌", async () => {
  const admin = await login(ids.administrator),
    author = await login(ids.author);
  const target = `?userId=${ids.robot}`;
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/me/agent/token" + target,
        headers: { cookie: author, origin },
        payload: {},
      })
    ).statusCode,
  ).toBe(404);
  const issued = await app.inject({
    method: "POST",
    url: "/api/v1/me/agent/token" + target,
    headers: { cookie: admin, origin },
    payload: {},
  });
  expect(issued.statusCode).toBe(200);
  const headers = { authorization: `Bearer ${issued.json().token}` };
  expect(
    (await app.inject({ url: "/api/v1/agent/context", headers })).json().account.accountType,
  ).toBe("robot");
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: "/api/v1/agent/problems/1",
        headers,
        payload: { expectedRevision: 1 },
      })
    ).statusCode,
  ).toBe(404);
  expect((await app.inject({ url: "/api/v1/admin/users", headers })).statusCode).toBe(401);
  await db.execute(
    sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,granted_by_user_id,reason) VALUES(gen_random_uuid(),${BigInt(ids.denied)},'auth.login','deny','global',0,'合成测试')`,
  );
  const denied = await access.issue(ids.denied, ids.administrator);
  expect(
    (
      await app.inject({
        url: "/api/v1/agent/context",
        headers: { authorization: `Bearer ${denied.token}` },
      })
    ).statusCode,
  ).toBe(401);
});
