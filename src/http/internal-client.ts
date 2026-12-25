// Base class for calls to other Unblur services over their /internal routes. Every client used
// to repeat the same fetch, timeout and token code; subclasses now only name their endpoints.
//
// Failures are typed so callers can decide what degrades: ServiceUnavailableError (network,
// timeout, 5xx) usually means "show the page without this part"; HttpStatusError (4xx) is the
// other service saying no.

export class ServiceUnavailableError extends Error {}

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface InternalClientOptions {
  timeoutMs?: number;
  token?: string;
  fetchFn?: typeof fetch;
}

export abstract class InternalHttpClient {
  private readonly timeoutMs: number;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  protected constructor(
    private readonly baseUrl: string,
    options: InternalClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.token = options.token ?? process.env.INTERNAL_SERVICE_TOKEN ?? "";
    this.fetchFn = options.fetchFn ?? fetch;
  }

  protected async getJson<T>(path: string): Promise<T> {
    return this.send<T>("GET", path);
  }

  protected async postJson<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>("POST", path, body);
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.baseUrl) throw new ServiceUnavailableError(`no base url configured for ${path}`);
    let res: Response;
    try {
      res = await this.fetchFn(new URL(path, this.baseUrl), {
        method,
        headers: {
          "x-internal-service-token": this.token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new ServiceUnavailableError(`${method} ${path} failed: ${(err as Error).message}`);
    }
    if (res.status >= 500) throw new ServiceUnavailableError(`${method} ${path} answered ${res.status}`);
    if (!res.ok) throw new HttpStatusError(res.status, `${method} ${path} answered ${res.status}`);
    return (await res.json()) as T;
  }
}
