# Implementasi DBRaft Agent Recovery v0.1

Target rilis pertama adalah memulihkan satu agent support ke lingkungan baru, melanjutkan satu tiket dari checkpoint tersimpan, dan membuktikan bahwa drafnya memakai dokumen yang dipulihkan. Drill berjalan di CI dengan PostgreSQL, `age`, `rclone` local backend, dan fixture Go deterministik. Seluruh data uji dibuat saat test berjalan.

Cakupan v0.1 adalah CLI Linux, satu agent per database PostgreSQL khusus, dan dokumen lokal UTF-8 yang immutable. Target restore memakai major PostgreSQL yang sama. Model hosted, vector store, pemulihan lintas runtime, aktivasi produksi, dan retensi otomatis masuk fase berikutnya. Runtime fixture dimiliki repo agar perilaku checkpoint dan kontrak pengujiannya bisa dikontrol.

## 1. Kontrak runtime

Simpan schema dan data fixture contoh di `examples/support-agent/`. Letakkan adapter Go yang dipakai CLI di `internal/agentrecovery/supportfixture/` dengan Go standard library dan `psql` melalui `postgres.Connection`. Simpan tabel dalam schema `support_agent` dan pakai ID eksplisit agar fixture tidak bergantung pada state sequence. Runner menerima konfigurasi dari operator. Prompt dan isi dokumen diperlakukan sebagai data, dan fixture menentukan langkah berikutnya lewat transisi eksplisit.

| Data | Kontrak v0.1 |
| --- | --- |
| `agent_definition` | Satu baris berisi `agent_id`, `runtime_version`, `prompt`, `model_ref`, `policy_version`, dan `fixture_version`. Hanya `support-fixture/v1` dan kebijakan `draft-only/v1` yang dilayani. |
| `documents` | `doc_id`, `sha256`, dan `bytes`. Dokumen dirujuk dari tiket lewat foreign key, disimpan sebagai `blobs/<sha256>.txt`, dan dibatasi 1 MiB per dokumen. |
| `tickets` | Input tiket dan referensi dokumen. Semua tiket dalam DB fixture ikut dipulihkan. |
| `checkpoints` | `ticket_id`, `step`, dan `revision`. Nilai `step` yang dipakai drill adalah `ready_to_draft`, `drafted`, dan `needs_review`. |
| `tool_journal` | `action_id` unik, `ticket_id`, `tool`, dan status `prepared`, `succeeded`, atau `unknown`. Unique constraint memproteksi aksi yang sama per tiket dan revisi. |
| `drafts` | `ticket_id`, `input_revision`, `citation_doc_id`, `citation_sha256`, dan teks draf. Unique constraint pada pasangan tiket dan revisi input. |

Publish dokumen dengan membuat file utuh dan memverifikasi digest sebelum transaksi DB mereferensikannya. Direktori corpus hanya bisa ditulis oleh publisher tepercaya. Publisher memakai pembuatan file immutable tanpa overwrite. Hapus blob dari disk hanya di luar v0.1 sehingga referensi yang masih terlihat oleh snapshot lama tetap valid.

Ketika drill melanjutkan tiket, runner mengambil checkpoint yang diminta dan mengunci barisnya di transaksi. Untuk `ready_to_draft`, runner membaca teks dari blob hasil restore, menghitung digest, membuat draf deterministik, dan menyimpan draf serta perubahan checkpoint dalam satu transaksi. Retry untuk revisi yang sudah selesai membaca draf yang ada. Tiket dengan niat aksi eksternal `prepared` atau hasil `unknown` masuk `needs_review` dalam mode restore. Runtime fixture tidak memuat implementasi pengiriman email, pembayaran, atau webhook. Hasil aksi yang sudah tercatat `succeeded` tetap tersimpan dan tidak dijalankan ulang.

Urutan apply yang dipakai implementasi dan uji race:

1. Mulai transaksi dan `SELECT ... FOR UPDATE` checkpoint tiket. Seluruh penulis jurnal fixture mengambil lock baris checkpoint yang sama sebelum mengubah jurnal.
2. Cari hasil untuk `input_revision` yang diminta. Jika draf sudah ada, kembalikan hasil tersimpan. Jika checkpoint sudah `needs_review` untuk revisi itu, kembalikan status tersebut. Revisi lain menghasilkan `checkpoint_conflict`.
3. Untuk `ready_to_draft`, cek jurnal dan ubah ke `needs_review` jika ada aksi ambigu. Pertahankan revisi di status tersebut agar retry menghasilkan keputusan yang sama.
4. Pada jalur draf, masukkan `drafts(ticket_id, input_revision, ...)` dan majukan checkpoint dari revisi `n` ke `n+1` dengan `UPDATE ... WHERE ticket_id = ... AND revision = ... AND step = 'ready_to_draft'`. Set `step = 'drafted'` dan pastikan tepat satu baris berubah. Commit sebelum emit hasil.

