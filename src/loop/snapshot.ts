// Read-only queries share their in-flight result until the dashboard receives a new
// snapshot. Keep only the latest argument per query, e.g. the visible calendar week.
export function snapshotReader<T, A = void>(load: (arg: A) => Promise<T>) {
  const cache = new WeakMap<object, { arg: A; request: Promise<T> }>();
  return (snapshot: object | null, arg: A): Promise<T> => {
    if (!snapshot) return load(arg);
    const hit = cache.get(snapshot);
    if (hit && hit.arg === arg) return hit.request;
    const request = load(arg);
    cache.set(snapshot, { arg, request });
    request.catch(() => {
      if (cache.get(snapshot)?.request === request) cache.delete(snapshot);
    });
    return request;
  };
}
