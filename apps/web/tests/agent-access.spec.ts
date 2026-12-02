import { test, expect } from "@playwright/test";
test("导航栏接入、复制回退、偏好与撤销", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/demo-login");
  await page.getByRole("button", { name: /组长/ }).click();
  await expect(page).toHaveURL(/\/problems$/);
  await page.getByRole("button", { name: "AI 助手", exact: true }).click();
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
