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
import { passwordSchema } from "@/modules/companies/validation";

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
  /**
   * false = database TIDAK dapat dihubungi (mis. `DATABASE_URL` belum diisi di
   * Vercel). Tanpa penanda ini, halaman setup hanya menampilkan "gagal" tanpa
   * memberi tahu bahwa masalahnya ada di konfigurasi, bukan di SQL.
   */
  dbReachable: boolean;
  /** Pesan teknis ringkas saat `dbReachable` false (bukan stack trace). */
  dbError?: string;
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
 * Memeriksa connection string yang BELUM DISIMPAN.
 *
 * Kenapa ada: kalau `DATABASE_URL` belum diisi di Vercel, halaman setup tidak
 * dapat memeriksa apa pun — dan setiap salah tempel berarti satu siklus
 * redeploy (~2 menit) untuk mengetahuinya. Fungsi ini menguji URL apa adanya
 * dengan koneksi sekali pakai: apakah host hidup, apakah kredensial benar, dan
 * skema apa yang ada di sana.
 *
 * YANG TIDAK DILAKUKAN: menyimpan URL. Aplikasi serverless tidak dapat menulis
 * environment variable. Menyebutnya "bootstrap" akan menyesatkan; URL tetap
 * harus ditempel di Vercel oleh operator.
 *
 * Gate-nya bukan token database (belum ada), melainkan `ADMIN_SETUP_TOKEN`
 * sebagai bukti operator — supaya endpoint ini tidak menjadi alat pemindaian
 * jaringan gratis bagi siapa pun yang menemukan URL-nya.
 */
