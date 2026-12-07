# PostgreSQL migration

The application now requires PostgreSQL for all persistent database records. Generated artifact bytes remain on the existing Docker volume; only their index moves into PostgreSQL. Do not deploy the new application code before the existing SQLite data has been imported.

## Databases

The Compose PostgreSQL service creates three separate databases on a fresh volume:

| Database | Consumers |
| --- | --- |
| `ristool_main` | Next.js analytics, translation quota, admin login limit |
| `ristool_ai` | History and generated artifact index |
| `ristool_oneapi` | One API accounts, tokens, channels, options, logs |

Use `DATABASE_URL` in the main site's private `.env.local`. Add `POSTGRES_USER`, `POSTGRES_PASSWORD`, `AI_POSTGRES_DSN`, and `ONE_API_POSTGRES_DSN` to the AI stack's private `.env`, following `AI_OneAPI/env.postgres.example`. URL-encode special characters in passwords inside URLs. The PostgreSQL port binds to `127.0.0.1` only. On an existing PostgreSQL volume, `AI_OneAPI/postgres/init.sql` is not run again; create the three databases manually before starting services.

## Existing server migration

1. Make a full backup and reserve a maintenance window. Stop the main PM2 app and the `one-api`, `history`, and `files` Compose services. Confirm no process writes the SQLite files during the export. Keep all original files and volumes until the new services are verified.
2. Copy `~/ristoolservice/data/analytics.db`, `translation-usage.db`, and `admin-auth.db` into a private `main-data` export directory. Copy `/opt/ristool-ai/data/one-api.db` to a private `ai-data/one-api.db`. From the stopped Compose containers, copy `/data/history.db` from `history` to `ai-data/history.db` and `/data/artifacts/index.db` from `files` to `ai-data/artifacts/index.db`. Keep the existing artifact volume mounted; it contains the file bytes.

   From `/opt/ristool-ai`, after stopping writers, the export commands are:

   ```bash
   umask 077
   set -eu
   mkdir "$HOME/ristool-pg-export"
   mkdir -p "$HOME/ristool-pg-export/main-data" "$HOME/ristool-pg-export/ai-data/artifacts"
   # Keep SQLite WAL and rollback journals with each stopped database.
   cp ~/ristoolservice/data/{analytics,translation-usage,admin-auth}.db* "$HOME/ristool-pg-export/main-data/"
   cp data/one-api.db* "$HOME/ristool-pg-export/ai-data/"
   sudo docker cp "$(sudo docker compose ps -a -q history):/data/." "$HOME/ristool-pg-export/ai-data/"
   sudo docker cp "$(sudo docker compose ps -a -q files):/data/artifacts/." "$HOME/ristool-pg-export/ai-data/artifacts/"
   sudo chown -R "$(id -u):$(id -g)" "$HOME/ristool-pg-export"
   ```
3. Configure the new private environment files. Start only `postgres` and wait for its health check. Run the One API container **once without published ports** against the fresh `ristool_oneapi` database so GORM creates its PostgreSQL tables, then stop that bootstrap container before serving traffic. It may create only a default root account and default options. Do not create users, tokens, or channels there.

   ```bash
   sudo docker compose up -d --wait postgres
   sudo docker compose run -d --no-deps --name oneapi-pg-bootstrap one-api
   sudo docker logs oneapi-pg-bootstrap
   sudo docker stop oneapi-pg-bootstrap
   sudo docker rm oneapi-pg-bootstrap
   ```

   Check the bootstrap log for successful database migration before stopping it. Do not leave this bootstrap container running during import.
4. Install `psycopg[binary]==3.2.13` in a temporary Python virtual environment. Set `DATABASE_URL`, `AI_POSTGRES_DSN`, and `ONE_API_POSTGRES_DSN` in that process environment to host-accessible URLs using `127.0.0.1:5432` and the three respective database names. Keep credentials out of command arguments and logs. Run:

   ```bash
   python AI_OneAPI/scripts/migrate_postgres.py \
     --main-data "$HOME/ristool-pg-export/main-data" \
     --ai-data "$HOME/ristool-pg-export/ai-data" \
     --replace-oneapi-bootstrap
   ```

   The script verifies SQLite integrity and source-to-target row counts, refuses pre-existing target data, and replaces only a pristine One API bootstrap root/options. Import into fresh target databases. If it fails, inspect the error and recreate the target databases before retrying; imports across three databases are not one global transaction.
5. Start `one-api`, `history`, and `files`, build and restart the main site, then verify existing login, token balances, chat history, artifact download, analytics, translation quota, and administrator login. Keep the SQLite backups until verification and a PostgreSQL backup complete.

   ```bash
   sudo docker compose up -d --build one-api history files
   cd ~/ristoolservice
   pnpm install --frozen-lockfile
   pnpm lint
   pnpm exec tsc --noEmit
   pnpm test
   pnpm build
   pm2 restart <main-site-process-name> --update-env
   ```

   Before these commands, copy updated AI service source, Dockerfiles, requirements, `postgres/init.sql`, and the PostgreSQL migration script from the pulled repository to `/opt/ristool-ai`. Merge the new Compose settings into the server's existing customized `compose.yaml`; do not replace its private `.env`, `data/`, or custom Compose settings.

For a new installation there is no SQLite export. Set the environment values, start PostgreSQL and the three AI services, then build and start the main site. One API will create its own schema and root account on first start.

## Verification

Install development dependencies before running tests. `pnpm test` runs the regular Node suite sequentially to limit concurrent memory use. Its analytics unit test uses explicit asynchronous database doubles to check IP validation, result conversion, authentication, input limits, transaction control and client release; it does not load a database engine or connect to `DATABASE_URL`. These doubles do not evaluate SQL.

The complete SQL test is retained at `tests/integration/visitor-analytics.test.cjs` and runs with `pnpm test:postgres`. It uses the pinned `@electric-sql/pglite` development dependency to execute the application's schema and queries in an isolated, in-memory PostgreSQL engine, including retention, aggregation and real transaction rollback. Run it on a development machine or CI with sufficient spare memory before deployment. Its measured process peak was about 1.1 GiB on the development machine; the production server (1.9 GiB RAM, no swap) killed the old combined test with OOM. Do not run this integration command alongside production services on that server. No test is silently skipped: the unit and integration suites have separate explicit commands.

These tests do not verify the networked `pg` connection pool, multi-connection concurrency, the One API image or migration of production snapshots. Rehearse those against a separate PostgreSQL 17 instance before production cutover.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm exec tsc --noEmit
pnpm test
# Development machine / CI only, before deployment:
pnpm test:postgres
pnpm build
```

The Python test harness still assumes each temporary directory has its own SQLite database and is not yet adapted. Before using the command below, update its setup/teardown to initialize and reset conversations and artifacts between cases in an isolated PostgreSQL database. Install the AI service dependencies and `psycopg[binary]`. Never set its `DATABASE_URL` to a production database; merely setting a DSN does not fix test isolation.

```bash
python -m unittest discover -s AI_OneAPI/tests -p 'test_*.py'
```

## Rollback

After cutover, `python3 scripts/manage.py check-db` and `python3 scripts/manage.py backup` from the Compose directory use PostgreSQL client tools and the configured One API DSN. The dump covers One API only. Back up the main and AI databases and artifact volume separately.

Stop the new services, restore the saved SQLite files and Compose volumes, and deploy the previous Git revision and its original Compose configuration. Any writes accepted by PostgreSQL after cutover will not appear in the restored SQLite databases; preserve a PostgreSQL backup before rollback.
