import { test, expect } from "@playwright/test";
test("外接AI组题结果显示在网站，关键状态仍需真人确认", async ({ page, playwright }, info) => {
  await page.goto("/demo-login");
  await page.getByRole("button", { name: /组长/ }).click();
  await expect(page).toHaveURL(/\/problems$/);
  const headers = { origin: "http://127.0.0.1:5173" };
  const issued = await page.request.post("/api/v1/me/agent/token", { headers, data: {} });
  expect(issued.ok()).toBe(true);
  const { token } = await issued.json();
  const agent = await playwright.request.newContext({
    baseURL: "http://127.0.0.1:5173",
    extraHTTPHeaders: { authorization: `Bearer ${token}` },
  });
  try {
    const directory = await agent.get("/api/v1/agent/endpoints");
    expect(directory.ok()).toBe(true);
    const draft = await agent.post("/api/v1/agent/api/problems", {
      data: {
        title: "外接组题浏览器合成题",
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
    expect(draft.ok()).toBe(true);
    const p = await draft.json();
    const submit = await agent.post(`/api/v1/agent/api/problems/${p.id}/submit`, {
      data: { expectedRevision: p.revision },
    });
    expect(submit.ok()).toBe(true);
    const pending = await submit.json();
    const approved = await page.request.post(`/api/v1/problems/${p.id}/review-decision`, {
      headers,
      data: {
        decision: "approve",
        reason: "合成页面验证",
        expectedRevision: pending.revision,
        expectedRound: pending.reviewRound,
      },
    });
    expect(approved.ok()).toBe(true);
    const title = `外接组题 ${info.project.name}`;
    const created = await agent.post("/api/v1/agent/api/contests", {
      data: { title, problems: [{ problemId: p.id, score: 100 }] },
    });
    expect(created.ok()).toBe(true);
    const contest = await created.json();
    const changed = await agent.patch(`/api/v1/agent/api/contests/${contest.id}`, {
      data: { expectedUpdatedAt: contest.updatedAt, description: "由外接助手创建并编辑的合成方案" },
    });
    expect(changed.ok()).toBe(true);
    const locked = await agent.patch(`/api/v1/agent/api/contests/${contest.id}`, {
      data: { expectedUpdatedAt: (await changed.json()).updatedAt, state: "locked" },
    });
    expect(locked.status()).toBe(403);
    await page.goto("/contests");
    await page.getByRole("button", { name: new RegExp(title) }).click();
    await expect(page.getByText("由外接助手创建并编辑的合成方案", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: info.outputPath("agent-contest.png"), fullPage: true });
  } finally {
    await agent.dispose();
    await page.request.delete("/api/v1/me/agent/token", { headers });
  }
});

test("导航栏接入、复制回退、偏好与撤销", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/demo-login");
  await page.getByRole("button", { name: /组长/ }).click();
  await expect(page).toHaveURL(/\/problems$/);
  await page.getByRole("button", { name: "AI 助手", exact: true }).click();
  await expect(
    page.getByText("把接入提示词粘贴到你信任的 Agent，告诉它要投题、审题、组题或整理题目。"),
  ).toBeVisible();
  await page.getByRole("button", { name: "复制接入提示词" }).click();
  await expect(page.locator('textarea[aria-label="接入提示词"]')).toHaveValue(
    /api\/v1\/agent\/context/,
  );
  await page.screenshot({ path: info.outputPath("agent-connect.png") });
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.goto("/profile");
  const panel = page.getByRole("region", { name: "外接 AI", exact: true });
  await panel.getByLabel("我的审题习惯").fill("偏好简洁构思，遇到不清楚的边界先询问。");
  await panel.getByRole("button", { name: "保存审题习惯" }).click();
  await page.reload();
  await expect(panel.getByLabel("我的审题习惯")).toHaveValue(
    "偏好简洁构思，遇到不清楚的边界先询问。",
  );
  await panel.getByRole("button", { name: "撤销外接访问" }).click();
  await expect(panel.getByRole("button", { name: "撤销外接访问" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(errors).toEqual([]);
  await page.screenshot({ path: info.outputPath("agent-profile.png"), fullPage: true });
});

test("待审核意见可以人工撤回并重新提交", async ({ page }, info) => {
  await page.goto("/demo-login");
  await page.getByRole("button", { name: /组长/ }).click();
  await expect(page).toHaveURL(/\/problems$/);
  const headers = { origin: "http://127.0.0.1:5173" };
  const created = await page.request.post("/api/v1/problems", {
    headers,
    data: {
      title: "撤回界面合成测试",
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
  expect(created.ok()).toBe(true);
  let p = await created.json();
  const submitted = await page.request.post(`/api/v1/problems/${p.id}/submit`, {
    headers,
    data: { expectedRevision: p.revision },
  });
  expect(submitted.ok()).toBe(true);
  p = await submitted.json();
  const opinion = await page.request.post(`/api/v1/problems/${p.id}/reviews`, {
    headers,
    data: {
      verdict: "approve",
      codeforcesDifficulty: 1200,
      qualityLevel: 3,
      originalityLevel: 3,
      thinkingLevel: 2,
      codingLevel: 1,
      tagIds: [],
      improvements: "补充边界说明。",
      expectedRound: p.reviewRound,
    },
  });
  expect(opinion.ok()).toBe(true);
  await page.goto(`/problems/${p.id}?tab=reviews`);
  await expect(page.getByRole("button", { name: "撤回我的审核意见" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "撤回我的审核意见" }).click();
  await expect(page.getByRole("button", { name: "撤回我的审核意见" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "提交我的评价" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath("review-withdraw.png") });
});
