import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalDatabase,
  type DatabaseExecutor,
  type LocalDatabaseHandle,
  migrateDatabase,
  seedCoreDatabase
} from "@urmotiv/database";
import {
  JobWorker,
  LocalJobQueue,
  registerProblemPackageHandlers,
  type JobLogger
} from "@urmotiv/jobs";
import { hydroProblemFormatAdapter } from "@urmotiv/plugin-hydro-format";
import { fpsProblemFormatAdapter } from "@urmotiv/plugin-fps-format";
import type { Contest } from "@urmotiv/contracts";
import {
  canonicalProblemSchema,
  createStaticProblemFormatAdapterCatalog,
  readZipArchive,
  UnsafeArchiveError,
  urmotivNativeAdapter,
  writeZipArchive,
  type CanonicalProblem,
  type GeneratedArchive,
  type GeneratedSingleFileArchive,
  type GeneratedZipArchive,
  type ProblemFormatAdapter,
  type ProblemFormatAdapterCatalog
} from "@urmotiv/problem-package";
import { LocalFileStorage, StorageError } from "@urmotiv/storage";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { AgentAccess } from "../src/agent-access";
import {
  createBuiltinPluginDefinitions,
  hydroFormatPluginId
} from "../src/builtin-plugins";
import { DatabaseContestStore } from "../src/database-contest-store";
import { databaseDemoUserIds, seedDatabaseDemoData } from "../src/database-demo";
import { DatabaseDataStore } from "../src/database-store";
import {
  DatabaseProblemPackageJobStore,
  ProblemPackageJobCoordinator
} from "../src/problem-package-job-store";
import {
  DatabaseProblemPackageAuditWriter,
  ProblemPackageAuditWriteError,
  type ProblemPackageAuditEvent,
  type ProblemPackageAuditWriter
} from "../src/problem-package-audit";
import {
  DatabaseFixedRevisionExportReader,
  DatabaseImportedProblemWriter,
  ServiceImportExecutionAuthorization,
  ServiceExportReadAuthorization,
  StorageExportArtifactWriter,
  StorageVerifiedImportArchiveReader
} from "../src/problem-package-runtime";
import { ProblemFileStore } from "../src/problem-file-store";
import {
  InMemoryPluginStore,
  TrustedPluginHost
} from "../src/plugin-host";
import { TrustedProblemFormatAdapterCatalog } from "../src/problem-format-adapters";
import { ProblemService } from "../src/service";
import {
  maximumProblemPackageArchiveBytes,
  TransferService
} from "../src/transfer-service";

const localOrigin = "http://localhost:5173";
const statementText = "导入题面：给定整数 n，输出 n。";
const solutionText = "导入题解：直接输出。";

const silentLogger: JobLogger = { write: () => undefined };

interface TransferTestContext {
  readonly app: FastifyInstance;
  readonly artifacts: StorageExportArtifactWriter;
  readonly audit: ProblemPackageAuditWriter;
  readonly database: LocalDatabaseHandle;
  readonly jobs: DatabaseProblemPackageJobStore;
  readonly metadata: ProblemFileStore;
  readonly queue: LocalJobQueue;
  readonly storage: LocalFileStorage;
  readonly storageRoot: string;
  readonly store: DatabaseDataStore;
  readonly service: ProblemService;
  readonly transfer: TransferService;
  readonly writer: DatabaseImportedProblemWriter;
  readonly worker: JobWorker;
}

interface TransferTestAppOptions {
  readonly agentAccess?: boolean;
  readonly adapters?: ReadonlyMap<string, ProblemFormatAdapter>;
  readonly adapterCatalog?: ProblemFormatAdapterCatalog;
  readonly pluginHost?: TrustedPluginHost;
  readonly audit?: ProblemPackageAuditWriter;
  readonly failingAuditActions?: ReadonlySet<ProblemPackageAuditEvent["action"]>;
  readonly multiProblemOuterArchiveMaxBytes?: number;
  readonly problemPackageArchiveMaxBytes?: number;
}

class SelectiveProblemPackageAuditWriter implements ProblemPackageAuditWriter {
  readonly #delegate: DatabaseProblemPackageAuditWriter;

  public constructor(
    database: LocalDatabaseHandle,
    private readonly failingActions: ReadonlySet<ProblemPackageAuditEvent["action"]>
  ) {
    this.#delegate = new DatabaseProblemPackageAuditWriter(database);
  }

  public async append(
    event: ProblemPackageAuditEvent,
    executor?: DatabaseExecutor
  ): Promise<void> {
    if (this.failingActions.has(event.action)) {
      throw new ProblemPackageAuditWriteError();
    }
    await this.#delegate.append(event, executor);
  }
}

const openApps: FastifyInstance[] = [];
const openDatabases: LocalDatabaseHandle[] = [];

let temporaryDirectory = "";

beforeEach(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "urmotiv-transfer-api-"));
});

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  await Promise.all(openDatabases.splice(0).map((database) => database.close()));
  await rm(temporaryDirectory, { recursive: true, force: true });
});

async function makeTransferApp(
  options: TransferTestAppOptions = {}
): Promise<TransferTestContext> {
  const database = createLocalDatabase({
    dataDirectory: join(temporaryDirectory, `database-${randomUUID()}`)
  });
  openDatabases.push(database);
  await migrateDatabase(database);
  await seedCoreDatabase(database);
  await seedDatabaseDemoData(database);

  const storageRoot = join(temporaryDirectory, `storage-${randomUUID()}`);
  const storage = new LocalFileStorage({
    rootDirectory: storageRoot,
    limits: { maxBytes: 64 * 1024 * 1024 }
  });
  const store = new DatabaseDataStore(database);
  const metadata = new ProblemFileStore(database);
  const service = new ProblemService(store);
  const audit =
    options.audit ??
    (options.failingAuditActions === undefined
      ? new DatabaseProblemPackageAuditWriter(database)
      : new SelectiveProblemPackageAuditWriter(database, options.failingAuditActions));
  const jobStore = new DatabaseProblemPackageJobStore(database, audit);
  const queue = new LocalJobQueue();
  const coordinator = new ProblemPackageJobCoordinator(jobStore, queue);
  const exportReader = new DatabaseFixedRevisionExportReader({ database, metadata, storage });
  const artifacts = new StorageExportArtifactWriter({
    database,
    metadata,
    storage,
    audit,
    ...(options.multiProblemOuterArchiveMaxBytes === undefined
      ? {}
      : { multiProblemOuterArchiveMaxBytes: options.multiProblemOuterArchiveMaxBytes })
  });
  const writer = new DatabaseImportedProblemWriter({
    database,
    store,
    metadata,
    storage,
    audit
  });
  const adapterCatalog = options.adapterCatalog ?? (
    options.adapters === undefined
      ? undefined
      : createStaticProblemFormatAdapterCatalog(options.adapters)
  );
  const worker = new JobWorker(queue, { workerId: "test-worker", logger: silentLogger });
  registerProblemPackageHandlers(worker, {
    import: {
      jobs: jobStore,
      authorization: new ServiceImportExecutionAuthorization({
        getUser: (userId) => store.getUser(userId)
      }),
      archives: new StorageVerifiedImportArchiveReader(metadata, storage),
      writer,
      ...(adapterCatalog === undefined ? {} : { adapterCatalog })
    },
    export: {
      jobs: jobStore,
      source: exportReader,
      authorization: new ServiceExportReadAuthorization({
        getUser: (userId) => store.getUser(userId),
        contests: new DatabaseContestStore(database),
        service
      }),
      artifacts,
      ...(adapterCatalog === undefined ? {} : { adapterCatalog })
    }
  });
  const transfer = new TransferService({
    database,
    service,
    metadata,
    storage,
    audit,
    jobs: jobStore,
    coordinator,
    exportReader,
    ...(adapterCatalog === undefined ? {} : { adapterCatalog }),
    ...(options.problemPackageArchiveMaxBytes === undefined
      ? {}
      : { maximumArchiveBytes: options.problemPackageArchiveMaxBytes })
  });

  const app = await createApp({
    ...(options.agentAccess ? { agentAccess: new AgentAccess(database) } : {}),
    demoAuthEnabled: true,
    store,
    contestStore: new DatabaseContestStore(database),
    demoUserIds: Object.values(databaseDemoUserIds),
    demoLoginUserIds: databaseDemoUserIds,
    problemFiles: { metadata, storage },
    transfer,
    ...(options.pluginHost === undefined ? {} : { pluginHost: options.pluginHost })
  });
  openApps.push(app);
  return {
    app,
    artifacts,
    audit,
    database,
    jobs: jobStore,
    metadata,
    queue,
    storage,
    storageRoot,
    store,
    service,
    transfer,
    writer,
    worker
  };
}

async function login(app: FastifyInstance, userId: string): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/auth/demo-login",
    headers: { origin: localOrigin },
    payload: { userId }
  });
  expect(response.statusCode).toBe(200);
  const setCookie = response.headers["set-cookie"];
  const firstCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return (firstCookie as string).split(";", 1)[0] as string;
}

function fixtureProblem(): CanonicalProblem {
  return canonicalProblemSchema.parse({
    title: "导入的演示题目",
    type: "traditional",
    tags: ["catalog.tag.02.09"],
    difficulty: { codeforces: 1600, thinkingLevel: 3, codingLevel: 2 },
    content: {
      basicStatement: statementText,
      basicSolution: solutionText,
      statement: "完整题面。"
    },
    samples: [{ input: "5", output: "5", explanation: "原样输出。" }],
    judge: {
      version: 1,
      limits: { timeMs: 1000, memoryMiB: 256 },
      scoring: { total: 100, subtaskMode: "sum" },
      subtasks: [],
      testcases: [
        { id: "001", input: "judge/testdata/001.in", output: "judge/testdata/001.out", score: 100 }
      ],
      checker: { type: "standard" }
    },
    files: [
      {
        path: "judge/testdata/001.in",
        category: "testdata",
        content: new TextEncoder().encode("5\n")
      },
      {
        path: "judge/testdata/001.out",
        category: "testdata",
        content: new TextEncoder().encode("5\n")
      }
    ],
    extensions: {}
  });
}

async function nativeZipOf(problem: CanonicalProblem): Promise<Uint8Array> {
  const generated = await urmotivNativeAdapter.export(problem, {
    exportedAt: "2026-07-26T00:00:00.000Z"
  });
  if (generated.kind !== "zip") {
    throw new Error("Urmotiv 原生题目包必须导出为 ZIP。");
  }
  return writeZipArchive(generated.files);
}

async function hydroZipOf(problem: CanonicalProblem): Promise<Uint8Array> {
  const generated = await hydroProblemFormatAdapter.export(problem, {
    exportedAt: "2026-07-26T00:00:00.000Z"
  });
  if (generated.kind !== "zip") {
    throw new Error("Hydro 题目包必须导出为 ZIP。");
  }
  return writeZipArchive(generated.files);
}

async function hydroMultiZipOf(problems: readonly CanonicalProblem[]): Promise<Uint8Array> {
  const generated = await Promise.all(problems.map((problem, index) =>
    hydroProblemFormatAdapter.export(problem, {
      exportedAt: "2026-07-26T00:00:00.000Z",
      values: { rootDirectory: `problem-${index + 1}` }
    })
  ));
  return writeZipArchive(generated.flatMap((archive) => {
    if (archive.kind !== "zip") throw new Error("Hydro 题目包必须导出为 ZIP。");
    return archive.files;
  }));
}

function syntheticGeneratedArchive(
  fileName: string,
  includeNestedArchive: boolean
): GeneratedZipArchive {
  const encoder = new TextEncoder();
  return {
    kind: "zip",
    mediaType: "application/vnd.urmotiv.problem+zip",
    fileName,
    files: includeNestedArchive
      ? [
          {
            path: "attachments/nested.zip",
            content: writeZipArchive([
              { path: "marker.txt", content: encoder.encode("nested marker") }
            ])
          }
        ]
      : [{ path: "marker.txt", content: encoder.encode("plain marker") }]
  };
}

function syntheticGeneratedSingleFile(
  fileName: string,
  text: string,
  mediaType = "application/fps+xml"
): GeneratedSingleFileArchive {
  return {
    kind: "single_file",
    mediaType,
    fileName,
    content: new TextEncoder().encode(text)
  };
}

async function collectStoredBytes(
  metadata: ProblemFileStore,
  storage: LocalFileStorage,
  fileId: string
): Promise<{
  readonly originalName: string;
  readonly mediaType: string;
  readonly content: Uint8Array;
}> {
  const record = await metadata.findStoredFile(fileId);
  if (record === undefined) {
    throw new Error("测试导出文件不存在。");
  }
  const chunks: Uint8Array[] = [];
  let byteSize = 0;
  const stream = await storage.open({ id: record.id, storageKey: record.storageKey });
  for await (const chunk of stream) {
    chunks.push(chunk);
    byteSize += chunk.byteLength;
  }
  const content = new Uint8Array(byteSize);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    originalName: record.originalName,
    mediaType: record.mediaType,
    content
  };
}

