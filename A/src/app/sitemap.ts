import type { MetadataRoute } from "next";

/**
 * lastModified policy (Google only trusts <lastmod> when it is consistently accurate):
 * - Static pages: real date of the last content change. Bump it when the page content changes.
 * - DB-driven pages (/, /arhiva-lucrari, /status): omitted, since there is no reliable
 *   per-page change date and a fake "now" on every request teaches Google to ignore lastmod.
 * changeFrequency/priority are omitted: Google ignores both.
 */
const STATIC_LAST_MODIFIED = {
  "/formular-230": "2026-11-09",
  "/confidentialitate": "2026-11-09",
  "/termeni": "2026-11-09",
  "/cookies": "2026-11-20",
} as const;

const DYNAMIC_ROUTES = ["/", "/arhiva-lucrari", "/status"] as const;

export default function sitemap(): MetadataRoute.Sitemap {
  const rawBaseUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://www.viziuneurbanaploiesti.ro";
  const baseUrl = rawBaseUrl.replace("://viziuneurbanaploiesti.ro", "://www.viziuneurbanaploiesti.ro").replace(/\/$/, "");

  return [
    ...DYNAMIC_ROUTES.map((route) => ({ url: `${baseUrl}${route}` })),
    ...Object.entries(STATIC_LAST_MODIFIED).map(([route, date]) => ({
      url: `${baseUrl}${route}`,
      lastModified: new Date(`${date}T00:00:00Z`),
    })),
  ];
}
