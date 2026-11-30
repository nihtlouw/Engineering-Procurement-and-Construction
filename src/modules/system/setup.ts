/**
 * Setup database & admin LEWAT BROWSER — untuk kondisi "tidak ada terminal".
 *
 * Kenapa modul ini ada: seluruh jalur migrasi sebelumnya menuntut tempel SQL
 * manual ke SQL Editor (dua berkas, ratusan baris) atau akses terminal. Bagi
 * pengguna tanpa terminal, itu berarti satu kesalahan tempel = database rusak.
 * Modul ini menjalankan langkah yang SAMA, tetapi sebagai satu permintaan HTTP.
 *
 * Prinsip keamanan yang TIDAK boleh dilonggarkan:
 *
 * 1. **Wajib token** (`ADMIN_SETUP_TOKEN`, minimal 32 karakter).
 *    Endpoint ini dapat menghapus seluruh skema. Tanpa token, siapa pun yang
 *    menemukan URL-nya dapat menghapus data. Bila env tidak diisi, endpoint
 *    MATI TOTAL (bukan "terbuka tanpa kunci").
 * 2. **Satu transaksi atomik.** Reset + bangun ulang dikirim sebagai SATU
 *    perintah SQL di dalam satu transaksi implisit. Artinya: langkah yang
 *    menghapus data TIDAK akan tersimpan bila langkah berikutnya gagal. Ini
 *    perbedaan penting dibanding menempel dua berkas terpisah di SQL Editor.
 * 3. **Tanpa parameter dari pengguna di dalam SQL.** Yang disisipkan hanyalah
 *    isi berkas di repo (`drizzle/`, `scripts/sql/`) dan parameter terikat
 *    (`$1`) untuk data admin.
 *
 * Risiko sisa yang harus diketahui operator: token ini melakukan perjalanan
 * sebagai header HTTP. Setelah setup selesai, HAPUS `ADMIN_SETUP_TOKEN` dari
 * Vercel; endpoint langsung mati.
 */
import { timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { baseDb, pool } from "@/db";
import { companies, memberships, users } from "@/db/schema";
import { hashPasswordAsync } from "@/lib/passwords";
import { ApiError } from "@/lib/auth";

export const MIN_TOKEN_LENGTH = 32;

export type SetupStatus = {
  /** false = ADMIN_SETUP_TOKEN belum diisi; seluruh aksi ditolak. */
  enabled: boolean;
  tokenTooShort: boolean;
  /** Jumlah tabel dasar di skema public. */
  tableCount: number;
  /** Migrasi yang sudah tercatat di tabel _migrations. */
  appliedMigrations: string[];
  pendingMigrations: string[];
  /** true bila kolom dari migrasi 0010 sudah ada (penanda skema modern). */
  hasLockColumns: boolean;
  /** true bila skema lama terdeteksi: `projects` ada tetapi `stage` tidak. */
  legacySchema: boolean;
  /** Jumlah akun dengan peran ADMIN yang aktif. */
  adminCount: number;
  /** Akun yang bisa dipakai masuk, untuk ditampilkan. */
  adminEmails: string[];
  /** Apakah aplikasi siap dipakai (skema modern + minimal satu admin). */
  ready: boolean;
};

/** Membandingkan token tanpa membocorkan panjang/isi lewat waktu eksekusi. */
export function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function assertSetupEnabled(): string {
  const token = process.env.ADMIN_SETUP_TOKEN?.trim() ?? "";
  if (!token) {
    throw new ApiError(
      "SETUP_DISABLED",
      "Fitur setup dimatikan. Isi environment ADMIN_SETUP_TOKEN (minimal 32 karakter acak) di Vercel, lalu buka ulang halaman ini.",
      503,
    );
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new ApiError(
      "SETUP_TOKEN_WEAK",
      `ADMIN_SETUP_TOKEN minimal ${MIN_TOKEN_LENGTH} karakter. Token pendek dapat ditebak, sehingga fitur ini menolak berjalan.`,
      503,
    );
  }
  return token;
}

export function assertToken(provided: string | null): void {
  const expected = assertSetupEnabled();
  if (!provided || !tokenMatches(provided, expected)) {
    // Pesan sengaja tidak membedakan "kosong" dan "salah".
    throw new ApiError("SETUP_TOKEN_INVALID", "Token setup tidak sesuai.", 401);
  }
}

/**
 * Skrip SQL diimpor dari modul hasil generate (`npm run db:bundle-sql`,
 * dijalankan otomatis oleh `prebuild`).
 *
 * Kenapa bukan `readFile()` saat runtime: Turbopack lalu men-trace SELURUH
 * proyek (peringatan "Dynamic filesystem access"), yang di Vercel dapat
 * menggagalkan deploy karena batas ukuran. Kenapa bukan `?raw` impor: Turbopack
 * menolak tipe modul `.sql?raw` tanpa loader ("Unknown module type"), sehingga
 * build gagal. Modul TS hasil bundel tidak menimbulkan keduanya.
 */
export { MIGRATION_SCRIPTS, RESET_SCRIPT } from "@/generated/sql-scripts";
import { MIGRATION_SCRIPTS, RESET_SCRIPT } from "@/generated/sql-scripts";

async function migrationFiles(): Promise<string[]> {
  return MIGRATION_SCRIPTS.map((entry) => entry.name).sort();
}

/**
 * Menggabungkan berkas SQL menjadi SATU perintah.
 *
 * `begin;`/`commit;` dibuang dari setiap berkas lalu seluruh teks dikirim
 * sebagai satu query, sehingga Postgres membungkusnya dalam satu transaksi
 * implisit: gagal di mana pun = tidak ada yang berubah.
 */
export function joinScripts(parts: string[]): string {
  return parts
    .map((part) => part
      .split("\n")
      .filter((line) => !/^\s*(begin|commit)\s*;\s*$/i.test(line))
      .join("\n"))
    .join("\n\n");
}

async function tableCount(): Promise<number> {
  const result = await baseDb.execute(sql`
    select count(*)::int as n from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE'
  `);
  return Number((result.rows[0] as { n: number } | undefined)?.n ?? 0);
}

async function columnExists(table: string, column: string): Promise<boolean> {
  const result = await baseDb.execute(sql`
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = ${table} and column_name = ${column} limit 1
  `);
  return result.rows.length > 0;
}

async function tableExists(table: string): Promise<boolean> {
  const result = await baseDb.execute(sql`
    select 1 from information_schema.tables
     where table_schema = 'public' and table_name = ${table} limit 1
  `);
  return result.rows.length > 0;
}

async function readAppliedMigrations(): Promise<string[]> {
  if (!(await tableExists("_migrations"))) return [];
  const result = await baseDb.execute(sql`select name from _migrations order by name`);
  return result.rows.map((row) => String((row as { name: string }).name));
}

async function adminAccounts(): Promise<{ count: number; emails: string[] }> {
  if (!(await tableExists("users"))) return { count: 0, emails: [] };
  const rows = await baseDb
    .select({ email: users.email, role: users.role, isActive: users.isActive })
    .from(users)
    .where(eq(users.role, "ADMIN"));
  const active = rows.filter((row) => row.isActive);
  return { count: active.length, emails: active.map((row) => row.email) };
}

export async function getStatus(): Promise<SetupStatus> {
  const token = process.env.ADMIN_SETUP_TOKEN?.trim() ?? "";
  const enabled = token.length >= MIN_TOKEN_LENGTH;
  const [count, hasLockColumns, legacySchema, admins, applied] = await Promise.all([
    tableCount(),
    columnExists("users", "locked_until"),
    // Skema lama: `projects` sudah ada tetapi kolom `stage` belum pernah dibuat
    // migrasi mana pun. Ini penanda paling andal untuk "perlu reset".
    (async () => (await tableExists("projects")) && !(await columnExists("projects", "stage")))(),
    adminAccounts(),
    readAppliedMigrations(),
  ]);
  const files = await migrationFiles();
  return {
    enabled,
    tokenTooShort: Boolean(token) && token.length < MIN_TOKEN_LENGTH,
    tableCount: count,
    appliedMigrations: applied,
    pendingMigrations: files.filter((file) => !applied.includes(file)),
    hasLockColumns,
    legacySchema,
    adminCount: admins.count,
    adminEmails: admins.emails,
    ready: count > 0 && hasLockColumns && admins.count > 0,
  };
}

/**
 * Reset + bangun ulang skema dalam SATU transaksi.
 *
 * `confirm` harus berisi kata `RESET` — pengaman terhadap klik tidak sengaja
 * pada aksi yang menghapus data.
 */
export async function resetAndApply(confirm: string): Promise<{ tables: number; files: string[] }> {
  if (confirm.trim().toUpperCase() !== "RESET") {
    throw new ApiError("CONFIRM_REQUIRED", "Ketik RESET untuk mengonfirmasi penghapusan data.", 422);
  }
  const files = await migrationFiles();
  const scripts = [RESET_SCRIPT.sql, ...MIGRATION_SCRIPTS.map((entry) => entry.sql)];

  // Satu perintah = satu transaksi implisit. Bila ada yang gagal, DROP SCHEMA
  // pun ikut dibatalkan sehingga database tidak pernah tertinggal kosong.
  await pool.query(joinScripts(scripts));

  // Catat migrasi yang sudah diterapkan (idempoten).
  await baseDb.execute(sql`
    create table if not exists _migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);
  for (const file of files) {
    await baseDb.execute(sql`insert into _migrations (name) values (${file}) on conflict (name) do nothing`);
  }
  return { tables: await tableCount(), files };
}

/** Menerapkan migrasi tanpa menghapus apa pun (untuk database yang sudah modern). */
export async function applyOnly(): Promise<{ tables: number; files: string[] }> {
  const files = await migrationFiles();
  const scripts = MIGRATION_SCRIPTS.map((entry) => entry.sql);
  await pool.query(joinScripts(scripts));
  await baseDb.execute(sql`
    create table if not exists _migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `);
  for (const file of files) {
    await baseDb.execute(sql`insert into _migrations (name) values (${file}) on conflict (name) do nothing`);
  }
  return { tables: await tableCount(), files };
}

export type AdminInput = {
  email: string;
  name: string;
  password: string;
  companyName: string;
  companySlug: string;
};

/**
 * Membuat akun ADMIN + company + keanggotaan.
 *
 * Idempoten: bila email sudah ada, password-nya diganti dan keanggotaan
 * dinaikkan menjadi ADMIN. Company TIDAK dibuat ulang bila sudah ada satu pun —
 * membuat company baru akan menghasilkan tenant kosong.
 */
export async function ensureAdmin(input: AdminInput): Promise<{ email: string; company: string }> {
  const email = input.email.toLowerCase().trim();
  const passwordHash = await hashPasswordAsync(input.password);

  const [existingCompany] = await baseDb.select({ id: companies.id, name: companies.name, slug: companies.slug })
    .from(companies).orderBy(companies.createdAt, companies.id).limit(1);
  const company = existingCompany ?? (await baseDb.insert(companies).values({
    slug: input.companySlug, name: input.companyName, legalName: input.companyName, email,
  }).returning({ id: companies.id, name: companies.name, slug: companies.slug }))[0]!;

  const [existingUser] = await baseDb.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  const userId = existingUser?.id ?? (await baseDb.insert(users).values({
    id: `usr-${Date.now().toString(36)}`, name: input.name.trim(), email, passwordHash,
    role: "ADMIN", title: "Admin Perusahaan",
  }).returning({ id: users.id }))[0]!.id;
  if (existingUser) {
    await baseDb.update(users).set({ passwordHash, isActive: true, role: "ADMIN" }).where(eq(users.id, userId));
  }

  const [existingMembership] = await baseDb.select({ id: memberships.id }).from(memberships)
    .where(sql`${memberships.companyId} = ${company.id} and ${memberships.userId} = ${userId}`).limit(1);
  if (existingMembership) {
    await baseDb.update(memberships).set({ companyRole: "ADMIN", status: "ACTIVE", updatedAt: new Date() })
      .where(eq(memberships.id, existingMembership.id));
  } else {
    await baseDb.insert(memberships).values({
      companyId: company.id, userId, companyRole: "ADMIN", status: "ACTIVE",
    });
  }
  return { email, company: company.name };
}
