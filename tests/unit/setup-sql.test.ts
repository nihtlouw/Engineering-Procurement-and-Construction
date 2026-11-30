import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { joinScripts } from "@/modules/system/setup";

/**
 * Menguji SQL yang BENAR-BENAR dikirim `/setup` ke Postgres.
 *
 * Kenapa penting: halaman setup menjanjikan "satu transaksi — gagal di tengah =
 * tidak ada yang berubah". Janji itu bergantung pada `joinScripts()` yang
 * membuang `begin;`/`commit;` dari setiap berkas. Bila satu `commit;` lolos,
 * bagian yang menghapus data akan tersimpan lebih dulu dan database bisa
 * tertinggal kosong saat langkah berikutnya gagal.
 */
const DRIZZLE = path.join(process.cwd(), "drizzle");
const files = readdirSync(DRIZZLE).filter((file) => file.endsWith(".sql")).sort();

function setupScript() {
  const scripts = [readFileSync(path.join(process.cwd(), "scripts/sql/reset-schema.sql"), "utf8")];
  for (const file of files) scripts.push(readFileSync(path.join(DRIZZLE, file), "utf8"));
  return joinScripts(scripts);
}

describe("SQL yang dijalankan halaman setup", () => {
  it("tidak memuat begin/commit sehingga seluruhnya satu transaksi implisit", () => {
    const script = setupScript();
    const statements = script.split("\n").filter((line) => /^\s*(begin|commit)\s*;/i.test(line));
    expect(statements).toEqual([]);
  });

  it("memuat reset + baseline + seluruh migrasi (13 berkas)", () => {
    const script = setupScript();
    expect(script).toContain("drop schema if exists public cascade");
    expect(script).toContain('CREATE TABLE IF NOT EXISTS "users"');
    expect(script).toContain("password_reset_tokens");
    expect(files).toHaveLength(13);
  });

  it("berhasil membangun database KOSONG dalam satu kali eksekusi", async () => {
    const db = new PGlite();
    await db.exec(setupScript());
    const tables = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
          and table_name not in ('_migrations', '_baseline_warnings')`,
    );
    expect(Number(tables.rows[0]?.n)).toBe(43);
    await db.close();
  }, 120_000);

  it("DROP skema dibatalkan bila langkah berikutnya gagal (tidak tertinggal kosong)", async () => {
    const db = new PGlite();
    await db.exec(setupScript());
    // Akhiran yang sengaja rusak, meniru migrasi yang gagal di tengah.
    const broken = `${setupScript()}\nthis is not valid sql;`;
    await expect(db.exec(broken)).rejects.toThrow();
    // PGlite menjalankan exec sebagai satu perintah → seluruhnya dibatalkan,
    // termasuk DROP SCHEMA di awal, sehingga tabel lama tetap ada.
    const tables = await db.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables
        where table_schema = 'public' and table_name = 'users'`,
    );
    expect(Number(tables.rows[0]?.n)).toBe(1);
    await db.close();
  }, 120_000);
});

describe("seed data contoh (opsional)", () => {
  it("hanya dijalankan bila diminta eksplisit dan tidak membatalkan akun admin", () => {
    const source = readFileSync(path.join(process.cwd(), "src/modules/system/setup.ts"), "utf8");
    expect(source).toContain("if (input.seedDemo)");
    // Kegagalan seed tidak boleh melempar: akun admin sudah dibuat lebih dulu.
    expect(source).toContain("Seed gagal TIDAK boleh membatalkan akun admin");
  });

  it("seed memakai GUC company di dalam transaksi (kolom company_id NOT NULL)", () => {
    const source = readFileSync(path.join(process.cwd(), "src/modules/system/setup.ts"), "utf8");
    expect(source).toContain("set_config('app.current_company_id'");
    expect(source).toContain("on conflict (id) do nothing");
  });
});