Pakai parameter `psql` yang dikutip sebagai literal atau input yang sudah tervalidasi untuk ID dan revisi. Gunakan query terpisah yang dijalankan melalui sesi yang sama selama transaksi. Jika CLI kehilangan hasil commit, retry dengan `ticket_id` dan `input_revision` yang sama akan membaca hasil yang sudah commit atau menyelesaikan transaksi yang belum pernah commit.

## 2. Perintah CLI dan konfigurasi

Usulan perintah baru berikut memakai argumen tunggal yang bisa langsung dipakai oleh test harness.

```bash
dbraft agent backup -source-db support_src -corpus /srv/support/corpus
dbraft agent verify -id "$id" -identity /secure/recovery.agekey
dbraft agent restore -id "$id" -identity /secure/recovery.agekey \
  -target-db support_drill -out /srv/drills/run-001
dbraft agent drill -target-db support_drill -dir /srv/drills/run-001 \
  -ticket-id T-100 -revision 7
```

`backup`, `verify`, dan `restore` memakai `DBRAFT_REMOTE` yang dialokasikan khusus untuk bundle agent. CLI mengharuskan prefix remote khusus `agents-v1` sebagai segmen path terakhir dan menolak root remote. Gunakan `DBRAFT_AGE_RECIPIENT` dan key file atau keyring manifest yang sudah didukung. ID `agent-<32 karakter hex acak>` dibuat dengan `crypto/rand` dan dipakai sebagai nama `<id>.age`. Jalur by-ID mengambil objek dari remote yang dikonfigurasi operator.

Sumber menggunakan konfigurasi libpq `PG*` yang ada. Target memakai `postgres.Connection{Prefix: "DBRAFT_TARGET_", Database: ...}` dengan environment seperti `DBRAFT_TARGET_PGHOST`, `DBRAFT_TARGET_PGPORT`, `DBRAFT_TARGET_PGUSER`, `DBRAFT_TARGET_PGPASSFILE`, dan `DBRAFT_TARGET_PGSSLROOTCERT`. Koneksi memakai `verify-full`. Provision target sebagai database baru pada server drill terisolasi. Jalankan restore dengan role terbatas tanpa superuser dan tanpa kredensial sumber. Direktori induk `-out` harus sudah ada, privat, dan di bawah kendali operator. Path `-out` sendiri wajib baru.

Setiap perintah menulis satu objek JSON ke stdout saat sukses. Field umum adalah `schema`, `status`, dan `duration_ms`. `backup` mengembalikan `backup_id`, `captured_at`, dan `ciphertext_bytes`. `verify` mengembalikan `backup_id` dan `document_count`. `restore` mengembalikan `backup_id`, `ready_file`, dan `document_count`. `drill` mengembalikan `backup_id`, `ticket_id`, `input_revision`, `checkpoint`, `citation_id`, `citation_sha256`, dan `external_tool_calls`.

Kegagalan memberi exit code `1` dan satu kode error tetap di stderr, misalnya `archive_unverified`, `bundle_invalid`, `target_not_empty`, atau `restore_commit_unknown`. Argumen invalid memakai exit code `2`. `needs_review` adalah hasil sukses drill untuk skenario yang memang mengharapkan review. Harness wajib menguji field `checkpoint` sesuai skenario. Pesan error dan laporan CI tidak membawa isi prompt, dokumen, password, atau path private key.

## 3. Format arsip

Satu recovery point memakai satu TAR sebagai plaintext logis. `remote.Run` membungkusnya menjadi objek `.age` dan menerbitkan manifest `.age.json` yang sudah digunakan DBRaft. Seluruh metadata aplikasi berada di dalam ciphertext. Manifest luar tetap memakai format dan keyring yang ada.

| Entry TAR | Isi |
| --- | --- |
| `bundle.json` | `schema: dbraft.agent/v1`, `backup_id`, `captured_at`, `postgres_major`, `runtime_version`, `policy_version`, digest dan ukuran dump, serta daftar `doc_id`, `sha256`, dan `bytes`. |
| `db.dump` | Dump PostgreSQL custom format dari database khusus agent. |
| `blobs/<sha256>.txt` | Satu file per digest unik yang disebut di `bundle.json`. |

