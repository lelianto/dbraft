# Backup dan handoff konteks coding agent

DBRaft dapat menangkap checkpoint dari transcript JSONL lokal Claude Code dan Codex, mengaitkannya ke task dan worktree Git, dan membuat handoff Markdown untuk sesi baru di agent lain. Backup remote memakai segmen gzip terenkripsi dan manifest DBRaft. [Analisis kebutuhan dan rancangan](coding-agent-context-timeline.md)

## Persiapan

Jalankan CLI di Linux atau WSL. Gunakan Git repo yang sudah memiliki commit dan direktori privat di luar checkout untuk state serta file handoff. Default state adalah `dbraft-context` di direktori konfigurasi pengguna. Untuk memilih lokasi berbeda, atur `DBRAFT_CONTEXT_DIR` ke path absolut dengan direktori induk yang sudah ada. Gunakan permission `0700` untuk direktori output. Di WSL simpan state dan handoff di filesystem Linux agar permission tersebut berlaku.

```bash
export DBRAFT_CONTEXT_DIR="$HOME/.dbraft-context"
mkdir -m 700 "$HOME/dbraft-handoffs"
dbraft context init
```

Salin `project_id` dari output. Gunakan ID yang sama saat memulihkan arsip atau menghubungkan clone repo lain. DBRaft membedakan worktree berdasarkan lokasi checkout dan menolak transcript yang mengarah ke worktree lain. Untuk capture lewat WSL, jalankan coding agent pada worktree di lingkungan WSL yang sama. Pilih file `.jsonl` milik sesi yang relevan, tanpa memasukkan folder auth atau konfigurasi agent.

## Context Timeline di dashboard

Buka **Agents → Context Timeline** di dashboard. Pilih proyek, filter checkpoint berdasarkan agent dan bulan UTC, cari teks evidence, atau buka checkpoint dan salin pratinjau Markdown untuk agent tujuan. Menu dapat digunakan tanpa database yang terdaftar. Pratinjau membaca arsip yang sudah tersimpan dan tidak membuat ID handoff baru. Gunakan `dbraft context handoff` bila sesi berikutnya akan ditautkan lewat `-from-handoff`.

Pada dashboard self-hosted, atur `DBRAFT_CONTEXT_DIR` ke direktori privat yang sama dengan CLI. Dashboard menjalankan binary `DBRAFT_LOCAL_BINARY` atau `dbraft` dari PATH. Pada mode Google Workspaces, dashboard membaca subdirektori `context` milik workspace terautentikasi. Operator dapat memulihkan arsip untuk workspace yang tepat melalui CLI, dengan `DBRAFT_CONTEXT_DIR` menunjuk ke direktori tersebut. Checkpoint baru, backup terenkripsi, dan pengambilan arsip tetap tersedia dari CLI.

## Claude Code ke Codex dan kembali

Jalankan dari worktree tempat task sedang dikerjakan.

```bash
dbraft context checkpoint -project "$project" -task DBR-42 \
  -source claude-code -session "$claude_jsonl" \
  -goal 'Perbaiki restore di Windows' -next 'Periksa hasil test dari jalur yang mengandung spasi'
dbraft context handoff -project "$project" -checkpoint "$claude_checkpoint" \
  -target codex -out "$HOME/dbraft-handoffs/dbr-42-codex.md"
```

Buka sesi Codex baru di worktree yang sama dan berikan isi Markdown sebagai pesan pengguna. Setelah Codex bekerja, pilih file sesi Codex. Gunakan `handoff_id` dari perintah sebelumnya untuk menjaga hubungan kedua sesi.

```bash
dbraft context checkpoint -project "$project" -task DBR-42 \
  -source codex -session "$codex_jsonl" -from-handoff "$handoff_id"
dbraft context handoff -project "$project" -checkpoint "$codex_checkpoint" \
  -target claude-code -out "$HOME/dbraft-handoffs/dbr-42-claude.md"
```

Paket mencantumkan commit dasar, tujuan, langkah yang tercatat, dan bukti dari sesi yang terhubung. Bila checkout berubah sejak capture, paket menandainya. `-mode review` menambahkan daftar perubahan Git yang masih muat. `-max-bytes` mengontrol ukuran Markdown, dengan default 8 KiB. Isi transcript yang dikenal disaring dari beberapa pola secret. Tetap tinjau paket sebelum mengirimkannya ke provider lain.

