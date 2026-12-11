export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export function showError(message: string | null) {
  $("error").hidden = !message;
  $("error").querySelector("span")!.textContent = message;
}

export async function request(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new Error(body?.error ?? `エラーが発生しました (${res.status})`);
}

export const post = (url: string, body: unknown, signal?: AbortSignal) =>
  request(url, { method: "POST", body: JSON.stringify(body), signal });

export async function guard(fn: () => Promise<void>) {
  try {
    showError(null);
    await fn();
  } catch (e) {
    if ((e as Error).name !== "AbortError") showError((e as Error).message);
  }
}

declare global {
  interface Window {
    /** アプリの窓で開いているときだけある（src/window.ts） */
    native?: {
      (method: "open"): Promise<string | null>;
      (method: "save", besides: string | null, name: string): Promise<string | null>;
      (method: "unsaved", value: boolean): Promise<null>;
    };
  }
}
