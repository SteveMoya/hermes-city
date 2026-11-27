// robots.txt generado en el build: la vista pública se indexa y el sprite lab no.
// `User-agent: *` con Allow ya cubre a GPTBot, ClaudeBot, PerplexityBot y compañía; nombrarlos
// solo añadiría grupos redundantes (un grupo con nombre reemplaza al comodín para ese bot).
import type { APIRoute } from "astro";
import { SITE_URL } from "../lib/site";

export const GET: APIRoute = () => {
  const lines = [
    "# agents.city — vista pública indexable; /debug es solo de desarrollo.",
    "User-agent: *",
    "Allow: /",
    "Disallow: /debug",
    "Disallow: /debug/",
    "",
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    "",
  ];
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