```bash
dbraft context timeline -project "$project" -task DBR-42 -month 2026-12
dbraft context search -project "$project" -task DBR-42 -worktree "$worktree" -query 'exit code'
dbraft context show -project "$project" -checkpoint "$checkpoint" -event "$event"
```

Handoff historis selalu memakai riwayat sampai checkpoint yang dipilih. `show` dapat membuka bukti dari pasangan ID checkpoint dan event di dalam Markdown.

## Simpan hasil tes lokal sebelum pindah agent

Gunakan project dan task yang sama dengan checkpoint sesi. DBRaft menjalankan perintah setelah `--` secara langsung dari direktori saat ini.

```bash
dbraft context run -project "$project" -task DBR-42 -- go test ./...
dbraft context timeline -project "$project" -task DBR-42 -source local-run
dbraft context handoff -project "$project" -checkpoint "$run_checkpoint" \
  -target codex -out "$HOME/dbraft-handoffs/dbr-42-tests.md"
```

Salin `checkpoint_id` dari JSON hasil `run`, termasuk saat tes gagal. Output proses tampil di stderr. Stdout berisi JSON checkpoint, dan status keluar DBRaft mengikuti perintah setelah checkpoint tersimpan. Argumen yang ditampilkan disaring dan dibatasi 512 byte. Hindari menaruh kredensial dalam argumen. Output tes dan isi file hanya dipakai saat eksekusi atau untuk menghitung sidik jari. Arsip menyimpan metadata dan sidik jari dalam checkpoint terkompresi.

`handoff` membandingkan sidik jari dengan worktree asal. Git HEAD, perubahan staged dan unstaged yang terlihat di Git, serta isi file untracked yang tidak diabaikan masuk cakupan. Batas isi untracked adalah 128 MiB. Perbandingan memakai kondisi sebelum dan sesudah proses dan dapat melewatkan perubahan yang sempat terjadi lalu dikembalikan. File ignored, environment, layanan eksternal, dan isi checkout submodule berada di luar cakupan. Hasil lama tetap menunjukkan exit code aslinya. Pratinjau dashboard dan MCP menandai bahwa kondisi saat ini belum diperiksa.

## MCP baca-saja

Jalankan `dbraft mcp -project "$project" -task DBR-42` sebagai server stdio dari client MCP. Gunakan path absolut ke binary atau launcher npm yang sudah dipasang. Jika agent dijalankan dari WSL, tambahkan server pada client yang berjalan di lingkungan WSL yang sama. Proyek wajib dipilih saat server diluncurkan. Flag `-task` dan `-worktree` dapat mempersempit akses.

Contoh konfigurasi client dengan launcher dari proyek npm:

```json
{
  "mcpServers": {
    "dbraft-context": {
      "command": "/path/to/project/node_modules/.bin/dbraft",
      "args": ["mcp", "-project", "PROJECT_ID", "-task", "DBR-42"],
      "env": { "DBRAFT_CONTEXT_DIR": "/home/dev/.dbraft-context" }
    }
  }
}
```

- `context_timeline` menampilkan checkpoint terbaru dalam scope, dengan filter opsional bulan.
- `context_search` mencari evidence dan mengembalikan checkpoint ID serta event ID.
- `context_show` membuka satu event berdasarkan kedua ID tersebut.
- `context_handoff` menampilkan pratinjau Markdown dari evidence yang tersimpan. Untuk mengikat sesi berikutnya dengan `-from-handoff`, buat handoff melalui CLI agar DBRaft menyimpan ID-nya.

