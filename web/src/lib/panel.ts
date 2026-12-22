/** The panel's own API (/api/…), beside the read API: JSON in, and a write that says what it did. */
export async function panelGet<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path);
  } catch {
    throw new Error("The service did not answer. Check that it is running on this port.");
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || body === null) throw new Error(body?.error ?? `${path} answered ${res.status}`);
  return body;
}

/** A write from this page (the browser sends its Origin, which the panel requires). Resolves with what the panel said. */
export async function panelPost(path: string, body: unknown): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const said = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
    return { ok: res.ok, message: said?.message ?? said?.error ?? `${path} answered ${res.status}` };
  } catch {
    return { ok: false, message: "The service did not answer." };
  }
}
