# Uji live provider

Skrip di `tests/live/` menguji backup dan restore DBRaft terhadap database nyata dengan data sintetis. Skrip tidak menyimpan kredensial. Semua kredensial dibaca dari environment atau file privat, dan file sementara dibuat dengan izin `0600`.

Setiap uji live melakukan hal berikut:

1. Memeriksa tool yang dibutuhkan dan koneksi dengan TLS terverifikasi.
2. Menolak CA yang salah dan, untuk PostgreSQL dengan autentikasi password, menolak password yang kosong.
3. Mengisi fixture sintetis di schema/database `dbraft_live`.
4. Menjalankan backup terenkripsi, restore by ID, restore by manifest, dan membandingkan kedua hasil.
5. Menolak manifest yang diubah dan age identity yang salah, tanpa meninggalkan file terdekripsi.
6. Melakukan restore ke database target kosong (PostgreSQL lewat `dbraft restore`, engine lain dengan tool native), lalu membandingkan snapshot data, sequence, view, trigger, index, dan RLS dengan sumber.
7. Menghapus schema/database uji, objek remote milik uji, dan folder sementara.

Default storage adalah rclone backend `local` di folder sementara. Untuk menguji storage cloud (S3, Google Drive, R2, dan lain-lain), set `DBRAFT_REMOTE` dan `RCLONE_CONFIG` (atau variabel `RCLONE_CONFIG_<REMOTE>_*`) sebelum menjalankan skrip.

## Prasyarat

- Bash, `go` (kecuali `DBRAFT_TEST_BIN` menunjuk binary yang sudah dibangun), `age`, `age-keygen`, `rclone`, `jq`, `openssl`.
- PostgreSQL: `psql`, `pg_dump`, `pg_restore` dengan versi minimal versi mayor server. `pg_dump` harus cocok dengan server.
- MongoDB: `mongosh`, `mongodump`, `mongorestore`.
- SQLite: `sqlite3` dengan dukungan online backup.
- MySQL/MariaDB: `mysql` dan `mysqldump`; untuk MariaDB gunakan client yang sesuai.
- Database sumber yang boleh membuat schema/database uji, dan database target kosong yang terpisah.
- Project atau cluster sekali pakai. Jangan jalankan skrip ini pada database produksi.

## Neon

Ambil URL langsung dari halaman **Connect** Neon. Matikan connection pooling. Host harus berakhiran `.neon.tech` tanpa `-pooler`, dan port `5432`.

Siapkan file `pgpass` dan CA Neon. File `pgpass` memakai format `host:5432:database:user:password`. Untuk dipakai sumber dan target, gunakan `*` pada kolom database.

```sh
export PGHOST="ep-example.ap-southeast-1.aws.neon.tech"
export PGPORT=5432
export PGUSER="backup_reader"
export PGDATABASE="dbraft_live"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/neon-ca.crt"
export TARGET_PGDATABASE="dbraft_live_target"   # database kosong, bisa dibuat dulu atau di project/branch terpisah
bash tests/live/neon.sh
```

Jika target memakai project atau branch lain, set juga `TARGET_PGHOST`, `TARGET_PGPORT`, `TARGET_PGUSER`, `TARGET_PGPASSFILE`, dan `TARGET_PGSSLROOTCERT`.

## Supabase

Gunakan **Direct connection** atau **Session pooler** pada port `5432`. Jangan pakai transaction pooler port `6543`. Sertakan akhiran `.PROJECT_REF` pada username pooler jika memakai session pooler. Unduh CA Supabase bila server belum memercayainya.

```sh
export PGHOST="db.PROJECT_REF.supabase.co"      # atau host session pooler
export PGPORT=5432
export PGUSER="backup_reader.PROJECT_REF"       # sesuaikan dengan host yang dipakai
export PGDATABASE="postgres"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/supabase-ca.crt"
export TARGET_PGDATABASE="dbraft_live_target"   # project atau database kosong terpisah
bash tests/live/supabase.sh
```

