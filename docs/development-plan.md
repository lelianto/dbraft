# Rencana pengembangan DBRaft 2027

Dokumen ini menetapkan arah pengembangan DBRaft dari v0.3.0 menuju v1.0. Checklist gate rilis dan penilaian level kesiapan dipelihara di [release gate](release-gate.md). Fokusnya tiga hal: memperluas dukungan database dan storage, menguji setiap provider dengan layanan nyata, dan membuka jalur deployment di AWS. Prinsip proyek tetap: self-hosted, tanpa dependensi Go pihak ketiga, fail closed, tidak menimpa backup, dan tidak pernah mengunggah ekspor tanpa enkripsi.

## 1. Kondisi saat ini

Yang sudah berjalan dan teruji:

- Ekspor lokal PostgreSQL, Neon, Supabase, dan MongoDB. Backup terenkripsi (age) dengan manifest HMAC-SHA256 ke rclone remote. Restore by ID dengan verifikasi integritas.
- Dashboard: koneksi terkelola, onboarding Neon/Supabase/PostgreSQL/MongoDB, storage Google Drive/OAuth dan S3-compatible (fixture), jadwal SendMQ (trial dan pause), retensi dengan konfirmasi, webhook, restore ke database kosong terpisah.
- Worker dengan idempotensi delivery SendMQ, rekonsiliasi restart, batas waktu 30 menit, dan alert freshness.
- CI: `go test -race`, `go vet`, `tests/restore-drill.sh`, `tests/trigger-proxy.sh`, build dan tes web termasuk Chromium.

Celah yang harus ditutup (dari README dan roadmap):

- Backup dari sumber Supabase hosted dan `pg_restore` langsung ke Supabase belum diuji.
- Jadwal SendMQ dari dashboard dengan key nyata ber-scope `schedules:read`/`schedules:write` belum diuji.
- Storage S3-compatible baru diuji dengan fixture; belum ada uji live ke S3 atau Object Lock.
- Belum ada Neon/Supabase/AWS/Atlas di jalur uji otomatis. Bukti saat ini berasal dari drill manual.
- Satu akun admin untuk semua database. Belum ada role per database dan audit log.
- Keyring rotasi kunci manifest sudah tersedia di CLI dan worker, tetapi belum diuji lewat drill end-to-end terpisah dan belum ada di dashboard.
- Registry worker terkelola disimpan di memori proses dashboard, jadi hanya untuk satu instance.
- Adapter SQLite dan MySQL/MariaDB sudah tersedia di CLI dan worker, tetapi belum ada bukti uji live untuk keduanya. Cloud SQL, Azure Database, dan MongoDB Atlas juga belum teruji.
- Artefak dasar deployment AWS sudah ada di `deploy/aws/`, tetapi belum mencakup Object Lock, KMS, ECS/Fargate dengan EFS, dan uji live S3.

## 2. Tujuan dan prinsip

Tujuan v1.0:

1. Satu perintah dan satu alur dashboard yang dapat diandalkan untuk PostgreSQL (self-hosted, Neon, Supabase, RDS/Aurora, Cloud SQL, Azure), MongoDB (self-hosted, Atlas), dan MySQL/MariaDB.
2. Setiap provider yang diiklankan di README lulus uji live terhadap layanan nyata sebelum rilis.
3. Backup dapat disimpan di Google Drive, AWS S3 (termasuk Object Lock), dan storage S3-compatible lain.
4. Operator dapat memberi akses per database, merotasi kunci manifest, dan melihat jejak audit.
5. Jalur deployment di AWS tersedia sebagai contoh siap pakai: image, IAM, secret, scheduler, dan alert.

Prinsip:

- Uji live memakai data sintetis, akun dan project sekali pakai, serta kredensial di secret manager. Tidak ada kredensial, dump, atau token di Git.
- Semua fitur baru harus punya uji jalur gagal: kredensial salah, izin kurang, CA salah, timeout, arsip berubah, upload terputus.
- Format arsip dan manifest lama harus tetap dapat dipulihkan.
- Provider baru masuk README hanya setelah lulus gate uji live.

