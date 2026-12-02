import Fastify from "fastify";
import { expect, it } from "vitest";
import { createAgentApi } from "../src/agent-api";
import { InMemoryDataStore } from "../src/repository";
import { createDemoUsers, demoTags } from "../src/demo-data";

it("新注册的网站路由默认不会获得令牌执行权，也不会运行其钩子", async () => {
  const app = Fastify();
  let writes = 0;
  const bridge = createAgentApi(
    app,
    { authenticate: async (token) => (token === "synthetic-token" ? "author" : undefined) },
    new InMemoryDataStore(createDemoUsers(), demoTags),
  );
  app.get(
    "/api/v1/future/maintenance",
    {
      onRequest: async () => {
        writes++;
      },
    },
    async () => {
      writes++;
      return { secret: "synthetic" };
    },
  );
  bridge.install();
  try {
    const denied = await app.inject({
      url: "/api/v1/agent/api/future/maintenance",
      headers: { authorization: "Bearer synthetic-token" },
    });
    expect(denied.statusCode).toBe(403);
    expect(writes).toBe(0);
    expect(denied.body).not.toContain("synthetic");
    const catalog = await app.inject({
      url: "/api/v1/agent/endpoints",
      headers: { authorization: "Bearer synthetic-token" },
    });
    expect(catalog.json().endpoints[0].mode).toBe("human_only");
  } finally {
    await app.close();
  }
});