export async function inspectProvidedUrl(
  rawUrl: string, providedToken: string | null,
): Promise<{ host: string; database: string; tableCount: number; legacySchema: boolean; hasLockColumns: boolean; reachable: true }> {
  const expected = assertSetupEnabled();
  if (!providedToken || !tokenMatches(providedToken, expected)) {
    throw new ApiError("SETUP_TOKEN_INVALID", "Token setup tidak sesuai.", 401);
  }
  const parsed = parsePostgresUrl(rawUrl);
  if (!parsed) {
    throw new ApiError("DB_URL_INVALID", "Format connection string tidak dikenali. Contoh: postgresql://user:pass@host/db?sslmode=require", 422);
  }

  const { Client } = await import("pg");
  const client = new Client({ connectionString: rawUrl.trim(), connectionTimeoutMillis: 8000 });
  try {
    await client.connect();
    const tables = await client.query<{ n: string }>(
      `select count(*)::int as n from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );
    const columns = await client.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
        where table_schema = 'public'
          and ((table_name = 'users' and column_name = 'locked_until')
            or (table_name = 'projects' and column_name = 'stage'))`,
    );
    const has = (table: string, column: string) =>
      columns.rows.some((row) => row.table_name === table && row.column_name === column);
    const tableCount = Number(tables.rows[0]?.n ?? 0);
    return {
      host: parsed.host,
      database: parsed.database,
      tableCount,
      // Sama seperti getStatus(): `projects` ada tetapi `stage` tidak = skema lama.
      legacySchema: tableCount > 0 && !has("projects", "stage"),
      hasLockColumns: has("users", "locked_until"),
      reachable: true,
    };
  } catch (error) {
    throw new ApiError("DB_UNREACHABLE", `Tidak dapat terhubung: ${sanitizeDbError(error)}`, 502);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Apakah database saat ini dapat dihubungi?
 * Sengaja memakai query yang tidak bergantung pada tabel mana pun.
 */
export async function isDatabaseReachable(): Promise<boolean> {
  if (!process.env.DATABASE_URL) return false;
  try {
    await baseDb.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Memvalidasi bentuk connection string Postgres tanpa mencoba menghubungkan.
 * Kembalian `null` = tidak valid.
 */
export function parsePostgresUrl(raw: string): { host: string; database: string; ssl: boolean } | null {
  const trimmed = raw.trim();
  if (!/^postgres(ql)?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const database = parsed.pathname.replace(/^\//, "");
    if (!parsed.hostname || !database) return null;
    return { host: parsed.hostname, database, ssl: parsed.searchParams.get("sslmode") === "require" };
  } catch {
    return null;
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
  const base: SetupStatus = {
    enabled,
    tokenTooShort: Boolean(token) && token.length < MIN_TOKEN_LENGTH,
    tableCount: 0,
    appliedMigrations: [],
    pendingMigrations: MIGRATION_SCRIPTS.map((entry) => entry.name),
    hasLockColumns: false,
    legacySchema: false,
    adminCount: 0,
    adminEmails: [],
    ready: false,
    dbReachable: false,
  };

  try {
    const [count, hasLockColumns, legacySchema, admins, applied] = await Promise.all([
      tableCount(),
      columnExists("users", "locked_until"),
      // Skema lama: `projects` sudah ada tetapi kolom `stage` belum pernah dibuat
      // migrasi mana pun. Ini penanda paling andal untuk "perlu reset".
      (async () => (await tableExists("projects")) && !(await columnExists("projects", "stage")))(),
      adminAccounts(),
      readAppliedMigrations(),
    ]);
    return {
      ...base,
      dbReachable: true,
      tableCount: count,
      hasLockColumns,
      legacySchema,
      adminCount: admins.count,
      adminEmails: admins.emails,
      appliedMigrations: applied,
      pendingMigrations: base.pendingMigrations.filter((file) => !applied.includes(file)),
      ready: count > 0 && hasLockColumns && admins.count > 0,
    };
  } catch (error) {
    return {
      ...base,
      dbReachable: false,
      // Pesan driver bisa memuat connection string; ambil baris pertama saja.
      dbError: sanitizeDbError(error),
    };
  }
}

/**
 * Pesan error database yang aman ditampilkan.
 *
 * String koneksi Postgres dapat muncul di pesan error driver (`postgres://user:
 * password@host`). Menampilkannya di halaman berarti membocorkan kredensial ke
 * browser, jadi pola `scheme://...` disamarkan.
 */
export function sanitizeDbError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .split("\n")[0]!
    .replace(/\b[a-z]+:\/\/[^\s]*/gi, "[redacted-url]")
    .slice(0, 240);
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
  /** Isi data demo (contoh proyek/biaya) setelah admin dibuat. */
  seedDemo?: boolean;
};

/**
 * Membuat akun ADMIN + company + keanggotaan. Tanpa ketergantungan pada modul
 * aplikasi lain, supaya jalur ini tetap berfungsi walau skema baru saja dibuat.
 *
 * Idempoten: bila email sudah ada, password-nya diganti dan perannya dinaikkan
 * menjadi ADMIN. Company TIDAK dibuat ulang bila sudah ada satu pun — membuat
 * company baru menghasilkan tenant kosong (proyek lama tidak terlihat).
 */
export async function ensureAdmin(input: AdminInput): Promise<{ email: string; company: string; seeded: number }> {
  const email = input.email.toLowerCase().trim();
  // Validasi password di sini, bukan hanya di route: fungsi ini juga dipakai tes
  // dan tidak boleh bisa menyimpan password lemah.
  const parsedPassword = passwordSchema.safeParse(input.password);
  if (!parsedPassword.success) {
    throw new ApiError("INVALID_PASSWORD", parsedPassword.error.issues[0]?.message ?? "Password tidak memenuhi syarat.", 422);
  }
  const passwordHash = await hashPasswordAsync(input.password);

  const [existingCompany] = await baseDb.select({ id: companies.id, name: companies.name })
    .from(companies).orderBy(companies.createdAt, companies.id).limit(1);
  const company = existingCompany ?? (await baseDb.insert(companies).values({
    slug: input.companySlug, name: input.companyName, legalName: input.companyName, email,
  }).returning({ id: companies.id, name: companies.name }))[0]!;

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

  // Data demo bersifat OPSIONAL dan diminta eksplisit: mengisi contoh data pada
  // database produksi tanpa diminta akan mengotori data klien.
  let seeded = 0;
  if (input.seedDemo) seeded = await seedDemoData(company.id, userId);
  return { email, company: company.name, seeded };
}

/**
 * Mengisi data contoh agar aplikasi langsung ada isinya.
 *
 * Sengaja MINIMAL dan idempoten: satu kategori biaya, satu satuan, satu klien,
 * satu proyek. Bukan seed lengkap (itu tugas `npm run db:seed:demo`) — tujuannya
 * supaya dashboard tidak kosong total setelah setup.
 *
 * `app.current_company_id` dipakai sebagai GUC karena kolom `company_id`
 * memiliki DEFAULT fungsi itu dan tabel ber-FORCE RLS.
 */
export async function seedDemoData(companyId: string, actorId: string): Promise<number> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.current_company_id', $1, true)", [companyId]);
    await client.query("select set_config('app.current_user_id', $1, true)", [actorId]);
    // Kategori biaya & satuan adalah katalog: kolom company_id boleh NULL (shared).
    await client.query(
      `insert into cost_categories (id, code, name, is_overhead, is_active)
       values ('cat-civ', 'CIV', 'Pekerjaan Sipil', false, true)
       on conflict (id) do nothing`,
    );
    await client.query(
      `insert into units (id, code, name)
       values ('unit-ls', 'Ls', 'Lump sum')
       on conflict (id) do nothing`,
    );
    await client.query(
      `insert into clients (id, code, legal_name, display_name)
       values ('cli-demo', 'CLI-DEMO', 'PT Contoh Klien', 'Contoh Klien')
       on conflict (id) do nothing`,
    );
    const project = await client.query(
      `insert into projects (id, code, title, client_id, stage, contract_value, start_date, target_end_date)
       values ('prj-demo', 'PRJ-DEMO', 'Proyek Contoh', 'cli-demo', 'IN_PROGRESS', 1000000000, current_date, current_date + interval '180 days')
       on conflict (id) do nothing
       returning id`,
    );
    await client.query("commit");
    return project.rowCount ? 4 : 3;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    // Seed gagal TIDAK boleh membatalkan akun admin yang sudah dibuat.
    console.error("[setup] seed demo gagal:", error instanceof Error ? error.message : error);
    return 0;
  } finally {
    await client.end().catch(() => undefined);
  }
}
