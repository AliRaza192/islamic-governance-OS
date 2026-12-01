import createMiddleware from "next-intl/middleware";

import { routing } from "@/i18n/routing";

/**
 * Next.js 16 calls this file `proxy.ts` (previously `middleware.ts`).
 * It only negotiates the locale and redirects; it must never perform
 * authentication or authorization decisions.
 */
export default createMiddleware(routing);

export const config = {
  matcher: "/((?!api|trpc|_next|_vercel|.*\\..*).*)",
};
