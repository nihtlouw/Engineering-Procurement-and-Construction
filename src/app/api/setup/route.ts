import { z } from "zod";
import { errorResponse } from "@/lib/auth";
import { assertToken, getStatus } from "@/modules/system/setup";
import { publicRoute } from "@/shared/auth/route";

/**
 * Status setup (GET) — dipakai halaman /setup untuk menampilkan kondisi nyata
 * database: jumlah tabel, migrasi tertunda, apakah skema lama terdeteksi, dan
 * apakah sudah ada akun ADMIN.
 *
 * Endpoint ini memerlukan token karena informasinya sensitif (nama tabel,
 * email admin). Tanpa token: 401.
 */
export const dynamic = "force-dynamic";

function providedToken(request: Request): string | null {
  return request.headers.get("x-setup-token");
}

async function GETHandler(request: Request) {
  try {
    assertToken(providedToken(request));
    return Response.json({ data: await getStatus() });
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = publicRoute(GETHandler);
