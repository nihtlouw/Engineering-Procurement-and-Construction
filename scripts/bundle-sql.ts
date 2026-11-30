/**
 * Menggabungkan berkas SQL menjadi modul TypeScript (`src/generated/sql-scripts.ts`).
 *
 *   npm run db:bundle-sql           # tulis berkas
 *   npm run db:bundle-sql -- --check # periksa apakah sudah sinkron
 *
 * Kenapa tidak `import sql from "./x.sql?raw"`: Turbopack menolak tipe modul
 * `.sql?raw` tanpa loader khusus ("Unknown module type"), sehingga build gagal.
 * Kenapa tidak `readFile()` saat runtime: Turbopack lalu men-trace seluruh
 * proyek (peringatan "Dynamic filesystem access"), yang di Vercel dapat
 * menggagalkan deploy karena batas ukuran.
 *
 * Modul hasilnya ikut ter-bundle sebagai kode biasa: tidak ada akses
 * filesystem, tidak ada loader, dan build tetap deterministik.
 *
 * Dijalankan otomatis oleh `prebuild`, jadi build selalu memakai isi SQL terbaru.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const DRIZZLE = path.resolve(process.cwd(), "drizzle");
const RESET = path.resolve(process.cwd(), "scripts/sql/reset-schema.sql");
const OUT = path.resolve(process.cwd(), "src/generated/sql-scripts.ts");

function build(): string {
  const files = readdirSync(DRIZZLE).filter((file) => file.endsWith(".sql")).sort();
  if (!files.length) throw new Error("Tidak ada berkas .sql di drizzle/.");
  const resetSql = readFileSync(RESET, "utf8");
  const entries = files.map((file) => ({
    name: file,
    sql: readFileSync(path.join(DRIZZLE, file), "utf8"),
  }));

  const json = (value: string) => JSON.stringify(value);
  return `/**
 * DIHASILKAN OTOMATIS oleh \`npm run db:bundle-sql\` (dipanggil \`prebuild\`).
 * JANGAN DIEDIT TANGAN — ubah berkas di drizzle/ atau scripts/sql/, lalu jalankan
 * perintah itu lagi. Tes \`setup.test.ts\` gagal bila berkas ini tidak sinkron.
 */
export type SqlScript = { name: string; sql: string };

/** Skrip reset (DESTRUKTIF): dijalankan sebelum migrasi pada mode reset. */
export const RESET_SCRIPT: SqlScript = { name: "reset-schema.sql", sql: ${json(resetSql)} };

/** Seluruh migrasi, berurutan sesuai nama berkas. */
export const MIGRATION_SCRIPTS: SqlScript[] = [
${entries.map((entry) => `  { name: ${json(entry.name)}, sql: ${json(entry.sql)} },`).join("\n")}
];
`;
}

function main() {
  const generated = build();
  const checkOnly = process.argv.includes("--check");
  if (checkOnly) {
    let current = "";
    try { current = readFileSync(OUT, "utf8"); } catch { /* belum ada */ }
    if (current !== generated) {
      console.error("src/generated/sql-scripts.ts TIDAK sinkron. Jalankan: npm run db:bundle-sql");
      process.exitCode = 1;
      return;
    }
    console.log("Bundel SQL sinkron.");
    return;
  }
  mkdirSync(path.dirname(OUT), { recursive: true });
  writeFileSync(OUT, generated);
  const files = readdirSync(DRIZZLE).filter((file) => file.endsWith(".sql"));
  console.log(`Bundel SQL ditulis: ${files.length} migrasi + 1 skrip reset (${Math.round(generated.length / 1024)} KB).`);
}

if (process.argv[1]?.includes("bundle-sql")) main();