`dbraft supabase` hanya mengekspor objek PostgreSQL yang dapat diakses role backup. Role global, Storage, dan schema terkelola tidak termasuk. Fixture memakai schema `dbraft_live`, jadi schema tersebut harus dapat dibuat dan dipulihkan oleh role yang dipakai.

## PostgreSQL terkelola lain (RDS, Aurora, Cloud SQL, Azure)

```sh
export DBRAFT_LIVE_PROVIDER="aws-rds-postgres"   # label bebas untuk laporan
export PGHOST="db-instance.example.ap-southeast-1.rds.amazonaws.com"
export PGPORT=5432
export PGUSER="backup_reader"
export PGDATABASE="dbraft_live"
export PGPASSFILE="$HOME/.config/dbraft/live-pgpass"
export PGSSLROOTCERT="$HOME/.config/dbraft/rds-global-bundle.pem"
export TARGET_PGDATABASE="dbraft_live_target"
bash tests/live/postgres.sh
```

Untuk Aurora, arahkan `PGHOST` ke writer endpoint. Untuk Cloud SQL atau Azure, gunakan endpoint dan CA resmi penyedia. Jika server memakai autentikasi tanpa password (trust), set `DBRAFT_LIVE_PASSWORD_AUTH=0`.

## MongoDB dan MongoDB Atlas

URI sumber dan target menentukan koneksi dan dapat menunjuk cluster uji yang sama. Skrip membuat dua nama database sekali pakai dengan ID acak per run, lalu membersihkan database yang berhasil dibuatnya. Akun uji perlu izin membuat, membaca, memulihkan, dan menghapus kedua database sementara. Untuk URI SRV dengan kredensial, atur `authSource` secara eksplisit sesuai konfigurasi cluster. `DBRAFT_MONGO_CONFIG` dibuat otomatis untuk database sumber sementara.

```sh
export DBRAFT_LIVE_PROVIDER="mongodb-atlas"
export DBRAFT_MONGO_URI='mongodb+srv://backup_test:PASSWORD@cluster.example.mongodb.net/?authSource=admin&retryWrites=true&w=majority'
export DBRAFT_MONGO_TARGET_URI="$DBRAFT_MONGO_URI"
bash tests/live/mongo.sh
```

Batasi **Network Access** Atlas ke alamat server uji. Jangan menaruh URI berisi password di Git, tiket, atau chat.

## SQLite

Skrip membuat database sementara di folder uji secara default. Untuk menguji file database di host, set `DBRAFT_SQLITE_PATH` ke file SQLite sekali pakai. Skrip menjalankan penulis transaksi paralel selama backup, memeriksa `PRAGMA integrity_check`, data fixture, view, trigger, sequence, dan invariant tulis paralel, lalu restore ke file target baru dengan `sqlite3 .restore`.

```sh
bash tests/live/sqlite.sh
```

Skrip ini juga berjalan di CI PR (`tests/live/sqlite.sh`).

## MySQL dan MariaDB

Siapkan dua database sekali pakai yang namanya berawalan `dbraft_live`: satu untuk sumber dan satu target kosong. Database target default `${DBRAFT_MYSQL_DATABASE}_target` dan memakai file opsi yang sama; set `DBRAFT_MYSQL_TARGET_CONFIG` dan `DBRAFT_MYSQL_TARGET_DATABASE` bila target berada di server atau akun lain. File opsi harus privat (`chmod 0600`), berisi TLS terverifikasi, dan memakai format [MySQL dan MariaDB](mysql.md). Akun uji perlu izin membuat view, trigger, procedure, function, dan event.

```sh
export DBRAFT_MYSQL_CONFIG="$HOME/.config/dbraft/mysql-live.cnf"
export DBRAFT_MYSQL_DATABASE=dbraft_live
export DBRAFT_MYSQL_TARGET_DATABASE=dbraft_live_target
export DBRAFT_LIVE_SOURCE=mysql      # atau mariadb
export DBRAFT_LIVE_PROVIDER=mysql    # label laporan
bash tests/live/mysql.sh
```