async function uploadPackage(
  app: FastifyInstance,
  cookie: string,
  bytes: Uint8Array,
  originalName = "problem.zip"
) {
  return app.inject({
    method: "POST",
    url: `/api/v1/transfer/uploads?originalName=${encodeURIComponent(originalName)}`,
    headers: { cookie, origin: localOrigin, "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes)
  });
}

async function revokeExportPermissions(
  database: LocalDatabaseHandle,
  userId: string
): Promise<void> {
  for (const permission of ["problem.export.all", "problem.export.own"]) {
    await database.execute(sql`
      INSERT INTO permission_grants (
        id, subject_user_id, permission_name, effect, scope, granted_by_user_id, reason
      ) VALUES (
        ${randomUUID()}::uuid, ${BigInt(userId)}, ${permission}, 'deny', 'global', 0,
        '测试：导出权限被撤销'
      )
    `);
  }
}

describe("题目包导入", () => {
  it("外接接口完成二进制上传、导入导出，越权与撤权后的旧下载被拒绝", async () => {
    const { app, database, worker } = await makeTransferApp({ agentAccess: true });
    const access = new AgentAccess(database);
    const leader = { authorization: `Bearer ${(await access.issue(databaseDemoUserIds.leader, databaseDemoUserIds.leader)).token}` };
    const author = { authorization: `Bearer ${(await access.issue(databaseDemoUserIds.author, databaseDemoUserIds.author)).token}` };
    const base = "/api/v1/agent/api/transfer";
    const uploaded = await app.inject({ method: "POST", url: `${base}/uploads?originalName=synthetic.zip`, headers: { ...leader, "content-type": "application/octet-stream" }, payload: Buffer.from(await nativeZipOf(fixtureProblem())) });
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json();
    const previewInput = { fileId: upload.fileId, formatId: "urmotiv" };
    expect((await app.inject({ method: "POST", url: `${base}/imports/preview`, headers: author, payload: previewInput })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `${base}/imports/preview`, headers: leader, payload: previewInput })).statusCode).toBe(200);
    const imported = await app.inject({ method: "POST", url: `${base}/imports`, headers: leader, payload: { ...previewInput, sha256: upload.sha256, idempotencyKey: "agent-import" } });
    expect(imported.statusCode).toBe(200);
    expect(await worker.runOnce()).toBe(true);
    const result = await app.inject({ url: `${base}/imports/${imported.json().id}`, headers: leader });
    expect(result.json().state).toBe("succeeded");
    const problemId = result.json().items[0].importedProblemId;
    const exportInput = { targetFormat: "urmotiv", problems: [{ problemId, includeFileCategories: ["testdata"] }] };
    expect((await app.inject({ method: "POST", url: `${base}/exports/preview`, headers: leader, payload: exportInput })).statusCode).toBe(200);
    const exported = await app.inject({ method: "POST", url: `${base}/exports`, headers: leader, payload: { ...exportInput, idempotencyKey: "agent-export" } });
    expect(exported.statusCode).toBe(200);
    expect(await worker.runOnce()).toBe(true);
    const download = `${base}/exports/${exported.json().id}/download`;
    expect((await app.inject({ url: download, headers: leader })).statusCode).toBe(200);
    expect((await app.inject({ url: download, headers: author })).statusCode).toBe(404);
    await revokeExportPermissions(database, databaseDemoUserIds.leader);
    expect((await app.inject({ url: download, headers: leader })).statusCode).toBe(404);
  });

  it("Hydro 多题 ZIP 的预览数量会固定为任务项目数并逐题写入", async () => {
    const pluginStore = new InMemoryPluginStore();
    const pluginHost = new TrustedPluginHost(createBuiltinPluginDefinitions(), pluginStore);
    await pluginHost.initialize();
    await pluginHost.update(
      hydroFormatPluginId,
      { expectedRevision: 1, clearSecrets: [], state: "enabled" },
      databaseDemoUserIds.administrator,
      "00000000-0000-4000-8000-000000000043"
    );
    const adapterCatalog = new TrustedProblemFormatAdapterCatalog(pluginHost);
    const { app, database, jobs, worker } = await makeTransferApp({ adapterCatalog, pluginHost });
    const leader = await login(app, databaseDemoUserIds.leader);
    const first = fixtureProblem();
    const second = canonicalProblemSchema.parse({ ...fixtureProblem(), title: "导入的第二道演示题目" });
    const uploaded = await uploadPackage(app, leader, await hydroMultiZipOf([first, second]));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "hydro" }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual(expect.objectContaining({ problemCount: 2 }));

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "hydro",
        idempotencyKey: "hydro-multi-import"
      }
    });
    expect(created.statusCode).toBe(200);
    const job = created.json() as { id: string; items: unknown[] };
    expect(job.items).toHaveLength(2);
    expect(await jobs.getImportJob(job.id)).toEqual(expect.objectContaining({ itemCount: 2 }));
    expect(await worker.runOnce()).toBe(true);
    const items = await jobs.getImportItems(job.id);
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.state === "succeeded" && item.importedProblemId !== null)).toBe(true);
    expect(new Set(items.map((item) => item.importedProblemId)).size).toBe(2);
  });

  it("Hydro 格式只随受信任内置插件启用，并在任务执行时复查状态", async () => {
    const pluginStore = new InMemoryPluginStore();
    const pluginHost = new TrustedPluginHost(
      createBuiltinPluginDefinitions(),
      pluginStore
    );
    await pluginHost.initialize();
    const adapterCatalog = new TrustedProblemFormatAdapterCatalog(pluginHost);
    const { app, database, jobs, worker } = await makeTransferApp({
      adapterCatalog,
      pluginHost
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const hydroZip = await hydroZipOf(fixtureProblem());

    const disabledUpload = await uploadPackage(app, leader, hydroZip);
    expect(disabledUpload.statusCode).toBe(200);
    const disabledPackage = disabledUpload.json() as {
      fileId: string;
      detected: Array<{ formatId: string }>;
    };
    expect(disabledPackage.detected.some((item) => item.formatId === "hydro")).toBe(false);

    const disabledImport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: disabledPackage.fileId, formatId: "hydro" }
    });
    expect(disabledImport.statusCode).toBe(422);
    const disabledExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{ problemId: "1", includeFileCategories: [] }]
      }
    });
    expect(disabledExport.statusCode).toBe(422);

    await pluginHost.update(
      hydroFormatPluginId,
      { expectedRevision: 1, clearSecrets: [], state: "enabled" },
      databaseDemoUserIds.administrator,
      "00000000-0000-4000-8000-000000000041"
    );
    const enabledUpload = await uploadPackage(app, leader, hydroZip);
    const enabledPackage = enabledUpload.json() as {
      fileId: string;
      sha256: string;
      detected: Array<{ formatId: string }>;
    };
    expect(enabledPackage.detected).toContainEqual(
      expect.objectContaining({ formatId: "hydro" })
    );
    const enabledPreview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: enabledPackage.fileId, formatId: "hydro" }
    });
    expect(enabledPreview.statusCode).toBe(200);

    const createImport = async (idempotencyKey: string) => app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: enabledPackage.fileId,
        sha256: enabledPackage.sha256,
        formatId: "hydro",
        idempotencyKey
      }
    });
    const firstCreated = await createImport("hydro-enabled-import");
    expect(firstCreated.statusCode).toBe(200);
    const firstJobId = (firstCreated.json() as { id: string }).id;
    expect(await jobs.getImportJob(firstJobId)).toEqual(
      expect.objectContaining({
        selectedFormat: "hydro",
        selectedFormatVersion: hydroProblemFormatAdapter.version
      })
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getImportJob(firstJobId)).toEqual(
      expect.objectContaining({ state: "succeeded" })
    );
    const importedProblemId = (await jobs.getImportItems(firstJobId))[0]?.importedProblemId;
    if (importedProblemId === null || importedProblemId === undefined) {
      throw new Error("Hydro 测试导入任务没有生成题目。");
    }
    const enabledExportPreview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }]
      }
    });
    expect(enabledExportPreview.statusCode).toBe(200);
    expect(enabledExportPreview.json()).toEqual(
      expect.objectContaining({ canExport: true })
    );
    const enabledExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "hydro-enabled-export"
      }
    });
    expect(enabledExport.statusCode).toBe(200);
    const exportJobId = (enabledExport.json() as { id: string }).id;
    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({
        targetFormat: "hydro",
        targetFormatVersion: hydroProblemFormatAdapter.version
      })
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({ state: "succeeded" })
    );

    const secondCreated = await createImport("hydro-disable-after-create");
    expect(secondCreated.statusCode).toBe(200);
    const secondJobId = (secondCreated.json() as { id: string }).id;
    const queuedExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "hydro-disable-after-export-create"
      }
    });
    expect(queuedExport.statusCode).toBe(200);
    const queuedExportJobId = (queuedExport.json() as { id: string }).id;
    await pluginHost.update(
      hydroFormatPluginId,
      { expectedRevision: 2, clearSecrets: [], state: "disabled" },
      databaseDemoUserIds.administrator,
      "00000000-0000-4000-8000-000000000042"
    );

    const replayedImport = await createImport("hydro-disable-after-create");
    expect(replayedImport.statusCode).toBe(200);
    expect((replayedImport.json() as { id: string }).id).toBe(secondJobId);
    const replayedExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "hydro-disable-after-export-create"
      }
    });
    expect(replayedExport.statusCode).toBe(200);
    expect((replayedExport.json() as { id: string }).id).toBe(queuedExportJobId);

    const differentImport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: enabledPackage.fileId,
        sha256: "a".repeat(64),
        formatId: "hydro",
        idempotencyKey: "hydro-disable-after-create"
      }
    });
    expect(differentImport.statusCode).toBe(409);
    const queuedExportSnapshot = await jobs.getExportJob(queuedExportJobId);
    const fixedRevisionId = queuedExportSnapshot?.problems[0]?.revisionId;
    if (fixedRevisionId === undefined) throw new Error("Hydro 导出任务没有固定版本。");
    const omittedRevisionIsNotWildcard = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "hydro",
        problems: [{
          problemId: importedProblemId,
          revisionId: fixedRevisionId,
          includeFileCategories: ["testdata"]
        }],
        idempotencyKey: "hydro-disable-after-export-create"
      }
    });
    expect(omittedRevisionIsNotWildcard.statusCode).toBe(409);

    const creationAudits = await database.query<{ action: string; count: number }>(sql`
      SELECT action, count(*)::integer AS count
      FROM audit_events
      WHERE object_id IN (${secondJobId}, ${queuedExportJobId})
        AND action IN ('problem.package.import.create', 'problem.package.export.create')
      GROUP BY action
      ORDER BY action
    `);
    expect(creationAudits).toEqual([
      { action: "problem.package.export.create", count: 1 },
      { action: "problem.package.import.create", count: 1 }
    ]);

    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getImportJob(secondJobId)).toEqual(
      expect.objectContaining({
        state: "failed",
        failure: expect.objectContaining({ code: "format_unavailable" })
      })
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getExportJob(queuedExportJobId)).toEqual(
      expect.objectContaining({
        state: "failed",
        failure: expect.objectContaining({ code: "format_unavailable" })
      })
    );
  });

  it("格式版本变化后，相同公开请求仍返回原任务且不调用新适配器", async () => {
    let currentAdapter: ProblemFormatAdapter = urmotivNativeAdapter;
    const getEnabled = vi.fn(async (formatId: string) =>
      formatId === currentAdapter.id ? currentAdapter : undefined
    );
    const adapterCatalog: ProblemFormatAdapterCatalog = {
      listEnabled: async () => [currentAdapter],
      getEnabled
    };
    const { app, jobs, worker } = await makeTransferApp({ adapterCatalog });
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const importPayload = {
      fileId: upload.fileId,
      sha256: upload.sha256,
      formatId: "urmotiv",
      idempotencyKey: "adapter-upgrade-import"
    };
    const createdImport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: importPayload
    });
    expect(createdImport.statusCode).toBe(200);
    const importJobId = (createdImport.json() as { id: string }).id;
    expect(await worker.runOnce()).toBe(true);
    const importedProblemId = (await jobs.getImportItems(importJobId))[0]?.importedProblemId;
    if (importedProblemId === null || importedProblemId === undefined) {
      throw new Error("版本重放测试没有生成题目。");
    }

    const exportPayload = {
      targetFormat: "urmotiv",
      problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
      idempotencyKey: "adapter-upgrade-export"
    };
    const createdExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: exportPayload
    });
    expect(createdExport.statusCode).toBe(200);
    const exportJobId = (createdExport.json() as { id: string }).id;

    currentAdapter = { ...urmotivNativeAdapter, version: "9.9.9" };
    getEnabled.mockClear();
    const replayedImport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: importPayload
    });
    expect(replayedImport.statusCode).toBe(200);
    expect((replayedImport.json() as { id: string }).id).toBe(importJobId);
    const replayedExport = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: exportPayload
    });
    expect(replayedExport.statusCode).toBe(200);
    expect((replayedExport.json() as { id: string }).id).toBe(exportJobId);
    expect(getEnabled).not.toHaveBeenCalled();
    expect(await jobs.getImportJob(importJobId)).toEqual(
      expect.objectContaining({ selectedFormatVersion: urmotivNativeAdapter.version })
    );
    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({ targetFormatVersion: urmotivNativeAdapter.version })
    );
  });

  it("格式目录读取失败时不把所有插件伪装成停用，也不保存上传文件", async () => {
    const unavailableCatalog: ProblemFormatAdapterCatalog = {
      listEnabled: async () => {
        throw new Error("测试格式目录不可用。");
      },
      getEnabled: async () => {
        throw new Error("测试格式目录不可用。");
      }
    };
    const { app, database } = await makeTransferApp({
      adapterCatalog: unavailableCatalog
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const response = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: expect.objectContaining({ code: "FORMAT_REGISTRY_UNAVAILABLE" })
    });
    const stored = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'import_input'
    `);
    expect(stored).toEqual([{ count: 0 }]);
  });

  it("组长上传原生包、预览并导入成新题目，随后可以整包导出往返", async () => {
    const { app, database, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const zipBytes = await nativeZipOf(fixtureProblem());

    const uploaded = await uploadPackage(app, leader, zipBytes);
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as {
      fileId: string;
      sha256: string;
      detected: Array<{ formatId: string; confidence: number }>;
    };
    expect(upload.detected[0]).toEqual(
      expect.objectContaining({ formatId: "urmotiv", confidence: expect.any(Number) })
    );

    const previewed = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "urmotiv" }
    });
    expect(previewed.statusCode).toBe(200);
    expect(previewed.json()).toEqual(
      expect.objectContaining({
        formatId: "urmotiv",
        problemCount: 1,
        title: "导入的演示题目"
      })
    );

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-roundtrip-1"
      }
    });
    expect(created.statusCode).toBe(200);
    const createdJob = created.json() as { id: string; state: string };
    expect(createdJob.state).toBe("queued");

    expect(await worker.runOnce()).toBe(true);

    const finished = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/imports/${createdJob.id}`,
      headers: { cookie: leader }
    });
    expect(finished.statusCode).toBe(200);
    const finishedJob = finished.json() as {
      state: string;
      phase: string;
      items: Array<{ state: string; importedProblemId: string | null }>;
    };
    expect(finishedJob.state).toBe("succeeded");
    expect(finishedJob.phase).toBe("completed");
    const importedProblemId = finishedJob.items[0]?.importedProblemId;
    expect(importedProblemId).toMatch(/^\d+$/);

    const problemResponse = await app.inject({
      method: "GET",
      url: `/api/v1/problems/${importedProblemId}`,
      headers: { cookie: leader }
    });
    expect(problemResponse.statusCode).toBe(200);
    const problem = problemResponse.json() as {
      title: string;
      status: string;
      revision: number;
      tagIds: string[];
      content: { basicStatement: string };
      judgeConfig: { testcases: Array<{ id: string }> } | null;
    };
    expect(problem.title).toBe("导入的演示题目");
    expect(problem.status).toBe("draft");
    expect(problem.tagIds).toEqual(["catalog.tag.02.09"]);
    expect(problem.content.basicStatement).toBe(statementText);
    expect(problem.judgeConfig?.testcases).toHaveLength(1);

    const files = await app.inject({
      method: "GET",
      url: `/api/v1/problems/${importedProblemId}/files`,
      headers: { cookie: leader }
    });
    expect(files.statusCode).toBe(200);
    expect((files.json() as { items: unknown[] }).items).toHaveLength(2);

    const exportPreview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }]
      }
    });
    expect(exportPreview.statusCode).toBe(200);
    expect(exportPreview.json()).toEqual(
      expect.objectContaining({
        canExport: true,
        problems: [expect.objectContaining({ status: "ready", title: "导入的演示题目" })]
      })
    );

    const exportCreated = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "export-roundtrip-1"
      }
    });
    expect(exportCreated.statusCode).toBe(200);
    const exportJob = exportCreated.json() as { id: string };

    expect(await worker.runOnce()).toBe(true);

    const exportStatus = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJob.id}`,
      headers: { cookie: leader }
    });
    expect(exportStatus.statusCode).toBe(200);
    expect(exportStatus.json()).toEqual(
      expect.objectContaining({ state: "succeeded", resultReady: true })
    );

    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJob.id}/download`,
      headers: { cookie: leader }
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers["content-type"]).toBe("application/zip");
    expect(downloaded.headers["x-content-type-options"]).toBe("nosniff");

    const roundTrippedList = await urmotivNativeAdapter.import(
      readZipArchive(new Uint8Array(downloaded.rawPayload)),
      { conflictAction: "create" }
    );
    const roundTripped = roundTrippedList[0]!;
    expect(roundTripped.title).toBe("导入的演示题目");
    expect(roundTripped.content.basicStatement).toBe(statementText);
    expect(roundTripped.content.basicSolution).toBe(solutionText);
    expect(roundTripped.samples).toEqual([
      { input: "5", output: "5", explanation: "原样输出。" }
    ]);
    expect(roundTripped.files.map((file) => file.path).sort()).toEqual([
      "judge/testdata/001.in",
      "judge/testdata/001.out"
    ]);
    expect(new TextDecoder().decode(roundTripped.files[0]?.content)).toBe("5\n");

    const auditRows = await database.query<{
      actor_user_id: string;
      request_id: string;
      action: string;
      object_type: string;
      object_id: string | null;
      result: string;
      reason_code: string | null;
      metadata: Record<string, unknown>;
    }>(sql`
      SELECT actor_user_id::text AS actor_user_id, request_id::text AS request_id,
             action, object_type, object_id, result, reason_code, metadata
      FROM audit_events
      WHERE action LIKE 'problem.package.%'
      ORDER BY id
    `);
    expect(auditRows.map((row) => row.action)).toEqual([
      "problem.package.upload",
      "problem.package.import.preview",
      "problem.package.import.create",
      "problem.package.import.item.complete",
      "problem.package.export.preview",
      "problem.package.export.create",
      "problem.package.export.complete",
      "problem.package.export.download"
    ]);
    expect(auditRows).toEqual([
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "stored_file",
        object_id: upload.fileId,
        result: "success",
        reason_code: null,
        metadata: { inputKind: "zip" }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "stored_file",
        object_id: upload.fileId,
        result: "success",
        reason_code: null,
        metadata: {
          formatId: "urmotiv",
          formatVersion: "1.0.0",
          problemCount: 1,
          issueCount: 0
        }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "import_job",
        object_id: createdJob.id,
        result: "success",
        reason_code: null,
        metadata: { formatId: "urmotiv", formatVersion: "1.0.0", itemCount: 1 }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        request_id: createdJob.id,
        object_type: "problem",
        object_id: importedProblemId,
        result: "success",
        reason_code: null,
        metadata: { importJobId: createdJob.id, position: 0 }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "problem_package",
        object_id: null,
        result: "success",
        reason_code: null,
        metadata: {
          formatId: "urmotiv",
          formatVersion: "1.0.0",
          problemCount: 1,
          canExport: true
        }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "export_job",
        object_id: exportJob.id,
        result: "success",
        reason_code: null,
        metadata: { formatId: "urmotiv", formatVersion: "1.0.0", problemCount: 1 }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        request_id: exportJob.id,
        object_type: "export_job",
        object_id: exportJob.id,
        result: "success",
        reason_code: null,
        metadata: {
          formatId: "urmotiv",
          formatVersion: "1.0.0",
          outputFileCount: expect.any(Number)
        }
      }),
      expect.objectContaining({
        actor_user_id: databaseDemoUserIds.leader,
        object_type: "export_job",
        object_id: exportJob.id,
        result: "success",
        reason_code: null,
        metadata: {}
      })
    ]);
    for (const row of auditRows) {
      expect(row.request_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    }
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain(statementText);
    expect(serializedAudit).not.toContain(solutionText);
    expect(serializedAudit).not.toContain("导入的演示题目");
    expect(serializedAudit).not.toContain("problem.zip");
  });

  it("题目包中的题面图片也按扩展名和实际文件头校验", async () => {
    const { app, database, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const base = fixtureProblem();
    const disguisedImage = new TextEncoder().encode("not-an-image");
    const disguisedImageDigest = createHash("sha256").update(disguisedImage).digest("hex");
    const packageWithDisguisedImage = canonicalProblemSchema.parse({
      ...base,
      files: [
        ...base.files,
        {
          path: `assets/${disguisedImageDigest}.png`,
          category: "asset",
          content: disguisedImage
        }
      ]
    });
    const uploaded = await uploadPackage(
      app,
      leader,
      await nativeZipOf(packageWithDisguisedImage)
    );
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-invalid-statement-image-1"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    expect(await worker.runOnce()).toBe(true);

    const finished = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/imports/${jobId}`,
      headers: { cookie: leader }
    });
    expect(finished.statusCode).toBe(200);
    expect(finished.json()).toEqual(
      expect.objectContaining({
        state: "failed",
        failure: expect.objectContaining({ code: "import_invalid" })
      })
    );
    const storedProblemFiles = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem'
    `);
    expect(storedProblemFiles).toEqual([{ count: 0 }]);
    expect(finished.body).not.toContain("not-an-image");
    expect(finished.body).not.toContain(disguisedImageDigest);
  });

  it("带合法题面图片的原生包导出后可以重新导入", async () => {
    const { app, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const base = fixtureProblem();
    const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const digest = createHash("sha256").update(image).digest("hex");
    const problemWithImage = canonicalProblemSchema.parse({
      ...base,
      files: [
        ...base.files,
        { path: `assets/${digest}.PNG`, category: "asset", content: image }
      ]
    });
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(problemWithImage));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-valid-statement-image-1"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    expect(await worker.runOnce()).toBe(true);

    const finished = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/imports/${jobId}`,
      headers: { cookie: leader }
    });
    expect(finished.statusCode).toBe(200);
    const finishedBody = finished.json() as {
      state: string;
      items: Array<{ importedProblemId: string | null }>;
    };
    expect(finishedBody.state).toBe("succeeded");
    const importedProblemId = finishedBody.items[0]?.importedProblemId;
    expect(importedProblemId).toMatch(/^\d+$/);

    const files = await app.inject({
      method: "GET",
      url: `/api/v1/problems/${importedProblemId}/files`,
      headers: { cookie: leader }
    });
    expect(files.statusCode).toBe(200);
    expect(files.json()).toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({ category: "statement_image", mediaType: "image/png" })
      ])
    });
  });

  it("没有导入权限的用户不能上传，任务对其他用户不可见", async () => {
    const { app, database, worker } = await makeTransferApp();
    const author = await login(app, databaseDemoUserIds.author);
    const leader = await login(app, databaseDemoUserIds.leader);
    const zipBytes = await nativeZipOf(fixtureProblem());

    const rejected = await uploadPackage(app, author, zipBytes);
    expect(rejected.statusCode).toBe(403);
    const deniedAuditRows = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action LIKE 'problem.package.%'
    `);
    expect(deniedAuditRows).toEqual([{ count: 0 }]);

    const uploaded = await uploadPackage(app, leader, zipBytes);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    const foreignPreview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: author, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "urmotiv" }
    });
    expect(foreignPreview.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-owner-1"
      }
    });
    const jobId = (created.json() as { id: string }).id;
    expect(await worker.runOnce()).toBe(true);

    const foreignJob = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/imports/${jobId}`,
      headers: { cookie: author }
    });
    expect(foreignJob.statusCode).toBe(404);
  });

  it("任务排队后账号被禁用或导入权限被明确拒绝时后台不读取也不写入", async () => {
    for (const revokeKind of ["disabled", "denied"] as const) {
      const {
        app,
        database,
        jobs,
        metadata,
        queue,
        storage,
        writer,
        worker
      } = await makeTransferApp();
      const leader = await login(app, databaseDemoUserIds.leader);
      const jobId = await createQueuedImportJob(
        app,
        leader,
        `import-requester-${revokeKind}`
      );
      const beforeProblems = await database.query<{ count: number }>(sql`
        SELECT count(*)::integer AS count FROM problems
      `);
      const beforeProblemFiles = await database.query<{ count: number }>(sql`
        SELECT count(*)::integer AS count
        FROM stored_files
        WHERE purpose = 'problem' AND deleted_at IS NULL
      `);

      if (revokeKind === "disabled") {
        await database.execute(sql`
          UPDATE users
          SET disabled_at = now(), disabled_reason = '测试：导入排队后停用账号'
          WHERE id = ${BigInt(databaseDemoUserIds.leader)}
        `);
      } else {
        await database.execute(sql`
          INSERT INTO permission_grants (
            id, subject_user_id, permission_name, effect, scope,
            granted_by_user_id, reason
          ) VALUES (
            ${randomUUID()}::uuid, ${BigInt(databaseDemoUserIds.leader)},
            'problem.import', 'deny', 'global', 0, '测试：导入排队后明确拒绝'
          )
        `);
      }

      const metadataRead = vi.spyOn(metadata, "findStoredFile");
      const storageRead = vi.spyOn(storage, "open");
      const databaseWrite = vi.spyOn(writer, "write");
      expect(await worker.runOnce()).toBe(true);
      expect(metadataRead).not.toHaveBeenCalled();
      expect(storageRead).not.toHaveBeenCalled();
      expect(databaseWrite).not.toHaveBeenCalled();

      expect(await jobs.getImportJob(jobId)).toEqual(
        expect.objectContaining({
          state: "failed",
          failure: {
            code: "import_access_revoked",
            message: "当前已没有导入题目包的权限。"
          }
        })
      );
      expect(await jobs.getImportItems(jobId)).toEqual([
        expect.objectContaining({
          state: "failed",
          importedProblemId: null,
          failure: {
            code: "import_access_revoked",
            message: "当前已没有导入题目包的权限。"
          }
        })
      ]);
      expect(await queue.get(jobId)).toEqual(
        expect.objectContaining({
          state: "failed",
          failure: {
            code: "import_access_revoked",
            message: "当前已没有导入题目包的权限。"
          }
        })
      );
      expect(await database.query<{ count: number }>(sql`
        SELECT count(*)::integer AS count FROM problems
      `)).toEqual(beforeProblems);
      expect(await database.query<{ count: number }>(sql`
        SELECT count(*)::integer AS count
        FROM stored_files
        WHERE purpose = 'problem' AND deleted_at IS NULL
      `)).toEqual(beforeProblemFiles);

      if (revokeKind === "denied") {
        const status = await app.inject({
          method: "GET",
          url: `/api/v1/transfer/imports/${jobId}`,
          headers: { cookie: leader }
        });
        expect(status.statusCode).toBe(200);
        expect(status.body).not.toContain(statementText);
        expect(status.body).not.toContain(solutionText);
        expect(status.body).not.toContain("测试：导入排队后明确拒绝");
      }
      const serialized = JSON.stringify({
        job: await jobs.getImportJob(jobId),
        items: await jobs.getImportItems(jobId),
        queued: await queue.get(jobId)
      });
      expect(serialized).not.toContain(statementText);
      expect(serialized).not.toContain(solutionText);
    }
  });

  it("上传接口明确接受原始 XML，并让 ZIP 适配器拒绝错误的文件种类", async () => {
    const { app, metadata } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const xml = new TextEncoder().encode(
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?><fps version=\"1.2\" />"
    );

    const uploaded = await uploadPackage(app, leader, xml, "problem.xml");
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as {
      fileId: string;
      sha256: string;
      detected: unknown[];
    };
    expect(upload).toEqual(
      expect.objectContaining({
        detected: []
      })
    );
    expect(await metadata.findStoredFile(upload.fileId)).toEqual(
      expect.objectContaining({
        originalName: "problem.xml",
        mediaType: "application/xml"
      })
    );

    const previewed = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "urmotiv" }
    });
    expect(previewed.statusCode).toBe(422);
    expect(previewed.json()).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: "FORMAT_INPUT_MISMATCH" })
      })
    );

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "wrong-input-kind"
      }
    });
    expect(created.statusCode).toBe(422);
    expect(created.json()).toEqual(
      expect.objectContaining({
        error: expect.objectContaining({ code: "FORMAT_INPUT_MISMATCH" })
      })
    );

    const legacyZipName = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem()),
      "legacy-package.data"
    );
    expect(legacyZipName.statusCode).toBe(200);
    expect(legacyZipName.json()).toEqual(
      expect.objectContaining({ detected: expect.any(Array) })
    );
  });

  it("一个格式识别失败不会让其他格式或已保存的上传失效", async () => {
    const brokenAdapter: ProblemFormatAdapter = {
      ...urmotivNativeAdapter,
      id: "broken-detect",
      displayName: "异常格式",
      detect: async () => {
        throw new Error("private-adapter-detail");
      }
    };
    const malformedAdapter: ProblemFormatAdapter = {
      ...urmotivNativeAdapter,
      id: "malformed-detect",
      displayName: "无效识别结果",
      detect: async () => null as never
    };
    const extraAdapters: ProblemFormatAdapter[] = Array.from(
      { length: 21 },
      (_, index) => ({
        ...urmotivNativeAdapter,
        id: `extra-detect-${index}`,
        displayName: `额外格式 ${index}`,
        detect: async () => ({ confidence: 0.5, reason: "测试识别结果上限。" })
      })
    );
    const adapters = new Map<string, ProblemFormatAdapter>([
      [urmotivNativeAdapter.id, urmotivNativeAdapter],
      [brokenAdapter.id, brokenAdapter],
      [malformedAdapter.id, malformedAdapter],
      ...extraAdapters.map((adapter) => [adapter.id, adapter] as const)
    ]);
    const { app, metadata } = await makeTransferApp({ adapters });
    const leader = await login(app, databaseDemoUserIds.leader);

    const uploaded = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem())
    );
    expect(uploaded.statusCode).toBe(200);
    const body = uploaded.json() as {
      fileId: string;
      detected: Array<{ formatId: string }>;
    };
    expect(body.detected.map((item) => item.formatId)).toContain("urmotiv");
    expect(body.detected.map((item) => item.formatId)).not.toContain("broken-detect");
    expect(body.detected.map((item) => item.formatId)).not.toContain("malformed-detect");
    expect(body.detected).toHaveLength(20);
    expect(uploaded.body).not.toContain("private-adapter-detail");
    expect(await metadata.findStoredFile(body.fileId)).toBeDefined();
  });

  it("拒绝不安全的压缩包并保持存储干净", async () => {
    const { app } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);

    const hostile = await uploadPackage(
      app,
      leader,
      buildHostileZip("../escape.txt"),
      "hostile.zip"
    );
    expect(hostile.statusCode).toBe(422);
    expect(hostile.body).toContain("不安全");

    const validZip = await nativeZipOf(fixtureProblem());
    const disguisedZip = await uploadPackage(
      app,
      leader,
      validZip,
      "looks-like-xml.xml"
    );
    expect(disguisedZip.statusCode).toBe(422);

    const disguisedXml = await uploadPackage(
      app,
      leader,
      new TextEncoder().encode("<?xml version=\"1.0\"?><fps />"),
      "looks-like-zip.zip"
    );
    expect(disguisedXml.statusCode).toBe(422);

    const otherType = await uploadPackage(
      app,
      leader,
      new TextEncoder().encode("plain text"),
      "plain.txt"
    );
    expect(otherType.statusCode).toBe(422);

    const truncated = await uploadPackage(
      app,
      leader,
      validZip.subarray(0, validZip.byteLength - 20),
      "broken.zip"
    );
    expect(truncated.statusCode).toBe(422);
  });

  it("题目包上传在达到配置上限后立即拒绝", async () => {
    const { app, store, transfer } = await makeTransferApp({
      problemPackageArchiveMaxBytes: 64
    });
    const leader = await login(app, databaseDemoUserIds.leader);

    const rejected = await uploadPackage(
      app,
      leader,
      new Uint8Array(65),
      "private-title.zip"
    );

    expect(rejected.statusCode).toBe(413);
    expect(rejected.json()).toEqual({
      error: expect.objectContaining({
        code: "FILE_TOO_LARGE"
      })
    });
    expect(rejected.body).not.toContain("private-title.zip");
    expect(rejected.body).not.toContain("content-length");

    const leaderUser = await store.getUser(databaseDemoUserIds.leader);
    if (leaderUser === undefined) {
      throw new Error("The seeded leader account is missing.");
    }
    let requestedAnotherChunk = false;
    async function* oversizedChunks(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(40);
      yield new Uint8Array(25);
      requestedAnotherChunk = true;
      yield new Uint8Array(1);
    }

    await expect(
      transfer.uploadPackage(leaderUser, randomUUID(), "stream.zip", oversizedChunks())
    ).rejects.toMatchObject({
      statusCode: 413,
      code: "FILE_TOO_LARGE"
    });
    expect(requestedAnotherChunk).toBe(false);
  });

  it("后台导入不会按异常登记大小读取旧题目包", async () => {
    const { app, database, metadata, storage } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem())
    );
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    await database.execute(sql`
      UPDATE stored_files
      SET byte_size = ${BigInt(maximumProblemPackageArchiveBytes + 1)}
      WHERE id = ${upload.fileId}::uuid
    `);

    const archive = await new StorageVerifiedImportArchiveReader(metadata, storage).read({
      sourceFileId: upload.fileId,
      expectedDigest: upload.sha256,
      signal: new AbortController().signal
    });
    expect(archive).toBeUndefined();
  });

  it("预览和后台读取都会拒绝同长度但摘要已经变化的文件", async () => {
    const { app, metadata, storage, storageRoot } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const original = await nativeZipOf(fixtureProblem());
    const uploaded = await uploadPackage(app, leader, original);
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    const changed = new Uint8Array(original);
    const changedIndex = Math.floor(changed.byteLength / 2);
    changed[changedIndex] = (changed[changedIndex] ?? 0) ^ 0x01;
    await writeFile(join(storageRoot, "objects", upload.fileId), changed);

    const previewed = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "urmotiv" }
    });
    expect(previewed.statusCode).toBe(404);
    expect(previewed.body).not.toContain("objects");

    const reread = await new StorageVerifiedImportArchiveReader(metadata, storage).read({
      sourceFileId: upload.fileId,
      expectedDigest: upload.sha256,
      signal: new AbortController().signal
    });
    expect(reread).toBeUndefined();
  });

  it("后台导入读取暂时故障时使用固定错误并保留重试机会", async () => {
    const { app, metadata, storage } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem())
    );
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const privateFailure = `database unavailable ${statementText}`;
    const metadataFailure = vi
      .spyOn(metadata, "findStoredFile")
      .mockRejectedValueOnce(new Error(privateFailure));

    let firstFailure: unknown;
    try {
      await new StorageVerifiedImportArchiveReader(metadata, storage).read({
        sourceFileId: upload.fileId,
        expectedDigest: upload.sha256,
        signal: new AbortController().signal
      });
    } catch (error) {
      firstFailure = error;
    }
    expect(firstFailure).toMatchObject({
      name: "ProblemPackageTemporaryError",
      message: "导入文件暂时无法读取，请稍后重试。"
    });
    expect(JSON.stringify(firstFailure)).not.toContain(privateFailure);
    metadataFailure.mockRestore();

    const storageFailure = vi
      .spyOn(storage, "open")
      .mockRejectedValueOnce(new Error(privateFailure));
    let secondFailure: unknown;
    try {
      await new StorageVerifiedImportArchiveReader(metadata, storage).read({
        sourceFileId: upload.fileId,
        expectedDigest: upload.sha256,
        signal: new AbortController().signal
      });
    } catch (error) {
      secondFailure = error;
    }
    expect(secondFailure).toMatchObject({
      name: "ProblemPackageTemporaryError",
      message: "导入文件暂时无法读取，请稍后重试。"
    });
    expect(JSON.stringify(secondFailure)).not.toContain(privateFailure);
    storageFailure.mockRestore();
  });

  it("导入权限在解析后撤销时最终原子事务再次拒绝并清理对象", async () => {
    const { app, database, jobs, storage, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const jobId = await createQueuedImportJob(
      app,
      leader,
      "import-permission-revoked-before-atomic-write"
    );
    await jobs.startImportJob(jobId);
    await database.execute(sql`
      INSERT INTO permission_grants (
        id, subject_user_id, permission_name, effect, scope,
        granted_by_user_id, reason
      ) VALUES (
        ${randomUUID()}::uuid, ${BigInt(databaseDemoUserIds.leader)},
        'problem.import', 'deny', 'global', 0, '测试：原子写入前撤销导入权限'
      )
    `);
    const beforeProblems = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `);
    const staged = vi.spyOn(storage, "stage");
    const deleted = vi.spyOn(storage, "delete");

    let failure: unknown;
    try {
      await writer.write({
        importJobId: jobId,
        position: 0,
        requestedByUserId: databaseDemoUserIds.leader,
        choices: { conflictAction: "create" },
        problem: fixtureProblem(),
        signal: new AbortController().signal
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      name: "ImportAccessRevokedError",
      message: "当前已没有导入题目包的权限。"
    });
    expect(JSON.stringify(failure)).not.toContain(statementText);
    expect(JSON.stringify(failure)).not.toContain(solutionText);
    expect(staged).toHaveBeenCalledTimes(fixtureProblem().files.length);
    expect(deleted).toHaveBeenCalledTimes(fixtureProblem().files.length);
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `)).toEqual(beforeProblems);
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem' AND deleted_at IS NULL
    `)).toEqual([{ count: 0 }]);
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.import.item.complete'
        AND request_id = ${jobId}::uuid
    `)).toEqual([{ count: 0 }]);
  });

  it("写入前固定拒绝无效知识点且不会暂存文件或泄露目录错误", async () => {
    const { app, database, jobs, storage, store, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "invalid-import-tags-before-staging"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    await database.execute(sql`
      UPDATE tags SET is_active = false WHERE id = 'catalog.tag.02.10'
    `);
    const staged = vi.spyOn(storage, "stage");
    const beforeProblems = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `);
    const base = fixtureProblem();
    const invalidProblems: CanonicalProblem[] = [
      { ...base, tags: [] },
      { ...base, tags: ["catalog.tag.02.09", "catalog.tag.02.09"] },
      { ...base, tags: ["synthetic.unknown-import-tag"] },
      { ...base, tags: ["catalog.category.02"] },
      { ...base, tags: ["catalog.tag.02.10"] },
      { ...base, tags: Array.from({ length: 31 }, (_, index) => `synthetic.tag.${index}`) },
      { ...base, title: "" }
    ];
    for (const problem of invalidProblems) {
      let rejected: unknown;
      try {
        await writer.write({
          importJobId: jobId,
          position: 0,
          requestedByUserId: databaseDemoUserIds.leader,
          choices: { conflictAction: "create" },
          problem,
          signal: new AbortController().signal
        });
      } catch (error) {
        rejected = error;
      }
      expect(rejected).toMatchObject({
        name: "ProblemPackageError",
        message: expect.stringMatching(/^题目包(?:中的知识点无效|内容不符合导入要求)。$/)
      });
      expect(String(rejected)).not.toContain("synthetic.unknown-import-tag");
    }
    expect(staged).not.toHaveBeenCalled();
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `)).toEqual(beforeProblems);

    const privateFailure = `catalog unavailable ${statementText}`;
    vi.spyOn(store, "hasTags").mockRejectedValueOnce(new Error(privateFailure));
    let catalogFailure: unknown;
    try {
      await writer.write({
        importJobId: jobId,
        position: 0,
        requestedByUserId: databaseDemoUserIds.leader,
        choices: { conflictAction: "create" },
        problem: fixtureProblem(),
        signal: new AbortController().signal
      });
    } catch (error) {
      catalogFailure = error;
    }
    expect(catalogFailure).toMatchObject({
      name: "ImportResultSaveError",
      message: "导入结果的保存状态暂时无法确认。"
    });
    expect(String(catalogFailure)).not.toContain(privateFailure);
    expect(staged).not.toHaveBeenCalled();
  });

  it("知识点在预检后停用时由事务最终拒绝并清理已发布文件", async () => {
    const { app, database, jobs, storage, store, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "tag-deactivated-after-import-preflight"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const beforeProblems = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `);
    const originalHasTags = store.hasTags.bind(store);
    vi.spyOn(store, "hasTags").mockImplementationOnce(async (tagIds) => {
      expect(await originalHasTags(tagIds)).toBe(true);
      await database.execute(sql`
        UPDATE tags SET is_active = false WHERE id = 'catalog.tag.02.09'
      `);
      return true;
    });
    const staged = vi.spyOn(storage, "stage");
    const deleted = vi.spyOn(storage, "delete");

    await expect(writer.write({
      importJobId: jobId,
      position: 0,
      requestedByUserId: databaseDemoUserIds.leader,
      choices: { conflictAction: "create" },
      problem: fixtureProblem(),
      signal: new AbortController().signal
    })).rejects.toMatchObject({
      name: "ImportResultSaveError",
      message: "导入结果的保存状态暂时无法确认。"
    });

    expect(staged).toHaveBeenCalledTimes(fixtureProblem().files.length);
    expect(deleted).toHaveBeenCalledTimes(fixtureProblem().files.length);
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `)).toEqual(beforeProblems);
    expect(await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem' AND deleted_at IS NULL
    `)).toEqual([{ count: 0 }]);
  });

  it("两个工作进程同时写同一导入项目时只保留一道题并复用题目编号", async () => {
    const { app, database, jobs, storage, store, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "concurrent-import-writer"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const before = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);
    const deleted = vi.spyOn(storage, "delete");
    const originalHasTags = store.hasTags.bind(store);
    let releaseBothTagReads: (() => void) | undefined;
    const bothTagReads = new Promise<void>((resolve) => {
      releaseBothTagReads = resolve;
    });
    let tagReadCount = 0;
    vi.spyOn(store, "hasTags").mockImplementation(async (tagIds) => {
      const hasTags = await originalHasTags(tagIds);
      tagReadCount += 1;
      if (tagReadCount === 2) {
        releaseBothTagReads?.();
      }
      await bothTagReads;
      return hasTags;
    });
    const signal = new AbortController().signal;
    const write = () =>
      writer.write({
        importJobId: jobId,
        position: 0,
        requestedByUserId: databaseDemoUserIds.leader,
        choices: { conflictAction: "create" },
        problem: fixtureProblem(),
        signal
      });

    const results = await Promise.all([write(), write()]);

    expect(results[0]?.problemId).toBe(results[1]?.problemId);
    expect(await jobs.getImportItems(jobId)).toEqual([
      expect.objectContaining({
        state: "succeeded",
        importedProblemId: results[0]?.problemId
      })
    ]);
    const after = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);
    expect(Number(after[0]?.count)).toBe(Number(before[0]?.count) + 1);
    expect(deleted).toHaveBeenCalledTimes(fixtureProblem().files.length);
    const storedProblemFiles = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem'
        AND deleted_at IS NULL
    `);
    expect(Number(storedProblemFiles[0]?.count)).toBe(fixtureProblem().files.length);
  });

  it("导入成功与任务失败并发时不会留下相互矛盾的状态", async () => {
    const { app, database, jobs, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "concurrent-import-success-and-failure"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const before = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);

    const [writeResult, failResult] = await Promise.allSettled([
      writer.write({
        importJobId: jobId,
        position: 0,
        requestedByUserId: databaseDemoUserIds.leader,
        choices: { conflictAction: "create" },
        problem: fixtureProblem(),
        signal: new AbortController().signal
      }),
      jobs.failImportJob(jobId, "import_write_failed", {
        version: 1,
        phase: "failed",
        completedItems: 0,
        failedItems: 1,
        skippedItems: 0
      })
    ]);

    const job = await jobs.getImportJob(jobId);
    const items = await jobs.getImportItems(jobId);
    const after = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);
    expect([writeResult.status, failResult.status].sort()).toEqual([
      "fulfilled",
      "rejected"
    ]);
    if (job?.state === "failed") {
      expect(writeResult.status).toBe("rejected");
      expect(items.some((item) => item.state === "succeeded")).toBe(false);
      expect(Number(after[0]?.count)).toBe(Number(before[0]?.count));
    } else {
      expect(job?.state).toBe("running");
      expect(writeResult.status).toBe("fulfilled");
      expect(items).toEqual([
        expect.objectContaining({
          state: "succeeded",
          importedProblemId:
            writeResult.status === "fulfilled" ? writeResult.value.problemId : null
        })
      ]);
      expect(Number(after[0]?.count)).toBe(Number(before[0]?.count) + 1);
    }
  });

  it("导入事务正文未执行且复查失败时清理已发布文件", async () => {
    const { app, database, jobs, storage, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-transaction-not-started"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const before = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);
    const deleted = vi.spyOn(storage, "delete");
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(
        _work: (executor: DatabaseExecutor) => Promise<T>
      ): Promise<T> => {
        vi.spyOn(database, "query").mockRejectedValueOnce(
          new Error("database unavailable while checking import result")
        );
        throw new Error("database unavailable before import transaction");
      }
    );

    await expect(
      writer.write({
        importJobId: jobId,
        position: 0,
        requestedByUserId: databaseDemoUserIds.leader,
        choices: { conflictAction: "create" },
        problem: fixtureProblem(),
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "ImportResultSaveError",
      message: "导入结果的保存状态暂时无法确认。"
    });
    expect(deleted).toHaveBeenCalledTimes(fixtureProblem().files.length);
    const after = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problems
    `);
    expect(Number(after[0]?.count)).toBe(Number(before[0]?.count));
  });

  it("导入事务提交结果暂时不可见时保留文件并在重试后复用题目", async () => {
    const { app, database, jobs, storage, writer } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "import-response-lost"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const deleted = vi.spyOn(storage, "delete");
    const originalTransaction = database.transaction.bind(database);
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(work: (executor: DatabaseExecutor) => Promise<T>): Promise<T> => {
        await originalTransaction(work);
        vi.spyOn(database, "query").mockResolvedValueOnce([]);
        throw new Error("database response lost after import commit");
      }
    );

    const input = {
      importJobId: jobId,
      position: 0,
      requestedByUserId: databaseDemoUserIds.leader,
      choices: { conflictAction: "create" as const },
      problem: fixtureProblem(),
      signal: new AbortController().signal
    };
    await expect(writer.write(input)).rejects.toMatchObject({
      name: "ImportResultSaveError",
      message: "导入结果的保存状态暂时无法确认。"
    });
    expect(deleted).not.toHaveBeenCalled();

    const result = await writer.write(input);

    expect(await jobs.getImportItems(jobId)).toEqual([
      expect.objectContaining({
        state: "succeeded",
        importedProblemId: result.problemId
      })
    ]);
    expect(deleted).not.toHaveBeenCalled();
    const linkedFiles = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM problem_revision_files association
      INNER JOIN problem_revisions revision
        ON revision.id = association.revision_id
      WHERE revision.problem_id = ${BigInt(result.problemId)}
    `);
    expect(Number(linkedFiles[0]?.count)).toBe(fixtureProblem().files.length);
  });
});

describe("比赛整包导出", () => {
  it("顺序目录不能掩盖原包路径跳转、重名文件或突破整包容量", async () => {
    const { artifacts, storage } = await makeTransferApp({ multiProblemOuterArchiveMaxBytes: 128 });
    const staged = vi.spyOn(storage, "stage");
    for (const files of [
      [{ path: "../escaped.txt", content: new Uint8Array([1]) }],
      [{ path: "p/a.txt", content: new Uint8Array([1]) }, { path: "p/a.txt", content: new Uint8Array([2]) }],
      [{ path: "p/a.txt", content: new Uint8Array(129) }]
    ]) {
      await expect(artifacts.write({ exportJobId: randomUUID(), requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "hydro", groupByPosition: true, signal: new AbortController().signal,
        archives: [{ kind: "zip", fileName: "synthetic.zip", mediaType: "application/zip", files }]
      })).rejects.toBeInstanceOf(UnsafeArchiveError);
    }
    expect(staged).not.toHaveBeenCalled();
  });

  async function fixture(count = 2) {
    const context = await makeTransferApp({ adapters: new Map([
      ["urmotiv", urmotivNativeAdapter], ["hydro", hydroProblemFormatAdapter], ["fps", fpsProblemFormatAdapter]
    ]) });
    const cookie = await login(context.app, databaseDemoUserIds.leader);
    const ids: string[] = [];
    const titles = count === 2 ? ["合成比赛甲题", "合成比赛乙题"] : Array.from({ length: count }, (_, i) => `合成比赛第 ${i + 1} 题`);
    for (const title of titles) {
      const id = await importFixtureProblem(context.app, context.worker, cookie, { ...fixtureProblem(), title });
      ids.push(id);
      await context.database.execute(sql`UPDATE problems SET status = 'approved' WHERE id = ${BigInt(id)}`);
    }
    const response = await context.app.inject({ method: "POST", url: "/api/v1/contests", headers: { cookie, origin: localOrigin }, payload: {
      title: "合成比赛导出", problems: ids.map((problemId) => ({ problemId, score: 100, estimatedDifficulty: null }))
    } });
    expect(response.statusCode).toBe(200);
    const contest = response.json<Contest>();
    const input = { targetFormat: "hydro", contest: { id: contest.id, expectedUpdatedAt: contest.updatedAt },
      problems: ids.map((problemId) => ({ problemId, includeFileCategories: ["testdata"] })) };
    return { ...context, cookie, contest, input, ids };
  }

  it("删除比赛后旧导出任务和下载不再可读，排队任务重新检查比赛存在", async () => {
    const {app,database,cookie,input,worker,jobs,contest} = await fixture();
    const post = (key:string) => app.inject({method:"POST",url:"/api/v1/transfer/exports",headers:{cookie,origin:localOrigin},payload:{...input,idempotencyKey:key}});
    const first = await post("before-contest-delete");
    expect(first.statusCode).toBe(200);expect(await worker.runOnce()).toBe(true);
    const queued = await post("queued-contest-delete");expect(queued.statusCode).toBe(200);
    await database.execute(sql`INSERT INTO permission_grants(id,subject_user_id,permission_name,effect,scope,granted_by_user_id,reason)
      VALUES(${randomUUID()}::uuid,${BigInt(databaseDemoUserIds.leader)},'contest.delete','allow','global',0,'合成删除测试')`);
    const removed=await app.inject({method:"DELETE",url:`/api/v1/contests/${contest.id}`,headers:{cookie,origin:localOrigin},payload:{expectedUpdatedAt:contest.updatedAt,confirm:true}});
    expect(removed.statusCode).toBe(200);
    for(const suffix of["","/download"]){
      expect((await app.inject({method:"GET",url:`/api/v1/transfer/exports/${first.json().id}${suffix}`,headers:{cookie}})).statusCode).toBe(404);
    }
    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getExportJob(queued.json().id)).toMatchObject({state:"failed",failure:{code:"export_access_revoked"}});
  });

  it("十一题经过数据库单调进度检查后完成整包导出", async () => {
    const { app, cookie, input, worker, jobs } = await fixture(11);
    const response = await app.inject({ method: "POST", url: "/api/v1/transfer/exports", headers: { cookie, origin: localOrigin },
      payload: { ...input, idempotencyKey: "eleven-problem-contest" } });
    expect(response.statusCode).toBe(200);
    expect(await worker.runOnce()).toBe(true);
    const job = await jobs.getExportJob(response.json().id);
    expect({ state: job?.state, failure: job?.failure, progress: job?.progressPercent }).toEqual({ state: "succeeded", failure: null, progress: 100 });
    const downloaded = await app.inject({ method: "GET", url: `/api/v1/transfer/exports/${response.json().id}/download`, headers: { cookie } });
    expect(downloaded.statusCode).toBe(200);
    expect(await hydroProblemFormatAdapter.import(readZipArchive(new Uint8Array(downloaded.rawPayload)), { conflictAction: "create" })).toHaveLength(11);
  });

  it("Hydro 整包保留顺序、旧修订和数据，可直接重新导入；FPS 也可整包下载", async () => {
    const { app, store, service, worker, jobs, cookie, input, ids, contest } = await fixture();
    const user = (await store.getUser(databaseDemoUserIds.leader))!;
    const { problem } = await service.getProblemForFileAccess(user, ids[0]!);
    expect(await store.replaceProblem({ ...problem, title: "新的合成题名", content: { ...problem.content, basicStatement: "改过的合成题面", statement: "改过的合成题面" }, revision: problem.revision + 1 }, problem.revision, user.id)).toBe(true);
    const formats = await app.inject({ method: "GET", url: "/api/v1/transfer/formats", headers: { cookie } });
    expect(formats.json().items.map((item: { id: string }) => item.id).sort()).toEqual(["fps", "hydro", "urmotiv"]);
    const preview = await app.inject({ method: "POST", url: "/api/v1/transfer/exports/preview", headers: { cookie, origin: localOrigin }, payload: input });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ canExport: true, problems: [
      { title: "合成比赛甲题", revisionId: contest.problems[0]!.revisionId },
      { title: "合成比赛乙题", revisionId: contest.problems[1]!.revisionId }
    ] });
    for (const targetFormat of ["hydro", "fps"]) {
      const created = await app.inject({ method: "POST", url: "/api/v1/transfer/exports", headers: { cookie, origin: localOrigin }, payload: {
        ...input, targetFormat, idempotencyKey: `contest-${targetFormat}`
      } });
      expect(created.statusCode).toBe(200);
      const id = created.json().id as string;
      expect((await jobs.getExportJob(id))?.problems.map((item) => item.revisionId)).toEqual(contest.problems.map((item) => item.revisionId));
      expect(await worker.runOnce()).toBe(true);
      const completed = await jobs.getExportJob(id);
      expect({ targetFormat, state: completed?.state, failure: completed?.failure }).toEqual({ targetFormat, state: "succeeded", failure: null });
      const download = await app.inject({ method: "GET", url: `/api/v1/transfer/exports/${id}/download`, headers: { cookie } });
      expect(download.statusCode).toBe(200);
      expect(download.headers["cache-control"]).toBe("private, no-store");
      const archive = readZipArchive(new Uint8Array(download.rawPayload));
      if (targetFormat === "hydro") {
        const imported = await hydroProblemFormatAdapter.import(archive, { conflictAction: "create" });
        expect(imported.map((item) => item.title)).toEqual(["合成比赛甲题", "合成比赛乙题"]);
        expect(imported[0]?.content.basicStatement).toBe("完整题面。");
        expect(imported[0]?.files.filter((file) => file.category === "testdata")).toHaveLength(2);
        expect(JSON.stringify(imported)).not.toContain("改过的合成题面");
      } else {
        expect(archive.list().map((file) => file.path)).toEqual(["001-problem.xml", "002-problem.xml"]);
      }
    }
  });

  it("拒绝不完整/换序/过期方案和无权请求；撤权使排队任务失败并隐藏已有下载", async () => {
    const { app, database, cookie, input, worker, jobs } = await fixture();
    const post = (payload: Record<string, unknown>, suffix = "/preview", session = cookie) => app.inject({ method: "POST", url: `/api/v1/transfer/exports${suffix}`, headers: { cookie: session, origin: localOrigin }, payload });
    for (const changed of [
      { ...input, problems: input.problems.slice(0, 1) },
      { ...input, problems: [...input.problems].reverse() },
      { ...input, contest: { ...input.contest, expectedUpdatedAt: "2000-01-01T00:00:00.000Z" } }
    ]) expect((await post(changed)).statusCode).toBe(409);
    const author = await login(app, databaseDemoUserIds.author);
    for (const id of [input.contest.id, "9999999"]) {
      const response = await post({ ...input, contest: { ...input.contest, id } }, "/preview", author);
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe("NOT_FOUND");
      expect(response.body).not.toContain("合成比赛");
    }
    const first = await post({ ...input, idempotencyKey: "contest-before-revoke" }, "");
    expect(first.statusCode).toBe(200);
    expect(await worker.runOnce()).toBe(true);
    const second = await post({ ...input, idempotencyKey: "contest-queued-revoke" }, "");
    expect(second.statusCode).toBe(200);
    await database.execute(sql`INSERT INTO permission_grants (id, subject_user_id, permission_name, effect, scope, granted_by_user_id, reason)
      VALUES (${randomUUID()}::uuid, ${BigInt(databaseDemoUserIds.leader)}, 'contest.export', 'deny', 'global', 0, '合成撤权测试')`);
    expect((await post(input)).statusCode).toBe(404);
    expect((await post({ ...input, idempotencyKey: "contest-queued-revoke" }, "")).statusCode).toBe(404);
    expect(await worker.runOnce()).toBe(true);
    expect(await jobs.getExportJob(second.json().id)).toMatchObject({ state: "failed", failure: { code: "export_access_revoked" } });
    for (const suffix of ["", "/download"]) {
      const response = await app.inject({ method: "GET", url: `/api/v1/transfer/exports/${first.json().id}${suffix}`, headers: { cookie } });
      expect(response.statusCode).toBe(404);
    }
  });
});

describe("题目包导出", () => {
  it("单题原始 XML 直接保存并保留适配器给出的文件类型", async () => {
    const { artifacts, metadata, storage } = await makeTransferApp();
    const xml = "<?xml version=\"1.0\"?><fps version=\"1.2\" />";
    const written = await artifacts.write({
      exportJobId: randomUUID(),
      requestedByUserId: databaseDemoUserIds.leader,
      targetFormat: "fps",
      archives: [
        syntheticGeneratedSingleFile(
          "problem.xml",
          xml,
          "application/vnd.fps+xml"
        )
      ],
      signal: new AbortController().signal
    });

    const stored = await collectStoredBytes(metadata, storage, written.fileId);
    expect(stored.originalName).toBe("problem.xml");
    expect(stored.mediaType).toBe("application/vnd.fps+xml");
    expect(new TextDecoder().decode(stored.content)).toBe(xml);
    expect(() => readZipArchive(stored.content)).toThrow(UnsafeArchiveError);
  });

  it("原子写入失败会撤销文件记录并删除对象，重试后只留下一个有效结果", async () => {
    const { app, artifacts, database, jobs, storage, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const exportJobId = await createExportJob(
      app,
      leader,
      problemId,
      "atomic-export-retry"
    );
    const deleted = vi.spyOn(storage, "delete");
    const archive = syntheticGeneratedArchive("problem.zip", false);

    await expect(
      artifacts.writeAndComplete({
        exportJobId,
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives: [archive],
        outputFileCount: archive.files.length,
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "ExportResultSaveError",
      message: "导出结果的保存状态暂时无法确认。"
    });
    expect(deleted).toHaveBeenCalledTimes(1);
    const afterRejected = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'export_output'
    `);
    expect(Number(afterRejected[0]?.count)).toBe(0);

    await jobs.startExportJob(exportJobId);
    const written = await artifacts.writeAndComplete({
      exportJobId,
      requestedByUserId: databaseDemoUserIds.leader,
      targetFormat: "urmotiv",
      archives: [archive],
      outputFileCount: archive.files.length,
      signal: new AbortController().signal
    });

    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({
        state: "succeeded",
        resultFileId: written.fileId,
        progressPercent: 100
      })
    );
    const afterRetry = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'export_output'
        AND deleted_at IS NULL
    `);
    expect(Number(afterRetry[0]?.count)).toBe(1);
  });

  it("原子导出事务正文未执行时删除已发布对象", async () => {
    const { app, artifacts, database, jobs, storage, worker } =
      await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const exportJobId = await createExportJob(
      app,
      leader,
      problemId,
      "atomic-export-transaction-not-started"
    );
    await jobs.startExportJob(exportJobId);
    const deleted = vi.spyOn(storage, "delete");
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(
        _work: (executor: DatabaseExecutor) => Promise<T>
      ): Promise<T> => {
        throw new Error("database unavailable before export transaction");
      }
    );
    const archive = syntheticGeneratedArchive("problem.zip", false);

    await expect(
      artifacts.writeAndComplete({
        exportJobId,
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives: [archive],
        outputFileCount: archive.files.length,
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "ExportResultSaveError",
      message: "导出结果的保存状态暂时无法确认。"
    });
    expect(deleted).toHaveBeenCalledTimes(1);
    const storedFiles = await database.query<{ count: number | string }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'export_output'
    `);
    expect(Number(storedFiles[0]?.count)).toBe(0);
  });

  it("数据库已提交但响应丢失时保留已被成功任务引用的导出文件", async () => {
    const { app, artifacts, database, jobs, metadata, storage, worker } =
      await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const exportJobId = await createExportJob(
      app,
      leader,
      problemId,
      "atomic-export-response-lost"
    );
    await jobs.startExportJob(exportJobId);
    const deleted = vi.spyOn(storage, "delete");
    const originalTransaction = database.transaction.bind(database);
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(work: (executor: DatabaseExecutor) => Promise<T>): Promise<T> => {
        await originalTransaction(work);
        throw new Error("database response lost after commit");
      }
    );
    const archive = syntheticGeneratedArchive("problem.zip", false);

    const written = await artifacts.writeAndComplete({
      exportJobId,
      requestedByUserId: databaseDemoUserIds.leader,
      targetFormat: "urmotiv",
      archives: [archive],
      outputFileCount: archive.files.length,
      signal: new AbortController().signal
    });

    const finished = await jobs.getExportJob(exportJobId);
    expect(finished).toEqual(
      expect.objectContaining({
        state: "succeeded",
        resultFileId: written.fileId
      })
    );
    expect(await metadata.findStoredFile(written.fileId)).toBeDefined();
    expect(deleted).not.toHaveBeenCalled();
  });

  it("导出文件确实不存在与暂时读取失败使用不同结果", async () => {
    const { app, database, metadata, storage, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const revisions = await database.query<{ id: string }>(sql`
      SELECT id::text AS id
      FROM problem_revisions
      WHERE problem_id = ${BigInt(problemId)}
      ORDER BY revision DESC
      LIMIT 1
    `);
    const revisionId = revisions[0]?.id;
    if (revisionId === undefined) {
      throw new Error("测试题目没有固定版本。");
    }
    const selection = {
      problemId,
      revisionId,
      includedFileCategories: ["testdata" as const]
    };
    const reader = new DatabaseFixedRevisionExportReader({
      database,
      metadata,
      storage
    });
    const revision = await reader.readRevision({
      selection,
      signal: new AbortController().signal
    });
    const descriptor = revision?.files[0];
    const storedFile = (await metadata.listRevisionFiles(revisionId))[0];
    if (descriptor === undefined || storedFile === undefined) {
      throw new Error("测试题目没有数据文件。");
    }
    const privateFailure = `storage unavailable ${statementText}`;
    const openFailure = vi
      .spyOn(storage, "open")
      .mockRejectedValueOnce(
        new StorageError("STORAGE_READ_FAILED", privateFailure)
      );

    let temporaryFailure: unknown;
    try {
      await reader.readFile({
        selection,
        file: descriptor,
        signal: new AbortController().signal
      });
    } catch (error) {
      temporaryFailure = error;
    }
    expect(temporaryFailure).toMatchObject({
      name: "ProblemPackageTemporaryError",
      message: "导出文件暂时无法读取，请稍后重试。"
    });
    expect(JSON.stringify(temporaryFailure)).not.toContain(privateFailure);
    openFailure.mockRestore();

    await storage.delete({
      id: storedFile.id,
      storageKey: storedFile.storageKey
    });
    await expect(
      reader.readFile({
        selection,
        file: descriptor,
        signal: new AbortController().signal
      })
    ).resolves.toBeUndefined();
  });

  it("固定修订文件发生同长度变化时以固定完整性错误失败", async () => {
    const { app, database, jobs, metadata, storage, storageRoot, worker } =
      await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const revisions = await database.query<{ id: string }>(sql`
      SELECT id::text AS id
      FROM problem_revisions
      WHERE problem_id = ${BigInt(problemId)}
      ORDER BY revision DESC
      LIMIT 1
    `);
    const revisionId = revisions[0]?.id;
    if (revisionId === undefined) {
      throw new Error("测试题目没有固定版本。");
    }
    const record = (await metadata.listRevisionFiles(revisionId)).find(
      (candidate) => candidate.category === "testdata"
    );
    if (record === undefined) {
      throw new Error("测试题目没有数据文件。");
    }
    const selection = {
      problemId,
      revisionId,
      includedFileCategories: ["testdata" as const]
    };
    const reader = new DatabaseFixedRevisionExportReader({ database, metadata, storage });
    const revision = await reader.readRevision({
      selection,
      signal: new AbortController().signal
    });
    const descriptor = revision?.files.find((file) => file.path === record.logicalPath);
    if (descriptor === undefined) {
      throw new Error("固定版本没有返回数据文件描述。");
    }

    const changed = new Uint8Array(record.byteSize);
    changed.fill(0x5a);
    const changedDigest = createHash("sha256").update(changed).digest("hex");
    expect(changedDigest).not.toBe(record.sha256);
    await writeFile(join(storageRoot, "objects", record.id), changed);

    // 即使对象和元数据被一起改动，先前读取的固定修订快照也不能跟随新摘要。
    await database.execute(sql`
      UPDATE stored_files SET sha256 = ${changedDigest} WHERE id = ${record.id}::uuid
    `);
    let metadataMismatch: unknown;
    try {
      await reader.readFile({
        selection,
        file: descriptor,
        signal: new AbortController().signal
      });
    } catch (error) {
      metadataMismatch = error;
    }
    expect(metadataMismatch).toMatchObject({
      name: "ExportSourceIntegrityError",
      message: "固定版本中的文件内容与登记信息不一致。"
    });
    expect(JSON.stringify(metadataMismatch)).not.toContain(record.originalName);
    expect(JSON.stringify(metadataMismatch)).not.toContain(record.storageKey);

    // 元数据仍声明原摘要而对象发生等长变化时，后台任务也必须固定失败且不写产物。
    await database.execute(sql`
      UPDATE stored_files SET sha256 = ${record.sha256} WHERE id = ${record.id}::uuid
    `);
    const exportJobId = await createExportJob(
      app,
      leader,
      problemId,
      "export-source-integrity"
    );
    expect(await worker.runOnce()).toBe(true);
    const failed = await jobs.getExportJob(exportJobId);
    expect(failed).toEqual(
      expect.objectContaining({
        state: "failed",
        resultFileId: null,
        failure: {
          code: "export_source_integrity",
          message: "固定版本中的文件内容与登记信息不一致。"
        }
      })
    );
    expect(JSON.stringify(failed)).not.toContain(record.originalName);
    expect(JSON.stringify(failed)).not.toContain(record.storageKey);
    const outputs = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'export_output' AND deleted_at IS NULL
    `);
    expect(outputs).toEqual([{ count: 0 }]);
  });

  it("原始单文件的扩展名或内容不符时不会写出产物", async () => {
    const { artifacts, storage } = await makeTransferApp();
    const stage = vi.spyOn(storage, "stage");
    const write = (archive: GeneratedSingleFileArchive) =>
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "fps",
        archives: [archive],
        signal: new AbortController().signal
      });

    await expect(
      write(
        syntheticGeneratedSingleFile(
          "problem.txt",
          "<?xml version=\"1.0\"?><fps />"
        )
      )
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [expect.objectContaining({ code: "unsupported_input_type" })]
    });
    await expect(
      write({
        kind: "single_file",
        mediaType: "application/fps+xml",
        fileName: "problem.xml",
        content: writeZipArchive([
          { path: "problem.xml", content: new TextEncoder().encode("<fps />") }
        ])
      })
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [expect.objectContaining({ code: "input_type_mismatch" })]
    });
    expect(stage).not.toHaveBeenCalled();
  });

  it("多题原始 XML 直接作为外层 ZIP 的普通文件保存", async () => {
    const { artifacts, metadata, storage } = await makeTransferApp();
    const first = syntheticGeneratedSingleFile(
      "first.xml",
      "<?xml version=\"1.0\"?><fps id=\"first\" />"
    );
    const second = syntheticGeneratedSingleFile(
      "second.xml",
      "<?xml version=\"1.0\"?><fps id=\"second\" />"
    );
    const written = await artifacts.write({
      exportJobId: randomUUID(),
      requestedByUserId: databaseDemoUserIds.leader,
      targetFormat: "fps",
      archives: [first, second],
      signal: new AbortController().signal
    });

    const stored = await collectStoredBytes(metadata, storage, written.fileId);
    expect(stored.mediaType).toBe("application/zip");
    const outer = readZipArchive(stored.content);
    expect(outer.list().map((entry) => entry.path)).toEqual(["first.xml", "second.xml"]);
    expect(outer.read("first.xml")).toEqual(first.content);
    expect(outer.read("second.xml")).toEqual(second.content);
  });

  it("多题导出拒绝混合输出和重名的原始 XML", async () => {
    const { artifacts } = await makeTransferApp();
    const single = syntheticGeneratedSingleFile(
      "same.xml",
      "<?xml version=\"1.0\"?><fps />"
    );
    const write = (archives: readonly GeneratedArchive[]) =>
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "mixed",
        archives,
        signal: new AbortController().signal
      });

    await expect(
      write([single, syntheticGeneratedArchive("problem.zip", false)])
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [expect.objectContaining({ code: "unsupported_archive_feature" })]
    });
    await expect(
      write([
        single,
        syntheticGeneratedSingleFile(
          "SAME.XML",
          "<?xml version=\"1.0\"?><fps id=\"second\" />"
        )
      ])
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [expect.objectContaining({ code: "duplicate_path" })]
    });
  });

  it("多题导出只在外层包明确允许嵌套题目包", async () => {
    const { app, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const firstProblemId = await importFixtureProblem(app, worker, leader);
    const secondProblem = canonicalProblemSchema.parse({
      ...fixtureProblem(),
      title: "导入的第二道演示题目",
      content: {
        ...fixtureProblem().content,
        basicStatement: "第二道合成题面：给定整数 m，输出 m。"
      }
    });
    const secondProblemId = await importFixtureProblem(
      app,
      worker,
      leader,
      secondProblem
    );

    const originalSelections = [firstProblemId, secondProblemId].map((problemId) => ({
      problemId,
      includeFileCategories: ["asset", "testdata"]
    }));

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: originalSelections,
        idempotencyKey: "export-two-problems-1"
      }
    });
    expect(created.statusCode).toBe(200);
    const exportJobId = (created.json() as { id: string }).id;

    const reorderedProblems = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [...originalSelections].reverse(),
        idempotencyKey: "export-two-problems-1"
      }
    });
    expect(reorderedProblems.statusCode).toBe(409);
    const reorderedCategories = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: originalSelections.map((selection, index) => ({
          ...selection,
          includeFileCategories:
            index === 0 ? [...selection.includeFileCategories].reverse() : selection.includeFileCategories
        })),
        idempotencyKey: "export-two-problems-1"
      }
    });
    expect(reorderedCategories.statusCode).toBe(409);
    expect(await worker.runOnce()).toBe(true);

    const status = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJobId}`,
      headers: { cookie: leader }
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual(
      expect.objectContaining({
        state: "succeeded",
        resultReady: true,
        failure: null
      })
    );

    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJobId}/download`,
      headers: { cookie: leader }
    });
    expect(downloaded.statusCode).toBe(200);
    const downloadedBytes = new Uint8Array(downloaded.rawPayload);
    expect(() => readZipArchive(downloadedBytes)).toThrow(UnsafeArchiveError);

    const outer = readZipArchive(downloadedBytes, {
      allowNestedArchives: true
    });
    const packageEntries = outer
      .list()
      .filter((entry) => entry.kind === "file" && entry.path.endsWith(".zip"));
    expect(packageEntries).toHaveLength(2);

    const titles: string[] = [];
    for (const entry of packageEntries) {
      const innerBytes = outer.read(entry.path);
      expect(innerBytes).toBeDefined();
      if (innerBytes === undefined) {
        continue;
      }
      const importedList = await urmotivNativeAdapter.import(
        readZipArchive(innerBytes),
        { conflictAction: "create" }
      );
      titles.push(...importedList.map((problem) => problem.title));
    }
    expect(titles.sort()).toEqual(
      ["导入的演示题目", "导入的第二道演示题目"].sort()
    );
  });

  it("单题导出不会放宽内层嵌套压缩包限制", async () => {
    const { artifacts } = await makeTransferApp();

    await expect(
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives: [syntheticGeneratedArchive("single.zip", true)],
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [
        expect.objectContaining({
          code: "nested_archive",
          path: "attachments/nested.zip"
        })
      ]
    });
  });

  it("多题导出的每个内层题目包仍拒绝嵌套压缩包", async () => {
    const { artifacts } = await makeTransferApp();

    await expect(
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives: [
          syntheticGeneratedArchive("first.zip", false),
          syntheticGeneratedArchive("second.zip", true)
        ],
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [
        expect.objectContaining({
          code: "nested_archive",
          path: "attachments/nested.zip"
        })
      ]
    });
  });

  it("多题导出明确拒绝超过外层包容量上限的内容", async () => {
    const archives = [
      syntheticGeneratedArchive("first.zip", false),
      syntheticGeneratedArchive("second.zip", false)
    ];
    const innerPackageBytes = archives.reduce(
      (total, archive) => total + writeZipArchive(archive.files).byteLength,
      0
    );
    const { artifacts } = await makeTransferApp({
      multiProblemOuterArchiveMaxBytes: innerPackageBytes - 1
    });

    await expect(
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives,
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [
        expect.objectContaining({
          code: "archive_too_large"
        })
      ]
    });
  });

  it("多题导出达到内层包累计上限后立即停止且不写出半成品", async () => {
    const first = syntheticGeneratedArchive("first.zip", false);
    const second = syntheticGeneratedArchive("second.zip", false);
    const firstBytes = writeZipArchive(first.files).byteLength;
    const secondBytes = writeZipArchive(second.files).byteLength;
    let thirdFilesRead = 0;
    const third: GeneratedZipArchive = {
      kind: "zip",
      mediaType: "application/vnd.urmotiv.problem+zip",
      fileName: "third.zip",
      get files() {
        thirdFilesRead += 1;
        return syntheticGeneratedArchive("unused.zip", false).files;
      }
    };
    const { artifacts, storage } = await makeTransferApp({
      multiProblemOuterArchiveMaxBytes: firstBytes + secondBytes - 1
    });
    const stage = vi.spyOn(storage, "stage");

    await expect(
      artifacts.write({
        exportJobId: randomUUID(),
        requestedByUserId: databaseDemoUserIds.leader,
        targetFormat: "urmotiv",
        archives: [first, second, third],
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({
      name: "UnsafeArchiveError",
      issues: [
        expect.objectContaining({
          code: "archive_too_large"
        })
      ]
    });
    expect(thirdFilesRead).toBe(0);
    expect(stage).not.toHaveBeenCalled();
  });
});

describe("题目包导出权限", () => {
  it("题目权限查询发生系统故障时返回固定失败而不是伪装成不存在", async () => {
    const { service, store, transfer } = await makeTransferApp();
    const leader = await store.getUser(databaseDemoUserIds.leader);
    if (leader === undefined) {
      throw new Error("测试组长账号不存在。");
    }
    vi.spyOn(service, "getProblemForFileAccess").mockRejectedValue(
      new Error(`database unavailable ${statementText}`)
    );

    let failure: unknown;
    try {
      await transfer.previewExport(leader, randomUUID(), {
        targetFormat: "urmotiv",
        problems: [{ problemId: "1", includeFileCategories: [] }]
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      statusCode: 500,
      code: "PROBLEM_ACCESS_CHECK_FAILED",
      message: "题目权限检查暂时失败，请稍后重试。"
    });
    expect(JSON.stringify(failure)).not.toContain(statementText);
    expect(JSON.stringify(failure)).not.toContain("database unavailable");
  });

  it("无权用户的导出预览统一显示不存在，创建导出任务返回不存在", async () => {
    const { app, database, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const denied = await login(app, databaseDemoUserIds.denied);
    const importedProblemId = await importFixtureProblem(app, worker, leader);

    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports/preview",
      headers: { cookie: denied, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [
          { problemId: importedProblemId, includeFileCategories: [] },
          { problemId: "999999", includeFileCategories: [] }
        ]
      }
    });
    expect(preview.statusCode).toBe(200);
    const previewBody = preview.json() as {
      canExport: boolean;
      problems: Array<{ status: string; title?: string }>;
    };
    expect(previewBody.canExport).toBe(false);
    expect(previewBody.problems.map((problem) => problem.status)).toEqual([
      "not_found",
      "not_found"
    ]);
    expect(preview.body).not.toContain("导入的演示题目");

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: denied, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: [] }],
        idempotencyKey: "export-denied-1"
      }
    });
    expect(created.statusCode).toBe(404);
    const auditRows = await database.query<{
      actor_user_id: string;
      action: string;
      object_id: string | null;
      metadata: Record<string, unknown>;
    }>(sql`
      SELECT actor_user_id::text AS actor_user_id, action, object_id, metadata
      FROM audit_events
      WHERE action IN (
        'problem.package.export.preview',
        'problem.package.export.create'
      )
        AND actor_user_id = ${BigInt(databaseDemoUserIds.denied)}
      ORDER BY id
    `);
    expect(auditRows).toEqual([
      {
        actor_user_id: databaseDemoUserIds.denied,
        action: "problem.package.export.preview",
        object_id: null,
        metadata: {
          formatId: "urmotiv",
          formatVersion: "1.0.0",
          problemCount: 2,
          canExport: false
        }
      }
    ]);
    expect(auditRows.some((row) => row.object_id === importedProblemId)).toBe(false);
    expect(
      auditRows.some((row) => Object.values(row.metadata).includes(importedProblemId))
    ).toBe(false);
    expect(JSON.stringify(auditRows)).not.toContain("导入的演示题目");
  });

  it("导出任务创建后权限被撤销：后台任务失败，已完成任务不能下载", async () => {
    const { app, database, jobs, queue, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const importedProblemId = await importFixtureProblem(app, worker, leader);

    const firstJob = await createExportJob(app, leader, importedProblemId, "export-revoke-1");
    expect(await worker.runOnce()).toBe(true);
    const firstStatus = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${firstJob}`,
      headers: { cookie: leader }
    });
    expect(firstStatus.json()).toEqual(expect.objectContaining({ resultReady: true }));

    const secondJob = await createExportJob(app, leader, importedProblemId, "export-revoke-2");

    const enqueue = vi.spyOn(queue, "enqueue");
    await database.execute(sql`
      INSERT INTO permission_grants (
        id, subject_user_id, permission_name, effect, scope, granted_by_user_id, reason
      ) VALUES (
        ${randomUUID()}::uuid, ${BigInt(databaseDemoUserIds.leader)},
        'problem.testdata.read', 'deny', 'global', 0, '测试：内部文件读取权限被撤销'
      )
    `);
    for (const hiddenJobId of [firstJob, secondJob]) {
      const hiddenStatus = await app.inject({
        method: "GET",
        url: `/api/v1/transfer/exports/${hiddenJobId}`,
        headers: { cookie: leader }
      });
      expect(hiddenStatus.statusCode).toBe(404);
      expect(hiddenStatus.json()).toEqual({
        error: expect.objectContaining({
          code: "NOT_FOUND",
          message: "未找到请求的资源。"
        })
      });
      const hiddenBody = hiddenStatus.json() as { error: Record<string, unknown> };
      expect(Object.keys(hiddenBody)).toEqual(["error"]);
      expect(Object.keys(hiddenBody.error).sort()).toEqual([
        "code",
        "message",
        "requestId"
      ]);
      expect(hiddenStatus.body).not.toContain("导入的演示题目");
      expect(hiddenStatus.body).not.toContain(statementText);
    }
    const internalAccessRevokedReplay = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "export-revoke-2"
      }
    });
    expect(internalAccessRevokedReplay.statusCode).toBe(404);
    expect(internalAccessRevokedReplay.json()).toEqual({
      error: expect.objectContaining({ code: "NOT_FOUND", message: "未找到请求的资源。" })
    });
    expect(internalAccessRevokedReplay.body).not.toContain(statementText);
    expect(enqueue).not.toHaveBeenCalled();

    const mismatchedReplayAfterInternalAccessRevoked = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: [] }],
        idempotencyKey: "export-revoke-2"
      }
    });
    expect(mismatchedReplayAfterInternalAccessRevoked.statusCode).toBe(404);
    expect(mismatchedReplayAfterInternalAccessRevoked.json()).toEqual({
      error: expect.objectContaining({ code: "NOT_FOUND", message: "未找到请求的资源。" })
    });
    expect(mismatchedReplayAfterInternalAccessRevoked.body).not.toContain(statementText);
    expect(enqueue).not.toHaveBeenCalled();

    await revokeExportPermissions(database, databaseDemoUserIds.leader);

    const exportAccessRevokedReplay = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId: importedProblemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "export-revoke-2"
      }
    });
    expect(exportAccessRevokedReplay.statusCode).toBe(404);
    expect(exportAccessRevokedReplay.json()).toEqual({
      error: expect.objectContaining({ code: "NOT_FOUND", message: "未找到请求的资源。" })
    });
    expect(exportAccessRevokedReplay.body).not.toContain(statementText);
    expect(enqueue).not.toHaveBeenCalled();

    expect(await worker.runOnce()).toBe(true);
    const secondStatus = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${secondJob}`,
      headers: { cookie: leader }
    });
    expect(secondStatus.statusCode).toBe(404);
    expect(secondStatus.json()).toEqual({
      error: expect.objectContaining({ code: "NOT_FOUND", message: "未找到请求的资源。" })
    });
    const failedHiddenBody = secondStatus.json() as { error: Record<string, unknown> };
    expect(Object.keys(failedHiddenBody)).toEqual(["error"]);
    expect(Object.keys(failedHiddenBody.error).sort()).toEqual([
      "code",
      "message",
      "requestId"
    ]);
    expect(secondStatus.body).not.toContain("export_access_revoked");
    expect(secondStatus.body).not.toContain(statementText);
    expect(await jobs.getExportJob(secondJob)).toEqual(
      expect.objectContaining({
        state: "failed",
        failure: expect.objectContaining({ code: "export_access_revoked" })
      })
    );

    const blockedDownload = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${firstJob}/download`,
      headers: { cookie: leader }
    });
    expect(blockedDownload.statusCode).toBe(404);
    const downloadAudit = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.export.download'
        AND object_id = ${firstJob}
    `);
    expect(downloadAudit).toEqual([{ count: 0 }]);
  });

  it("下载前会分别拒绝导出文件的摘要变化和实际大小变化", async () => {
    const { app, jobs, metadata, storageRoot, worker } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const importedProblemId = await importFixtureProblem(app, worker, leader);
    const exportJobId = await createExportJob(
      app,
      leader,
      importedProblemId,
      "export-tampered-result"
    );
    expect(await worker.runOnce()).toBe(true);

    const job = await jobs.getExportJob(exportJobId);
    if (job?.resultFileId === null || job?.resultFileId === undefined) {
      throw new Error("导出任务没有生成结果文件。");
    }
    const record = await metadata.findStoredFile(job.resultFileId);
    if (record === undefined) {
      throw new Error("导出结果的文件记录不存在。");
    }
    const changed = new Uint8Array(record.byteSize);
    changed.fill(0x41);
    await writeFile(join(storageRoot, "objects", record.id), changed);

    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJobId}/download`,
      headers: { cookie: leader }
    });
    expect(downloaded.statusCode).toBe(404);
    expect(downloaded.body).not.toContain(record.originalName);

    await writeFile(
      join(storageRoot, "objects", record.id),
      changed.subarray(0, changed.byteLength - 1)
    );
    const truncated = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJobId}/download`,
      headers: { cookie: leader }
    });
    expect(truncated.statusCode).toBe(404);
    expect(truncated.body).not.toContain(record.originalName);
  });
});

describe("题目包审计与提交恢复", () => {
  it("上传文件记录和审计已提交但响应丢失时保留对象并正常返回", async () => {
    const { app, database, metadata, storage } = await makeTransferApp();
    const leader = await login(app, databaseDemoUserIds.leader);
    const deleted = vi.spyOn(storage, "delete");
    const originalTransaction = database.transaction.bind(database);
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(work: (executor: DatabaseExecutor) => Promise<T>): Promise<T> => {
        await originalTransaction(work);
        throw new Error("database response lost after upload commit");
      }
    );

    const uploaded = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem()),
      "response-lost.zip"
    );

    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string };
    expect(await metadata.findStoredFile(upload.fileId)).toEqual(
      expect.objectContaining({ id: upload.fileId, purpose: "import_input" })
    );
    expect(deleted).not.toHaveBeenCalled();
    const auditRows = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.upload'
        AND object_id = ${upload.fileId}
    `);
    expect(auditRows).toEqual([{ count: 1 }]);
  });

  it("上传保存状态不完整时返回固定错误并保留可能已被引用的对象", async () => {
    const { database, storage, store, transfer } = await makeTransferApp();
    const leader = await store.getUser(databaseDemoUserIds.leader);
    if (leader === undefined) {
      throw new Error("测试组长账号不存在。");
    }
    const deleted = vi.spyOn(storage, "delete");
    vi.spyOn(database, "transaction").mockImplementationOnce(
      async <T>(_work: (executor: DatabaseExecutor) => Promise<T>): Promise<T> => {
        throw new Error("database unavailable before upload transaction");
      }
    );
    vi.spyOn(database, "query").mockResolvedValueOnce([
      { has_file: true, has_audit: false }
    ]);
    const bytes = await nativeZipOf(fixtureProblem());
    async function* content(): AsyncGenerator<Uint8Array> {
      yield bytes;
    }

    let failure: unknown;
    try {
      await transfer.uploadPackage(
        leader,
        randomUUID(),
        "uncertain-private-marker.zip",
        content()
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({
      statusCode: 503,
      code: "UPLOAD_SAVE_UNCONFIRMED",
      message: "系统暂时无法确认题目包是否保存成功，请稍后重试。"
    });
    expect(JSON.stringify(failure)).not.toContain("uncertain-private-marker.zip");
    expect(JSON.stringify(failure)).not.toContain("database unavailable");
    expect(deleted).not.toHaveBeenCalled();
  });

  it("上传审计失败时回滚文件记录并删除已经发布的对象", async () => {
    const failingActions = new Set<ProblemPackageAuditEvent["action"]>([
      "problem.package.upload"
    ]);
    const { app, database, storage } = await makeTransferApp({
      failingAuditActions: failingActions
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const deleted = vi.spyOn(storage, "delete");

    const rejected = await uploadPackage(
      app,
      leader,
      await nativeZipOf(fixtureProblem()),
      "private-marker.zip"
    );

    expect(rejected.statusCode).toBe(503);
    expect(rejected.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    expect(rejected.body).not.toContain("private-marker.zip");
    expect(rejected.body).not.toContain("导入的演示题目");
    expect(deleted).toHaveBeenCalledTimes(1);
    const saved = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'import_input'
    `);
    expect(saved).toEqual([{ count: 0 }]);
    const audited = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.upload'
    `);
    expect(audited).toEqual([{ count: 0 }]);
  });

  it("导入预览和任务创建在审计失败时不返回内容也不留下任务", async () => {
    const failingActions = new Set<ProblemPackageAuditEvent["action"]>();
    const { app, database } = await makeTransferApp({
      failingAuditActions: failingActions
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };

    failingActions.add("problem.package.import.preview");
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: { fileId: upload.fileId, formatId: "urmotiv" }
    });
    expect(preview.statusCode).toBe(503);
    expect(preview.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    expect(preview.body).not.toContain("导入的演示题目");

    failingActions.delete("problem.package.import.preview");
    failingActions.add("problem.package.import.create");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "audit-failed-import-create"
      }
    });
    expect(created.statusCode).toBe(503);
    expect(created.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    const jobs = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM import_jobs
      WHERE idempotency_key = 'audit-failed-import-create'
    `);
    expect(jobs).toEqual([{ count: 0 }]);
    const auditRows = await database.query<{ action: string }>(sql`
      SELECT action
      FROM audit_events
      WHERE action IN (
        'problem.package.import.preview',
        'problem.package.import.create'
      )
    `);
    expect(auditRows).toEqual([]);
  });

  it("导入项目完成审计失败时回滚题目和文件，并允许安全重试", async () => {
    const failingActions = new Set<ProblemPackageAuditEvent["action"]>();
    const { app, database, jobs, storage, writer } = await makeTransferApp({
      failingAuditActions: failingActions
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const uploaded = await uploadPackage(app, leader, await nativeZipOf(fixtureProblem()));
    expect(uploaded.statusCode).toBe(200);
    const upload = uploaded.json() as { fileId: string; sha256: string };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/imports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        fileId: upload.fileId,
        sha256: upload.sha256,
        formatId: "urmotiv",
        idempotencyKey: "audit-failed-import-item"
      }
    });
    expect(created.statusCode).toBe(200);
    const jobId = (created.json() as { id: string }).id;
    await jobs.startImportJob(jobId);
    const beforeProblems = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `);
    const beforeFiles = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem' AND deleted_at IS NULL
    `);
    const deleted = vi.spyOn(storage, "delete");
    failingActions.add("problem.package.import.item.complete");
    const writeInput = {
      importJobId: jobId,
      position: 0,
      requestedByUserId: databaseDemoUserIds.leader,
      choices: { conflictAction: "create" as const },
      problem: fixtureProblem(),
      signal: new AbortController().signal
    };

    await expect(writer.write(writeInput)).rejects.toMatchObject({
      name: "ImportResultSaveError",
      message: "导入结果的保存状态暂时无法确认。"
    });
    expect(deleted).toHaveBeenCalledTimes(fixtureProblem().files.length);
    expect(await jobs.getImportItems(jobId)).toEqual([
      expect.objectContaining({ state: "queued", importedProblemId: null })
    ]);
    const rejectedProblems = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count FROM problems
    `);
    const rejectedFiles = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'problem' AND deleted_at IS NULL
    `);
    expect(rejectedProblems).toEqual(beforeProblems);
    expect(rejectedFiles).toEqual(beforeFiles);
    const rejectedAudit = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.import.item.complete'
        AND request_id = ${jobId}::uuid
    `);
    expect(rejectedAudit).toEqual([{ count: 0 }]);

    failingActions.clear();
    const retried = await writer.write(writeInput);
    expect(retried.problemId).toMatch(/^\d+$/);
    expect(await jobs.getImportItems(jobId)).toEqual([
      expect.objectContaining({
        state: "succeeded",
        importedProblemId: retried.problemId
      })
    ]);
    const completedAudit = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.import.item.complete'
        AND request_id = ${jobId}::uuid
    `);
    expect(completedAudit).toEqual([{ count: 1 }]);
  });

  it("导出预览和任务创建在审计失败时不返回内容也不留下任务", async () => {
    const failingActions = new Set<ProblemPackageAuditEvent["action"]>();
    const { app, database, worker } = await makeTransferApp({
      failingAuditActions: failingActions
    });
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);

    failingActions.add("problem.package.export.preview");
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports/preview",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId, includeFileCategories: ["testdata"] }]
      }
    });
    expect(preview.statusCode).toBe(503);
    expect(preview.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    expect(preview.body).not.toContain("导入的演示题目");

    failingActions.delete("problem.package.export.preview");
    failingActions.add("problem.package.export.create");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/transfer/exports",
      headers: { cookie: leader, origin: localOrigin },
      payload: {
        targetFormat: "urmotiv",
        problems: [{ problemId, includeFileCategories: ["testdata"] }],
        idempotencyKey: "audit-failed-export-create"
      }
    });
    expect(created.statusCode).toBe(503);
    expect(created.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    const jobs = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM export_jobs
      WHERE idempotency_key = 'audit-failed-export-create'
    `);
    expect(jobs).toEqual([{ count: 0 }]);
    const auditRows = await database.query<{ action: string }>(sql`
      SELECT action
      FROM audit_events
      WHERE action IN (
        'problem.package.export.preview',
        'problem.package.export.create'
      )
    `);
    expect(auditRows).toEqual([]);
  });

  it("导出完成审计失败时回滚文件，重试后下载审计失败也不返回文件", async () => {
    const failingActions = new Set<ProblemPackageAuditEvent["action"]>();
    const { app, artifacts, database, jobs, metadata, storage, worker } =
      await makeTransferApp({ failingAuditActions: failingActions });
    const leader = await login(app, databaseDemoUserIds.leader);
    const problemId = await importFixtureProblem(app, worker, leader);
    const exportJobId = await createExportJob(
      app,
      leader,
      problemId,
      "audit-failed-export-complete"
    );
    await jobs.startExportJob(exportJobId);
    const archive = syntheticGeneratedArchive("problem.zip", false);
    const writeInput = {
      exportJobId,
      requestedByUserId: databaseDemoUserIds.leader,
      targetFormat: "urmotiv",
      archives: [archive],
      outputFileCount: archive.files.length,
      signal: new AbortController().signal
    };
    const deleted = vi.spyOn(storage, "delete");
    failingActions.add("problem.package.export.complete");

    await expect(artifacts.writeAndComplete(writeInput)).rejects.toMatchObject({
      name: "ExportResultSaveError",
      message: "导出结果的保存状态暂时无法确认。"
    });
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({ state: "running", resultFileId: null })
    );
    const rejectedFiles = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM stored_files
      WHERE purpose = 'export_output' AND deleted_at IS NULL
    `);
    expect(rejectedFiles).toEqual([{ count: 0 }]);
    const rejectedAudit = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.export.complete'
        AND request_id = ${exportJobId}::uuid
    `);
    expect(rejectedAudit).toEqual([{ count: 0 }]);

    failingActions.clear();
    const written = await artifacts.writeAndComplete(writeInput);
    expect(await jobs.getExportJob(exportJobId)).toEqual(
      expect.objectContaining({
        state: "succeeded",
        resultFileId: written.fileId
      })
    );
    const stored = await metadata.findStoredFile(written.fileId);
    if (stored === undefined) {
      throw new Error("重试后的导出文件不存在。");
    }

    failingActions.add("problem.package.export.download");
    const downloaded = await app.inject({
      method: "GET",
      url: `/api/v1/transfer/exports/${exportJobId}/download`,
      headers: { cookie: leader }
    });
    expect(downloaded.statusCode).toBe(503);
    expect(downloaded.json()).toEqual({
      error: expect.objectContaining({ code: "AUDIT_UNAVAILABLE" })
    });
    expect(downloaded.body).not.toContain(stored.originalName);
    const downloadAudit = await database.query<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM audit_events
      WHERE action = 'problem.package.export.download'
        AND object_id = ${exportJobId}
    `);
    expect(downloadAudit).toEqual([{ count: 0 }]);
  });
});

async function importFixtureProblem(
  app: FastifyInstance,
  worker: JobWorker,
  cookie: string,
  problem: CanonicalProblem = fixtureProblem()
): Promise<string> {
  const zipBytes = await nativeZipOf(problem);
  const uploaded = await uploadPackage(app, cookie, zipBytes);
  const upload = uploaded.json() as { fileId: string; sha256: string };
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/transfer/imports",
    headers: { cookie, origin: localOrigin },
    payload: {
      fileId: upload.fileId,
      sha256: upload.sha256,
      formatId: "urmotiv",
      idempotencyKey: `import-fixture-${upload.sha256.slice(0, 8)}`
    }
  });
  const jobId = (created.json() as { id: string }).id;
  if (!(await worker.runOnce())) {
    throw new Error("导入任务没有被处理。");
  }
  const finished = await app.inject({
    method: "GET",
    url: `/api/v1/transfer/imports/${jobId}`,
    headers: { cookie }
  });
  const job = finished.json() as {
    state: string;
    items: Array<{ importedProblemId: string | null }>;
  };
  const problemId = job.items[0]?.importedProblemId;
  if (job.state !== "succeeded" || problemId === null || problemId === undefined) {
    throw new Error("导入任务没有成功完成。");
  }
  return problemId;
}

async function createQueuedImportJob(
  app: FastifyInstance,
  cookie: string,
  idempotencyKey: string
): Promise<string> {
  const uploaded = await uploadPackage(app, cookie, await nativeZipOf(fixtureProblem()));
  expect(uploaded.statusCode).toBe(200);
  const upload = uploaded.json() as { fileId: string; sha256: string };
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/transfer/imports",
    headers: { cookie, origin: localOrigin },
    payload: {
      fileId: upload.fileId,
      sha256: upload.sha256,
      formatId: "urmotiv",
      idempotencyKey
    }
  });
  expect(created.statusCode).toBe(200);
  return (created.json() as { id: string }).id;
}

async function createExportJob(
  app: FastifyInstance,
  cookie: string,
  problemId: string,
  idempotencyKey: string
): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/transfer/exports",
    headers: { cookie, origin: localOrigin },
    payload: {
      targetFormat: "urmotiv",
      problems: [{ problemId, includeFileCategories: ["testdata"] }],
      idempotencyKey
    }
  });
  if (created.statusCode !== 200) {
    throw new Error(`导出任务创建失败：${created.statusCode}`);
  }
  return (created.json() as { id: string }).id;
}

function buildHostileZip(path: string): Uint8Array {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(path);
  const content = encoder.encode("x");

  const local = new Uint8Array(30 + nameBytes.byteLength + content.byteLength);
  const localView = new DataView(local.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(4, 20, true);
  localView.setUint16(8, 0, true);
  localView.setUint32(18, content.byteLength, true);
  localView.setUint32(22, content.byteLength, true);
  localView.setUint16(26, nameBytes.byteLength, true);
  local.set(nameBytes, 30);
  local.set(content, 30 + nameBytes.byteLength);

  const central = new Uint8Array(46 + nameBytes.byteLength);
  const centralView = new DataView(central.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(10, 0, true);
  centralView.setUint32(20, content.byteLength, true);
  centralView.setUint32(24, content.byteLength, true);
  centralView.setUint16(28, nameBytes.byteLength, true);
  centralView.setUint32(38, 0o100644 << 16, true);
  centralView.setUint32(42, 0, true);
  central.set(nameBytes, 46);

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, 1, true);
  endView.setUint16(10, 1, true);
  endView.setUint32(12, central.byteLength, true);
  endView.setUint32(16, local.byteLength, true);

  const archive = new Uint8Array(local.byteLength + central.byteLength + end.byteLength);
  archive.set(local, 0);
  archive.set(central, local.byteLength);
  archive.set(end, local.byteLength + central.byteLength);
  return archive;
}
