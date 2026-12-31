# Bukti validasi DBRaft

Dokumen ini menyimpan bukti uji live per provider. Rilis tidak diterbitkan jika provider berstatus **Wajib rilis** di [rencana pengembangan](development-plan.md) belum punya bukti terbaru. Cara menjalankan uji ada di [uji live provider](live-testing.md). Status kesiapan per area dan checklist gate v1.0 ada di [release gate](release-gate.md).

## Uji live otomatis

Uji berikut berjalan di GitHub Actions Linux dengan fixture sintetis dan backend rclone lokal. Kolom durasi memakai resolusi satu detik dan mencatat backup CLI serta pengambilan arsip berdasarkan ID. Restore native ke target terpisah diverifikasi setelah pengambilan arsip.

| Tanggal | Commit/tag | Provider | Jalur | Hasil | Backup | Restore | Bukti |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-16 | `5018d22` | SQLite | CLI | Lulus, integritas snapshot dan penulisan paralel terverifikasi | <1 dtk | <1 dtk | [Go CI](https://github.com/lelianto/dbraft/actions/runs/49810738825) |
| 2026-12-16 | `2f11040` | MySQL 8.4.13 | CLI dan worker via TLS | Lulus, hasil restore kedua arsip cocok dengan fixture sumber | 1 dtk | <1 dtk | [Job MySQL](https://github.com/lelianto/dbraft/actions/runs/49811462015/job/153469334651) |
| 2026-12-16 | `2f11040` | MariaDB 11.4.14 | CLI dan worker via TLS | Lulus, hasil restore kedua arsip cocok dengan fixture sumber | <1 dtk | <1 dtk | [Job MariaDB](https://github.com/lelianto/dbraft/actions/runs/49811462015/job/153469334452) |
| 2026-12-18 | `ci.yml` (`minio-s3`) | MinIO S3-compatible (TLS + prefix-scoped user) | CLI + `rclone` S3 + `recovery-kit` + PostgreSQL restore | Lulus di CI (`tests/live/minio.sh`): hanya ciphertext `age-encryption.org/v1` + manifest `.age.json` tersimpan; restore target kosong cocok dengan `postgres-verify.sql`; target berisi, manifest diubah, secret salah, dan prefix di luar policy ditolak | <5 dtk | <5 dtk | `tests/live/minio.sh` |

Uji lokal 31 Desember 2026 menjalankan restore drill terjadwal ke instance PostgreSQL 18 terpisah, dengan arsip dari MinIO lewat TLS. Arsip sintetis dipulihkan ke database sementara dan kueri validasi dijalankan setelah commit. Uji juga mengonfirmasi penolakan instance sumber sebagai target drill, penghapusan database sementara termasuk saat worker dihentikan di tengah validasi, riwayat sukses setelah restart, proteksi retensi, dan alert saat kueri validasi sengaja gagal. Salinan arsip terenkripsi dipulihkan dengan `age` dan `pg_restore` saat worker dan MinIO berhenti. Jalur reguler tercakup oleh `minio-s3` di CI. [Skrip uji](../tests/live/minio.sh)

Uji upgrade dan rollback lokal memakai biner dari `0623e95` sebagai versi awal. Worker versi awal membuat backup, worker baru memulihkan dan memvalidasi backup itu, lalu worker versi awal kembali membaca riwayat, memverifikasi arsip, dan memulihkannya. Untuk mengulang skenario tersebut, jalankan skrip yang sama dengan `DBRAFT_PREVIOUS_TEST_BIN` menunjuk biner versi awal dan `DBRAFT_TEST_BIN` menunjuk biner baru.

Uji SQLite lokal pada tanggal yang sama juga memulihkan arsip terenkripsi yang dibuat saat transaksi tulis berlangsung. Worker standalone menjalankan drill terjadwal dan mencatat ID arsip yang lulus pemeriksaan integritas dan kueri data. [Skrip uji SQLite](../tests/live/sqlite.sh)

## Validasi UX mobile & ringkasan kesehatan dashboard (UX-08)

Viewport mobile yang didukung dan divalidasi otomatis lewat Playwright Chromium (`DBRAFT_BROWSER_TEST=1 npm test` di `web.yml`):

| Viewport | Profil perangkat | Alur tervalidasi | Hasil |
| --- | --- | --- | --- |
| `360×800` | Android layar kecil | Onboarding, form & error koneksi tanpa bocor rahasia, simpan koneksi, Overview + Backup health summary, modal Run backup (`Escape` + batas layar), verifikasi Recovery + Download Recovery Kit, edit Schedules, konfirmasi `DELETE` Retention, navigasi keyboard (`Skip to content`) | Lulus (`web/tests/mobile-ux.test.mjs`): 0 overflow horizontal (`scrollWidth <= innerWidth`), seluruh target sentuh utama/navigasi/modal `>= 44px` |
| `390×844` | iPhone 14 | Seluruh alur di atas | Lulus (`web/tests/mobile-ux.test.mjs`): 0 overflow horizontal, target sentuh `>= 44px` |
| `768×1024` / Desktop | Tablet & desktop | Grid provider maks 4 kolom per baris, sidebar collapse, tabel & pagination | Lulus (`web/tests/management.test.mjs`, `web/tests/health-summary.test.mjs`) |

## Bukti manual 16 Desember 2026

Data sintetis. Remote Google Drive memakai OAuth client dengan scope `drive.file`.

| Tanggal | Provider / jalur | Skenario | Hasil | Durasi | Catatan |
| --- | --- | --- | --- | --- | --- |
| 2026-12-16 | PostgreSQL 17 (lokal) | Backup CLI ke Drive, `pg_restore` ke database terpisah | Lulus, 3 baris cocok | - | Drill CLI |
| 2026-12-16 | MongoDB 7 (lokal) | Backup CLI ke Drive, `mongorestore` ke database terpisah | Lulus, 2 dokumen cocok | - | Drill CLI |
| 2026-12-16 | Neon PostgreSQL 17 | Backup CLI ke Drive, `pg_restore` lewat TLS ke project terpisah | Lulus, 3 baris cocok | - | Drill CLI |
| 2026-12-16 | Supabase Free | Backup CLI ke Drive, SQL dari arsip dijalankan lewat SQL Editor | Lulus, 3 baris cocok | - | Bukan `pg_restore` langsung; backup dari sumber Supabase hosted belum diuji |
| 2026-12-16 | Neon + dashboard + Google Drive | Onboarding dashboard, backup, verifikasi manifest, restore ke database kosong | Lulus, 2 baris cocok | Backup 41,2 dtk; restore 22,1 dtk | Uji staging |
| 2026-12-16 | MongoDB lokal + dashboard | Backup terenkripsi ke storage lokal, restore ke database terpisah | Lulus, 2 dokumen cocok | - | Uji staging |
| 2026-12-16 | SendMQ + worker + Drive | Trial dan satu jadwal otomatis lewat proxy HTTPS, restore ke Neon terpisah | Lulus, 2 baris cocok | Restore 10,9 dtk | Key Console belum punya scope jadwal; jadwal dashboard dengan SendMQ nyata belum diuji |

## Bukti end-to-end produksi & live 17 Desember 2026

Data sintetis pada akun dan resource sekali pakai yang seluruhnya dibersihkan setelah uji. Detail uji Plan 1 dan Plan 2 tersedia di [validation-plan-1-2.md](validation-plan-1-2.md).

| Tanggal | Provider / jalur | Skenario | Hasil | Catatan |
| --- | --- | --- | --- | --- |
| 2026-12-17 | Produksi `dbraft.com` (2 Personal Google Workspaces) + Neon PostgreSQL + AWS S3 (`ap-southeast-2`) | Onboarding koneksi TLS, generasi kunci `age`, penyimpanan S3 dengan kredensial STS terbatas per prefix, export lokal `PGDMP`, backup manual & workflow, tampilan manajemen live (`history`, `storage`, `alerts`, `retention-dry-run`), verifikasi manifest HMAC+SHA-256, unduh terdekripsi, dan restore ke database kosong di kedua workspace | Lulus; seluruh baris sumber cocok via SQL di kedua database target; pemeriksaan langsung bucket S3 hanya menemukan objek terenkripsi (`age-encryption.org/v1`) dan manifest `.age.json` | Seluruh resource AWS S3/IAM dan DB/role Neon dihapus; uji `check` pasca-cleanup gagal tertutup (`422`) |
| 2026-12-17 | Produksi `dbraft.com` + Neon + AWS S3 | Penjadwalan berkala bawaan (`native-schedule` interval `20s`) berjalan paralel di dua workspace sekaligus | Lulus; kedua worker memicu backup otomatis (`Trigger: "local_schedule"`) ke prefix S3 masing-masing, lalu keduanya dimatikan bersih (`schedule: null`) | Worker loopback per koneksi terisolasi |
| 2026-12-17 | Produksi `dbraft.com` + Neon | Migrasi PostgreSQL bermasking (`strictPII: true`, masking kolom `email`) + siklus rute libpq `initialize` -> `cutover` -> `rollback` | Lulus (`reconciled: true`); kueri SQL pada target memastikan data utuh dan email termasking deterministik (`@masked.invalid`) tanpa kebocoran nilai asal | Service file terisolasi di direktori workspace akun terkait |
| 2026-12-17 | Produksi `dbraft.com` (audit isolasi lintas akun dua arah saat worker & jadwal aktif) | Akses lintas akun Akun 2 -> Akun 1 (11 endpoint termasuk cross-target restore & workflow) dan Akun 1 -> Akun 2 (13 endpoint termasuk cross-target restore) | Lulus; seluruh endpoint lintas akun mengembalikan `404` dan nol kebocoran di daftar koneksi, history, workflow, maupun recovery | Integrasi single-host (Google Drive OAuth, SendMQ, External Alerts) sengaja dinonaktifkan pada mode Google Workspaces |
| 2026-12-17 | Live Neon PostgreSQL 17 & Supabase PostgreSQL 17 (Session pooler port 5432) | Backup selektif, restore ke database kosong, penolakan target berisi, checkpoint resume, migrasi bermasking, serta cutover & rollback libpq | Lulus pada Neon dan Supabase | Detail lengkap di [validation-plan-1-2.md](validation-plan-1-2.md) |

## Bukti end-to-end dashboard dan CLI 25 Desember 2026

Data sintetis pada database sekali pakai yang dihapus setelah uji. Storage memakai remote rclone `local`. Dashboard dijalankan dari build produksi di komputer uji dengan binary DBRaft asli: buat koneksi, cek, backup workflow, ekspor, restore, serta penolakan konfirmasi salah, age identity salah, dan target yang sudah berisi.

| Tanggal | Provider / jalur | Skenario | Hasil |
| --- | --- | --- | --- |
| 2026-12-25 | Neon PostgreSQL 17.12 (direct endpoint, TLS `verify-full`) | `tests/live/neon.sh` dengan `dbraft restore`, lalu alur dashboard di atas | Lulus; data, sequence, view, trigger, index, dan RLS cocok |
| 2026-12-25 | Supabase PostgreSQL 17.12 (Session pooler port 5432, TLS `verify-full`) | `tests/live/supabase.sh` dengan `dbraft restore`, lalu alur dashboard di atas | Lulus; data, sequence, view, trigger, index, dan RLS cocok |
| 2026-12-25 | PostgreSQL 16 dan 17, MySQL 8.4, MariaDB 11.4, MongoDB 8.0 (container lokal, TLS) | Skrip `tests/live/` dan alur dashboard di atas | Lulus; data cocok |

## Uji integritas storage lokal

| Tanggal | Skenario | Hasil | Perintah |
| --- | --- | --- | --- |
| 2026-12-21 | Scan penuh destination dengan objek sehat, ciphertext dimodifikasi, manifest hilang, arsip hilang, signature manifest salah, manifest rusak, dan objek tak dikenal; batas `-limit`; pembatalan context; destination bersih | Lulus: setiap masalah dilaporkan dengan kind dan backup ID yang tepat; objek sehat terverifikasi; scan bersih `OK`; tidak ada objek diubah | `go test ./internal/remote -run TestScanReportsIntegrityIssues -count=1` |
| 2026-12-21 | Endpoint worker `GET/POST /manage/integrity*`, persistensi lintas restart, alert `integrity-*`, validasi limit, dan penolakan saat worker sibuk | Lulus | `go test ./internal/worker -run TestIntegrityScanEndpointAndPersistence -count=1` |
| 2026-12-21 | API dashboard `view=integrity` dan `action=integrity-scan` termasuk auth, origin, dan validasi limit | Lulus | `node --test web/tests/management.test.mjs` |

## Belum teruji

- `pg_restore` langsung (direct connection) ke Supabase (jalur Session pooler port 5432 dan SQL Editor sudah teruji).
- Jadwal dashboard dengan SendMQ nyata ber-scope `schedules:read` dan `schedules:write`.
- Uji live AWS RDS/Aurora, MongoDB Atlas, dan Cloud SQL/Azure.
- Validasi S3 Object Lock (`COMPLIANCE`/`GOVERNANCE`) terhadap penghapusan objek sebelum masa retensi berakhir (backup/verifikasi/restore AWS S3 nyata sudah lulus pada 2026-12-17).
- Backup ke R2, B2, GCS, atau Azure Blob (MinIO S3-compatible sudah teruji otomatis via `tests/live/minio.sh` di CI).
- Worker hasil deployment AWS (`deploy/aws/`) dan EventBridge Scheduler.
