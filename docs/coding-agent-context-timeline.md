# Analisis dan rancangan backup timeline coding agent

Riset publik diperiksa pada 26 Desember 2026. Dokumen ini mengusulkan fitur DBRaft untuk developer yang perlu pindah dari Claude Code ke Codex, kembali lagi beberapa hari kemudian, atau melanjutkan task dari mesin baru. [Rancangan Agent Recovery](agent-recovery-implementation.md) membahas pemulihan runtime aplikasi. Dokumen ini membahas pemulihan konteks pekerjaan developer dari Git, transcript yang tersedia, dan bukti pengujian.

Perintah yang tersedia dan batas implementasi awal dicatat di [panduan penggunaan](context-quickstart.md). Bagian arsitektur di bawah juga memuat opsi lanjutan yang harus dinilai lewat pilot.

**Rekomendasi.** Bangun satu jalur vertikal Claude Code ↔ Codex dengan paket handoff portabel, timeline per task dan worktree, serta backup inkremental terenkripsi. Jadikan pemulihan di mesin bersih sebagai syarat rilis. Ekspor handoff sebagai pesan pengguna untuk sesi baru supaya kontrak yang sama berlaku di kedua arah. Gunakan impor native sebagai pembanding dan integrasi opsional jika pengujian menunjukkan manfaatnya.

## 1. Masalah yang ditemukan di publik

