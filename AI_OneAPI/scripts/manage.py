"""Prepare local deployment and check or back up the configured One API PostgreSQL database."""
import argparse
from contextlib import closing
import datetime
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess

ROOT = Path(__file__).resolve().parents[1]
REQUIRED = {"users", "tokens", "channels", "options", "logs"}


def inspect_db(path):
    if not path.is_file():
        raise RuntimeError("Database missing: start One API and wait for migration first.")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        integrity = db.execute("PRAGMA integrity_check").fetchone()[0]
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if integrity != "ok" or not REQUIRED.issubset(tables):
            raise RuntimeError("Database integrity/schema check failed; do not publish.")
        return tables


def init():
    target = ROOT / ".env"
    if target.exists():
        raise RuntimeError(".env already exists; refusing to replace the session secret.")
    for name in ("data", "backups"):
        (ROOT / name).mkdir(mode=0o700, exist_ok=True)
    password = secrets.token_hex(32)
    data = ("ONE_API_IMAGE=ghcr.io/songquanpeng/one-api:v0.6.10\n"
            f"POSTGRES_USER=ristool\nPOSTGRES_PASSWORD={password}\n"
            f"AI_POSTGRES_DSN=postgres://ristool:{password}@postgres:5432/ristool_ai\n"
            f"ONE_API_POSTGRES_DSN=postgres://ristool:{password}@postgres:5432/ristool_oneapi\n"
            f"SESSION_SECRET={secrets.token_hex(32)}\n")
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as output:
        output.write(data)
    print("Created private .env and persistent directories. No database created yet.")


def backup(source, folder):
    inspect_db(source)
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = folder / ("one-api-" + stamp + ".db")
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    try:
        with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as src:
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
        inspect_db(target)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    return target


def pg_tool(*args, stdout=None):
    return subprocess.run(
        ['docker', 'compose', 'run', '--rm', '--no-deps', '-T', 'oneapi-db-tools',
         'sh', '-ec', 'exec "$@" --dbname="$PGDATABASE"', 'pg-client', *args],
        cwd=ROOT, stdout=stdout, check=True)


def check_postgres():
    result = pg_tool('psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c',
                     'SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema()',
                     stdout=subprocess.PIPE)
    if not REQUIRED.issubset(result.stdout.decode().splitlines()):
        raise RuntimeError('One API PostgreSQL schema is incomplete')


def backup_postgres():
    check_postgres()
    folder = ROOT / 'backups'
    folder.mkdir(mode=0o700, exist_ok=True)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    path = folder / f'one-api-{stamp}.dump'
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as output:
        try:
            pg_tool('pg_dump', '--format=custom', stdout=output)
        except BaseException:
            output.close()
            path.unlink()
            raise
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["init", "check-db", "backup"])
    args = parser.parse_args()
    try:
        if args.command == "init":
            init()
        elif args.command == "check-db":
            check_postgres()
            print("One API PostgreSQL schema: OK")
        else:
            print("Backup created:", backup_postgres())
    except (RuntimeError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, str(error) + "\n")
