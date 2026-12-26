/**
 * 接口客户端：同源 /api，Cookie 鉴权。错误统一成 ApiError（带服务端给的中文说明）。
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const send = () =>
    fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // CF 冷启动先从 D1/R2 恢复两库。只有网关明确标注的未就绪 GET 可以等待，不重放写操作。
  let res = await send();
  for (
    let i = 0;
    method === "GET" &&
    i < 18 &&
    res.status === 503 &&
    res.headers.get("x-ivan-recovering") === "1";
    i++
  ) {
    await res.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 5000));
    res = await send();
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg =
      (data as { error?: string; errors?: string[] })?.error ??
      (data as { errors?: string[] })?.errors?.join("；") ??
      `请求失败（${res.status}）`;
    if (
      res.status === 401 &&
      !location.pathname.startsWith("/login") &&
      !location.pathname.startsWith("/register")
    ) {
      location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    }
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body ?? {}),
  del: <T>(path: string) => request<T>("DELETE", path),
};