| Bukti publik | Kebutuhan yang terlihat | Batas bukti |
| --- | --- | --- |
| Developer yang berpindah antara Claude Code dan Codex untuk jenis task berbeda atau membagi pemakaian melaporkan perlu menjelaskan ulang pekerjaan. Solusi komunitas mencakup catatan per task, issue tracker, dan handoff Markdown. [Diskusi r/claude](https://www.reddit.com/r/claude/comments/1uzv9ow/how_do_you_share_codding_session_between_claude/) · [Diskusi r/codex](https://www.reddit.com/r/codex/comments/1uzv7pt/how_do_you_share_codding_session_between_claude/) | Handoff perlu membawa tujuan, perubahan, percobaan yang gagal, dan langkah berikutnya saat pengguna berganti tool di tengah task. | Laporan pengguna. Frekuensi masalah pada populasi developer belum terukur. |
| Pengguna T3 Code meminta handoff lintas provider dan mengusulkan sesi baru yang menerima riwayat terformat setelah upaya continuation native menghadapi ketidakcocokan. [T3 Code #3797](https://github.com/pingdotgg/t3code/issues/3797) | Riwayat yang bisa dibaca agent penerima punya nilai meskipun state sesi provider tidak bisa dipindahkan utuh. | Permintaan fitur pada satu harness. |
| Pengguna Codex melaporkan impor sesi Claude Code yang sudah bertambah dapat terdeteksi tetapi tidak memperbarui thread hasil impor. [Codex #53403](https://github.com/openai/codex/issues/53403) | Handoff berulang perlu mencatat sampai revisi mana yang dibawa. Claude → Codex → Claude harus mempertahankan kontribusi kedua sisi dan menghindari pengulangan konteks. | Laporan perilaku pada versi tertentu. Reproduksi ulang saat mempertimbangkan adapter native. |
| Pengguna meminta sesi Codex lintas perangkat. Pengguna Claude Code melaporkan perubahan path kerja dapat memutus penemuan sesi. [Diskusi Codex #14067](https://github.com/openai/codex/discussions/14067) · [Claude Code #41630](https://github.com/anthropics/claude-code/issues/41630) | Identitas proyek dan checkpoint harus bertahan setelah clone dipindahkan, serta membedakan dua task yang memakai repo sama. | Permintaan dan laporan publik. Kemampuan native terus berubah. |
| Ada laporan transcript Claude Code terhapus meski pengaturan retensi sudah diperpanjang. Penulis isu menyebut membuat backup ke remote `rclone` sebagai solusi. [Claude Code #41458](https://github.com/anthropics/claude-code/issues/41458) | Backup harus tetap dapat dipulihkan ketika log lokal dan katalog asal tidak tersedia. | Laporan kehilangan data dan solusi dari pengguna. Penyebab dan prevalensi tidak disimpulkan dari laporan itu. |

### Kasus yang paling penting untuk diuji

1. **Limit tercapai ketika baru selesai debugging.** Claude Code sudah membuktikan dua pendekatan gagal. Codex perlu tahu hasil test, batasan yang memicu kegagalan, dan langkah berikutnya, termasuk saat Claude tidak bisa diminta menulis ringkasan terakhir.
2. **Pindah tool untuk second opinion.** Pengguna memilih paket `review` berisi tujuan, diff yang relevan, dan hasil test. Keputusan lama tersedia lewat referensi. Paket `continue` untuk melanjutkan kerja memasukkan keputusan yang masih aktif dan pendekatan yang sudah ditolak.
3. **Pindah balik setelah agent kedua mengedit kode.** Riwayat mencatat hubungan antar-checkpoint dan sumber setiap fakta. Test Codex yang gagal setelah perubahan baru tampil berdampingan dengan hasil Claude yang lulus pada state lama.
4. **Melanjutkan setelah beberapa minggu atau kehilangan mesin.** Developer menarik katalog dari Drive, menemukan checkpoint berdasarkan task dan waktu, lalu mengaitkannya ke clone baru. Kalau commit dasar hanya pernah ada di mesin lama, konteks masih bisa dibaca dengan status `base_missing`.
5. **Dua task paralel pada repo yang sama.** Kedua worktree punya timeline sendiri. Handoff untuk task A tidak membawa test output, patch, atau percakapan task B.

Target awal adalah developer yang sudah memakai dua CLI pada repo yang sama. Sinyal publik mendukung eksperimen produk. Ukuran pasar, frekuensi handoff, dan kesediaan membayar perlu diuji langsung.

## 2. Solusi yang sudah tersedia

| Solusi | Kemampuan yang bisa dijadikan baseline | Konsekuensi desain |
| --- | --- | --- |
| Impor native Codex | `/import` mendukung Claude Code dan Cursor. Dokumentasi CLI menyebut hingga 50 chat dalam 30 hari. App Server mendokumentasikan item migrasi `SESSIONS` beserta jenis konfigurasi lain. [Panduan impor Codex](https://learn.chatgpt.com/docs/import) · [Codex App Server](https://learn.chatgpt.com/docs/app-server#detect-and-import-external-agent-config) | Impor satu arah dari sesi baru sudah tersedia. Uji DBRaft pada perpindahan berulang, arah sebaliknya, checkpoint lama, dan pemulihan dari arsip. |
| txcript | Konversi dan continuation native lewat model transcript umum. Cakupan yang bertahan bergantung pada data sumber dan representasi target. Jalur `continue` menulis sesi ke lokasi milik harness target. [README txcript](https://github.com/skillsynchq/txcript/blob/main/README.md) · [Panduan txcript](https://github.com/skillsynchq/txcript/blob/main/docs/usage.md) | Konversi format dapat meningkatkan fidelitas chat. Ia menambah matriks kompatibilitas, penulisan state target, dan kebutuhan menguji migrasi per versi. |
| tagteam-ai dan codex-claude-handoff | Ada handoff Git-aware, pemeriksaan kelengkapan handoff, dan peluncuran agent berikutnya. Ada pula briefing lokal saat sesi dimulai. [tagteam-ai](https://github.com/MHRabea/tagteam-ai) · [codex-claude-handoff](https://github.com/enskose/codex-claude-handoff) | Ini pesaing langsung untuk workflow harian. Preview state Git dan cara pemakaian lewat CLI native layak menjadi standar dasar. |
| Entire dan Kurrent Capacitor | Entire mengaitkan sesi ke commit. Capacitor mendokumentasikan capture transcript dan mendemonstrasikan Claude Code → Codex. [Entire CLI](https://github.com/entireio/cli) · [Arsitektur Capacitor](https://www.kurrent.io/docs/capacitor/getting-started/system-architecture/) · [Demo handoff Capacitor](https://www.youtube.com/watch?v=6NCx7LGJbGs) | Timeline dan handoff sudah dikerjakan produk lain. Uji nilai DBRaft pada checkpoint sebelum commit dan recovery dari storage yang dikelola pengguna. |
| CASS dan Claude Session Backup | CASS mengambil bukti dari riwayat menjadi paket terbatas. Claude Session Backup mencatat timeline dan mendokumentasikan pemulihan sesi dari arsip Git. [Kontrak CASS Pack](https://github.com/Dicklesworthstone/coding_agent_session_search/blob/main/docs/planning/ANSWER_PACKS_CONTRACT.md) · [Claude Session Backup](https://github.com/DazzleML/Claude-Session-Backup) | Search, paket ringkas, dan restore sudah memiliki preseden. Nilai gabungannya perlu dibuktikan lewat workflow pemulihan yang lengkap. |

Pilihan v0.1 adalah **timeline sebagai sumber bukti, paket handoff sebagai antarmuka lintas tool**. Pertahankan `HANDOFF.md` manual, native import, dan transcript lengkap sebagai pembanding. Native resume layak ditambahkan setelah kebutuhan fidelitas chat terbukti dan versi yang didukung bisa diuji. Pemindahan proses aktif, tool approval, model state internal, browser state, dan kredensial berada di luar kontrak handoff.

## 3. Alur penggunaan dan kontrak CLI

Contoh di bawah adalah antarmuka usulan. Proyek berisi dua worktree yang sudah dihubungkan ke ID proyek yang sama. Sesi sumber dipilih eksplisit setelah pengguna memeriksa daftar kandidat yang cocok dengan worktree.

```bash
dbraft context checkpoint -task DBR-42 -source claude-code -session "$claude_session" -label before-switch
dbraft context handoff -checkpoint "$a" -target codex -mode continue -out /private/dbr-42-codex.md
dbraft context checkpoint -task DBR-42 -source codex -session "$codex_session" -from-handoff "$handoff_a" -label after-test
dbraft context backup -project "$project_id"
```

Di antara dua checkpoint, pengguna membuka sesi Codex baru pada worktree yang dipilih dan memberikan Markdown sebagai pesan pengguna. `-from-handoff` menghubungkan pekerjaan Codex ke task dan checkpoint sebelumnya. Buat paket dari checkpoint Codex untuk kembali ke Claude Code. Artefak dapat diinspeksi sebelum diteruskan. Di v0.1, DBRaft tidak meluncurkan agent atau melakukan edit kode sebagai efek capture dan restore.

```bash
dbraft context pull -project "$project_id" -month 2026-12 -identity /secure/recovery.agekey
dbraft context timeline -project "$project_id" -task DBR-42 -json
dbraft context handoff -checkpoint "$b" -target claude-code -mode continue -out /private/dbr-42-claude.md
```

`checkpoint` menghasilkan `checkpoint_id` serta status capture dan Git. `backup` menghasilkan jumlah checkpoint yang terbit, jumlah segmen baru, byte sebelum kompresi, byte ciphertext, dan jumlah percobaan yang masih tertunda. `pull` memerlukan root remote yang benar beserta konfigurasi akses, recovery keys, dan ID proyek. Ia membangun ulang cache katalog bulan yang dipilih. `timeline` mengembalikan status kelengkapan katalog serta filter task, worktree, agent, dan rentang waktu. Mode JSON memakai schema berversi. File tujuan handoff harus baru dan privat. Error yang dapat ditindaklanjuti mencakup `session_ambiguous`, `source_unsupported`, `base_missing`, `history_gap`, dan `archive_unverified`.

## 4. Capture dan model data

### Identitas, urutan, dan bukti

| Entitas | Kontrak |
| --- | --- |
| `project_id` | ID acak proyek yang disimpan dalam konfigurasi DBRaft dan dapat dihubungkan ke clone lain secara eksplisit. Nama repo, URL Git remote, serta path hanya membantu pencocokan. |
| `worktree_id`, `task_id` | ID worktree lokal dan task yang dipilih pengguna. Dua worktree tak digabung berdasarkan nama branch atau task. Saat pindah mesin, relasi `from_checkpoint_id` dan pemilihan proyek menghubungkan salinan baru ke task lama. |
| `stream_id`, `generation`, `seq` | Stream mengikat instalasi, worktree, adapter, dan native session. Urutan ditentukan oleh nomor event per stream dan generasi. Waktu UTC dipakai untuk tampilan. Pergantian mesin atau penulis menghasilkan stream baru. |
| `event` | `event_id`, sumber dan versi adapter, sequence, waktu sumber jika ada, jenis, payload yang diizinkan, dan referensi record sumber. Jenis MVP meliputi pesan publik, tool call dan hasil yang telah disaring, test, keputusan eksplisit, dan compaction marker yang teramati. |
| `checkpoint` | ID acak, `captured_at`, referensi parent atau handoff, batas sequence yang dilihat per stream, daftar/digest segmen, `HEAD`, branch atau detached state, status Git, dan daftar kategori data yang hilang. |
| `handoff` | ID, checkpoint sumber, mode, versi renderer, bukti yang dipakai, ukuran paket, dan status Git yang dibandingkan saat render. `from_handoff_id` pada sesi berikutnya menjaga asal konteks. |

Hubungkan bukti lewat `stream_id/generation/seq`. Simpan rentang event pada tiap segmen. Handoff kedua memilih bukti berdasarkan ID asli sehingga handoff lama yang muncul kembali sebagai pesan pengguna tidak terhitung sebagai observasi baru. Tandai hasil test dengan commit dan fingerprint workspace yang dapat dibuktikan. Untuk test yang hanya terlihat di transcript, simpan exit code dan output yang tercatat dengan label `reported_by_agent`. Tampilkan `superseded`, `stale`, atau `unknown` saat state kode berubah dan hasilnya belum diverifikasi ulang.

### Adapter baca-saja

- **Claude Code.** Mulai dengan transcript JSONL yang dipilih dan dipetakan ke worktree. Integrasikan `PreCompact` setelah capture manual stabil. Hook memakai session ID dan `transcript_path` dari payload, menulis checkpoint lokal dengan deadline pendek, lalu menyerahkan upload ke perintah atau scheduler terpisah. Jaga stdout hook kosong karena layanan dapat memakainya sebagai input compaction. [Penyimpanan Claude Code](https://code.claude.com/docs/en/how-claude-code-works) · [Kontrak hook Claude Code](https://code.claude.com/docs/en/hooks#precompact)
- **Codex.** Adapter v0.1 membaca file sesi yang dipilih pada versi yang difixture-kan. Perlakukan format rollout lokal sebagai implementasi berversi. Untuk sesi yang diluncurkan melalui integrasi DBRaft kelak, evaluasi event `thread`/`turn`/`item` dari App Server sebagai input terstruktur. Capture harus jalan untuk sesi lama tanpa mengubah `.codex`, SQLite index, atau config agen. [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Referensi Codex CLI](https://learn.chatgpt.com/docs/developer-commands)

Satu pembacaan memakai file handle yang sama dan batas ukuran pada saat file dibuka. Konsumsi sampai record lengkap terakhir. Tail parsial menunggu capture berikutnya. Simpan offset baris lengkap dan digest prefix secara durable. Sebelum memakai offset lagi, verifikasi prefix. Pada file terganti, truncate, atau prefix berubah, mulai generasi baru dan laporkan kemungkinan gap. Untuk v0.1, biaya memeriksa seluruh prefix diterima dalam batas ukuran file yang didukung. Ini menghindari kasus tulis ulang dengan ukuran sama yang luput dari pengecekan ukuran dan mtime. Batasi panjang record dan ukuran capture. Record rusak atau terlalu besar menghasilkan anotasi gap atau error eksplisit, sesuai apakah boundary record masih bisa dipercaya.

Simpan checkpoint, event yang sudah dinormalisasi, dan cursor berikutnya sebagai satu batch lokal yang dipublikasikan atomik. Cursor capture maju hanya setelah batch durable. Watermark upload dicatat terpisah. Saat crash, rekonstruksi cursor dari batch durable, lalu teruskan pengiriman batch yang belum terbit. Serialisasi capture per stream dengan lock OS atau mekanisme yang diuji pada Windows dan Linux. Riwayat yang sebelum capture sudah hilang hanya dapat ditandai melalui sinyal seperti generation yang berubah atau gap yang diketahui.

### Hubungan dengan Git

Gunakan `git rev-parse` untuk identitas checkout, `git status --porcelain=v2 -z` untuk status, dan `git diff` dengan format serta input yang dikendalikan. Ambil metadata sebelum dan sesudah snapshot. Jika state berubah selama capture, ulangi sekali. Jika pemeriksaan belum stabil, terbitkan checkpoint konteks dengan status `workspace_unstable` tanpa klaim bahwa patch mewakili satu titik atomik. Jangan mengambil kesamaan metadata sebagai jaminan snapshot filesystem atomik. [Format git status](https://git-scm.com/docs/git-status)

Metadata file dan `HEAD` sudah cukup untuk **handoff** ketika kedua agent memakai checkout yang sama. Sediakan opt-in untuk menyimpan patch teks yang dipilih, dengan staged dan unstaged terpisah. Simpan file untracked hanya dari allowlist eksplisit. Dry-run rekonstruksi memakai worktree disposable dari commit dasar, menerapkan patch staged lebih dulu, lalu patch unstaged, dan menolak ketidakcocokan base. Perubahan binary, submodule, ignored file, atau commit lokal yang tidak tersedia tampil sebagai keterbatasan checkpoint. Ekspor Git bundle untuk commit lokal bisa menjadi perluasan terpisah. Backup konteks tetap dapat dibaca kalau Git remote hilang atau commit tidak tersedia.

## 5. Paket handoff yang dapat ditelusuri

Renderer v0.1 bekerja deterministik. Susun tujuan dan acceptance criteria dari input task, keputusan eksplisit terbaru, jalur yang sudah gagal, file yang tersentuh, hasil test yang relevan, perbedaan Git saat ini, dan satu langkah berikutnya. Bila langkah berikutnya belum tercatat, tampilkan `unknown` beserta bukti yang tersedia. Gunakan search kata kunci sederhana pada event terpilih dan filter task, worktree, serta batas waktu checkpoint. Embedding, LLM summarizer, dan MCP bersifat perluasan setelah manfaat dasar terbukti.

Tetapkan batas awal 8 KiB UTF-8 untuk Markdown. Laporkan jumlah byte dan estimasi token bila estimator dikonfigurasi. Anggaran token presisi membutuhkan tokenizer target. Cadangkan ruang untuk tujuan, state Git, gap, dan langkah berikutnya sebelum mengambil kutipan opsional. Renderer memotong di batas UTF-8, menjaga referensi bukti, dan menandai bagian yang dipangkas. Mode `review` memprioritaskan acceptance criteria, diff, dan hasil test. Mode `continue` memprioritaskan keputusan, jalan buntu, dan langkah berikutnya. Paket yang dibuat dari checkpoint historis hanya memakai bukti sampai checkpoint itu. Kondisi checkout saat ini ditampilkan sebagai observasi terbaru dengan timestamp terpisah.

Simpan perintah historis, tool output, dan isi file sebagai kutipan data yang dikodekan aman. Template tetap menginstruksikan agent untuk memeriksa checkout, melaporkan konflik, dan meminta klarifikasi jika langkah selanjutnya tidak jelas. Renderer tidak menjalankan command yang dikutip dan tidak memindahkannya ke system prompt. Perlakuan sebagai data mengurangi peluang salah tafsir, sementara sandbox dan persetujuan tetap dikendalikan agent tujuan.

## 6. Arsip inkremental dan pemulihan Drive

### Objek dan publikasi

- Simpan segmen JSONL per stream dan generasi. Bekukan segmen setelah 256 event atau 4 MiB plaintext, atau pada checkpoint yang diminta pengguna. Satu segmen menyimpan tiap event tertangkap satu kali. Checkpoint menyimpan ringkasan katalog kecil dan daftar referensi segmen. Checkpoint baru tanpa event tambahan boleh membawa status Git baru dan memakai referensi segmen sebelumnya.
- Gunakan dua namespace di remote terkonfigurasi, `context-v1/<project_id>/segments/<YYYY-MM>/` dan `context-v1/<project_id>/checkpoints/<YYYY-MM>/`. ID objek acak dan nama bulan berasal dari waktu capture UTC. Nama folder, waktu perkiraan, ukuran, dan jumlah objek dapat terlihat di Drive. Judul task, branch, path, konten, dan digest plaintext berada di dalam arsip terenkripsi. Validasi setiap komponen path dan turunkan URI dari konfigurasi operator. Referensi dalam checkpoint tidak boleh menentukan remote baru.
- Bungkus segmen dan checkpoint dengan `backup.GzipSource`, teruskan metadata gzip yang sama ke `remote.RunWithOptions`, lalu reuse `age`, read-back verification, dan manifest DBRaft. Batasi byte ciphertext dan hasil dekompresi di jalur context sebelum decode. Buat API bounded di remote yang juga bisa dipakai rancangan Agent Recovery, dengan tes kompatibilitas untuk restore database yang ada. [Implementasi gzip](../internal/backup/compression.go) · [Pipeline remote](../internal/remote/remote.go) · [Pemulihan arsip](../internal/remote/recovery.go)
- Terbitkan checkpoint hanya setelah semua segmen referensinya terverifikasi. Catat attempt ID dan digest ciphertext ke jurnal durable sebelum efek remote pertama. Jika callback `BeforeUpload` yang ada perlu membawa digest, tambahkan hook yang menerima metadata artefak tanpa mengubah caller lama. Apabila proses mati sesudah upload, pulihkan keberhasilan hanya jika manifest by-ID lolos verifikasi dan digest sama dengan jurnal. Objek tanpa manifest ditinggalkan sebagai kandidat orphan. Retry memakai ID percobaan baru, sedangkan identitas logis segmen tetap. Reuse referensi segmen dari batch durable agar retry tidak membuat event duplikat di timeline.
- Penulis tidak mengubah `latest.json` secara bersama. Discovery mengambil checkpoint immutable per bulan. Urutan per stream berdasarkan sequence dan relasi parent. Jika dua mesin menghasilkan dua kelanjutan dari checkpoint yang sama, UI/CLI menampilkan fork. Pengguna memilih cabang pekerjaan. Untuk v0.1 hindari auto-delete artefak context. Retensi berikutnya harus menghitung keterjangkauan segmen dari checkpoint yang masih disimpan, dengan dry run dan perlindungan terhadap writer aktif.

### Restore dan biaya indeks

1. `pull` mengambil hanya namespace checkpoint untuk bulan yang diminta. Verifikasi signature dan ciphertext, dekripsi metadata checkpoint, lalu bangun katalog lokal. Mode awal membaca tiap objek checkpoint kecil. Cache berdasarkan ID dan digest yang terverifikasi. Agregat indeks bulanan dapat dipertimbangkan setelah pengukuran jumlah request. Lakukan listing per prefix dan tampilkan kegagalan atau batas listing sebagai katalog parsial. [Catalog DBRaft](../internal/remote/catalog.go)
2. Saat membuat handoff, ambil hanya segmen yang dirujuk oleh bukti yang dibutuhkan. Simpan paket inti dan referensi minimal di checkpoint agar timeline tetap ringan. Jika paket mencakup hasil test atau keputusan dengan referensi yang tidak bisa diverifikasi, tandai bukti tersebut hilang dan keluarkan `history_gap` ketika bukti wajib tidak lengkap. Timeline masih bisa menampilkan checkpoint parsial.
3. Untuk restore bersih, siapkan ulang akses ke folder Drive dengan OAuth client/scope yang sesuai, identity `age`, dan manifest key/keyring. Pisahkan OAuth dan kunci dari arsip. Gunakan aplikasi/scope `drive.file` yang bisa mengakses file yang dibuatnya, dan lakukan drill dari profil recovery baru. Nama acak mengurangi tabrakan. Pada Drive, nama bisa duplikat dan `--immutable` rclone tidak memberi jaminan retensi provider. Anggap hasil nama ambigu sebagai error pada jalur recovery dan uji perilakunya sebelum menyatakan dukungan Drive. [Panduan penyimpanan DBRaft](remote.md) · [Scope Google Drive](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

Capture aktif per proyek. Allowlist field dan tipe event. Keluarkan auth/config/key stores, environment penuh, dan payload yang formatnya tidak dipahami. Redaksi pola secret yang dikenal di pesan, diff, dan tool output, serta catat penghilangan isi tanpa menyalin nilainya ke log. Redaksi pola punya keterbatasan, sehingga raw transcript yang diizinkan tetap data sensitif. Local spool dan cache berada di luar checkout, dilindungi permission Unix atau ACL Windows. Gunakan encrypted remote untuk data yang meninggalkan host. Transfer handoff ke provider lain adalah tindakan pengguna yang bisa melihat isi paket lebih dulu.

## 7. Uji end-to-end dan validasi produk

### Gate teknis tanpa akun provider

Tambahkan `tests/context-recovery-drill.sh` ke Go CI, memakai pola proses sementara, `age`, dan `rclone` local backend dari drill yang ada. Tambahkan smoke test PowerShell untuk path Windows, ACL direktori privat, dan worktree sejenis dengan nama/path berbeda. Gunakan synthetic fixtures untuk kedua adapter. Jalankan test utama melalui CLI build dari checkout dan pemeriksaan artefak independen dari kode renderer. [Go CI](../.github/workflows/ci.yml) · [Restore drill saat ini](../tests/restore-drill.sh) · [Windows CI](../.github/workflows/windows-recovery.yml)

| Langkah | Assertion wajib |
| --- | --- |
| Seed satu repo dengan dua worktree A dan B. Claude A membuktikan pendekatan lama gagal. Tambah partial JSONL tail. | Checkpoint A menunjuk commit dan error yang benar, tidak menyertakan canary B, dan posisi cursor berhenti pada baris lengkap. |
| Buat paket Claude → Codex. Tambah fixture sesi Codex dengan edit dan test baru. Buat paket Codex → Claude. | Paket kedua memuat satu bukti untuk tiap keputusan lama yang masih relevan dan test baru yang benar. Test lama tidak tampil sebagai verified current. Parse rujukan dan resolve ke event yang tepat. |
| Buat ulang paket pertama dari checkpoint historis. | Bukti setelah batas checkpoint tidak ikut masuk. Kondisi Git terkini tampil terpisah. Byte count sesuai batas dan UTF-8 tetap valid. |
| Backup awal, append transcript, jalankan backup lagi, lalu jalankan tanpa perubahan. | Backup kedua menulis segmen berisi event baru. Backup tanpa perubahan tidak menulis objek baru. Rasio gzip diukur pada fixture yang didefinisikan, dan ukuran handoff diuji terpisah dari ukuran arsip. |
| Matikan akses ke sumber dan cache. Restore dari remote di direktori baru dengan path repo berbeda. | Katalog pulih dengan ID dan hubungan yang sama. Paket titik lama dapat dibangun. Tidak ada penulisan ke source checkout atau state native agent. Commit yang hilang terdeteksi. |
| Putus proses sebelum upload dan setelah publikasi manifest. Simulasikan file sumber diganti serta perbedaan clock dua penulis. | Cursor lanjut dari batch durable. Retry tidak menduplikasi event. Kedua cabang tetap terlihat. Gap capture dilaporkan. |
| Rusakkan ciphertext, hilangkan segmen, masukkan nama Drive ambigu, atau pakai identity salah. | Isi yang tidak sah tidak dipakai. Bukti wajib yang hilang memberi `history_gap`. Jalur restore tidak menerbitkan artefak sukses palsu. |
| Sisipkan token sintetis, escape terminal, dan instruksi di tool output yang meminta eksekusi. | Canary secret tidak muncul setelah dekripsi artefak yang diekspor. Output tampil sebagai data yang disaring. Perubahan repo dan eksekusi perintah dari payload tetap nol. |

Jalankan `go test ./...`, `go vet ./...`, dan drill baru sebelum merge. Sebelum klaim dukungan lintas agent, jalankan smoke test dengan CLI Codex dan Claude Code nyata pada versi tercatat. Gunakan repo sintetis, lakukan satu perpindahan per arah, dan periksa bahwa agent tujuan mengenali test yang gagal dan melanjutkan dari revisi yang tepat. Ulangi jalur backup dan cold restore melalui folder Google Drive disposable dari profil recovery bersih dengan OAuth client yang memiliki akses. Uji cloud menyimpan laporan sanitasi, ukuran, durasi, dan versi alat. Jangan simpan API key, OAuth token, dump, atau transcript asli ke repo.

### Eksperimen untuk membedakan fitur berguna dari fitur yang sekadar lengkap

Pakai beberapa task dua tahap yang memiliki jawaban terukur, seperti bug lintas platform, migrasi dengan percobaan yang ditolak, dan refactor yang belum selesai. Jalankan kedua arah Claude Code ↔ Codex. Untuk tiap task pakai target model, checkout awal, dan instruksi yang sebanding. Acak urutan kondisi dan mulai sesi target baru per percobaan. Simpan rubric sebelum menjalankan evaluasi.

Bandingkan empat kondisi: repo dan issue saja, handoff Markdown manual, paket DBRaft, serta impor native jika arah dan versi mendukung. Tambahkan transcript lengkap pada subset task untuk mengukur biaya konteks dan detail yang hilang. Ukur waktu sampai tindakan pertama yang tepat, pendekatan gagal yang diulang, koreksi developer, jawaban yang didukung bukti, ukuran input, dan kelulusan test task. Nilai backup terpisah lewat restore dari mesin bersih ketika log sumber tidak tersedia. Sasaran pilot yang diusulkan adalah paket DBRaft memangkas waktu atau jumlah koreksi dibanding catatan manual pada kedua arah, sambil mempertahankan test pass rate. Laporkan hasil per task dan model. Ukuran sampel kecil memberi sinyal arah.

## 8. Urutan pengerjaan

| Milestone | Deliverable | Gate |
| --- | --- | --- |
| 1. Handoff lokal | Adapter baca-saja Claude Code dan Codex, pemetaan worktree eksplisit, checkpoint manual, paket Markdown, dan fixture dua arah. | Satu task berpindah A → B → A dengan bukti source yang dapat di-resolve. Baseline manual dicoba pada task sama. |
| 2. Backup timeline | Segmen inkremental, gzip + `age`, manifest yang ada, katalog bulanan, dan cold restore CI. | Recover dari remote saat sumber dan cache hilang. Uji crash, replay, gap, dan worktree isolation lulus. |
| 3. Integrasi pemakaian rutin | Hook pre-compaction Claude, capture berkala, Google Drive drill, smoke Windows, dan pilot developer. | Backup kedua tidak menulis ulang isi lama. Handoff dan recovery dipakai pada tugas nyata dengan metrik yang bisa dibandingkan. |
| 4. Perluasan berdasarkan hasil | Native import terpilih, search lintas bulan, MCP baca-saja, patch recovery, dan retensi yang memahami referensi. | Masing-masing punya kontrak kompatibilitas dan memperbaiki hasil pilot yang terukur. |

Keputusan produk setelah pilot bergantung pada dua hasil. Pertama, developer bisa berpindah agent tanpa menjelaskan ulang keputusan penting dan tanpa mengulang kerja yang sudah terbukti gagal. Kedua, mereka bisa mendapatkan kembali handoff yang sama setelah mesin lama hilang. Hasil pertama menguji manfaat harian. Hasil kedua menguji alasan fitur ini dibangun di DBRaft.
