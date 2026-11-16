"""
copy_atlas_to_railway.py — Copia completa de MongoDB (dump + restore).

Usa mongodump/mongorestore para hacer una copia segura y confiable.
No llama a listCollections con permisos administrativos elevados.

Requisitos:
  - mongodump y mongorestore instalados (bin del pod ya los trae)
  - Credenciales con read en origen y readWrite en destino

Variables de entorno:
  SRC_MONGO_URL   — URI origen completo (con contraseña)
  SRC_DB_NAME     — nombre BD origen (ej. "sentinel-mobile-1")
  DST_MONGO_URL   — URI destino completo (con contraseña)
  DST_DB_NAME     — nombre BD destino (ej. "SentinelX")

Flags:
  --drop          — borrar las colecciones destino antes de restaurar
  --collections   — lista separada por coma de colecciones a migrar
                    (si se omite: todas las del origen)
  --dry-run       — solo dump al disco, no restaurar (para inspección)

Ejemplo:
  SRC_MONGO_URL="$ATLAS" SRC_DB_NAME=sentinel-mobile-1 \\
  DST_MONGO_URL="$RAILWAY" DST_DB_NAME=SentinelX \\
  python scripts/copy_atlas_to_railway.py --drop

NOTA: Si no incluyes --drop, los docs del destino que ya existen con el
mismo _id serán sobrescritos; los que no existen en el origen se mantienen.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path


def run(cmd: list[str], **kw) -> int:
    print(f"\n▶ {' '.join(cmd[:2])} ...")
    r = subprocess.run(cmd, **kw)
    return r.returncode


def main():
    ap = argparse.ArgumentParser(description="Copia completa Atlas → Railway")
    ap.add_argument("--drop", action="store_true",
                    help="Borra colecciones destino antes de restaurar")
    ap.add_argument("--collections", default="",
                    help="Lista coma-separada de colecciones (default: todas)")
    ap.add_argument("--dry-run", action="store_true",
                    help="Solo dump, no restaurar")
    ap.add_argument("--keep-dump", action="store_true",
                    help="No borra el dump al terminar (para inspección)")
    args = ap.parse_args()

    src_uri = os.environ.get("SRC_MONGO_URL")
    src_db = os.environ.get("SRC_DB_NAME")
    dst_uri = os.environ.get("DST_MONGO_URL") or os.environ.get("MONGO_PUBLIC_URL")
    dst_db = os.environ.get("DST_DB_NAME") or os.environ.get("RAILWAY_DB_NAME")

    if not src_uri or not src_db:
        print("❌ Falta SRC_MONGO_URL o SRC_DB_NAME", file=sys.stderr)
        sys.exit(2)
    if not dst_uri or not dst_db:
        print("❌ Falta DST_MONGO_URL o DST_DB_NAME", file=sys.stderr)
        sys.exit(2)

    collections = [c.strip() for c in args.collections.split(",") if c.strip()]

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    dump_dir = Path(tempfile.mkdtemp(prefix=f"copy-mongo-{stamp}-"))
    print(f"📦 dump_dir: {dump_dir}")

    # 1. DUMP origen
    dump_cmd = [
        "mongodump",
        f"--uri={src_uri}",
        f"--db={src_db}",
        f"--out={dump_dir}",
        "--gzip",
    ]
    if collections:
        for c in collections:
            dump_cmd.extend(["--collection", c])
    rc = run(dump_cmd)
    if rc != 0:
        print(f"❌ mongodump falló rc={rc}", file=sys.stderr)
        sys.exit(rc)

    if args.dry_run:
        print(f"\n✅ Dry-run completado. Dump en: {dump_dir}")
        return

    # 2. RESTORE destino
    src_dump_path = dump_dir / src_db
    if not src_dump_path.exists():
        print(f"❌ No existe {src_dump_path}", file=sys.stderr)
        sys.exit(1)

    restore_cmd = [
        "mongorestore",
        f"--uri={dst_uri}",
        f"--nsInclude={src_db}.*",
        f"--nsFrom={src_db}.*",
        f"--nsTo={dst_db}.*",
        "--gzip",
        "--numParallelCollections=4",
        "--verbose",
    ]
    if args.drop:
        restore_cmd.append("--drop")
    restore_cmd.append(str(dump_dir))
    rc = run(restore_cmd)
    if rc != 0:
        print(f"❌ mongorestore falló rc={rc}", file=sys.stderr)
        sys.exit(rc)

    # 3. Cleanup
    if not args.keep_dump:
        try:
            import shutil
            shutil.rmtree(dump_dir)
            print(f"🧹 dump limpiado: {dump_dir}")
        except Exception as e:
            print(f"⚠️  No pude limpiar {dump_dir}: {e}")

    print("\n✅ Copia completada. Corre validate_db_migration.py para verificar.")


if __name__ == "__main__":
    main()
