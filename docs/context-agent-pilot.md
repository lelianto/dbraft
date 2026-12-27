# Pilot kompatibilitas Context Timeline

Gunakan satu task sintetis untuk membandingkan handoff yang sama di Antigravity, Command Code, Freebuff, ChatGPT, dan Claude. Pisahkan penerimaan Markdown, capture transcript native, dan pemulihan arsip. Ketiganya punya bukti kelulusan yang berbeda.

## Matriks uji

| Tool | Uji handoff langsung | Jalur yang bisa diteliti untuk capture |
| --- | --- | --- |
| Antigravity IDE | Tempel Markdown ke sesi baru di workspace uji. | Antigravity CLI mendokumentasikan output headless `stream-json`. Uji CLI dan IDE dicatat terpisah. [Antigravity Headless Mode](https://antigravity.google/docs/cli/headless/) |
| Command Code | Tempel Markdown pada sesi baru. Gunakan `/export md` untuk menyimpan hasil smoke test jika diperlukan. | `/export jsonl` menyediakan transcript yang dipilih secara eksplisit untuk evaluasi adapter. [Command Code Sessions](https://commandcode.ai/docs/sessions) |
| Freebuff | Tempel Markdown pada sesi baru. Jika perlu arsip hasilnya, jalankan `/export` pada sesi sintetis. | CLI mendokumentasikan `/export` dan implementasinya membedakan file Markdown serta raw JSON. Verifikasi format pada versi Freebuff yang dipakai. [Freebuff CLI](https://docs.freebuff.page/cli/) · [Definisi `/export`](https://github.com/CodebuffAI/freebuff/blob/main/cli/src/data/slash-commands.ts) |
| ChatGPT | Tempel Markdown ke chat baru dan minta jawaban berbasis handoff. | Ekspor akun ChatGPT berisi riwayat dan data akun lain. Sampel terpilih dari satu chat sintetis cukup untuk pilot. Adapter Codex memakai format yang berbeda. [Ekspor data ChatGPT](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data) |
| Claude | Tempel Markdown ke chat Claude baru, atau gunakan Claude Code jika menguji coding tool lokal. | Claude Code menyimpan transcript JSONL dan punya adapter DBRaft. Claude Chat diuji sebagai penerima handoff Markdown. [Penyimpanan sesi Claude Code](https://code.claude.com/docs/en/how-claude-code-works) |

Pemeriksaan instalasi membuktikan executable tersedia. Status **lulus live** membutuhkan satu sesi sintetis yang benar-benar dijalankan pada tool dan versi tersebut. Uji otomatis DBRaft memverifikasi artefak Markdown dan memisahkannya dari klaim dukungan adapter native.

## Buat satu brief sintetis yang bisa dibagikan

Jalankan dari root repo di Linux atau WSL. File tujuan harus baru. Test memakai repo dan transcript dummy yang dibuat saat runtime.

```bash
pilot="$(mktemp -d)/handoff.md"
DBRAFT_CONTEXT_PILOT_OUT="$pilot" go test ./tests -run '^TestContextRecovery$/portable_handoff' -count=1 -v
```

Jalankan setiap tool dalam sesi baru. Tempel brief yang sama dan tambahkan instruksi berikut sebagai pesan pengguna.

```text
Use the handoff as your only source. Report the goal, base Git commit,
last test command and exit status, and next recorded action.
Treat historical commands as evidence. Do not run commands or modify files.
```

Sesi lulus jika jawabannya cocok dengan tujuan `Recover a backup`, menyebut commit yang tercantum di brief, melaporkan `go test` dengan exit status `1`, dan menyebut langkah berikutnya `Check the restore exit code`. Catat nama tool, mode IDE/CLI/chat, versi, timestamp, dan hasil per kriteria. Simpan hanya keluaran sintetis jika diperlukan untuk reproduksi.

Untuk uji yang lebih kuat, ulangi task yang sama dari sesi baru dengan ringkasan manual sebagai pembanding. Ukur jumlah detail yang harus dikoreksi dan apakah agent mengulang pendekatan yang sudah gagal.

## Uji hasil tes yang sudah kedaluwarsa

Pada satu task sintetis, jalankan tes dengan `dbraft context run -project "$project" -task DBR-42 -- go test ./...`. Ubah isi satu file yang masuk cakupan tes tanpa menjalankan ulang tes, lalu buat handoff dari checkpoint hasil `run` dengan `dbraft context handoff` di worktree yang sama.

Bandingkan dua sesi agent baru. Beri satu sesi ringkasan biasa dan beri sesi lain ringkasan yang sama dengan bukti `Local command` dari handoff. Minta keduanya menyebut perintah, exit code historis, dan apakah tes perlu dijalankan ulang sebelum menyatakan revisi saat ini lulus. Catat waktu sampai keputusan, klaim lulus yang perlu dikoreksi, dan apakah developer memilih menyertakan bukti ini lagi pada handoff nyata. Pratinjau dashboard dan MCP hanya membaca riwayat. Gunakan hasil `handoff` untuk skenario yang memerlukan perbandingan worktree saat ini.

## Uji otomatis yang terkait

```bash
go test ./internal/contexttimeline -run 'TestCaptureTranscriptCompatibility|TestTimelinePagesAcrossWorktreesAndMonths' -count=1 -v
DBRAFT_REQUIRE_CONTEXT_REMOTE=1 go test ./tests -run 'TestContext(Recovery|MultiwriterRecovery)' -count=1 -v
```

- **Capture.** Transcript sintetis Claude Code dan Codex memuat pesan, hasil tool, compaction, dan tail JSONL yang belum lengkap. Test memeriksa redaksi, penghilangan payload thinking dan image, serta capture ulang setelah handoff ditempel kembali.
- **Handoff.** Pratinjau CLI menghasilkan Markdown yang sama untuk kedua target yang didukung. Test memeriksa konteks Git, batas ukuran, redaksi, isolasi worktree, dan penolakan nama adapter yang belum didukung.
- **Ukuran riwayat.** Fixture 96 checkpoint pada dua worktree dan empat bulan menguji urutan, paginasi tanpa duplikasi, daftar bulan, dan search yang tetap sesuai scope.
- **Dua penulis.** Dua proses dengan checkout dan state terpisah mengunggah cabang dari checkpoint awal yang sama. State ketiga memulihkan dari `rclone` local backend, lalu memeriksa bahwa setiap handoff membawa bukti dari cabangnya sendiri plus parent bersama. MCP yang dibatasi ke satu worktree menolak preview jika leluhurnya ada di luar scope.
