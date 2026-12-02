import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import { z } from "zod";
import * as contracts from "@urmotiv/contracts";
import type { AgentAccess } from "./agent-access";
import type { DataStore } from "./repository";
import type { StoredUser } from "./domain";
import { hasPermission } from "./permissions";
import { ApiError, unauthorized } from "./errors";

const prefix = "/api/v1";
const externalPrefix = "/api/v1/agent/api";
type Contract = { body?: z.ZodType; query?: z.ZodType; note?: string; binary?: boolean };
const contractsByOperation: Record<string, Contract> = {
  "GET /problems": { query: contracts.problemListQuerySchema },
  "POST /problems": { body: contracts.createProblemInputSchema },
  "PATCH /problems/:problemId": { body: contracts.updateProblemInputSchema },
  "POST /problems/:problemId/submit": { body: contracts.submitProblemInputSchema },
  "POST /problems/:problemId/access-heartbeat": {
    body: contracts.problemAccessHeartbeatInputSchema,
  },
  "POST /problems/:problemId/similarity-check": {
    note: "不需要正文；结果仅供参考，不作终审决定。",
  },
  "POST /problems/:problemId/review-suggestions/apply": {
    body: contracts.applyReviewSuggestionsInputSchema,
  },
  "PUT /problems/:problemId/files": { query: contracts.uploadProblemFileQuerySchema, binary: true },
  "POST /contests": {
    body: contracts.createContestInputSchema,
    note: "创建草稿，至少一题且必须已通过；members 只能为空。添加成员授权须在网站确认。",
  },
  "PATCH /contests/:contestId": {
    body: contracts.updateContestInputSchema,
    note: "编辑草稿的题目顺序、分值、标题、说明与时间。不能传 state 或 members；状态及成员授权须在网站确认。",
  },
  "POST /transfer/uploads": {
    query: z.object({ originalName: contracts.fileOriginalNameSchema }),
    binary: true,
  },
  "POST /transfer/imports/preview": { body: contracts.importPreviewRequestSchema },
  "POST /transfer/imports": {
    body: contracts.createImportJobRequestSchema,
    note: "先上传并预览，确认用户要求后新建导入任务；幂等键不得在重试时更换。",
  },
  "GET /transfer/imports": { query: contracts.importHistoryQuerySchema },
  "POST /transfer/exports/preview": { body: contracts.exportPreviewRequestSchema },
  "POST /transfer/exports": {
    body: contracts.createExportJobRequestSchema,
    note: "先预览；比赛导出绑定方案版本和完整顺序，下载时再次检查权限。",
  },
  "POST /ai-drafts": {
    body: contracts.aiDraftInputSchema,
    note: "使用站点配置的提取服务，可能产生模型调用费用；仅在用户要求时启动。",
  },
  "PUT /me/email-notifications": { body: contracts.emailNotificationPreferencesSchema },
  "POST /announcements/:id/read": {
    body: z.object({ revision: z.number().int().positive() }).strict(),
  },
  "GET /leaderboard": { query: contracts.leaderboardQuerySchema },
  "GET /leaderboard/reviewers": { query: contracts.reviewerLeaderboardQuerySchema },
  "GET /admin/audit": { query: contracts.adminSettingsQuerySchema },
  "GET /admin/users": {
    query: z.object({
      search: z.string().max(160).optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(30),
    }),
  },
  "GET /admin/fermata/logs": {
    query: z.object({ level: z.enum(["all", "INFO", "WARN", "ERROR"]).optional() }),
  },
};
const announcementQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  popup: z.enum(["0", "1"]).optional(),
});
contractsByOperation["GET /announcements"] = { query: announcementQuery };
contractsByOperation["GET /admin/announcements"] = { query: announcementQuery };

// Explicitly reviewed reads: adding a new website route never silently expands token access.
const readable = new Set([
  "/health",
  "/health/ready",
  "/me",
  "/me/email-notifications",
  "/me/review-statistics",
  "/users/:userId/avatar",
  "/tags",
  "/tag-catalog",
  "/review-policy",
  "/leaderboard",
  "/leaderboard/reviewers",
  "/announcements",
  "/ai-drafts/availability",
  "/ai-drafts/:id",
  "/problems",
  "/problems/:problemId",
  "/problems/:problemId/access",
  "/problems/:problemId/files",
  "/problems/:problemId/files/:fileId",
  "/problems/:problemId/reviews",
  "/problems/:problemId/review-items",
  "/problems/:problemId/review-suggestions",
  "/contests",
  "/contests/:contestId",
  "/transfer/formats",
  "/transfer/imports",
  "/transfer/imports/:jobId",
  "/transfer/exports/:jobId",
  "/transfer/exports/:jobId/download",
  "/admin/settings",
  "/admin/roles",
  "/admin/roles/defaults",
  "/admin/permissions",
  "/admin/permissions/catalog",
  "/admin/users",
  "/admin/users/:userId/contact",
  "/admin/users/:userId/permissions",
  "/admin/service-accounts",
  "/admin/service-accounts/:userId/tokens",
  "/admin/audit",
  "/admin/oauth/ustc",
  "/admin/plugins",
  "/admin/fermata/health",
  "/admin/fermata/settings",
  "/admin/fermata/logs",
  "/admin/tag-catalog",
  "/admin/announcements",
  "/admin/announcements/roles",
]);

