// Harness rulat într-un subproces cu NODE_ENV=production (vezi security-followup.test.mjs).
// Zero rețea: `fetch` global este înlocuit cu un stub înainte de importul oricărui modul.
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const fetchCalls = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  fetchCalls.push(new URL(url).host);
  return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
};

const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const ORIGIN = "https://www.viziuneurbanaploiesti.ro";
const sameOriginHeaders = {
  host: "www.viziuneurbanaploiesti.ro",
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};

const out = { imported: [], errors: [] };

for (const route of [
  "readyz",
  "healthz",
  "formular-230",
  "audit-request",
  "donation",
  "partner-application",
  "public/data",
]) {
  try {
    await imp(`src/app/api/${route}/route.ts`);
    out.imported.push(route);
  } catch (err) {
    out.errors.push(`${route}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const readyz = await imp("src/app/api/readyz/route.ts");
const readyRes = await readyz.GET(new Request(`${ORIGIN}/api/readyz`));
out.readyz = { status: readyRes.status, body: await readyRes.json() };

const healthz = await imp("src/app/api/healthz/route.ts");
out.healthz = { status: (await healthz.GET(new Request(`${ORIGIN}/api/healthz`))).status };

// Rutele publice de formular execută handler-ul (Zod respinge corpul incomplet => 400, nu 500 de boot).
for (const route of ["formular-230", "audit-request", "donation", "partner-application"]) {
  const mod = await imp(`src/app/api/${route}/route.ts`);
  const res = await mod.POST(
    new Request(`${ORIGIN}/api/${route}`, {
      method: "POST",
      headers: sameOriginHeaders,
      body: JSON.stringify({ unexpected: true }),
    })
  );
  out[`post:${route}`] = res.status;
}

const auth = await imp("src/app/api/admin/auth/route.ts");
const loginRes = await auth.POST(
  new Request(`${ORIGIN}/api/admin/auth`, {
    method: "POST",
    headers: sameOriginHeaders,
    body: JSON.stringify({ action: "login", password: process.env.HARNESS_LOGIN_ATTEMPT || "x" }),
  })
);
const loginBody = await loginRes.json();
out.adminLogin = {
  status: loginRes.status,
  hasCookie: Boolean(loginRes.headers.get("set-cookie")),
  error: loginBody.error || null,
};

const authLib = await imp("src/lib/auth.ts");
try {
  authLib.createSessionToken();
  out.createSessionToken = "issued";
} catch {
  out.createSessionToken = "refused";
}
out.verifyAdminPassword = authLib.verifyAdminPassword(process.env.HARNESS_LOGIN_ATTEMPT || "x");

const data = await imp("src/app/api/admin/data/route.ts");
out.adminDataGet = (await data.GET(new Request(`${ORIGIN}/api/admin/data`))).status;

out.fetchHosts = [...new Set(fetchCalls)];
console.log(`HARNESS_RESULT ${JSON.stringify(out)}`);
