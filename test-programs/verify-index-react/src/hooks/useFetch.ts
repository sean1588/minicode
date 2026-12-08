import { useEffect, useState } from "react";

export function useFetch<T>(url: string): { data: T | null; loading: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    fetch(url)
      .then((res) => res.json() as Promise<T>)
      .then((json) => {
        if (!cancelled) setData(json);
      })
      .finally(() => setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [url]);
  return { data, loading };
}
