import type { HttpBindings } from "@hono/node-server";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { DirectoryClientError, type PlatformDirectoryClient } from "./client";
import type { DirectoryIdentity } from "./dto";
import {
  DirectoryProjectionError,
  type PostgresDirectoryProjection,
} from "./projection";
import { createIdentityRefresher } from "./refresh-identity";
import { DirectoryWorker, directoryReadyFetch } from "./worker";

// Read the projected row under the same checks as a request, without a pool.
const projectedRows = vi.hoisted(() => vi.fn());
vi.mock("../../database", () => ({
  default: {
    transaction: (run: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        select: () => tx,
        from: () => tx,
        where: () => tx,
        for: (lock: string) => (lock === "update" ? projectedRows() : []),
      };
      return run(tx);
    },
  },
}));

const workers: DirectoryWorker[] = [];
beforeEach(() => {
  projectedRows.mockReset().mockReturnValue([]);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-23T10:00:00Z"));
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const client = {
    departments: vi
      .fn<PlatformDirectoryClient["departments"]>()
      .mockResolvedValue({
        schema_version: 1,
        items: [],
        next_cursor: "",
        changes_cursor: "D",
      }),
    employees: vi.fn<PlatformDirectoryClient["employees"]>().mockResolvedValue({
      schema_version: 1,
      items: [],
      next_cursor: "",
      changes_cursor: "E",
    }),
    changes: vi
      .fn<PlatformDirectoryClient["changes"]>()
      .mockImplementation(async (cursor) => ({
        schema_version: 1,
        items: [],
        next_cursor: cursor ?? "",
      })),
  };
  const projection = {
    revision: vi
      .fn<PostgresDirectoryProjection["revision"]>()
      .mockResolvedValue(7),
    publish: vi
      .fn<PostgresDirectoryProjection["publish"]>()
      .mockImplementation(async (_generation, expected) => expected + 1),
  };
  const report = vi.fn();
  const worker = new DirectoryWorker(
    client,
    projection,
    () => new Date(),
    report,
  );
  workers.push(worker);
  return { worker, client, projection, report };
}

async function start(worker: DirectoryWorker) {
  worker.start();
  await vi.advanceTimersByTimeAsync(0);
}

function employee(): DirectoryIdentity {
  return {
    schema_version: 1,
    sub: "ad:0123456789abcdef:000102030405060708090a0b0c0d0e0f",
    name: "Employee",
    state: "active",
    identity_revision: 1,
    department_state: "resolved",
    primary_department_id: "personal",
    head_department_ids: [],
    observed_at: new Date().toISOString(),
    valid_until: new Date(Date.now() + 600_000).toISOString(),
  };
}

describe("directory worker", () => {
  it("starts cold even with an existing durable revision and waits for publication", async () => {
    const f = fixture();
    const publication = deferred<number>();
    f.projection.publish.mockReturnValueOnce(publication.promise);
    expect(f.worker.ready()).toBe(false);
    await start(f.worker);
    expect(f.projection.revision).toHaveBeenCalledOnce();
    expect(f.projection.publish).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "D" }),
      7,
    );
    expect(f.worker.ready()).toBe(false);
    publication.resolve(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.worker.ready()).toBe(true);
  });

  it("polls the published state and advances CAS only after successful publication", async () => {
    const f = fixture();
    await start(f.worker);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.projection.publish.mock.calls.map((call) => call[1])).toEqual([
      7, 8,
    ]);
    expect(f.projection.revision).toHaveBeenCalledOnce();
    expect(f.client.departments).toHaveBeenCalledOnce();
    expect(f.client.changes.mock.calls).toEqual([["D"], ["D"]]);
    expect(f.worker.ready()).toBe(true);
  });

  it("publishes a newly verified employee before resolving the first request", async () => {
    const f = fixture();
    await start(f.worker);
    const identity = employee();
    const department = {
      id: "personal",
      name: "Personal",
      active: true,
      revision: 1,
      head_subjects: [],
    };
    f.client.changes.mockResolvedValueOnce({
      schema_version: 1,
      items: [
        {
          type: "department.changed",
          cursor: "D1",
          event_id: "one",
          occurred_at: identity.observed_at,
          department,
        },
        {
          type: "identity.changed",
          cursor: "D2",
          event_id: "two",
          occurred_at: identity.observed_at,
          subject: identity.sub,
          identity_revision: 1,
          previous_department_id: null,
          primary_department_id: "personal",
          identity,
        },
      ],
      next_cursor: "D2",
    });
    const source = { identity: vi.fn(async () => identity) };
    const published = deferred<number>();
    f.projection.publish.mockReturnValueOnce(published.promise);
    const resolve = vi.fn().mockResolvedValue({ subject: identity.sub });
    const refresh = createIdentityRefresher(
      source,
      () => f.worker.catchUp(),
      undefined,
      resolve,
    );
    const requests = [refresh(identity.sub), refresh(identity.sub)];
    await vi.advanceTimersByTimeAsync(0);
    expect(f.projection.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        departments: [department],
        identities: [identity],
        cursor: "D2",
      }),
      8,
    );
    expect(resolve).not.toHaveBeenCalled();
    projectedRows.mockReturnValue([
      {
        active: true,
        sourceAbsent: false,
        revision: 1,
        primaryDepartmentId: "personal",
        headDepartmentIds: [],
        observedAt: new Date(identity.observed_at),
        validUntil: new Date(identity.valid_until),
      },
    ]);
    published.resolve(9);
    expect(await Promise.all(requests)).toEqual([
      { subject: identity.sub },
      { subject: identity.sub },
    ]);
    expect(source.identity).toHaveBeenCalledTimes(2);
    expect(projectedRows).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(identity.sub);
    expect(f.client.changes).toHaveBeenCalledTimes(2);
  });

  it("fails closed if the employee is revoked during catch-up or still missing afterwards", async () => {
    const identity = employee();
    const source = { identity: vi.fn(async () => identity) };
    const catchUp = vi.fn(async () => true);
    const resolve = vi.fn();
    const refresh = createIdentityRefresher(
      source,
      catchUp,
      undefined,
      resolve,
    );
    source.identity.mockResolvedValueOnce(identity).mockResolvedValueOnce({
      ...identity,
      state: "disabled",
    });
    expect(await refresh(identity.sub)).toBeNull();
    expect(await refresh(identity.sub)).toBeNull();
    expect(source.identity).toHaveBeenCalledTimes(4);
    expect(catchUp).toHaveBeenCalledTimes(2);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("does not trigger synchronization for inactive, expired, foreign or older observations", async () => {
    const identity = employee();
    const source = { identity: vi.fn(async () => identity) };
    const catchUp = vi.fn(async () => true);
    const resolve = vi.fn();
    const refresh = createIdentityRefresher(
      source,
      catchUp,
      undefined,
      resolve,
    );
    source.identity
      .mockResolvedValueOnce({ ...identity, state: "disabled" })
      .mockResolvedValueOnce({
        ...identity,
        observed_at: new Date(Date.now() - 1_000).toISOString(),
        valid_until: identity.observed_at,
      })
      .mockResolvedValueOnce({ ...identity, sub: "other" });
    projectedRows
      .mockReturnValueOnce([])
      .mockReturnValueOnce([{ revision: 2 }]);
    for (let i = 0; i < 4; i++) expect(await refresh(identity.sub)).toBeNull();
    expect(catchUp).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("coalesces requests behind an in-flight poll and keeps one periodic timer", async () => {
    const f = fixture();
    await start(f.worker);
    const pending =
      deferred<Awaited<ReturnType<PlatformDirectoryClient["changes"]>>>();
    f.client.changes.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(15_000);
    const requests = [f.worker.catchUp(), f.worker.catchUp()];
    expect(f.client.changes).toHaveBeenCalledTimes(2);
    pending.resolve({ schema_version: 1, items: [], next_cursor: "D2" });
    expect(await Promise.all(requests)).toEqual([true, true]);
    expect(f.client.changes.mock.calls).toEqual([["D"], ["D"], ["D2"]]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.client.changes).toHaveBeenCalledTimes(4);
    expect(f.report).not.toHaveBeenCalled();
  });

  it("reads changes again for logins arriving after a catch-up read", async () => {
    const f = fixture();
    await start(f.worker);
    const firstPublication = deferred<number>();
    f.projection.publish.mockReturnValueOnce(firstPublication.promise);
    const first = f.worker.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.client.changes).toHaveBeenCalledTimes(2);
    const next = [f.worker.catchUp(), f.worker.catchUp()];
    firstPublication.resolve(9);
    expect(await first).toBe(true);
    expect(await Promise.all(next)).toEqual([true, true]);
    expect(f.client.changes).toHaveBeenCalledTimes(3);
    expect(f.projection.publish.mock.calls.at(-1)?.[1]).toBe(9);
  });

  it("never treats a prior lease as a successful catch-up", async () => {
    const f = fixture();
    expect(await f.worker.catchUp()).toBe(false);
    await start(f.worker);
    f.client.changes.mockRejectedValueOnce(
      new DirectoryClientError("unavailable"),
    );
    expect(await f.worker.catchUp()).toBe(false);
    expect(f.worker.ready()).toBe(true);
    await f.worker.stop();
    expect(await f.worker.catchUp()).toBe(false);
    expect(f.client.changes).toHaveBeenCalledTimes(2);
  });

  it("bounds the shared wait without starting another poll during a slow publication", async () => {
    const f = fixture();
    await start(f.worker);
    const publication = deferred<number>();
    f.projection.publish.mockReturnValueOnce(publication.promise);
    const wait = f.worker.catchUp();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await wait).toBe(false);
    const later = f.worker.catchUp();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await later).toBe(false);
    expect(f.client.changes).toHaveBeenCalledTimes(2);
    publication.resolve(9);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.projection.publish.mock.calls.at(-1)?.[1]).toBe(9);
  });

  it("does not extend readiness on request failures and expires at the original deadline", async () => {
    const f = fixture();
    await start(f.worker);
    f.client.changes.mockRejectedValue(new DirectoryClientError("unavailable"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.worker.ready()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.worker.ready()).toBe(false);
    expect(f.projection.publish).toHaveBeenCalledOnce();
    expect(f.report).toHaveBeenCalledWith("unavailable");
  });

  it("publication failures preserve the prior CAS and do not extend readiness", async () => {
    const f = fixture();
    await start(f.worker);
    f.projection.publish.mockRejectedValueOnce(new Error("database offline"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.report).toHaveBeenCalledWith("synchronization_failed");
    const retry = deferred<number>();
    f.projection.publish.mockReturnValueOnce(retry.promise);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.worker.ready()).toBe(false);
    expect(f.projection.publish.mock.calls.map((call) => call[1])).toEqual([
      7, 8, 8,
    ]);
    retry.resolve(9);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.worker.ready()).toBe(true);
  });

  it.each(["resync_required", "conflict"] as const)(
    "%s immediately clears readiness and reacquires CAS with a full bootstrap",
    async (code) => {
      const f = fixture();
      await start(f.worker);
      if (code === "resync_required")
        f.client.changes.mockRejectedValueOnce(
          new DirectoryClientError(code, 410),
        );
      else
        f.projection.publish.mockRejectedValueOnce(
          new DirectoryProjectionError(code),
        );
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.worker.ready()).toBe(false);
      expect(f.report).toHaveBeenCalledWith(code);
      f.projection.revision.mockResolvedValueOnce(99);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.projection.revision).toHaveBeenCalledTimes(2);
      expect(f.client.departments).toHaveBeenCalledTimes(2);
      expect(f.client.employees).toHaveBeenCalledTimes(2);
      expect(f.projection.publish.mock.calls.at(-1)?.[1]).toBe(99);
      expect(f.worker.ready()).toBe(true);
    },
  );

  it("repeated start is idempotent and never overlaps a slow request", async () => {
    const f = fixture();
    const request =
      deferred<Awaited<ReturnType<PlatformDirectoryClient["changes"]>>>();
    f.client.changes.mockReturnValueOnce(request.promise);
    f.worker.start();
    f.worker.start();
    await vi.advanceTimersByTimeAsync(0);
    f.worker.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.client.changes).toHaveBeenCalledOnce();
    expect(f.projection.publish).not.toHaveBeenCalled();
    request.resolve({ schema_version: 1, items: [], next_cursor: "D" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.worker.ready()).toBe(true);
    expect(f.projection.publish).toHaveBeenCalledTimes(2);
    expect(f.projection.publish.mock.calls.map((call) => call[1])).toEqual([
      7, 8,
    ]);
  });

  it("stop waits for an in-flight read, discards it and never renews readiness", async () => {
    const f = fixture();
    await start(f.worker);
    const request =
      deferred<Awaited<ReturnType<PlatformDirectoryClient["changes"]>>>();
    f.client.changes.mockReturnValueOnce(request.promise);
    await vi.advanceTimersByTimeAsync(15_000);
    let stopped = false;
    const stopping = f.worker.stop().then(() => {
      stopped = true;
    });
    expect(f.worker.ready()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    expect(() => f.worker.start()).toThrow("stopping");
    request.resolve({ schema_version: 1, items: [], next_cursor: "D" });
    await stopping;
    expect(f.projection.publish).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.client.changes).toHaveBeenCalledTimes(2);
    expect(f.worker.ready()).toBe(false);
    expect(f.report).not.toHaveBeenCalled();
    await start(f.worker);
    expect(f.client.departments).toHaveBeenCalledTimes(2);
    expect(f.projection.revision).toHaveBeenCalledTimes(2);
    expect(f.worker.ready()).toBe(true);
  });

  it("clock rollback within an otherwise valid lease immediately fails closed", async () => {
    const f = fixture();
    await start(f.worker);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.worker.ready()).toBe(true);
    vi.setSystemTime(new Date("2026-10-23T10:00:09Z"));
    expect(f.worker.ready()).toBe(false);
    vi.setSystemTime(new Date("2026-10-23T10:00:10Z"));
    expect(f.worker.ready()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.projection.publish).toHaveBeenCalledTimes(2);
    expect(f.worker.ready()).toBe(true);
  });

  it("stop also awaits an in-flight publication without restoring readiness", async () => {
    const f = fixture();
    const publication = deferred<number>();
    f.projection.publish.mockReturnValueOnce(publication.promise);
    await start(f.worker);
    let stopped = false;
    const stopping = f.worker.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    publication.resolve(8);
    await stopping;
    expect(f.worker.ready()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.client.changes).toHaveBeenCalledOnce();
  });
});

