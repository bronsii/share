import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { cleanupTransfersAtRoot, EXPIRED_TRANSFER_RETENTION_MS } from "../lib/storage-cleanup.mjs";
import { startNextTestServer, workRoot } from "./next-test-server.mjs";

const DAY = 24 * 60 * 60 * 1000;

test("Admin extends active and retained expired shares without changing files or losing counters", async (context) => {
  await mkdir(workRoot, { recursive: true });
  const sharedRoot = await mkdtemp(path.join(workRoot, "admin-extension-"));
  const secret = randomBytes(32).toString("hex");
  const proxySecret = randomBytes(32).toString("hex");
  const now = Date.now();
  async function fixture(index, expiry) {
    const folderName = `2026-12-01_10-00-0${index}-000`;
    const id = `${folderName}--${"a".repeat(32)}`;
    const file = { id: "b".repeat(32), name: "ciphertext.bin", storedName: "ciphertext.bin", size: 4, type: "application/octet-stream", downloads: 2 };
    const manifest = { id, folderName, createdAt: new Date(now - 8 * DAY).toISOString(), expiresAt: new Date(expiry).toISOString(), files: [file], message: "", views: 3, downloads: 2, managementTokenHash: "unchanged", encryption: { version: 1, metadata: "opaque", chunkSize: 1024 } };
    await mkdir(path.join(sharedRoot, folderName));
    await writeFile(path.join(sharedRoot, folderName, "manifest.json"), JSON.stringify(manifest));
    await writeFile(path.join(sharedRoot, folderName, file.storedName), "data");
    return manifest;
  }
  const active = await fixture(0, now + DAY);
  const expired = await fixture(1, now - DAY);
  const tooOld = await fixture(2, now - EXPIRED_TRANSFER_RETENTION_MS - 1000);
  const { request, baseUrl } = await startNextTestServer(context, {
    env: { SHARED_ROOT: sharedRoot, SHARE_ADMIN_SESSION_SECRET: secret, SHARE_PROXY_SECRET: proxySecret },
    cleanup: () => rm(sharedRoot, { recursive: true, force: true }),
  });
  const payload = `${Math.floor(Date.now() / 1000) + 3600}.extension-test`;
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  const proxyHeaders = { "x-share-proxy-secret": proxySecret, "x-share-client-ip": "203.0.113.10" };
  const headers = { ...proxyHeaders, Cookie: `__Host-share_admin_session=${payload}.${signature}`, Origin: baseUrl, "Content-Type": "application/json" };
  const url = (manifest) => `/api/admin/transfers/${manifest.folderName}`;
  const patch = (manifest, extra = {}) => request(url(manifest), { method: "PATCH", headers, body: JSON.stringify({ expiresAt: manifest.expiresAt }), ...extra });
  const readManifest = (manifest) => readFile(path.join(sharedRoot, manifest.folderName, "manifest.json"), "utf8").then(JSON.parse);

  assert.equal((await patch(active, { headers: { ...proxyHeaders, Origin: baseUrl } })).status, 401);
  assert.equal((await patch(active, { headers: { ...headers, Origin: "https://other.invalid" } })).status, 403);
  assert.equal((await patch(active, { body: "null" })).status, 400);
  assert.equal((await patch(active, { body: "{}" })).status, 400);
  assert.equal((await patch({ ...active, folderName: "invalid" })).status, 400);
  assert.equal((await patch({ ...active, folderName: "2026-12-01_10-00-09-000" })).status, 404);
  assert.equal((await patch(tooOld)).status, 410);
  assert.deepEqual(await readManifest(active), active);

  // Expired links remain blocked, even when requested, without deleting their history or files.
  for (const suffix of [expired.files[0].id, "download-all"]) {
    assert.equal((await request(`/api/transfers/${expired.id}/${suffix}`, { headers: proxyHeaders })).status, 410);
  }
  assert.deepEqual(await readManifest(expired), expired);
  await cleanupTransfersAtRoot({ sharedRoot });
  const listing = await (await request("/api/admin/transfers", { headers })).json();
  assert.equal(listing.transfers.find((item) => item.id === expired.id).status, "expired");
  assert.equal(listing.transfers.some((item) => item.id === tooOld.id), false);

  // Concurrent duplicate clicks extend once; concurrent downloads preserve both stats and expiry.
  const responses = await Promise.all([patch(active), patch(active), request(`/api/transfers/${active.id}/${active.files[0].id}`, { headers: proxyHeaders })]);
  assert.deepEqual(responses.slice(0, 2).map((response) => response.status).sort(), [200, 409]);
  assert.equal(await responses[2].text(), "data");
  const updated = await readManifest(active);
  assert.equal(Date.parse(updated.expiresAt), Date.parse(active.expiresAt) + 3 * DAY);
  assert.equal(updated.downloads, 3);
  assert.equal(updated.files[0].downloads, 3);
  assert.equal(updated.views, active.views);
  assert.deepEqual(updated.encryption, active.encryption);
  assert.equal(updated.managementTokenHash, active.managementTokenHash);
  const response = await patch({ ...active, expiresAt: updated.expiresAt });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/u);
  assert.equal(Date.parse((await response.json()).expiresAt), Date.parse(updated.expiresAt) + 3 * DAY);

  const before = Date.now();
  assert.equal((await patch(expired)).status, 200);
  const revived = await readManifest(expired);
  assert.ok(Date.parse(revived.expiresAt) >= before + 3 * DAY);
  assert.ok(Date.parse(revived.expiresAt) <= Date.now() + 3 * DAY);
  assert.equal(await (await request(`/api/transfers/${expired.id}/${expired.files[0].id}`, { headers: proxyHeaders })).text(), "data");
  await cleanupTransfersAtRoot({ sharedRoot });
  assert.equal(await readFile(path.join(sharedRoot, expired.folderName, expired.files[0].storedName), "utf8"), "data");
});