## 3. Matriks provider dan status wajib uji

Tingkat uji:

- **Wajib rilis**: harus lulus sebelum tag rilis. Bukti disimpan di `docs/validation.md`.
- **Wajib berkala**: dijalankan minimal mingguan di CI live dan sebelum rilis.
- **Opsional**: diuji saat ada perubahan terkait.

| Provider / jalur | Layanan | Tingkat | Skenario minimum | Kriteria lulus |
| --- | --- | --- | --- | --- |
| PostgreSQL self-hosted | Kontainer CI | Wajib rilis | Backup terenkripsi ke rclone lokal, restore ke DB kosong | Semua baris, schema, sequence, RLS cocok |
| Neon PostgreSQL | Project Neon nyata | Wajib rilis | Backup via CLI dan dashboard, restore ke project/branch terpisah, endpoint langsung `verify-full`, role baca terbatas | Data cocok, waktu tercatat, koneksi tanpa CA ditolak |
| Supabase PostgreSQL | Project Supabase nyata | Wajib rilis | Backup dari sumber Supabase, restore langsung via `pg_restore` dan via dashboard ke project kosong, uji direct connection dan session pooler | Data cocok; batasan schema terkelola terdokumentasi; kegagalan izin jelas |
| AWS RDS PostgreSQL | Instance RDS kecil | Wajib rilis | Backup dengan RDS CA bundle, role read-only, restore ke instance DB kosong | Data cocok, CA salah ditolak, versi `pg_dump` sesuai server |
| AWS Aurora PostgreSQL | Cluster Aurora kecil | Wajib berkala | Sama dengan RDS, termasuk pembacaan lewat writer endpoint | Data cocok, tidak ada perubahan pada cluster sumber |
| MongoDB self-hosted | Kontainer CI | Wajib rilis | Backup terenkripsi, restore ke DB kosong | Semua dokumen dan tipe cocok |
| MongoDB Atlas | Cluster Atlas nyata | Wajib rilis | Backup dengan user read-only dan IP access list, restore ke DB terpisah | Dokumen cocok, user tanpa izin ditolak |
| MySQL / MariaDB | Kontainer CI + satu instance terkelola | Wajib rilis (setelah fitur ada) | Backup dan restore dengan `mysqldump`/`mysql` | Semua tabel, trigger, view cocok |
| Google Drive | Akun uji | Wajib rilis | Alur yang sudah ada | Sudah terbukti; ulangi tiap rilis |
| AWS S3 | Bucket nyata | Wajib rilis | Backup ke S3 dengan IAM terbatas, verifikasi manifest, restore | Ciphertext dan manifest cocok, IAM berlebih ditolak |
| S3 Object Lock | Bucket nyata mode compliance/governance | Wajib rilis (setelah fitur ada) | Hapus objek sebelum retensi habis harus gagal; retensi setelah habis berhasil | Penghapusan ditolak sesuai kebijakan |
| S3-compatible lain (R2, B2, MinIO, GCS, Azure Blob) | Akun/bucket uji | Wajib berkala | Backup dan restore dasar | Data cocok, batasan backend terdokumentasi |
| Google Cloud SQL | Instance kecil | Opsional | Backup dan restore dasar | Data cocok |
| Azure Database for PostgreSQL | Instance kecil | Opsional | Backup dan restore dasar | Data cocok |

Kriteria lulus umum untuk semua uji restore:

- Jumlah baris/dokumen sama dengan fixture.
- Hash per baris (atau checksum tabel) sama dengan sumber.
- Schema, primary key, index, sequence, trigger, dan status RLS sesuai fixture.
- Nilai `NULL`, timestamp, boolean, dan teks non-ASCII utuh.
- Restore dijalankan pada database target kosong; DBRaft tidak menimpa objek yang sudah ada.
- Durasi backup dan restore dicatat dalam bukti rilis.

## 4. Strategi pengujian

### 4.1 Lapisan uji

