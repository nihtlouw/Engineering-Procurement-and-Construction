import { z } from "zod";
import { errorResponse } from "@/lib/auth";
import { inspectProvidedUrl } from "@/modules/system/setup";
import { publicRoute } from "@/shared/auth/route";

/**
 * Menguji connection string Neon TANPA menyimpannya.
 *
 * Gunanya: bila `DATABASE_URL` belum ada di Vercel, halaman setup tidak bisa
 * memeriksa apa pun, dan setiap salah tempel berarti satu siklus redeploy
 * (~2 menit). Endpoint ini memberi tahu lebih awal: host hidup? kredensial
 * benar? skemanya lama atau kosong?
 *
 * Yang dikembalikan TIDAK memuat URL maupun password — hanya host, nama
 * database, jumlah tabel, dan dua penanda skema.
 */
export const dynamic = "force-dynamic";

const schema = z.object({ url: z.string().min(10).max(2000) });

async function POSTHandler(request: Request) {
  try {
    const body = schema.parse(await request.json());
    const result = await inspectProvidedUrl(body.url, request.headers.get("x-setup-token"));
    return Response.json({ data: result });
  } catch (error) {
    return errorResponse(error);
  }
}

export const POST = publicRoute(POSTHandler);
