/**
 * `fetch` with a time limit on the whole request.
 *
 * An abort signal alone is not a limit in the extension host: VS Code's patched `fetch`
 * resolves the proxy and loads the system certificates before it looks at the signal, so a
 * hang there would never end. The limit also covers reading the body.
 */
export interface TextResponse {
  status: number;
  headers: Headers;
  text: string;
}

export async function fetchText(url: string, init: RequestInit, timeoutMs: number): Promise<TextResponse> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Request timed out after ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  const request = async (): Promise<TextResponse> => {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  try {
    return await Promise.race([request(), timeout]);
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}
