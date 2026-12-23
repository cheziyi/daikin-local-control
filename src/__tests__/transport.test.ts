import type { ServerResponse } from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaikinAuthentication } from "../authentication.js";
import { DaikinConnectionError, DaikinError } from "../error.js";
import {
  type DaikinRequest,
  DaikinTransport,
  type DaikinTransportOptions,
  withRetry,
} from "../transport.js";
import { TEST_CA, UNRELATED_CA } from "./fixtures/tls.js";
import {
  refusingHost,
  startMockAdapter,
  stopMockAdapters,
} from "./mocks/adapter.js";

const transports: DaikinTransport[] = [];

afterEach(async () => {
  await Promise.all(
    transports.splice(0).map((transport) => transport.dispose()),
  );
  await stopMockAdapters();
  for (const stop of rawServerStops.splice(0)) {
    stop();
  }
});

const rawServerStops: (() => void)[] = [];

/** Starts a TCP server, for a reply `node:http` would not send, and returns
 * its host. */
async function startRawServer(
  answer: (socket: Socket) => void,
): Promise<string> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", () => answer(socket));
  });
  rawServerStops.push(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function transportTo(
  options: Omit<DaikinTransportOptions, "terminalUuid"> & {
    terminalUuid?: string;
  },
): DaikinTransport {
  const transport = new DaikinTransport({
    terminalUuid: "0123456789abcdef0123456789abcdef",
    ...options,
  });
  transports.push(transport);
  return transport;
}

const BASIC_INFO: DaikinRequest = { method: "GET", path: "/common/basic_info" };

describe("DaikinTransport", () => {
  describe("constructor", () => {
    it("throws an Error for a terminal uuid that is not 32 lowercase hexadecimal digits", () => {
      expect(
        () =>
          new DaikinTransport({ host: "192.0.2.1", terminalUuid: "my-app" }),
      ).toThrow("The terminal uuid must be 32 lowercase hexadecimal digits");
    });

    it("throws an Error for a host with a path", () => {
      expect(() => new DaikinTransport({ host: "192.0.2.1/path" })).toThrow(
        "The host must be an address with an optional port: 192.0.2.1/path",
      );
    });
  });

  describe("send", () => {
    it("sends the method and path, and returns the reply's body", async () => {
      const adapter = await startMockAdapter("ret=OK,pow=1");

      const body = await transportTo({ host: adapter.host }).send({
        method: "GET",
        path: "/aircon/get_control_info",
      });

      expect(body).toBe("ret=OK,pow=1");
      expect(adapter.received).toMatchObject([
        { method: "GET", url: "/aircon/get_control_info", body: "" },
      ]);
    });

    it("sends the uuid as X-Daikin-uuid", async () => {
      const adapter = await startMockAdapter("ret=OK");

      await transportTo({
        host: adapter.host,
        terminalUuid: "fedcba9876543210fedcba9876543210",
      }).send(BASIC_INFO);

      expect(adapter.received[0]?.headers["x-daikin-uuid"]).toBe(
        "fedcba9876543210fedcba9876543210",
      );
    });

    it("spells the Host header with a capital H", async () => {
      const adapter = await startMockAdapter("ret=OK");

      await transportTo({ host: adapter.host }).send(BASIC_INFO);

      expect(adapter.received[0]?.rawHeaders).toContain("Host");
      expect(adapter.received[0]?.headers.host).toBe(adapter.host);
    });

    it("sends one request at a time", async () => {
      const responses: ServerResponse[] = [];
      const adapter = await startMockAdapter((response) => {
        responses.push(response);
      });
      const transport = transportTo({ host: adapter.host });

      const first = transport.send(BASIC_INFO);
      const second = transport.send(BASIC_INFO);
      await vi.waitFor(() => expect(responses).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(adapter.received).toHaveLength(1);

      responses[0]?.end("first");
      await expect(first).resolves.toBe("first");
      await vi.waitFor(() => expect(responses).toHaveLength(2));
      responses[1]?.end("second");
      await expect(second).resolves.toBe("second");
    });

    it("sends the next request on the same connection", async () => {
      const adapter = await startMockAdapter("ret=OK");
      const transport = transportTo({ host: adapter.host });

      await transport.send(BASIC_INFO);
      await transport.send(BASIC_INFO);

      expect(adapter.received).toHaveLength(2);
      expect(adapter.received[1]?.remotePort).toBe(
        adapter.received[0]?.remotePort,
      );
    });

    it("closes the connection once it has been idle for 4 seconds", async () => {
      let closedAfterInMs: number | undefined;
      const adapter = await startMockAdapter((response) => {
        const answeredAt = Date.now();
        response.socket?.once("close", () => {
          closedAfterInMs = Date.now() - answeredAt;
        });
        // By default the server announces 5 seconds, which alone makes the
        // agent close after 4.
        response.setHeader("Keep-Alive", "timeout=60");
        response.end("ret=OK");
      });

      await transportTo({ host: adapter.host }).send(BASIC_INFO);

      await vi.waitFor(() => expect(closedAfterInMs).toBeDefined(), 4_900);
      expect(closedAfterInMs).toBeGreaterThan(3_500);
    }, 10_000);

    it("waits the whole timeoutInMs on a connection the adapter keeps for less", async () => {
      let requestCount = 0;
      const adapter = await startMockAdapter((response) => {
        requestCount += 1;
        response.setHeader("Keep-Alive", "timeout=2");
        setTimeout(
          () => response.end("ret=OK"),
          requestCount === 1 ? 0 : 1_500,
        );
      });
      const transport = transportTo({ host: adapter.host, timeoutInMs: 4_000 });
      await transport.send(BASIC_INFO);

      await expect(transport.send(BASIC_INFO)).resolves.toBe("ret=OK");
    });

    it("sends no X-Daikin-uuid without a uuid", async () => {
      const adapter = await startMockAdapter("ret=OK");
      const transport = new DaikinTransport({ host: adapter.host });
      transports.push(transport);

      await transport.send(BASIC_INFO);

      expect(adapter.received[0]?.headers).not.toHaveProperty("x-daikin-uuid");
    });

    it("percent-encodes each query key and value, a space as %20", async () => {
      const adapter = await startMockAdapter("ret=OK");

      await transportTo({ host: adapter.host }).send({
        method: "GET",
        path: "/common/set_group",
        query: { method: "home only", "grp name": "a&b=c" },
      });

      expect(adapter.received[0]?.url).toBe(
        "/common/set_group?method=home%20only&grp%20name=a%26b%3Dc",
      );
    });

    it("adds the query and headers its authentication returns", async () => {
      const adapter = await startMockAdapter("ret=OK");
      const authentication: DaikinAuthentication = {
        headers: async () => ({ Authorization: "Basic 1234" }),
        query: async () => ({ lpw: "1234" }),
      };

      await transportTo({ host: adapter.host, authentication }).send({
        ...BASIC_INFO,
        query: { a: "1" },
      });

      expect(adapter.received[0]?.url).toBe("/common/basic_info?a=1&lpw=1234");
      expect(adapter.received[0]?.headers.authorization).toBe("Basic 1234");
    });

    it("replaces a request parameter with the authentication's parameter of the same name", async () => {
      const adapter = await startMockAdapter("ret=OK");
      const authentication: DaikinAuthentication = {
        headers: () => ({}),
        query: () => ({ lpw: "1234" }),
      };

      await transportTo({ host: adapter.host, authentication }).send({
        ...BASIC_INFO,
        query: { lpw: "0000" },
      });

      expect(adapter.received[0]?.url).toBe("/common/basic_info?lpw=1234");
    });

    it("sends a jsonBody as JSON, with its content type", async () => {
      const adapter = await startMockAdapter("{}");

      await transportTo({ host: adapter.host }).send({
        method: "PUT",
        path: "/dsiot/multireq",
        jsonBody: { requests: [] },
      });

      const [request] = adapter.received;
      expect(request?.method).toBe("PUT");
      expect(request?.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(request?.body ?? "")).toEqual({ requests: [] });
    });

    it("sends the length of a jsonBody in bytes, with a GET as well", async () => {
      const adapter = await startMockAdapter("{}");

      await transportTo({ host: adapter.host }).send({
        method: "GET",
        path: "/dsiot/multireq",
        jsonBody: "é",
      });

      expect(adapter.received[0]?.headers["content-length"]).toBe("4");
      expect(adapter.received[0]?.body).toBe('"é"');
    });

    it("sends no content type without a jsonBody", async () => {
      const adapter = await startMockAdapter("ret=OK");

      await transportTo({ host: adapter.host }).send(BASIC_INFO);

      expect(adapter.received[0]?.headers["content-type"]).toBeUndefined();
    });

    it("ignores a trailing slash on the host", async () => {
      const adapter = await startMockAdapter("ret=OK");

      await transportTo({ host: `${adapter.host}/` }).send(BASIC_INFO);

      expect(adapter.received[0]?.url).toBe("/common/basic_info");
    });

    it("throws a DaikinError with the adapter's status when it is not 2xx", async () => {
      const adapter = await startMockAdapter((response) => {
        response.statusCode = 403;
        response.end();
      });

      const error = await transportTo({ host: adapter.host })
        .send(BASIC_INFO)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DaikinError);
      expect(error).not.toBeInstanceOf(DaikinConnectionError);
      expect(error).toMatchObject({ httpStatusCode: 403 });
    });

    it("throws a DaikinError with status 101 when the adapter switches protocols", async () => {
      const host = await startRawServer((socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n",
        );
      });

      await expect(
        transportTo({ host }).send(BASIC_INFO),
      ).rejects.toMatchObject({ httpStatusCode: 101 });
    });

    it.each(["close", "keep-alive"])(
      "returns a complete reply that stray bytes follow, with Connection: %s",
      async (connection) => {
        const host = await startRawServer((socket) => {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: ${connection}\r\n\r\nret=OKstray`,
          );
        });

        await expect(transportTo({ host }).send(BASIC_INFO)).resolves.toBe(
          "ret=OK",
        );
      },
    );

    it("fails every queued request when the connection times out", async () => {
      // It accepts the connection and never answers the TLS handshake.
      const host = await startRawServer(() => {});
      const transport = transportTo({
        host,
        usesHttps: true,
        timeoutInMs: 500,
      });
      const startedAt = Date.now();

      const errors = await Promise.all(
        [1, 2, 3].map(() =>
          transport.send(BASIC_INFO).catch((caught: unknown) => caught),
        ),
      );

      expect(Date.now() - startedAt).toBeLessThan(950);
      for (const error of errors) {
        expect(error).toMatchObject({ httpStatusCode: 504 });
      }
    });

    it("throws a DaikinConnectionError when the adapter drops the connection", async () => {
      const adapter = await startMockAdapter((response) => {
        response.socket?.destroy();
      });

      await expect(
        transportTo({ host: adapter.host }).send(BASIC_INFO),
      ).rejects.toBeInstanceOf(DaikinConnectionError);
    });

    it("throws a DaikinConnectionError when the adapter refuses the connection", async () => {
      const host = await refusingHost();

      await expect(
        transportTo({ host }).send(BASIC_INFO),
      ).rejects.toBeInstanceOf(DaikinConnectionError);
    });

    it("throws a DaikinError with status 504 when the adapter does not answer within timeoutInMs", async () => {
      const adapter = await startMockAdapter(() => {
        /* never answers */
      });

      const error = await transportTo({ host: adapter.host, timeoutInMs: 100 })
        .send(BASIC_INFO)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DaikinError);
      expect(error).not.toBeInstanceOf(DaikinConnectionError);
      expect(error).toMatchObject({ httpStatusCode: 504 });
    });

    it("throws a DaikinError with status 504 when the reply's body stops arriving", async () => {
      const adapter = await startMockAdapter((response) => {
        response.write("ret=");
      });

      const error = await transportTo({ host: adapter.host, timeoutInMs: 100 })
        .send(BASIC_INFO)
        .catch((caught: unknown) => caught);

      expect(error).not.toBeInstanceOf(DaikinConnectionError);
      expect(error).toMatchObject({ httpStatusCode: 504 });
    });

    it("throws a DaikinConnectionError when the adapter drops the connection during the reply's body", async () => {
      const adapter = await startMockAdapter((response) => {
        response.write("ret=", () => response.socket?.destroy());
      });

      await expect(
        transportTo({ host: adapter.host }).send(BASIC_INFO),
      ).rejects.toBeInstanceOf(DaikinConnectionError);
    });

    it("throws an Error without sending once disposed", async () => {
      const adapter = await startMockAdapter("ret=OK");
      const transport = transportTo({ host: adapter.host });
      await transport.dispose();

      const error = await transport
        .send(BASIC_INFO)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DaikinError);
      expect(error).toMatchObject({
        message:
          "Daikin request to /common/basic_info was not sent: the connection was disposed",
      });
      expect(adapter.received).toHaveLength(0);
    });
  });

  describe("dispose", () => {
    it("lets a request already sent have its reply", async () => {
      const adapter = await startMockAdapter((response) => {
        setTimeout(() => response.end("ret=OK"), 50);
      });
      const transport = transportTo({ host: adapter.host });

      const reply = transport.send(BASIC_INFO);
      await vi.waitFor(() => expect(adapter.received).toHaveLength(1));
      await transport.dispose();

      await expect(reply).resolves.toBe("ret=OK");
    });

    it("resolves when called a second time", async () => {
      const transport = transportTo({ host: "192.0.2.1" });

      await transport.dispose();

      await expect(transport.dispose()).resolves.toBeUndefined();
    });
  });

  describe("send over HTTPS", () => {
    it("accepts a certificate it cannot verify when given no CA", async () => {
      const adapter = await startMockAdapter("ret=OK", { usesHttps: true });

      await expect(
        transportTo({ host: adapter.host, usesHttps: true }).send(BASIC_INFO),
      ).resolves.toBe("ret=OK");
    });

    it("verifies the chain, not the hostname, when given a CA", async () => {
      const adapter = await startMockAdapter("ret=OK", { usesHttps: true });

      await expect(
        transportTo({
          host: adapter.host,
          usesHttps: true,
          tls: { ca: TEST_CA },
        }).send(BASIC_INFO),
      ).resolves.toBe("ret=OK");
    });

    it("throws a DaikinError with status 504 for a certificate the given CA did not issue", async () => {
      const adapter = await startMockAdapter("ret=OK", { usesHttps: true });

      const error = await transportTo({
        host: adapter.host,
        usesHttps: true,
        tls: { ca: UNRELATED_CA },
      })
        .send(BASIC_INFO)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DaikinError);
      expect(error).not.toBeInstanceOf(DaikinConnectionError);
      expect(error).toMatchObject({ httpStatusCode: 504 });
      expect(adapter.received).toEqual([]);
    });
  });
});

describe("withRetry", () => {
  const dropped = new DaikinConnectionError("closed");

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns the first result without running the operation again", async () => {
    const operation = vi.fn().mockResolvedValue("ret=OK");

    await expect(withRetry(operation)).resolves.toBe("ret=OK");

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("runs the operation again after a DaikinConnectionError", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(dropped)
      .mockRejectedValueOnce(dropped)
      .mockResolvedValue("ret=OK");

    const result = withRetry(operation);
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBe("ret=OK");
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("retries at once, then after 50, 100, 200 and 400 ms", async () => {
    const startedAt = Date.now();
    const attemptTimesInMs: number[] = [];
    const operation = vi.fn(async () => {
      attemptTimesInMs.push(Date.now() - startedAt);
      throw dropped;
    });

    const result = withRetry(operation).catch((caught: unknown) => caught);
    await vi.runAllTimersAsync();
    await result;

    expect(attemptTimesInMs).toEqual([0, 0, 50, 150, 350, 750]);
  });

  it("throws the DaikinConnectionError of the sixth attempt", async () => {
    const last = new DaikinConnectionError("closed for the sixth time");
    const operation = vi.fn().mockRejectedValue(last);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      operation.mockRejectedValueOnce(dropped);
    }

    const result = withRetry(operation).catch((caught: unknown) => caught);
    await vi.runAllTimersAsync();

    expect(await result).toBe(last);
    expect(operation).toHaveBeenCalledTimes(6);
  });

  it("throws any other error at once", async () => {
    const timedOut = new DaikinError("timed out", 504);
    const operation = vi.fn().mockRejectedValue(timedOut);

    await expect(withRetry(operation)).rejects.toBe(timedOut);

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("retries once after each of delaysInMs", async () => {
    const startedAt = Date.now();
    const attemptTimesInMs: number[] = [];
    const operation = vi.fn(async () => {
      attemptTimesInMs.push(Date.now() - startedAt);
      throw dropped;
    });

    const result = withRetry(operation, { delaysInMs: [10, 1000] }).catch(
      (caught: unknown) => caught,
    );
    await vi.runAllTimersAsync();
    await result;

    expect(attemptTimesInMs).toEqual([0, 10, 1010]);
  });

  it("runs the operation once when delaysInMs is empty", async () => {
    const operation = vi.fn().mockRejectedValue(dropped);

    await expect(withRetry(operation, { delaysInMs: [] })).rejects.toBe(
      dropped,
    );

    expect(operation).toHaveBeenCalledTimes(1);
  });
});