1. **Unit dan fixture (setiap PR).** Sudah ada di CI: `go test -race ./...`, `go vet ./...`, `tests/restore-drill.sh`, `tests/trigger-proxy.sh`, build web dan tes Playwright.
2. **Integrasi live (terjadwal dan manual).** Skrip baru di `tests/live/` dengan pola `<provider>.sh`. Setiap skrip:
   - membaca kredensial dari environment atau secret manager;
   - membuat fixture sintetis standar;
   - menjalankan `dbraft check-config`, `backup`, verifikasi manifest, `restore-archive`, lalu restore native ke target kosong;
   - membandingkan data dengan file verifikasi bersama (`tests/live/postgres-verify.sql`, `tests/live/mongo-verify.js`);
   - membersihkan resource uji (drop schema/DB, hapus objek, cabut key);
   - keluar dengan status tidak nol jika satu kriteria gagal.
3. **End-to-end dashboard (manual per rilis).** Onboarding provider, backup, verifikasi recovery point, restore ke target kosong, retensi, alert. Hasil tercatat di `docs/validation.md`.
4. **Uji negatif wajib.** CA salah, password salah, role tanpa izin baca, token worker salah, arsip diubah, ciphertext terpotong, storage tidak tersedia, timeout di tengah upload, replay delivery. Perilaku harus fail closed.

### 4.2 Fixture standar

Satu fixture PostgreSQL dipakai untuk semua provider: tabel dengan primary key, `text`, `integer`, `boolean`, `timestamptz`, `numeric`, `jsonb`, `bytea`, sequence, satu baris `NULL`, teks non-ASCII, view, index, trigger, dan RLS pada tabel terpisah. Satu fixture MongoDB berisi semua tipe dasar dan nested document. Fixture SQLite mencakup tabel, index, view, trigger, sequence, dan uji tulis paralel. Fixture MySQL/MariaDB mencakup tabel, index, view, trigger, procedure, function, dan event.

### 4.3 Workflow CI live

- `.github/workflows/live-providers.yml` dengan `workflow_dispatch` dan jadwal mingguan. Matrix per provider, secret disimpan di GitHub Environment `live-test`.
- Job PR tidak memakai kredensial live. PR hanya menjalankan lapisan 1.
- Rilis menjalankan matrix wajib rilis dan menyimpan log, durasi, serta commit di `docs/validation.md`.
- Biaya dikendalikan: instance/bucket terkecil, satu project per provider, hapus resource setelah uji, dan alert anggaran di penyedia.

### 4.4 Bukti rilis

`docs/validation.md` berisi tabel: tanggal, commit/tag, provider, jalur (CLI/dashboard/worker), hasil, durasi backup, durasi restore, tautan log. Rilis tidak diterbitkan jika ada provider "Wajib rilis" tanpa bukti.

## 5. Fase pengembangan

Urutan ini mendahulukan pengujian provider PostgreSQL hosted yang sudah dijual di README, lalu storage/AWS, lalu keamanan, lalu mesin database baru.

### Fase 0 — Fondasi pengujian live (2 minggu, target v0.3.x)

- Tambahkan `tests/live/` dengan skrip Neon, Supabase, dan self-hosted, helper fixture dan verifikasi bersama.
- Tambahkan workflow CI live manual/mingguan dengan GitHub Environment dan approval untuk rilis.
- Buat `docs/validation.md` dan pindahkan bukti 16 Desember 2026 ke sana.
- Perbaiki celah kecil yang ditemukan saat uji live pertama.

Selesai bila: Neon dan Supabase lulus otomatis dari CI live dengan data sintetis, tanpa langkah manual.

### Fase 1 — PostgreSQL hosted lengkap (3–4 minggu, target v0.4)