describe("directory readiness HTTP gate", () => {
  it("blocks a cold process with no-store 503 without invoking the application", async () => {
    const app = vi.fn(() => new Response("application"));
    const fetcher = directoryReadyFetch(() => false, app);
    const env = {} as HttpBindings;
    const response = await fetcher(
      new Request("http://localhost/doska/api/project"),
      env,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("15");
    expect(await response.json()).toEqual({
      error: "directory_synchronization_pending",
    });
    expect(app).not.toHaveBeenCalled();
  });

  it("passes the exact Request and raw HttpBindings through when ready", async () => {
    const request = new Request("http://localhost/doska/api/project");
    const env = {
      incoming: {
        rawHeaders: [
          "X-PL-Assertion",
          "signed",
          "X-PL-Assertion",
          "duplicate",
        ],
      },
      outgoing: {},
    } as unknown as HttpBindings;
    const response = new Response("application");
    const app = vi.fn((_request: Request, _env: HttpBindings) => response);
    expect(await directoryReadyFetch(() => true, app)(request, env)).toBe(
      response,
    );
    expect(app.mock.calls[0]?.[0]).toBe(request);
    expect(app.mock.calls[0]?.[1]).toBe(env);
    expect(app.mock.calls[0]?.[1].incoming.rawHeaders).toEqual(
      env.incoming.rawHeaders,
    );
  });
});

it.each([true, false])(
  "reports internal readiness %s without exposing application data",
  async (ready) => {
    const app = vi.fn(() => new Response("private"));
    const response = await directoryReadyFetch(() => ready, app)(
      new Request("http://localhost/healthz"),
      {},
    );
    expect(response.status).toBe(ready ? 200 : 503);
    expect(await response.json()).toEqual({
      status: ready ? "ready" : "synchronizing",
    });
    expect(app).not.toHaveBeenCalled();
  },
);

describe("directory worker telemetry", () => {
  it("timestamps success after publication rather than at request start", async () => {
    const f = fixture();
    const publication = deferred<number>();
    f.projection.publish.mockReturnValueOnce(publication.promise);
    await start(f.worker);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.worker.telemetry().lastSuccessTimestampSeconds).toBe(0);
    publication.resolve(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.worker.telemetry().lastSuccessTimestampSeconds).toBe(
      Date.now() / 1000,
    );
    expect(f.worker.telemetry().leaseExpiresTimestampSeconds).toBe(
      Date.now() / 1000 + 25,
    );
  });

  it("stays cold before publication, records committed success and expires without polling", async () => {
    const f = fixture();
    expect(f.worker.telemetry()).toEqual({
      ready: false,
      leaseExpiresTimestampSeconds: 0,
      lastSuccessTimestampSeconds: 0,
    });
    await start(f.worker);
    const initial = f.worker.telemetry();
    expect(initial.ready).toBe(true);
    expect(initial.lastSuccessTimestampSeconds).toBe(Date.now() / 1000);
    expect(initial.leaseExpiresTimestampSeconds).toBe(Date.now() / 1000 + 30);
    f.client.changes.mockRejectedValue(new DirectoryClientError("unavailable"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.worker.telemetry()).toEqual({ ...initial, ready: false });
    expect(f.projection.publish).toHaveBeenCalledTimes(1);
    await f.worker.stop();
    expect(f.worker.telemetry()).toEqual({
      ...initial,
      ready: false,
      leaseExpiresTimestampSeconds: 0,
    });
    const restarted = fixture();
    expect(restarted.worker.telemetry().lastSuccessTimestampSeconds).toBe(0);
  });
  it("does not report failed publication as a successful synchronization", async () => {
    const f = fixture();
    f.projection.publish.mockRejectedValue(new Error("offline"));
    await start(f.worker);
    expect(f.worker.telemetry()).toEqual({
      ready: false,
      leaseExpiresTimestampSeconds: 0,
      lastSuccessTimestampSeconds: 0,
    });
  });
});
