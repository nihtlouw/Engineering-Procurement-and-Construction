"use client";
import { useCallback, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Database, KeyRound, Loader2, Play, ShieldAlert } from "lucide-react";
import { Button, Field, Input } from "@/components/ui";

/**
 * Halaman setup: menggantikan tempel-tempel SQL di Neon SQL Editor.
 *
 * Alasan keberadaannya: seluruh jalur migrasi sebelumnya menuntut terminal atau
 * dua berkas SQL yang harus ditempel berurutan. Satu kesalahan tempel = database
 * rusak. Halaman ini menjalankan urutan yang sama sebagai satu permintaan.
 *
 * Keamanan: seluruh aksi memerlukan ADMIN_SETUP_TOKEN yang hanya diketahui
 * operator. Token disimpan di sessionStorage (bukan localStorage) supaya hilang
 * saat tab ditutup, dan dikirim lewat header — bukan query string (query string
 * tercatat di log server dan riwayat browser).
 */

type Status = {
  enabled: boolean;
  tokenTooShort: boolean;
  tableCount: number;
  appliedMigrations: string[];
  pendingMigrations: string[];
  hasLockColumns: boolean;
  legacySchema: boolean;
  adminCount: number;
  adminEmails: string[];
  ready: boolean;
};

const TOKEN_KEY = "epc-setup-token";