- Uji dan perbaiki backup sumber Supabase hosted (`dbraft supabase` dan koneksi dashboard), termasuk direct connection, session pooler IPv4, dan CA Supabase.
- Uji restore langsung via `pg_restore` ke Supabase, Neon, dan PostgreSQL terkelola. Perbarui dokumen: apa yang tidak ikut (role global, Storage, schema terkelola) dan prosedur yang disarankan.
- Tambahkan dukungan eksplisit target restore terkelola (RDS, Aurora, Cloud SQL, Azure) dengan panduan CA, versi tool, dan parameter koneksi.
- Tambahkan provider AWS RDS/Aurora ke matriks dan onboarding dashboard.
- Perbaiki penanganan metadata yang tidak dapat ditulis saat restore ke layanan terkelola (misalnya ekstensi atau role yang dikelola penyedia) dan dokumentasikan hasilnya.

Selesai bila: Neon, Supabase, RDS, Aurora, dan self-hosted lulus uji live dan tercatat di README.

### Fase 2 — Storage cloud dan fondasi AWS (3–4 minggu, target v0.5)

- Uji live Google Drive, AWS S3, dan minimal dua backend S3-compatible lain (R2, MinIO/B2). Dokumentasikan perbedaan backend.
- Konfigurasi rclone S3 untuk AWS: region, endpoint, profil IAM, dan penulisan immutable.
- Validasi Object Lock S3: mode governance/compliance, retensi per objek, penolakan hapus. Pisahkan kredensial tulis, baca pemulihan, dan hapus.
- Tambahkan contoh deployment AWS di `deploy/aws/`: Dockerfile, task ECS/Fargate atau systemd EC2, IAM policy least privilege (per prefix bucket), Secrets Manager, parameter SSM, dan CloudWatch alarm untuk backup gagal/terlambat.
- Tambahkan opsi scheduler AWS: EventBridge Scheduler memanggil endpoint worker privat (pengganti alternatif SendMQ) dengan delivery ID stabil.
- Integrasi opsional KMS: amplop kunci age tetap dipertahankan; KMS hanya untuk melindungi kunci lokal atau secret.

Selesai bila: satu worker di AWS dapat backup dan restore end-to-end ke S3 dengan Object Lock dan IAM terbatas, dan jalur ini tercatat di `docs/validation.md`.

### Fase 3 — Keamanan, tata kelola, dan operasional (4 minggu, target v0.6)

- Role per database di dashboard (admin, operator, viewer) dengan pembatasan rute API, tanpa pernah mencatat rahasia di audit log.
- Audit log persisten untuk login, perubahan koneksi, backup, restore, jadwal, dan retensi.
- Key ID dan keyring manifest: manifest baru memuat key ID; verifikasi mencoba kunci yang cocok; prosedur rotasi diuji sebelum format diubah.
- Restore drill ke target cloud terjadwal, dengan catatan waktu terakhir sukses, durasi, dan metrik RPO/RTO di dashboard.
- Registry worker terkelola dipindahkan ke state persisten bersama agar dashboard dapat berjalan lebih dari satu instance.
- Antrian/penjadwalan internal opsional tanpa SendMQ untuk pemasangan yang tidak memakai layanan eksternal.

Selesai bila: rotasi kunci teruji dengan backup lama dan baru, role serta audit teruji, dan drill restore cloud berjalan otomatis.

### Fase 4 — Mesin database lain (4–6 minggu, target v0.7)

- MongoDB Atlas: uji live, role read-only, IP access list, restore ke DB terpisah, dokumentasi.
- MySQL/MariaDB: sumber dan restore baru (`mysqldump`/`mysql`), fixture, dashboard, worker, skrip drill, uji live.
- Google Cloud SQL dan Azure Database for PostgreSQL: uji live dasar.
- Perluas matriks provider di README hanya untuk yang sudah lulus.

Selesai bila: MySQL/MariaDB dan Atlas lulus uji live, dan setiap mesin punya skrip drill yang berjalan di CI.

### Fase 5 — Pengerasan menuju v1.0 (3–4 minggu)

- Uji beban dan data besar: durasi, pemakaian disk sementara, timeout, perilaku worker saat upload lambat.
- Uji upgrade dan kompatibilitas: backup format lama dapat diverifikasi dan dipulihkan setelah semua perubahan.
- Audit keamanan mandiri, dependensi, dan dokumentasi operasi.
- Rilis v1.0 dengan semua provider "Wajib rilis" memiliki bukti uji live terbaru.

