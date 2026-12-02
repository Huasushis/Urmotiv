import { afterAll, beforeAll, expect, it } from "vitest";
import { createLocalDatabase, migrateDatabase, seedCoreDatabase } from "@urmotiv/database";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { AgentAccess, canAutoReview } from "../src/agent-access";
import { DatabaseDataStore } from "../src/database-store";
import { DatabaseContestStore } from "../src/database-contest-store";
import { ProblemFileStore } from "../src/problem-file-store";
import { LocalFileStorage } from "@urmotiv/storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedDatabaseDemoData, databaseDemoUserIds as ids } from "../src/database-demo";
const db = createLocalDatabase(),
  access = new AgentAccess(db),
  store = new DatabaseDataStore(db);
let app: Awaited<ReturnType<typeof createApp>>;
let storageRoot: string;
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
  storageRoot = await mkdtemp(join(tmpdir(), "urmotiv-agent-api-"));
  app = await createApp({
    store,
    agentAccess: access,
    contestStore: new DatabaseContestStore(db),
    problemFiles: {
      metadata: new ProblemFileStore(db),
      storage: new LocalFileStorage({
        rootDirectory: storageRoot,
        limits: { maxBytes: 1024 * 1024 },
      }),
    },
    demoAuthEnabled: true,
    demoUserIds: Object.values(ids),
  });
});
afterAll(async () => {
  await app?.close();
  await db.close();
  await rm(storageRoot, { recursive: true, force: true });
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

const api = "/api/v1/agent/api";
async function bearer(id: string) {
  return { authorization: `Bearer ${(await access.issue(id, id)).token}` };
}
async function agentDraft(headers: { authorization: string }) {
  const response = await app.inject({
    method: "POST",
    url: `${api}/problems`,
    headers,
    payload: {
      title: "扩展接口合成题",
      type: "traditional",
      tagIds: ["algorithm.implementation"],
      content: {
        basicStatement: "输出输入整数。",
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
  expect(response.statusCode).toBe(200);
  return response.json();
}
it("业务目录随实际路由生成，凭证隔离，未知接口不会自动开放", async () => {
  const headers = await bearer(ids.author);
  const directory = await app.inject({ url: "/api/v1/agent/endpoints", headers });
  expect(directory.statusCode).toBe(200);
  const endpoints = directory.json().endpoints;
  expect(
    endpoints.find((e: any) => e.method === "POST" && e.path === `${api}/contests`),
  ).toMatchObject({ mode: "direct", body: { type: "object" } });
  expect(
    endpoints.find((e: any) => e.method === "PUT" && e.path === `${api}/problems/:problemId/files`),
  ).toMatchObject({ contentType: "application/octet-stream", maximumBodyBytes: 512 * 1024 * 1024 });
  expect(
    endpoints.find((e: any) => e.method === "DELETE" && e.path === `${api}/contests/:contestId`),
  ).toMatchObject({ mode: "human_only" });
  expect(endpoints.some((e: any) => /\/auth\/|\/me\/agent/.test(e.path))).toBe(false);
  expect((await app.inject({ url: `${api}/me`, headers })).json().id).toBe(ids.author);
  const cookie = await login(ids.administrator);
  expect((await app.inject({ url: `${api}/me`, headers: { cookie } })).statusCode).toBe(400);
  expect((await app.inject({ url: `${api}/me`, headers: { ...headers, cookie } })).statusCode).toBe(
    400,
  );
  expect((await app.inject({ url: "/api/v1/me", headers })).statusCode).toBe(401);
  expect((await app.inject({ url: `${api}/unknown`, headers })).statusCode).toBe(404);
  await db.execute(
    sql`UPDATE agent_tokens SET revoked_at=now() WHERE user_id=${BigInt(ids.author)}`,
  );
  expect((await app.inject({ url: `${api}/me`, headers })).statusCode).toBe(401);
});
it("组题可创建草稿并改序改分，过期版本、私题、明确拒绝及关键变更不能绕过", async () => {
  const headers = await bearer(ids.leader),
    author = await bearer(ids.author);
  const cookie = await login(ids.leader),
    approved = [];
  for (let i = 0; i < 2; i++) {
    const p = await agentDraft(headers);
    const submitted = await app.inject({
      method: "POST",
      url: `${api}/problems/${p.id}/submit`,
      headers,
      payload: { expectedRevision: p.revision },
    });
    expect(submitted.statusCode).toBe(200);
    const pending = submitted.json();
    const decided = await app.inject({
      method: "POST",
      url: `/api/v1/problems/${p.id}/review-decision`,
      headers: { cookie, origin },
      payload: {
        decision: "approve",
        reason: "合成验证",
        expectedRound: pending.reviewRound,
        expectedRevision: pending.revision,
      },
    });
    expect(decided.statusCode).toBe(200);
    approved.push(p.id);
  }
  const input = {
    title: "外接组题合成测试",
    description: "保留已有说明",
    startsAt: "2027-01-01T00:00:00.000Z",
    problems: approved.map((problemId) => ({ problemId, score: 100 })),
  };
  expect(
    (await app.inject({ method: "POST", url: `${api}/contests`, headers: author, payload: input }))
      .statusCode,
  ).toBe(403);
  const created = await app.inject({
    method: "POST",
    url: `${api}/contests`,
    headers,
    payload: input,
  });
  expect(created.statusCode).toBe(200);
  let contest = created.json();
  const path = `${api}/contests/${contest.id}`;
  expect((await app.inject({ url: path, headers: author })).statusCode).toBe(404);
  const addedMember = await app.inject({
    method: "PATCH",
    url: `/api/v1/contests/${contest.id}`,
    headers: { cookie, origin },
    payload: {
      expectedUpdatedAt: contest.updatedAt,
      members: [{ userId: ids.author, role: "participant" }],
    },
  });
  expect(addedMember.statusCode).toBe(200);
  contest = addedMember.json();
  const updated = await app.inject({
    method: "PATCH",
    url: path,
    headers,
    payload: {
      expectedUpdatedAt: contest.updatedAt,
      problems: [...approved].reverse().map((problemId) => ({ problemId, score: 150 })),
    },
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json().problems.map((p: any) => p.problemId)).toEqual([...approved].reverse());
  expect(updated.json().problems.every((p: any) => p.score === 150)).toBe(true);
  expect(updated.json().description).toBe(input.description);
  expect(updated.json().startsAt).toBe(input.startsAt);
  expect(updated.json().members).toEqual(contest.members);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: path,
        headers,
        payload: { expectedUpdatedAt: contest.updatedAt, title: "过期覆盖" },
      })
    ).statusCode,
  ).toBe(409);
  for (const extra of [
    { state: "locked" },
    { state: "archived" },
    { state: "draft" },
    { members: [] },
  ]) {
    const r = await app.inject({
      method: "PATCH",
      url: path,
      headers,
      payload: { expectedUpdatedAt: updated.json().updatedAt, ...extra },
    });
    expect(r.json().error.code).toBe("HUMAN_CONFIRMATION_REQUIRED");
  }
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${api}/contests`,
        headers,
        payload: { ...input, members: [{ userId: ids.author, role: "manager" }] },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path,
        headers,
        payload: { expectedUpdatedAt: updated.json().updatedAt, confirm: true },
      })
    ).json().error.code,
  ).toBe("HUMAN_CONFIRMATION_REQUIRED");
  const privateDraft = await agentDraft(author);
  await db.execute(
    sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,object_type,object_id,granted_by_user_id,reason) VALUES(gen_random_uuid(),${BigInt(ids.leader)},'problem.view.all','deny','object','problem',${privateDraft.id},0,'合成测试')`,
  );
  expect(
    (await app.inject({ url: `${api}/problems/${privateDraft.id}`, headers })).statusCode,
  ).toBe(404);
  const deniedCreate = await app.inject({
    method: "POST",
    url: `${api}/contests`,
    headers,
    payload: { title: "不能探测私题", problems: [{ problemId: privateDraft.id, score: 100 }] },
  });
  expect(deniedCreate.statusCode).toBe(404);
  await db.execute(
    sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,granted_by_user_id,reason) VALUES(gen_random_uuid(),${BigInt(ids.leader)},'contest.create','deny','global',0,'合成测试')`,
  );
  expect(
    (await app.inject({ method: "POST", url: `${api}/contests`, headers, payload: input }))
      .statusCode,
  ).toBe(403);
});
it("二进制附件继承对象权限，权限撤销后下载失效，删除和审题绕过被阻止", async () => {
  await db.execute(
    sql`UPDATE permission_grants SET revoked_at=now(),revoked_by_user_id=0 WHERE subject_user_id=${BigInt(ids.denied)} AND permission_name='auth.login' AND effect='deny'`,
  );
  const author = await bearer(ids.author),
    other = await bearer(ids.denied);
  const p = await agentDraft(author);
  const query = new URLSearchParams({
    expectedRevision: String(p.revision),
    category: "public_attachment",
    logicalPath: "examples/example.txt",
    originalName: "example.txt",
    mediaType: "text/plain",
  });
  const uploaded = await app.inject({
    method: "PUT",
    url: `${api}/problems/${p.id}/files?${query}`,
    headers: { ...author, "content-type": "application/octet-stream" },
    payload: Buffer.from("synthetic bytes\n"),
  });
  expect(uploaded.statusCode).toBe(200);
  const file = uploaded.json(),
    path = `${api}/problems/${p.id}/files/${file.item.id}`;
  expect((await app.inject({ url: path, headers: author })).body).toBe("synthetic bytes\n");
  expect((await app.inject({ url: path, headers: other })).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: "DELETE",
        url: path,
        headers: author,
        payload: { expectedRevision: file.revision },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${api}/problems/${p.id}/reviews`,
        headers: author,
        payload: {},
      })
    ).json().error.code,
  ).toBe("AGENT_REVIEW_WORKFLOW_REQUIRED");
  const human = await login(ids.author);
  expect(
    (
      await app.inject({
        method: "PATCH",
        url: `/api/v1/problems/${p.id}`,
        headers: { cookie: human },
        payload: { expectedRevision: file.revision, title: "CSRF" },
      })
    ).statusCode,
  ).toBe(403);
  await db.execute(
    sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,object_type,object_id,granted_by_user_id,reason) VALUES(gen_random_uuid(),${BigInt(ids.author)},'problem.view.own','deny','object','problem',${p.id},0,'合成测试')`,
  );
  expect((await app.inject({ url: path, headers: author })).statusCode).toBe(404);
});
it("管理读取复用权限，机器人与明确拒绝不能借通用入口提权", async () => {
  const admin = await bearer(ids.administrator),
    author = await bearer(ids.author),
    robot = await bearer(ids.robot);
  expect(
    (await app.inject({ url: `${api}/admin/permissions/catalog`, headers: admin })).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `${api}/admin/permissions/catalog`, headers: author })).statusCode,
  ).toBe(404);
  await db.execute(
    sql`INSERT INTO role_memberships(id,user_id,role_id,granted_by_user_id,reason) SELECT gen_random_uuid(),${BigInt(ids.robot)},id,0,'合成测试' FROM roles WHERE key='system_administrator'`,
  );
  expect(
    (await app.inject({ url: `${api}/admin/permissions/catalog`, headers: robot })).statusCode,
  ).toBe(404);
  for (const [method, path] of [
    ["PUT", "/admin/settings"],
    ["POST", "/admin/service-accounts"],
    ["POST", "/admin/announcements"],
    ["POST", "/admin/backups/restore"],
    ["POST", "/problems/1/frozen-fields"],
  ] as const) {
    expect(
      (await app.inject({ method, url: api + path, headers: admin, payload: {} })).json().error
        .code,
    ).toBe("HUMAN_CONFIRMATION_REQUIRED");
  }
  await db.execute(
    sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,granted_by_user_id,reason) VALUES(gen_random_uuid(),${BigInt(ids.administrator)},'user.permission.manage','deny','global',0,'合成测试')`,
  );
  expect(
    (await app.inject({ url: `${api}/admin/permissions/catalog`, headers: admin })).statusCode,
  ).toBe(404);
  await db.execute(sql`UPDATE users SET disabled_at=now() WHERE id=${BigInt(ids.administrator)}`);
  expect((await app.inject({ url: `${api}/me`, headers: admin })).statusCode).toBe(401);
});