MCP membaca state lokal yang sudah direkam atau dipulihkan. Capture, upload, dan pull tetap dijalankan melalui CLI. Gunakan `-task` atau `-worktree` ketika hanya sebagian proyek yang boleh dibaca client. [Standar MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [Discovery DBRaft](npm-cli-plan.md#discovery-untuk-coding-agent)

### Checkpoint sebelum compaction

Di konfigurasi Claude Code yang hanya berlaku untuk worktree yang diizinkan, gunakan command hook `PreCompact` berikut dan ganti ID proyek serta task. Pastikan capture manual pertama sudah menghubungkan sesi dengan task yang benar. Bila `dbraft` belum ada di PATH, gunakan path binary yang sesuai.

```json
{
  "hooks": {
    "PreCompact": [{
      "hooks": [{
        "type": "command",
        "command": "dbraft context checkpoint -project PROJECT_ID -task DBR-42 -precompact"
      }]
    }]
  }
}
```

Hook menyimpan checkpoint lokal dalam batas 10 detik dan tidak menulis ke stdout. Jalankan upload terpisah, misalnya dari cron atau Windows Task Scheduler menggunakan `dbraft context backup -project …`. [Kontrak PreCompact Claude Code](https://code.claude.com/docs/en/hooks#precompact)

## Backup dan pemulihan

Gunakan remote `rclone` dengan folder khusus konteks, misalnya `gdrive:dbraft-context`. Atur `DBRAFT_REMOTE`, `DBRAFT_AGE_RECIPIENT`, dan manifest key atau keyring seperti pada panduan remote. Simpan age identity dan manifest key secara terpisah untuk pemulihan. Pada mesin baru, `pull` juga memerlukan akses OAuth yang sesuai ke folder Drive. [Konfigurasi remote dan pemulihan DBRaft](remote.md)

```bash
dbraft context backup -project "$project"
dbraft context pull -project "$project" -month 2026-12 -identity /private/recovery.agekey
dbraft context timeline -project "$project" -task DBR-42
```

Checkpoint lokal dikompres dengan gzip. `backup` memakai ulang segmen yang sudah terbit. `pull` memverifikasi dan menarik checkpoint beserta segmen bulan itu, lalu membangun katalog lokal. Tarik bulan sebelumnya juga jika checkpoint yang dipilih memiliki parent di sana. Jika objek hilang atau rusak, `pull` memulihkan checkpoint lain yang bisa diverifikasi, melaporkan ID yang gagal, lalu keluar dengan status nonzero. Handoff yang membutuhkan parent hilang gagal dengan `history_gap`. CLI tidak menghapus arsip remote secara otomatis.

Capture mendukung bentuk transcript lokal Claude Code dan Codex yang tercakup fixture. Capture dibatasi 32 MiB per file, dan checkpoint parsial dapat dilanjutkan dengan menjalankan capture ulang pada sesi yang sama. DBRaft membawa status Git dan daftar jalur perubahan. Untuk membawa perubahan kode ke mesin lain, dorong commit ke Git atau pindahkan patch lewat workflow Git tim. Handoff tidak memindahkan approval, secret, atau sesi native agent.

## Uji recovery dengan data sintetis

```bash
DBRAFT_REQUIRE_CONTEXT_REMOTE=1 go test ./tests -run '^TestContextRecovery$' -count=1 -v
go test ./internal/contexttimeline -count=1
```

Uji ini memakai Git, `age`, `age-keygen`, dan `rclone` local backend. Ia menjalankan CLI hasil build, dua worktree, pertukaran konteks dua arah, checkpoint lama, pemulihan tanpa cache awal, backup inkremental, retry upload, dan penolakan objek rusak. Untuk menyatakan dukungan pada profil Drive atau versi agent yang akan dipakai tim, ulangi smoke test dengan repo dan folder Drive disposable.

Untuk Antigravity, Command Code, Freebuff, ChatGPT, dan Claude, gunakan [matriks pilot dan brief sintetis](context-agent-pilot.md) untuk membedakan uji penerimaan handoff dengan uji capture transcript native.

Untuk drill Drive, set `DBRAFT_CONTEXT_TEST_DRIVE` ke folder uji yang telah diberi akses melalui `rclone`, misalnya `gdrive:dbraft-drills`, lalu jalankan perintah Go yang sama. Harness membuat subfolder acak, mengunggah fixture sintetis terenkripsi, memulihkan dari remote, dan menolak identity yang salah. Subfolder uji tetap tersedia untuk inspeksi dan dapat dihapus oleh operator setelah drill.