function excluded(path: string) {
  return (
    path === "/session" ||
    path.startsWith("/auth/") ||
    path.startsWith("/robot/") ||
    path.startsWith("/agent/") ||
    path.startsWith("/me/agent")
  );
}
function website(path: string) {
  if (path.startsWith("/contests")) return "/contests";
  if (path.startsWith("/admin")) return "/admin";
  if (path.startsWith("/me")) return "/profile";
  if (path.startsWith("/transfer")) return "/transfer";
  return "/problems";
}
export function createAgentApi(
  app: FastifyInstance,
  access: Pick<AgentAccess, "authenticate">,
  store: DataStore,
) {
  const routes: RouteOptions[] = [];
  const users = new WeakMap<FastifyRequest, StoredUser>();
  app.addHook("onRoute", (route) => {
    if (route.url.startsWith(prefix + "/") && !excluded(route.url.slice(prefix.length)))
      routes.push(route);
  });
  async function authenticate(request: FastifyRequest) {
    // A browser cookie must never select a different identity for an external request.
    if (request.headers.cookie)
      throw new ApiError(
        400,
        "MIXED_AUTHENTICATION",
        "外接接口只接受 Bearer 令牌，请移除 Cookie。",
      );
    const header = request.headers.authorization;
    const id = header?.startsWith("Bearer ")
      ? await access.authenticate(header.slice(7))
      : undefined;
    const user = id ? await store.getUser(id) : undefined;
    if (!user || !hasPermission(user, "auth.login", {}, new Date())) throw unauthorized();
    users.set(request, user);
  }
  function confirmation() {
    throw new ApiError(
      403,
      "HUMAN_CONFIRMATION_REQUIRED",
      "此操作需要本人在网站确认，外接令牌不能执行；请向用户说明操作内容并引导到对应页面。",
    );
  }
  function install() {
    const endpoints: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const route of [...routes]) {
      for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
        if (method === "HEAD" || method === "OPTIONS") continue;
        const path = route.url.slice(prefix.length),
          operation = `${method} ${path}`;
        if (seen.has(operation)) continue;
        seen.add(operation);
        const contract = contractsByOperation[operation];
        const review = operation === "POST /problems/:problemId/reviews";
        const direct = method === "GET" ? readable.has(path) : !!contract;
        const url = externalPrefix + path;
        endpoints.push({
          method,
          path: url,
          websitePath: route.url,
          mode: review ? "review_workflow" : direct ? "direct" : "human_only",
          ...(review ? { reviewEndpoint: "/api/v1/agent/problems/:id/reviews" } : {}),
          ...(!direct ? { confirmationPage: website(path) } : {}),
          ...(contract?.body ? { body: z.toJSONSchema(contract.body, { io: "input" }) } : {}),
          ...(contract?.query ? { query: z.toJSONSchema(contract.query, { io: "input" }) } : {}),
          ...(contract?.note ? { note: contract.note } : {}),
          ...(contract?.binary ? { contentType: "application/octet-stream" } : {}),
          ...(route.bodyLimit ? { maximumBodyBytes: route.bodyLimit } : {}),
        });
        // Reuse the actual website handler and its validation/hooks; no HTTP proxy,
        // synthetic session, elevated principal or duplicated business implementation.
        app.route({
          ...(direct ? route : { handler: async () => confirmation() }),
          method,
          url,
          exposeHeadRoute: false,
          onRequest: [
            authenticate,
            ...([] as NonNullable<RouteOptions["onRequest"]>[])
              .concat(direct ? (route.onRequest ?? []) : [])
              .flat(),
          ],
          preHandler: [
            async (request) => {
              if (!direct) {
                if (review)
                  throw new ApiError(
                    409,
                    "AGENT_REVIEW_WORKFLOW_REQUIRED",
                    "审核须调用 /api/v1/agent/problems/:id/reviews，携带不确定性与置信度，不能绕过人工反馈流程。",
                  );
                confirmation();
              }
              if (operation === "POST /contests") {
                const input = contracts.createContestInputSchema.strict().parse(request.body);
                if (input.members.length) confirmation();
              }
              if (operation === "PATCH /contests/:contestId") {
                const input = contracts.updateContestInputSchema.strict().parse(request.body);
                if (input.state !== undefined || input.members !== undefined) confirmation();
              }
            },
            ...([] as NonNullable<RouteOptions["preHandler"]>[])
              .concat(direct ? (route.preHandler ?? []) : [])
              .flat(),
          ],
        });
      }
    }
    app.get("/api/v1/agent/endpoints", { onRequest: authenticate }, async () => ({
      version: 2,
      base: externalPrefix,
      authorization:
        "目录只说明接口能力，不代表当前账号获授权。每次调用沿用网站的对象权限、明确拒绝、机器人限制和版本检查；无权对象按404处理。",
      instructions: [
        "只把 Bearer 令牌发送到本站 /api/v1/agent/。不要附带 Cookie，也不要跟随跨站重定向。",
        "direct 为可调用业务接口；输入格式与网站一致。参数 :xxx 替换为实际编号。二进制上传下载直接传原始字节。",
        "human_only 必须向人反馈并在网站操作，不能自动调用、伪造 confirm 字段或反复重试。",
        "review_workflow 必须使用专用审核接口；先读取题目、偏好和案例，不确定时请求人工反馈。",
        "创建组题方案仅用已通过且有权查看的题目；problems 数组顺序就是题序，修改携带 expectedUpdatedAt。成员授权、锁定和归档需人工。",
        "返回的站内 /api/v1/... 文件地址需改为 /api/v1/agent/api/... 后携带同一令牌访问，不能向外部下载地址发送令牌。",
        "需要用户授权的外部模型调用、发消息或批量导入，先核实用户的具体指令。",
      ],
      excluded:
        "登录、会话、密码、外部身份绑定、令牌签发、专用机器人任务凭证不转换为外接业务接口。",
      endpoints,
    }));
  }
  return { user: (request: FastifyRequest) => users.get(request), install };
}