Tulis `bundle.json` pertama, `db.dump` kedua, lalu blob berdasarkan urutan digest. Parser memakai allowlist entry dan membuat nama file sendiri dari digest yang tervalidasi. Terima regular files dengan ukuran persis sesuai metadata. Tolak symlink, hardlink, path absolut, path traversal, duplikat entry, blob ekstra atau hilang, versi schema tak dikenal, dan data tersisa setelah akhir TAR selain padding TAR yang valid. Validasi JSON menolak unknown field, duplicate key, dan nilai JSON kedua. Validasi digest berupa 64 karakter hex huruf kecil. Cocokkan ID bundle dengan `-id`.

Batas usulan awal adalah 1 MiB untuk JSON, maksimal 256 dokumen logis, 1 MiB per dokumen, 256 MiB untuk dump dan seluruh blob digabung, serta 258 MiB untuk plaintext TAR termasuk header dan padding. Terapkan batas plaintext selama download/dekripsi sebelum publikasi staging, selain batas ukuran per entry. Semua digest diverifikasi selama streaming. Fixture menguji input persis di batas dan satu byte lebih besar.

## 4. Konsistensi backup dan publikasi

1. Buka sesi PostgreSQL `REPEATABLE READ READ ONLY`, panggil `pg_export_snapshot()` sebagai operasi snapshot pertama, dan catat timestamp server sebagai `captured_at`. Baca `server_version_num`, definisi agent, dan daftar blob dalam sesi itu. Gunakan akun backup baca saja.
2. Tambah method export snapshot di `internal/postgres` yang memakai koneksi libpq dan `runDump` yang sudah ada. Jalankan `pg_dump --snapshot=<id>` dengan snapshot dari sesi yang tetap terbuka, ke file staging privat yang dibatasi ukurannya. Pakai custom format, tanpa owner, ACL, publication, atau subscription. Jalankan backup saat schema stabil selama v0.1. Selesaikan transaksi setelah `pg_dump` selesai. Jika sesi atau dump gagal, batalkan capture.
3. Buka blob berdasarkan digest dari daftar snapshot, verifikasi ukuran dan hash saat membaca, lalu stream TAR melalui implementasi `backup.Source`. Gunakan private working directory untuk dump dan buka hanya regular file dalam corpus tepercaya. Metadata `captured_at` menggambarkan snapshot DB dengan dokumen immutable yang dirujuk snapshot itu.
4. Panggil `remote.Run` dengan nama `<id>.age`. Reuse enkripsi `age`, upload melalui `rclone`, verifikasi read-back, dan penerbitan manifest bertanda tangan. Recovery point dianggap siap jika manifest yang cocok bisa diautentikasi dan ciphertext lulus verifikasi. Daftar mentah `remote.Catalog.List` juga bisa melihat ciphertext tanpa manifest, jadi daftar tersebut tidak boleh dipakai sebagai daftar recovery point siap pakai.
5. Pada timeout setelah kemungkinan upload, laporkan ID percobaan di error terstruktur tanpa menyatakan status sukses. Operator bisa menjalankan `agent verify` untuk ID tersebut. Jika tak dapat diverifikasi, retry capture dengan ID baru. Biarkan objek parsial untuk pemeriksaan operator. Cleanup staging lokal pada pengembalian normal atau cancel. Direktori yang tertinggal setelah penghentian paksa diperlakukan sebagai data sensitif dan dibersihkan di host drill menurut umur direktori.

Teruskan `context.Context` dari CLI ke query, dump, baca file, proses enkripsi, dan remote. Gunakan review unit untuk memastikan sesi snapshot ditutup, child process di-wait, dan dump plaintext tidak masuk remote pada semua jalur gagal.

## 5. Verify, restore, dan drill

### Verify

Pakai `remote.Catalog` by-ID untuk mengautentikasi manifest dan memeriksa ciphertext saat dekripsi. Tambahkan entry point `RestoreBounded` pada catalog yang memakai jalur dekripsi yang sama dan writer dengan limit byte. Pertahankan perilaku `Restore` yang lama untuk pemanggil yang sudah ada. Dekripsi ke staging privat, lanjutkan parsing TAR hanya setelah download, digest ciphertext, dan dekripsi berhasil. `agent verify` memeriksa struktur bundle dan seluruh hash tanpa menyentuh PostgreSQL target.

