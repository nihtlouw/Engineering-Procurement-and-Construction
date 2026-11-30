import { z } from "zod";
import { ApiError, errorResponse } from "@/lib/auth";
import { assertToken, applyOnly, getStatus, resetAndApply } from "@/modules/system/setup";
import { publicRoute } from "@/shared/auth/route";

/**
 * Menjalankan migrasi dari BROWSER — tanpa terminal, tanpa tempel SQL.
 *
 * Dua mode:
 * - `mode: "apply"`  : hanya menerapkan migrasi (aman untuk skema modern);
 * - `mode: "reset"`  : HAPUS seluruh skema lalu bangun ulang. Wajib `confirm: "RESET"`.
 *
 * Seluruhnya berjalan dalam SATU transaksi: bila gagal di tengah, tidak ada
 * yang berubah (berbeda dari menempel dua berkas terpisah di SQL Editor).
 *
 * Kenapa reset harus ada: database dengan skema lama tidak pernah bisa
 * dimigrasi karena kolom seperti `projects.stage` tidak pernah dibuat oleh
 * rantai migrasi mana pun (terverifikasi).
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const schema = z.object({
  mode: z.enum(["apply", "reset"]),
  confirm: z.string().max(20).optional(),
});

async function POSTHandler(request: Request) {
  try {
    assertToken(request.headers.get("x-setup-token"));
    const body = schema.parse(await request.json());
    const before = await getStatus();
    if (body.mode === "reset" && !before.enabled) {
      throw new ApiError("SETUP_DISABLED", "Setup dimatikan.", 503);
    }
    const result = body.mode === "reset"
      ? await resetAndApply(body.confirm ?? "")
      : await applyOnly();
    return Response.json({
      data: {
        mode: body.mode,
        tables: result.tables,
        files: result.files.length,
        // Status setelah aksi, supaya UI tidak perlu tebak-tebakan.
        status: await getStatus(),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = publicRoute(POSTHandler);
