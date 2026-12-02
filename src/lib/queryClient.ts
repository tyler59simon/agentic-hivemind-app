import { QueryClient } from "@tanstack/react-query";

/** The one query client of the app: `main.tsx` provides it, and a block drawn in a React root of its own (a Live widget, an embedded
 *  page) provides it again so its queries share the cache and are refreshed with the rest. */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1, staleTime: 30_000 } },
});
