import { NextResponse } from "next/server";
import { adminRequestIsAuthenticated } from "@/lib/admin-auth";
import { ProxyConfigurationError, proxyConfigurationUnavailable, requestHasSameOrigin } from "@/lib/request-security";
import { extendTransferForAdmin, removeTransferFolder } from "@/lib/storage";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ folderName: string }> };

export async function PATCH(request: Request, context: Context) {
  const headers = { "Cache-Control": "no-store" };
  try {
    if (!requestHasSameOrigin(request)) {
      return NextResponse.json({ error: "Anfrage nicht erlaubt." }, { status: 403, headers });
    }
  } catch (error) {
    if (error instanceof ProxyConfigurationError) return proxyConfigurationUnavailable();
    throw error;
  }
  if (!adminRequestIsAuthenticated(request)) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401, headers });
  }
  const { folderName } = await context.params;
  if (!/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/.test(folderName)) {
    return NextResponse.json({ error: "Ungültige Freigabe." }, { status: 400, headers });
  }
  let expiresAt: unknown;
  try {
    ({ expiresAt } = await request.json());
  } catch {
    return NextResponse.json({ error: "Ungültige Anfrage." }, { status: 400, headers });
  }
  if (typeof expiresAt !== "string" || expiresAt.length > 40 || !Number.isFinite(Date.parse(expiresAt))) {
    return NextResponse.json({ error: "Ungültiges Ablaufdatum." }, { status: 400, headers });
  }
  try {
    const result = await extendTransferForAdmin(folderName, expiresAt);
    if (result.status !== 200) {
      const error = result.status === 409 ? "Freigabe wurde bereits geändert. Bitte aktualisieren."
        : result.status === 410 ? "Die Aufbewahrungsfrist ist abgelaufen."
          : "Freigabe nicht mehr vorhanden.";
      return NextResponse.json({ error }, { status: result.status, headers });
    }
    return NextResponse.json({ expiresAt: result.expiresAt }, { headers });
  } catch {
    return NextResponse.json({ error: "Verlängern fehlgeschlagen. Bitte aktualisieren und erneut versuchen." }, { status: 503, headers });
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    if (!requestHasSameOrigin(request)) {
      return NextResponse.json({ error: "Anfrage nicht erlaubt." }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
  } catch (error) {
    if (error instanceof ProxyConfigurationError) {
      return proxyConfigurationUnavailable();
    }
    throw error;
  }
  if (!adminRequestIsAuthenticated(request)) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }
  const { folderName } = await context.params;
  try {
    await removeTransferFolder(folderName);
    return NextResponse.json({ deleted: true });
  } catch {
    return NextResponse.json({ error: "Die Freigabe konnte nicht gelöscht werden." }, { status: 400 });
  }
}
