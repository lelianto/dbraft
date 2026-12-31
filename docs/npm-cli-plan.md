# Rencana distribusi DBRaft melalui npm

## Tujuan

Developer dapat memasang DBRaft dari proyek web, menjalankan backup terenkripsi pertama dari terminal atau coding tool lokal, dan melihat hasil verifikasi. Target awal adalah lima menit dari instalasi sampai backup lokal terverifikasi jika alat native dan akses database sudah tersedia. Ukur waktu setup Google Drive dan S3 secara terpisah karena keduanya memerlukan otorisasi provider.

Versi pertama mencakup tujuan **lokal**, **Google Drive**, dan **S3**. Terminal IDE dan coding agent memakai satu CLI untuk backup database, Context Timeline, dan MCP stdio.

## Context Timeline di paket yang sama

Paket `@dbraft/cli` menjalankan binary yang sama untuk `dbraft context` dan `dbraft mcp`. Developer bisa membuat checkpoint, mengarsipkan timeline, dan memberikan handoff ke agent lain dari paket yang sudah dipasang di proyek. `dbraft mcp` menyediakan akses baca ke konteks lokal. Operator memilih proyek saat server diluncurkan dan dapat membatasi akses ke satu task atau worktree. Lihat [panduan Context Timeline dan MCP](context-quickstart.md#mcp-baca-saja).

Launcher, staging paket platform, dan uji instalasi offline tersedia di [`npm/`](../npm/). Prarilis resmi tersedia sebagai `@dbraft/cli@next` di npm dan Context Timeline terdaftar di [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.lelianto%2Fdbraft-context). Tarball lokal dapat diuji secara offline.

### Staging dan uji lokal

Jalankan dari checkout Linux atau macOS dengan Go dan Node yang tersedia. `--host-only` hanya menyiapkan platform mesin itu. Hilangkan opsi tersebut untuk menghasilkan empat paket platform yang direncanakan. Direktori `--out` harus baru.

```bash
stage="$(mktemp -d)/packages"
node npm/build-packages.mjs --version 0.0.0-test --out "$stage" --host-only
npm pack --ignore-scripts "$stage/cli"
node --test npm/cli.test.mjs
```

Uji membuat tarball launcher dan binary platform, memasang keduanya di proyek kosong dengan `--offline --ignore-scripts`, lalu memakai `node_modules/.bin/dbraft` untuk membuat checkpoint dan memanggil MCP. Build platform menghasilkan checksum SHA-256 sebagai bahan verifikasi rilis. Paket launcher membawa `llms.txt` dan kandidat `server.json` dengan versi yang sama. Untuk menggunakan prarilis yang sudah terbit, jalankan `npm install --save-dev --save-exact @dbraft/cli@0.7.0-rc.3`.

## Discovery untuk coding agent

| Path | Isi |
| --- | --- |
| `/llms.txt` | Indeks dokumentasi publik yang juga dikemas bersama npm CLI. Alias `/.well-known/llms.txt` mengarah ke lokasi kanonik. |
| `/.well-known/dbraft.json` | Indeks discovery DBRaft dengan status distribusi dan rujukan ke dokumen lain. |
| `/.well-known/mcp.json` | Metadata MCP dengan panduan instalasi lokal. Staging npm menambahkan referensi paket berversi ke `server.json` untuk kandidat registrasi. [Format MCP Registry](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md) |
| `/.well-known/agent-card.json` | Agent Card A2A 1.0 untuk agent dokumentasi publik. [Spesifikasi A2A](https://a2a-protocol.org/latest/specification/) |
| `/.well-known/security.txt` | Kontak disclosure privat sesuai `SECURITY.md`. Tinjau tanggal kedaluwarsa pada setiap rilis. [RFC 9116](https://www.rfc-editor.org/info/rfc9116/) |

Agent Card mengarah ke `POST /api/a2a`. Kirim `SendMessage` JSON-RPC dengan header `A2A-Version: 1.0` dan pesan teks tentang instalasi, backup, atau Context Timeline. Respons berisi tautan dokumentasi publik. Agent dokumentasi bersifat stateless. Untuk membaca evidence dari backup coding agent, gunakan MCP stdio yang diluncurkan pada mesin dengan scope yang dipilih operator.

```bash
curl -sS http://localhost:3000/api/a2a \
  -H 'Content-Type: application/json' -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"docs-1","role":"ROLE_USER","parts":[{"text":"How do I set up a context handoff with MCP?"}]}}}'
```

## Alur pengguna

1. Pasang paket npm dengan versi yang dipin di proyek. Paket resmi menggunakan scope `@dbraft` dengan nama `@dbraft/cli`.
2. Jalankan perintah setup interaktif yang diusulkan, `dbraft init`. Pilih profil database yang sudah terkonfigurasi atau masukkan referensi ke kredensial lokal. Tampilkan prasyarat yang kurang sebelum meminta pengguna menjalankan backup.
3. Pilih tujuan backup dan konfirmasikan database serta direktori, folder, atau prefix yang akan dipakai.
4. Jalankan backup pertama. Tampilkan ID backup, lokasi arsip, dan status verifikasi setelah pembacaan ulang berhasil. Berikan langkah untuk menguji restore pada target terpisah yang kosong.
5. Setelah setup berhasil, jalankan kembali perintah yang sama dari task proyek seperti `npm run backup:db`. Pertahankan `dbraft check-config`, `dbraft backup`, dan perintah pemulihan yang sudah ada sebagai bagian dari alur.

Untuk coding agent, sediakan keluaran ringkas yang mencakup tahap, status, dan perbaikan yang diperlukan. Jalur noninteraktif memakai profil yang sudah tersedia. Ia berhenti dengan pesan yang menjelaskan field yang kurang jika konfigurasi belum lengkap. Saat setup, pengguna mengonfirmasi operasi pertama yang menulis backup. Jadwal tetap merupakan pengaturan terpisah pada cron atau worker.

## Tujuan penyimpanan

| Tujuan | Setup dan verifikasi |
| --- | --- |
| Lokal | Pilihan awal yang memerlukan paling sedikit konfigurasi. Gunakan direktori privat di luar checkout. Uji penggunaan backend lokal yang telah tersedia melalui rclone sebelum menambah adapter. Hasilkan arsip terenkripsi dan manifest bertanda tangan, lalu verifikasi dengan membaca ulang arsip. |
| Google Drive | Gunakan ulang remote rclone yang sudah diotorisasi. Jika belum ada, arahkan pengguna melalui konfigurasi OAuth dan pemeriksaan akses ke folder khusus. Simpan token di konfigurasi rclone dan gunakan folder khusus per profil database. |
| S3 | Gunakan ulang remote rclone atau konfigurasi AWS yang sesuai dengan backend. Minta bucket, region, dan prefix. Uji akses dengan izin yang dibatasi ke prefix tersebut dan gunakan kredensial melalui mekanisme yang sudah didukung. |

Gunakan format arsip dan manifest CLI yang ada agar artefak tetap dapat dipulihkan dengan biner DBRaft. Simpan material pemulihan secara terpisah dari target backup. Konfigurasi proyek hanya berisi pengaturan yang aman untuk dibagikan atau nama referensi ke secret. Masking keluaran mencakup URL yang berisi kredensial, token OAuth, dan materi kunci. Lihat [panduan backup jarak jauh](remote.md), [referensi CLI](cli-reference.md), dan [panduan recovery](recovery.md).

## Paket dan publikasi

- Kemas biner Go dari tag rilis yang sama dengan GitHub Release. Paket utama menyediakan perintah `dbraft` dan memilih paket platform yang dipin ke versi yang sama. Gunakan metadata `os` dan `cpu` untuk paket platform. Target awal mencakup Linux dan macOS pada AMD64 serta ARM64. Biner tersedia saat instalasi melalui npm. Jika paket platform tidak terpasang, launcher memberi diagnostik yang menunjuk ke arsip rilis terverifikasi. [Spesifikasi package.json npm](https://docs.npmjs.com/files/package.json/)
- Kemas biner, lisensi, dan pemberitahuan pihak ketiga. Cocokkan SHA-256 biner sebelum pengemasan dengan biner yang diekstrak dari arsip rilis untuk platform yang sama. Uji instalasi dengan `--ignore-scripts`. Jalankan backup hanya saat pengguna atau task yang mereka konfigurasi memanggil perintahnya.
- Gunakan npm Trusted Publishing melalui OIDC pada workflow GitHub Actions yang ditetapkan untuk paket utama dan paket platform. Verifikasi provenance paket publik dari repositori publik. Aktifkan 2FA maintainer dan batasi publikasi dengan token tradisional setelah alur OIDC terverifikasi. Pertimbangkan persetujuan maintainer lewat staged publishing jika tersedia untuk alur rilis yang dipilih. [Panduan npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)
- Publikasikan kandidat ke tag npm `next` dan uji paket yang benar-benar diambil dari registry. Pastikan semua versi platform tersedia sebelum memindahkan tag `latest`. Pertahankan distribusi arsip GitHub untuk host yang memakai instalasi CLI langsung. [Panduan instalasi DBRaft](installation.md)

## Tahap implementasi dan kriteria selesai

1. **Paket CLI.** Mulai dengan tes launcher untuk pemilihan platform, penerusan argumen, exit code, dan kegagalan ketika biner tidak tersedia. Uji `npm pack` dan instalasi ke proyek kosong. Pastikan `dbraft --version` menampilkan versi tag pada keempat target.
2. **Setup dan backup lokal.** Tulis tes untuk prasyarat yang hilang, lokasi backup di luar checkout, pembatalan, benturan nama, dan kegagalan verifikasi. Buktikan backup lokal terenkripsi dari fixture sintetis bisa dipulihkan ke target kosong dan hasilnya cocok dengan sumber. Ukur waktu alur pertama.
3. **Google Drive dan S3.** Gunakan tes otomatis dengan fixture sintetis untuk kesalahan otorisasi, izin tulis, dan objek yang gagal dibaca ulang. Jalankan satu backup dan restore penuh per provider dengan akun atau resource uji. Gunakan arsip terenkripsi untuk seluruh pengujian upload.
4. **Rilis kandidat.** Jalankan `go test ./...` dan `go vet ./...`. Luluskan uji paket lintas platform, cocokkan checksum, dan verifikasi provenance pada registry. Dokumentasikan alur pertama dari terminal dan coding tool, prasyarat native, serta cara mengatasi error yang paling umum. Promosikan paket ke `latest` setelah semua pemeriksaan tersebut lulus.