### Restore

1. Reservasi direktori dengan `os.Mkdir` agar dua restore dengan `-out` sama tidak bisa berjalan bersama. Materialisasikan dan validasi bundle di sana sebelum mengubah target. Catat identitas tujuan dari konfigurasi operator dan gunakan PostgreSQL target khusus yang belum dipakai runtime.
2. Gunakan `postgres.Connection.Restore` untuk memeriksa target kosong dan menerapkan dump dalam satu transaksi. Pada callback `RestoreSession`, cocokkan major target, satu definisi agent, runtime/policy version, serta daftar dokumen DB dengan manifest internal. Query rekonsiliasi menggunakan SQL tetap dan membaca kolom identitas berformat terbatas. Perbedaan memicu rollback sebelum commit.
3. Setelah acknowledgement commit, hapus dump dan TAR dari staging, lalu terbitkan `READY.json` menggunakan `backup.Run` di direktori hasil restore. Pertahankan `bundle.json` dan blob privat untuk drill. Marker lokal berisi backup ID, digest `bundle.json`, versi, serta nama DB, OID DB, dan host/port hasil konfigurasi. `drill` memeriksa marker, konfigurasi target, dan invariannya sebelum menjalankan fixture.
4. Jika restore gagal sebelum perubahan DB, hapus staging yang dibuat percobaan itu. Jika status commit ambigu atau publikasi marker gagal setelah commit, pertahankan material rekonsiliasi dalam direktori privat, tanpa marker kesiapan yang valid. Retry dengan DB dan direktori baru. Tidak ada `DROP` otomatis atas target yang dipilih operator.

Provision target unik per percobaan dan batasi koneksi ke CI runner atau operator yang menjalankan drill. Reuse advisory transaction lock dari `postgres.Connection.Restore`, yang diambil sebelum pemeriksaan target kosong. Dua restore ke target yang sama akan memeriksa target secara serial. Setelah restore pertama commit, percobaan kedua melihat schema yang sudah terisi. Batasi durasi tunggu lewat context deadline.

### Drill

`agent drill` menjalankan adapter `support-fixture/v1` yang dikompilasi bersama binary. Bundle dan definisi agent tidak dapat memilih shell command, program, atau URL tool. Adapter hanya mengakses PostgreSQL target dan file corpus hasil restore. Output validasi cukup memuat ID, checkpoint, digest sitasi, dan hitungan aksi. Draf lengkap tetap di DB fixture supaya test bisa mencocokkan teks lewat query independen.

## 6. Uji end-to-end sebagai gate rilis

Tambahkan `tests/agent-recovery-drill.sh` ke [Go CI](../.github/workflows/ci.yml) setelah drill PostgreSQL yang sudah ada. Pakai pola TLS loopback dan temporary keys dari [restore-drill.sh](../tests/restore-drill.sh). Harness membuat dua cluster sementara dengan port, direktori data, dan password file berbeda. Build CLI dari checkout, gunakan `rclone` local remote terpisah, dan hapus fixture sandbox saat selesai. Fixture dan skenario tidak memerlukan API key atau provider cloud.

### Jalur utama

1. Seed `T-100` dengan checkpoint `ready_to_draft` revisi `7`, dokumen `DOC-1` berisi frasa unik sintetis, dan satu aksi lama berstatus `succeeded`. Tambah `T-200` dengan aksi kirim berstatus `prepared` untuk uji `needs_review`.
2. Jalankan `agent backup`, baca ID dari JSON, dan periksa remote berisi pasangan `.age` dan `.age.json`. Assert header `age-encryption.org/v1` dan lakukan pencarian di remote untuk memastikan frasa canary plaintext tidak muncul.
3. Hentikan cluster sumber dan pindahkan corpus sumber dari lokasi awal. Jalankan `verify`, `restore`, dan `drill` dalam proses baru yang hanya menerima konfigurasi target, remote, dan recovery keys. Pastikan sumber benar-benar tak dapat dijangkau.
4. Query target langsung dengan `psql`. Assert `T-100` pindah ke `drafted`, ada tepat satu draf untuk revisi input `7`, teks memuat frasa yang hanya ada di `DOC-1`, dan digest sitasi cocok dengan hash yang dihitung harness dari dokumen fixture. Assert aksi lama tetap `succeeded` dan tidak ada record pengiriman baru.
5. Jalankan ulang drill `T-100` dengan revisi yang sama. Assert row draf dan hash isinya sama. Jalankan drill `T-200`, assert checkpoint `needs_review`, draft count nol untuk tiket itu, dan jurnal pengiriman tidak bertambah.
6. Simpan `backup_id`, waktu capture, durasi restore, durasi drill, checkpoint aktual, dan hasil assertion sebagai log JSON tersanitasi. Status sukses CI bergantung pada query dan assertion harness, selain exit code CLI.