Skrip menolak config yang dapat dibaca publik dan nama database yang tidak valid, lalu memulihkan data, view, trigger, procedure, function, dan event ke target.

## Menguji storage cloud

Skrip live memakai `DBRAFT_REMOTE`. Jika variabel itu diisi, skrip memakai konfigurasi rclone Anda dan menghapus objek uji setelah selesai.

```sh
export RCLONE_CONFIG="$HOME/.config/dbraft/rclone.conf"
export DBRAFT_REMOTE="s3:my-dbraft-bucket/live-tests"
bash tests/live/neon.sh
```

Untuk bucket dengan Object Lock, penghapusan objek uji dapat ditolak sampai masa retensi habis. Gunakan bucket uji khusus dan catat objek yang tertinggal.

## Workflow CI live

`.github/workflows/live-providers.yml` berjalan mingguan dan dapat dijalankan manual dengan input provider: `all`, `neon`, `supabase`, `managed-postgres`, atau `mongodb-atlas`.

Workflow tidak berjalan untuk pull request. Setiap job hanya aktif jika repository variable bernilai `1`:

| Job | Variable | Secrets (Environment `live-test`) |
| --- | --- | --- |
| Neon | `DBRAFT_LIVE_NEON` | `NEON_PGHOST`, `NEON_PGUSER`, `NEON_PGDATABASE`, `NEON_PGPASSFILE`, `NEON_PGSSLROOTCERT`, `NEON_TARGET_PGDATABASE` |
| Supabase | `DBRAFT_LIVE_SUPABASE` | `SUPABASE_PGHOST`, `SUPABASE_PGPORT`, `SUPABASE_PGUSER`, `SUPABASE_PGDATABASE`, `SUPABASE_PGPASSFILE`, `SUPABASE_PGSSLROOTCERT`, `SUPABASE_TARGET_PGDATABASE` |
| PostgreSQL terkelola | `DBRAFT_LIVE_POSTGRES` | `POSTGRES_PGHOST`, `POSTGRES_PGPORT`, `POSTGRES_PGUSER`, `POSTGRES_PGDATABASE`, `POSTGRES_PGPASSFILE`, `POSTGRES_PGSSLROOTCERT`, `POSTGRES_TARGET_PGDATABASE`, opsional `POSTGRES_PROVIDER_LABEL` |
| MongoDB Atlas | `DBRAFT_LIVE_MONGO` | `MONGO_ATLAS_URI`, `MONGO_ATLAS_TARGET_URI` |

Go CI menjalankan uji live SQLite, MySQL, dan MariaDB pada push dan pull request. Job MySQL dan MariaDB memakai server kontainer terpisah dengan TLS, CA dan kredensial sementara, serta backend rclone lokal. Setiap job membuat backup terenkripsi lewat CLI dan worker, lalu membandingkan hasil restore keduanya dengan fixture sumber. Uji manual tetap tersedia dengan file opsi privat untuk server uji lain.

`*_PGPASSFILE` dan `*_PGSSLROOTCERT` berisi isi file, bukan path. Workflow menulisnya ke file sementara dengan izin `0600`. Passfile harus mencakup database target, misalnya dengan `*` pada kolom database. Untuk target di host atau user berbeda, jalankan skrip secara manual dengan variabel `TARGET_*`.

Aktifkan environment `live-test` dengan reviewer bila kredensial live perlu persetujuan manual.

## Mencatat bukti

Catat hasil di [docs/validation.md](validation.md): tanggal, commit, provider, jalur (CLI atau dashboard), hasil, durasi backup dan restore, serta tautan log CI. Skrip mencetak ringkasan satu baris:

```text
PASS neon: backup=12s restore=4s id=postgres-20261216T030000Z-...
```

Jangan menyalin output yang memuat kredensial atau connection string ke dokumen.