export default function SetupPage() {
  /* Token dibaca dari sessionStorage saat inisialisasi state, BUKAN di dalam
     useEffect: setState di effect melanggar react-hooks/set-state-in-effect dan
     menyebabkan render ganda. Ini juga menghindari kedipan "token kosong". */
  const [token, setToken] = useState(() =>
    typeof window === "undefined" ? "" : window.sessionStorage.getItem(TOKEN_KEY) ?? "",
  );
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const [email, setEmail] = useState("aiengineer2027life@gmail.com");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [company, setCompany] = useState("Ardaya EPC");
  const [slug, setSlug] = useState("ardaya-epc");
  const [confirm, setConfirm] = useState("");

  const call = useCallback(async <T,>(path: string, init: RequestInit & { withToken?: string } = {}): Promise<T> => {
    const usedToken = init.withToken ?? token;
    const response = await fetch(path, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(usedToken ? { "x-setup-token": usedToken } : {}),
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message ?? `Gagal (${response.status}).`);
    return body.data as T;
  }, [token]);

  const refresh = useCallback(async (withToken?: string) => {
    setError("");
    try {
      const data = await call<Status>("/api/setup", { withToken });
      setStatus(data);
      return data;
    } catch (e) {
      setStatus(null);
      setError(e instanceof Error ? e.message : "Gagal membaca status.");
      return null;
    }
  }, [call]);

  /* Status TIDAK dimuat otomatis di effect: memanggil fungsi yang meng-set
     state di dalam effect melanggar react-hooks/set-state-in-effect dan memicu
     render berantai. Operator menekan "Muat status" sekali — itu eksplisit dan
     tidak mengejutkan. */

  const saveToken = async () => {
    window.sessionStorage.setItem(TOKEN_KEY, token);
    setBusy("status");
    await refresh(token);
    setBusy("");
  };

  const runApply = async (mode: "apply" | "reset") => {
    setError(""); setNote("");
    setBusy(mode);
    try {
      const result = await call<{ tables: number; files: number; status: Status }>("/api/setup/apply", {
        method: "POST",
        body: JSON.stringify({ mode, confirm: mode === "reset" ? confirm : undefined }),
      });
      setStatus(result.status);
      setNote(`${mode === "reset" ? "Skema dibangun ulang" : "Migrasi diterapkan"}: ${result.tables} tabel dari ${result.files} berkas.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal menjalankan migrasi.");
    } finally { setBusy(""); }
  };

  const createAdmin = async () => {
    setError(""); setNote("");
    setBusy("admin");
    try {
      const result = await call<{ email: string; company: string; status: Status }>("/api/setup/admin", {
        method: "POST",
        body: JSON.stringify({ email, name, password, companyName: company, companySlug: slug }),
      });
      setStatus(result.status);
      setPassword("");
      setNote(`Akun ${result.email} siap pada company "${result.company}". Silakan masuk.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal membuat akun admin.");
    } finally { setBusy(""); }
  };

  const needsReset = status?.legacySchema && status.tableCount > 0;

  return (
    <main className="mx-auto min-h-dvh max-w-[720px] px-5 py-10">
      <header className="mb-6">
        <h1 className="text-[22px] font-semibold tracking-[-.02em]">Setup database &amp; akun admin</h1>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
          Halaman ini menjalankan migrasi dan membuat akun admin dari browser — tanpa terminal dan tanpa
          menempel SQL. Setiap aksi memerlukan token setup.
        </p>
      </header>

      {/* Langkah 1: token */}
      <section className="rounded-[var(--radius-card)] border border-line bg-surface p-4">
        <h2 className="flex items-center gap-2 text-[13px] font-semibold"><KeyRound size={14} />1. Token setup</h2>
        <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
          Di Vercel: <b>Settings → Environment Variables</b> → tambahkan <code>ADMIN_SETUP_TOKEN</code> dengan
          nilai acak ≥ 32 karakter, lalu <b>Redeploy</b>. Tempel nilai yang sama di bawah.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <div className="min-w-[240px] flex-1">
            <Field label="ADMIN_SETUP_TOKEN">
              <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
            </Field>
          </div>
          <Button onClick={() => void saveToken()} loading={busy === "status"} disabled={!token}>Muat status</Button>
        </div>
      </section>

      {error ? (
        <p role="alert" className="mt-4 rounded-[var(--radius-control)] border border-danger-line bg-danger-bg px-3 py-2 text-[12px] text-danger">{error}</p>
      ) : null}
      {note ? (
        <p className="mt-4 flex items-start gap-2 rounded-[var(--radius-control)] border border-line bg-surface px-3 py-2 text-[12px]">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0" />{note}
        </p>
      ) : null}

      {status ? (
        <>
          {/* Status */}
          <section className="mt-4 rounded-[var(--radius-card)] border border-line bg-surface p-4">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold"><Database size={14} />Status database</h2>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-[11.5px]">
              <dt className="text-muted">Tabel</dt><dd className="font-semibold">{status.tableCount}</dd>
              <dt className="text-muted">Kolom migrasi 0010</dt><dd className="font-semibold">{status.hasLockColumns ? "ada" : "belum"}</dd>
              <dt className="text-muted">Skema lama terdeteksi</dt><dd className="font-semibold">{status.legacySchema ? "ya" : "tidak"}</dd>
              <dt className="text-muted">Migrasi tertunda</dt><dd className="font-semibold">{status.pendingMigrations.length}</dd>
              <dt className="text-muted">Akun ADMIN aktif</dt><dd className="font-semibold">{status.adminCount}</dd>
            </dl>
            {status.adminEmails.length ? (
              <p className="mt-2 text-[11px] text-muted">Akun admin: {status.adminEmails.join(", ")}</p>
            ) : null}
            {status.ready ? (
              <p className="mt-3 flex items-center gap-2 text-[12px] font-semibold text-ok">
                <CheckCircle2 size={14} />Aplikasi siap. <Link href="/" className="underline">Buka halaman masuk</Link>.
              </p>
            ) : null}
          </section>

          {/* Langkah 2: migrasi */}
          <section className="mt-4 rounded-[var(--radius-card)] border border-line bg-surface p-4">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold"><Play size={14} />2. Migrasi</h2>
            {needsReset ? (
              <div className="mt-2 rounded-[var(--radius-control)] border border-warn-line bg-warn-bg px-3 py-2 text-[11.5px] leading-relaxed text-warn">
                <p className="flex items-center gap-1.5 font-semibold"><ShieldAlert size={13} />Skema lama terdeteksi</p>
                <p className="mt-1">
                  Database ini dibuat dengan skema yang tidak pernah dibuat oleh migrasi, sehingga migrasi biasa
                  akan gagal. Skema harus <b>dibangun ulang</b> — dan itu <b>menghapus seluruh data</b> di
                  database ini. Buat branch Neon sebagai cadangan lebih dulu.
                </p>
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={() => void runApply("apply")} loading={busy === "apply"}>
                Terapkan migrasi
              </Button>
            </div>
            <div className="mt-4 border-t border-line pt-3">
              <p className="text-[11.5px] font-semibold">Bangun ulang skema (menghapus data)</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                Ketik <b>RESET</b> untuk mengaktifkan tombol. Seluruh langkah berjalan dalam satu transaksi: bila
                ada yang gagal, tidak ada yang berubah.
              </p>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <div className="w-[160px]">
                  <Field label="Konfirmasi"><Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="RESET" /></Field>
                </div>
                <Button
                  variant="secondary"
                  onClick={() => void runApply("reset")}
                  loading={busy === "reset"}
                  disabled={confirm.trim().toUpperCase() !== "RESET"}
                >
                  <AlertTriangle size={14} />Bangun ulang
                </Button>
              </div>
            </div>
          </section>

          {/* Langkah 3: admin */}
          <section className="mt-4 rounded-[var(--radius-card)] border border-line bg-surface p-4">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold"><KeyRound size={14} />3. Akun admin</h2>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              Minimal 12 karakter, memuat huruf besar, huruf kecil, dan angka. Password tidak pernah dikembalikan
              oleh server — catat sekarang dan ganti setelah masuk.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="Email"><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
              <Field label="Nama"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nama Anda" /></Field>
              <Field label="Password"><Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></Field>
              <Field label="Perusahaan"><Input value={company} onChange={(e) => setCompany(e.target.value)} /></Field>
              <Field label="Slug perusahaan"><Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="ardaya-epc" /></Field>
            </div>
            <Button className="mt-3" onClick={() => void createAdmin()} loading={busy === "admin"} disabled={!password || !name}>
              Buat / perbarui akun admin
            </Button>
          </section>

          <p className="mt-6 flex items-start gap-2 text-[11px] leading-relaxed text-muted">
            <Loader2 size={12} className="mt-0.5 shrink-0" />
            Setelah setup selesai, hapus <code>ADMIN_SETUP_TOKEN</code> di Vercel lalu redeploy. Endpoint setup
            langsung mati, sehingga tidak ada pintu yang tersisa.
          </p>
        </>
      ) : null}
    </main>
  );
}
