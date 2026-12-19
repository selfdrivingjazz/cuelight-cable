/** Combine an owner's lifetime with a deadline or a second lifetime, even
 * on WebViews without AbortSignal.any. Detach on success as well as abort:
 * a single guide session can make thousands of long polls. */
export async function withCancellation<T>(owner: AbortSignal, limit: number | AbortSignal,
  run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const other = typeof limit === "number" ? undefined : limit;
  let timer: number | undefined;
  try {
    if (owner.aborted || other?.aborted) throw new DOMException("Aborted", "AbortError");
    owner.addEventListener("abort", abort);
    other?.addEventListener("abort", abort);
    if (typeof limit === "number") timer = window.setTimeout(abort, limit);
    return await run(controller.signal);
  } finally {
    owner.removeEventListener("abort", abort);
    other?.removeEventListener("abort", abort);
    window.clearTimeout(timer);
  }
}
