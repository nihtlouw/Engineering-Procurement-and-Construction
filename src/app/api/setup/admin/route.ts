import { z } from "zod";
import { errorResponse } from "@/lib/auth";
import { assertToken, ensureAdmin, getStatus } from "@/modules/system/setup";
import { passwordSchema } from "@/modules/companies/validation";
import { publicRoute } from "@/shared/auth/route";

/**
 * Membuat akun ADMIN pertama dari browser.
 *
 * Password divalidasi dengan aturan yang SAMA dengan jalur lain (12 karakter +
 * campuran). Password tidak pernah dikembalikan oleh server dan tidak disimpan
 * dalam bentuk terbaca.
 */
export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().email("Format email tidak valid.").max(200),
  name: z.string().min(2, "Nama minimal 2 karakter.").max(120),
  password: passwordSchema,
  companyName: z.string().min(2, "Nama perusahaan minimal 2 karakter.").max(120).default("Perusahaan Saya"),
  companySlug: z.string().min(2).max(60).regex(/^[a-z0-9-]+$/, "Slug hanya huruf kecil, angka, dan strip.").default("perusahaan"),
  seedDemo: z.boolean().default(false),
});

async function POSTHandler(request: Request) {
  try {
    assertToken(request.headers.get("x-setup-token"));
    const body = schema.parse(await request.json());
    const result = await ensureAdmin(body);
    return Response.json({ data: { ...result, status: await getStatus() } });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = publicRoute(POSTHandler);
