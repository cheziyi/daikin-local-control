import * as http from "node:http";
import * as https from "node:https";
import type { Socket } from "node:net";
import type { DaikinAuthentication } from "./authentication.js";
import { encodeTerminalUuid } from "./codecs/credentials.js";
import { DaikinConnectionError, DaikinError } from "./error.js";

export interface DaikinRequestOptions {
  /** Retry a refused or dropped connection. Defaults to true. Pass false for a
   * request that is not safe to repeat. */
  retry?: boolean;
}

export interface DaikinRetryOptions {
  /** How long, in milliseconds, to wait before each retry, so its length is
   * how many times a request is retried. Defaults to 0, 50, 100, 200 and 400:
   * see DESIGN.md#retries. Pass an empty array to never retry. */
  delaysInMs?: number[];
}

const DEFAULT_RETRY_DELAYS_IN_MS = [0, 50, 100, 200, 400];

/** Runs `operation` again each time it throws a `DaikinConnectionError`, once
 * for each of `delaysInMs`, and throws any other error at once: see
 * DESIGN.md#retries. */
export async function withRetry<ResultT>(
  operation: () => Promise<ResultT>,
  { delaysInMs = DEFAULT_RETRY_DELAYS_IN_MS }: DaikinRetryOptions = {},
): Promise<ResultT> {
  for (const delayInMs of delaysInMs) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof DaikinConnectionError)) {
        throw error;
      }
    }
    await sleep(delayInMs);
  }
  return operation();
}

function sleep(delayInMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayInMs));
}

const JSON_CONTENT_HEADERS = {
  "Content-Type": "application/json",
};

const DEFAULT_TIMEOUT_IN_MS = 10_000;

// An agent keeps an idle connection until the adapter closes it, and a request
// sent just as it does fails. `reboot()` is not retried, so close it first.
const IDLE_CONNECTION_TIMEOUT_IN_MS = 4_000;

// The codes for a refused, reset or closed connection. Every other failure,
// such as a timeout or a TLS error, is not one.
const CONNECTION_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
]);

export interface DaikinRequest {
  method: "GET" | "POST" | "PUT";
  /** From the leading `/`, without a query string. */
  path: string;
  /** Unencoded: `send` percent-encodes each key and value. */
  query?: Record<string, string>;
  /** JSON body for DSIOT writes. Classic uses `query` only. */
  jsonBody?: unknown;
}

export interface DaikinTransportOptions {
  /** With `:port` when the adapter announces one. */
  host: string;
  /** Whether the adapter speaks HTTPS, as a Marvell adapter in secure mode
   * does. Defaults to false. */
  usesHttps?: boolean;
  /** The terminal uuid, sent as `X-Daikin-uuid` on every call: 32 lowercase
   * hexadecimal digits, a UUID without its dashes. Without one the header is
   * left out, as an Airbase adapter takes it. */
  terminalUuid?: string;
  /** What each request carries for the local password. Defaults to none: no
   * request carries one. */
  authentication?: DaikinAuthentication;
  /** How long, in milliseconds, to wait for each of the connection, the
   * reply's headers and the reply's body before `send` throws a
   * `DaikinError` with status 504. Defaults to 10000. */
  timeoutInMs?: number;
  /** HTTPS adapters only. Defaults to none: see `DaikinTlsOptions.ca`. */
  tls?: DaikinTlsOptions;
}

/** An HTTPS adapter presents a certificate chaining to Daikin's own CA, which
 * this package cannot ship. So by default the certificate is not verified at
 * all; supplying the CA turns chain verification on. */
export interface DaikinTlsOptions {
  /** Daikin's CA certificate (PEM). The chain is then verified against it, but
   * not the hostname: the adapter's certificate doesn't name its LAN address.
   * Defaults to none: the certificate is not verified. */
  ca?: string | Buffer;
}

/** The HTTP connection to one adapter. It builds each URL from `host` and
 * `usesHttps`, attaches the uuid header and whatever the
 * `DaikinAuthentication` contributes, and returns the reply's body as text for
 * a codec to parse.
 *
 * It holds one connection per adapter, so requests queue rather than run in
 * parallel: these small embedded servers are best talked to one request at a
 * time. It sends through `node:http`: see DESIGN.md#http-client. */
export class DaikinTransport {
  private readonly origin: URL;
  private readonly agent: http.Agent;
  private readonly timeoutInMs: number;
  private readonly pendingReplies = new Set<Promise<string>>();
  /** Fails each request still waiting for the connection. */
  private readonly queuedFailures = new Set<(error: Error) => void>();
  private connectedSocket: Socket | undefined;
  private readonly terminalUuidHeaders: Record<string, string>;
  private disposal: Promise<void> | undefined;

  /** Call `dispose` when done with the adapter. It throws an `Error` when
   * `options.terminalUuid` is not in the form
   * `DaikinTransportOptions.terminalUuid` describes, or when `options.host`
   * carries a path. */
  constructor(private readonly options: DaikinTransportOptions) {
    this.terminalUuidHeaders =
      options.terminalUuid === undefined
        ? {}
        : encodeTerminalUuid(options.terminalUuid);

    const scheme = options.usesHttps ? "https" : "http";
    this.origin = new URL(`${scheme}://${options.host.replace(/\/+$/, "")}`);
    if (this.origin.href !== `${this.origin.origin}/`) {
      throw new Error(
        `The host must be an address with an optional port: ${options.host}`,
      );
    }
    this.timeoutInMs = options.timeoutInMs ?? DEFAULT_TIMEOUT_IN_MS;

    const agentOptions = {
      keepAlive: true,
      maxSockets: 1,
      timeout: IDLE_CONNECTION_TIMEOUT_IN_MS,
    };
    this.agent = options.usesHttps
      ? new https.Agent({ ...agentOptions, ...tlsConnectOptions(options.tls) })
      : new http.Agent(agentOptions);
  }

