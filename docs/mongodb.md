# MongoDB adapter (experimental)
Install compatible MongoDB Database Tools. Set DBRAFT_MONGO_CONFIG to a private 0600 YAML configuration file containing the MongoDB URI (with TLS enabled and certificate verification intact). Never commit the file.
Run `dbraft mongo -output archive.gz` for a local plaintext compressed archive, or `dbraft backup -source mongo` for an encrypted remote backup. The remote command requires the usual age, manifest, and rclone configuration. Save the `ID` from its JSON output.
For worker mode set DBRAFT_SOURCE=mongo.

```sh
./dbraft restore-archive -id 'REPLACE_WITH_BACKUP_ID' \
  -identity /secure/identity.txt -output /private/restore/archive.gz
mongorestore --config /secure/disposable-target.yml --gzip --archive=/private/restore/archive.gz --stopOnError
```

Configure `disposable-target.yml` for a fresh MongoDB target and check representative documents after restoring. For the automated round trip, run `bash tests/mongo-restore-drill.sh` with `mongod`, `mongosh`, MongoDB Database Tools, age, rclone, OpenSSL, jq, and Python 3 on `PATH`. The drill uses synthetic data in a disposable loopback MongoDB instance, encrypts the backup into a local rclone remote, and compares restored documents in a separate database.

The logical backup runs without oplog capture. Quiesce writes or use native snapshots or point-in-time recovery for workloads that require consistency across active writes.

Compression follows the shared `-compression` / `DBRAFT_COMPRESSION` setting: the default and plain `gzip` use native `mongodump --gzip`, an explicit level applies gzip at that level around the archive, and `none` produces a plain archive. When restoring manually, pass `mongorestore --gzip` only for gzip archives (the manifest records the algorithm; MongoDB manifests without a compression field use the default gzip format); DBRaft archive validation detects this automatically.