## 6. Prioritas dan ringkasan jadwal

| Fase | Fokus | Target |
| --- | --- | --- |
| 0 | Fondasi uji live | v0.3.x |
| 1 | Neon, Supabase, RDS/Aurora | v0.4 |
| 2 | S3, Object Lock, deployment AWS | v0.5 |
| 3 | Role, audit, rotasi kunci, drill cloud | v0.6 |
| 4 | Atlas, MySQL/MariaDB, Cloud SQL/Azure | v0.7 |
| 5 | Pengerasan dan v1.0 | v1.0 |

## 7. Bukan tujuan (saat ini)

- Backup fisika atau PITR/WAL archiving. DBRaft tetap backup logis; PITR adalah tanggung jawab database atau penyedia.
- Control plane SaaS terkelola. DBRaft tetap dijalankan di infrastruktur pengguna.
- Migrasi data antar mesin database.
- Dukungan DynamoDB, Redis, atau database non-relasional lain sebelum MySQL dan Atlas stabil.
- Menyimpan kunci enkripsi di server. Kunci age tetap offline; KMS hanya opsional untuk melindungi secret.

## 8. Risiko dan mitigasi

- **Batas layanan terkelola**: role dan schema khusus tidak dapat ditulis atau dibaca. Mitigasi: dokumentasikan batasan, uji restore langsung, dan sediakan opsi `--no-owner --no-privileges` yang sudah dipakai.
- **Versi tool tidak cocok**: `pg_dump` harus minimal versi mayor server. Mitigasi: cek versi di `check-config`, uji live, dan pesan error yang jelas.
- **Biaya uji live**: gunakan resource terkecil, matikan otomatis, hapus setelah uji, dan batasi jadwal.
- **Kebocoran rahasia**: semua secret di GitHub Environment/secret manager, data sintetis, rotasi setelah uji, dan pemeriksaan log.
- **Perubahan provider**: API dan batasan hosting dapat berubah. Mitigasi: CI live mingguan mendeteksi regresi lebih awal.

## 9. Status implementasi

- **Fase 0 (selesai, menunggu uji live):** skrip `tests/live/` untuk Neon, Supabase, PostgreSQL terkelola, dan MongoDB/Atlas; fixture sintetis; workflow `.github/workflows/live-providers.yml`; panduan [uji live provider](live-testing.md); log bukti [validasi](validation.md).
- **Fase 2 (sebagian):** contoh deployment AWS di `deploy/aws/` (Dockerfile, systemd EC2, IAM policy S3 per prefix, Lambda penerus EventBridge Scheduler, panduan alert). Belum: Object Lock, KMS, ECS/Fargate dengan EFS, dan uji live S3.
- **Fase 3 (sebagian):** rotasi kunci manifest sudah diimplementasikan: manifest versi 2 dengan key ID dan `DBRAFT_MANIFEST_KEYRING_FILE`; manifest versi 1 tetap dapat diverifikasi. Lihat [rotasi kunci manifest](key-rotation.md). Belum: role per database, audit log, drill cloud terjadwal, registry multi-instance, scheduler internal.
- **Fase 1, 5:** belum dikerjakan. Fase 1 memerlukan kredensial Neon/Supabase/AWS untuk uji live.
- **Fase 4 (sebagian):** adapter SQLite dan MySQL/MariaDB untuk backup dan restore arsip ada di CLI dan worker, termasuk fixture dan skrip live `tests/live/sqlite.sh` dan `tests/live/mysql.sh`. Belum: bukti uji live MySQL/MariaDB, dashboard, Atlas, Cloud SQL, Azure.

## 10. Langkah berikutnya

1. Setujui matriks provider dan tingkat uji di bagian 3.
2. Isi secret dan variable untuk workflow live, lalu jalankan job Neon dan Supabase.
3. Catat hasil di `docs/validation.md` dan perbaiki temuan sebelum Fase 1.
4. Validasi deployment AWS dengan bucket S3 uji dan data sintetis.
