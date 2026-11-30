import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "@/lib/auth";
import {
  MIN_TOKEN_LENGTH, assertSetupEnabled, assertToken, parsePostgresUrl, sanitizeDbError, tokenMatches,
} from "@/modules/system/setup";

/**
 * Halaman `/setup` dapat MENGHAPUS seluruh skema, jadi keamanannya harus diuji
 * sebagai perilaku, bukan hanya dibaca.
 *
 * Kontrak yang dikunci:
 * 1. tanpa `ADMIN_SETUP_TOKEN` → endpoint mati (503), BUKAN terbuka;
 * 2. token pendek ditolak (dapat ditebak);
 * 3. token salah → 401, dan pembandingan tidak membocorkan panjang/isi;
 * 4. berkas yang dieksekusi hanyalah berkas di repo — tidak ada SQL dari input.
 */
const ENV_KEY = "ADMIN_SETUP_TOKEN";
const original = process.env[ENV_KEY];

function expectApiError(fn: () => unknown, code: string, status: number) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe(code);
    expect((error as ApiError).status).toBe(status);
    return;
  }
  throw new Error("Fungsi seharusnya melempar ApiError.");
}

beforeEach(() => { delete process.env[ENV_KEY]; });
afterEach(() => {
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
});

describe("setup · gate token", () => {
  it("mati total bila ADMIN_SETUP_TOKEN kosong", () => {
    expectApiError(() => assertSetupEnabled(), "SETUP_DISABLED", 503);
    expectApiError(() => assertToken("apa-saja"), "SETUP_DISABLED", 503);
  });

  it("menolak token yang terlalu pendek (dapat ditebak)", () => {
    process.env[ENV_KEY] = "pendek123";
    expectApiError(() => assertSetupEnabled(), "SETUP_TOKEN_WEAK", 503);
    expectApiError(() => assertToken("pendek123"), "SETUP_TOKEN_WEAK", 503);
  });

  it("menerima token yang cukup panjang dan benar", () => {
    const token = "a".repeat(MIN_TOKEN_LENGTH);
    process.env[ENV_KEY] = token;
    expect(assertSetupEnabled()).toBe(token);
    expect(() => assertToken(token)).not.toThrow();
  });

  it("menolak token salah, kosong, dan null", () => {
    process.env[ENV_KEY] = "x".repeat(MIN_TOKEN_LENGTH);
    expectApiError(() => assertToken("y".repeat(MIN_TOKEN_LENGTH)), "SETUP_TOKEN_INVALID", 401);
    expectApiError(() => assertToken(""), "SETUP_TOKEN_INVALID", 401);
    expectApiError(() => assertToken(null), "SETUP_TOKEN_INVALID", 401);
  });

  it("perbandingan token tidak membocorkan panjang lewat pengecualian", () => {
    const expected = "z".repeat(40);
    expect(tokenMatches(expected, expected)).toBe(true);
    expect(tokenMatches("z".repeat(39), expected)).toBe(false);
    expect(tokenMatches("", expected)).toBe(false);
    expect(tokenMatches(expected.toUpperCase(), expected)).toBe(false);
  });
});

describe("setup · batas eksekusi SQL", () => {
  it("SQL berasal dari modul bundel, bukan dibaca dari input pengguna", () => {
    const source = readFileSync(path.join(process.cwd(), "src/modules/system/setup.ts"), "utf8");
    // Tidak ada SQL yang dirakit dari request: nilai pengguna selalu parameter
    // terikat (`sql\`... ${nilai}\``), dan skrip migrasi berasal dari bundel.
    expect(source).not.toMatch(/pool\.query\(\s*`/);
    expect(source).toMatch(/pool\.query\(joinScripts\(scripts\)\)/);
    expect(source).toContain("@/generated/sql-scripts");
  });

  it("bundel SQL sinkron dengan berkas di drizzle/ (dijaga agar tidak basi)", () => {
    const generated = readFileSync(path.join(process.cwd(), "src/generated/sql-scripts.ts"), "utf8");
    for (const name of readdirSync(path.join(process.cwd(), "drizzle")).filter((file) => file.endsWith(".sql"))) {
      expect(generated, `bundel harus memuat ${name}`).toContain(`name: "${name}"`);
    }
    expect(generated).toContain('name: "reset-schema.sql"');
  });

  it("mode reset mewajibkan konfirmasi RESET (teks bebas, bukan boolean)", () => {
    const source = readFileSync(path.join(process.cwd(), "src/modules/system/setup.ts"), "utf8");
    expect(source).toContain('confirm.trim().toUpperCase() !== "RESET"');
    expect(source).toContain('"CONFIRM_REQUIRED"');
  });

  it("handler setup terdaftar sebagai route publik di proxy (token diperiksa di handler)", () => {
    const proxy = readFileSync(path.join(process.cwd(), "src/proxy.ts"), "utf8");
    expect(proxy).toContain('"/api/setup"');
    // Setiap handler setup wajib memanggil assertToken.
    for (const file of ["route.ts", "apply/route.ts", "admin/route.ts"]) {
      const handler = readFileSync(path.join(process.cwd(), "src/app/api/setup", file), "utf8");
      expect(handler, `${file} harus memanggil assertToken`).toContain("assertToken(");
    }
  });
});

describe("setup · koneksi database", () => {
  it("mengenali connection string Neon yang sah", () => {
    const parsed = parsePostgresUrl("postgresql://user:rahasia@ep-xxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require");
    expect(parsed).toEqual({ host: "ep-xxx.ap-southeast-1.aws.neon.tech", database: "neondb", ssl: true });
    expect(parsePostgresUrl("postgres://u:p@db.internal:5432/epc")?.ssl).toBe(false);
  });

  it("menolak string yang bukan Postgres atau tanpa nama database", () => {
    expect(parsePostgresUrl("mysql://u:p@host/db")).toBeNull();
    expect(parsePostgresUrl("https://neon.tech")).toBeNull();
    expect(parsePostgresUrl("postgresql://u:p@host/")).toBeNull();
    expect(parsePostgresUrl("postgresql:///db")).toBeNull();
    expect(parsePostgresUrl("")).toBeNull();
    expect(parsePostgresUrl("   ")).toBeNull();
  });

  it("menyamarkan kredensial yang muncul di pesan error driver", () => {
    // Pesan driver dapat memuat connection string lengkap; itu tidak boleh
    // sampai ke browser.
    const message = sanitizeDbError(
      new Error("connect failed for postgresql://neondb_owner:rahasia123@ep-x.neon.tech/neondb\n    at ..."),
    );
    expect(message).not.toContain("rahasia123");
    expect(message).toContain("[redacted-url]");
    expect(message.split("\n")).toHaveLength(1);
  });

  it("membatasi panjang pesan error agar UI tidak rusak", () => {
    const message = sanitizeDbError(new Error("x".repeat(5000)));
    expect(message.length).toBeLessThanOrEqual(240);
  });
});
