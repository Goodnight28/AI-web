export class ApiError extends Error {
  status: number;
  /** the response body: extra fields beside `error` */
  data?: Record<string, any>;
  constructor(status: number, message: string, data?: Record<string, any>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, url: string, body?: unknown, binary = false, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { 'x-cw': '1' };
  let payload: BodyInit | undefined;
  if (binary) {
    headers['content-type'] = 'application/octet-stream';
    payload = body as BodyInit;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, credentials: 'same-origin', headers, body: payload, signal });
  if (res.status === 401 && !url.startsWith('/api/auth/login')) {
    onUnauthorized();
    throw new ApiError(401, 'unauthorized');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || res.statusText, data);
  return data as T;
}

export const api = {
  delete: <T>(url: string) => request<T>('DELETE', url),
  get: <T>(url: string, signal?: AbortSignal) => request<T>('GET', url, undefined, false, signal),
  post: <T>(url: string, body: unknown = {}, signal?: AbortSignal) => request<T>('POST', url, body, false, signal),
  postBinary: <T>(url: string, body: BodyInit) => request<T>('POST', url, body, true),
};