  /** Sends one request and returns the reply's body as text. It never retries:
   * wrap the call in `withRetry` for that.
   *
   * It throws a `DaikinConnectionError` when the adapter refuses, resets or
   * closes the connection, and a `DaikinError` with status 504 when the
   * request fails to complete any other way, such as a timeout or a TLS
   * error. A reply whose status is not 2xx makes it throw a `DaikinError`
   * with that status. Once `dispose` has been called, it throws an `Error`
   * without sending. */
  async send(request: DaikinRequest): Promise<string> {
    if (this.disposal !== undefined) {
      throw new Error(
        `Daikin request to ${request.path} was not sent: the connection was disposed`,
      );
    }
    const reply = this.sendAndCheck(request);
    this.pendingReplies.add(reply);
    try {
      return await reply;
    } finally {
      this.pendingReplies.delete(reply);
    }
  }

  private async sendAndCheck(request: DaikinRequest): Promise<string> {
    const authenticationQuery =
      (await this.options.authentication?.query()) ?? {};
    // Not URLSearchParams: it writes a space as `+`, and the adapter expects
    // `%20` (e.g. `method=home%20only`).
    const query = Object.entries({ ...request.query, ...authenticationQuery })
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
      )
      .join("&");

    const body =
      request.jsonBody !== undefined
        ? JSON.stringify(request.jsonBody)
        : undefined;
    const headers: Record<string, string> = {
      ...this.terminalUuidHeaders,
      ...((await this.options.authentication?.headers()) ?? {}),
      // Node sends the body of a GET without a length unless given one.
      ...(body !== undefined
        ? {
            ...JSON_CONTENT_HEADERS,
            "Content-Length": String(Buffer.byteLength(body)),
          }
        : {}),
    };

    let reply: { statusCode: number; body: string };
    try {
      reply = await this.exchange(
        {
          method: request.method,
          path: query ? `${request.path}?${query}` : request.path,
          headers,
        },
        body,
      );
    } catch (error) {
      const message = `Daikin request to ${request.path} did not complete: ${String(error)}`;
      if (
        CONNECTION_FAILURE_CODES.has(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        throw new DaikinConnectionError(message);
      }
      throw new DaikinError(message, 504);
    }

    if (reply.statusCode < 200 || reply.statusCode >= 300) {
      // The classic protocol signals logical failures in the body with HTTP 200,
      // so an HTTP error here is a transport-level one.
      throw new DaikinError(
        `Daikin request to ${request.path} failed`,
        reply.statusCode,
      );
    }
    return reply.body;
  }

  private exchange(
    options: http.RequestOptions,
    body: string | undefined,
  ): Promise<{ statusCode: number; body: string }> {
    const { request: startRequest } = this.options.usesHttps ? https : http;
    return new Promise((resolve, reject) => {
      const request = startRequest(this.origin, {
        ...options,
        agent: this.agent,
      });
      let response: http.IncomingMessage | undefined;
      let timer: NodeJS.Timeout | undefined;

      const succeed = (statusCode: number, replyBody: string) => {
        clearTimeout(timer);
        resolve({ statusCode, body: replyBody });
      };
      const fail = (error: unknown) => {
        clearTimeout(timer);
        this.queuedFailures.delete(fail);
        // Before `destroy`, which fails the request with ECONNRESET, the code
        // of a connection the adapter dropped.
        reject(error);
        request.destroy();
      };
      const restartTimer = () => {
        clearTimeout(timer);
        if (this.timeoutInMs === 0) {
          return;
        }
        timer = setTimeout(() => {
          const error = new Error(`No answer within ${this.timeoutInMs} ms`);
          if (request.socket !== this.connectedSocket) {
            for (const failQueued of [...this.queuedFailures]) {
              failQueued(error);
            }
          }
          fail(error);
        }, this.timeoutInMs);
      };

      this.queuedFailures.add(fail);
      request.on("socket", (socket) => {
        this.queuedFailures.delete(fail);
        if (request.destroyed) {
          return;
        }
        restartTimer();
        if (socket !== this.connectedSocket) {
          socket.once(
            this.options.usesHttps ? "secureConnect" : "connect",
            () => {
              this.connectedSocket = socket;
              restartTimer();
            },
          );
        }
      });
      request.on("error", (error) => {
        // Bytes after a complete reply fail the request, but not the reply.
        if (!response?.complete) {
          fail(error);
        }
      });
      // Without a listener, a 101 reply settles nothing.
      request.on("upgrade", ({ statusCode }, socket) => {
        socket.destroy();
        succeed(statusCode ?? 0, "");
      });
      request.on("response", (received) => {
        response = received;
        restartTimer();
        let replyBody = "";
        received.setEncoding("utf8");
        received.on("data", (chunk: string) => {
          replyBody += chunk;
          restartTimer();
        });
        received.on("end", () => succeed(received.statusCode ?? 0, replyBody));
        received.on("error", fail);
      });
      request.end(body);
    });
  }

  /** Close the connection to the adapter, once every request already sent has
   * its reply. `await using` calls it at the end of the scope. A second call
   * resolves once the first has closed it. */
  async dispose(): Promise<void> {
    this.disposal ??= this.closeAfterPendingReplies();
    await this.disposal;
  }

  private async closeAfterPendingReplies(): Promise<void> {
    await Promise.allSettled(this.pendingReplies);
    this.agent.destroy();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}

function tlsConnectOptions(tls: DaikinTlsOptions | undefined) {
  return tls?.ca === undefined
    ? { rejectUnauthorized: false }
    : { ca: tls.ca, checkServerIdentity: () => undefined };
}