### Matriks kegagalan

| Skenario | Level | Bukti yang wajib dicek |
| --- | --- | --- |
| Ciphertext diubah, manifest dipalsukan, manifest hilang, atau identity salah | E2E | `verify` dan `restore` gagal, DB target kosong, dan tidak ada `READY.json`. Setiap varian memakai salinan remote dan target tersendiri. |
| Dump gagal atau satu blob sumber hilang, berubah, atau melebihi batas | E2E | Backup gagal sebelum manifest dipublikasikan dan canary tidak muncul di remote. |
| Upload terputus setelah ciphertext mulai dikirim | Integrasi remote | CLI mengembalikan error. ID percobaan yang hanya punya ciphertext ditolak oleh `agent verify`. Retry dengan ID baru tetap bisa dipulihkan. |
| Blob ekstra, traversal, link, entry duplikat, JSON duplicate key, atau TAR berlebih | Unit | Parser menolak sebelum menulis ke luar staging dan sebelum restore DB. |
| Update checkpoint terjadi antara pembacaan daftar blob dan `pg_dump` | Integrasi PostgreSQL | Inventaris dan dump tetap berasal dari snapshot yang sama. Sinkronkan writer dengan barrier test, bukan fixed sleep. |
| Manifest internal berbeda dari hasil query dump yang valid | E2E | Buat bundle uji dengan hash TAR valid tetapi referensi DB dan daftar dokumen berbeda. Jalankan pipeline upload nyata, lalu assert transaksi target rollback dan marker absen. |
| Target berisi tabel sentinel, output sudah ada, atau dua restore berebut target | E2E | Sentinel dan direktori lama utuh. Untuk target kosong yang diperebutkan, maksimal satu restore lulus dan tepat satu marker siap. |
| Cancel sebelum commit dan acknowledgement commit hilang | Integrasi | Cancel sebelum commit meninggalkan target kosong. Setelah acknowledgement hilang, CLI melaporkan hasil ambigu dan marker kesiapan absen. Gunakan fault injection test pada boundary commit. |
| Aksi eksternal `prepared` atau `unknown` | E2E | Checkpoint `needs_review`, aksi eksternal nol, dan retry mempertahankan status review. |

Sebelum merge, jalankan `go test ./...`, `go vet ./...`, `bash tests/restore-drill.sh`, dan `bash tests/agent-recovery-drill.sh`. Go CI tetap menjalankan race detector. Jalankan drill agent dua kali dari workspace bersih untuk memeriksa bahwa fixture mandiri dan kunci uji tidak bocor. Simpan bukti rilis sebagai log test tersanitasi.

## 7. Urutan PR

| PR | Perubahan | Gate merge |
| --- | --- | --- |
| 1 | Schema, runner support fixture, corpus immutable, transisi checkpoint, dan unique constraints. | Verifikasi dengan PostgreSQL nyata untuk dua worker yang mengambil tiket dan retry revisi yang sama. |
| 2 | Snapshot export di `internal/postgres`, format TAR di `internal/agentrecovery`, dan wiring `agent backup` serta `agent verify` di `internal/cli`. | Snapshot race test, parser negatif, remote read-back, dan verifikasi backup lama tetap lulus. |
| 3 | `agent restore` dan `agent drill`, marker kesiapan, transaksi rekonsiliasi, dan harness CI. | Jalur sumber mati, rollback, target terisi, dan aksi ambigu lulus di CI. |
| 4 | Tambah sumber object storage versioned dan adapter satu runtime eksternal. | Adapter dapat memulihkan fixture yang sama dan menyatakan cakupan checkpoint, compatibility, serta batas aksi eksternal. |

PR 1–3 menghasilkan demo yang bisa diuji tanpa akun cloud. Setelah itu, gunakan manifest berisi banyak artefak jika ukuran atau kebutuhan restore parsial menuntutnya. Syarat desain berikutnya adalah publikasi manifest induk setelah semua referensi objek siap dan retensi yang memahami dependensi antar-arsip.
