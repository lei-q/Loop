const origin = process.argv[2];
if (!origin || new URL(origin).protocol !== "https:") throw new Error("usage: healthcheck.ts https://cloud.example.com");
const health = await fetch(origin + "/health", { redirect: "error" });
if (health.status !== 200) throw new Error("health returned " + health.status);
const pull = await fetch(origin + "/v1/evolution/bundles?installationId=anon-000000000000000000000000&clientVersion=0.0.0&engineMajor=0", { redirect: "error" });
if (pull.status !== 401) throw new Error("gateway auth returned " + pull.status);
console.log(JSON.stringify({ ok: true, health: health.status, unauthenticatedPull: pull.status }));
