#!/usr/bin/env python3
"""Grava o ID real do banco D1 no wrangler.toml.

Uso:
  D1_DATABASE_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx python3 scripts/configure_d1.py

O ID também pode ser passado como primeiro argumento. O script valida o
formato UUID antes de alterar o arquivo.
"""

from __future__ import annotations

import os
import re
import sys
import uuid
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
WRANGLER = BASE_DIR / "wrangler.toml"


def main() -> int:
    database_id = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("D1_DATABASE_ID", "")).strip()
    if not database_id:
        print("Informe D1_DATABASE_ID ou passe o ID como argumento.", file=sys.stderr)
        return 2
    try:
        database_id = str(uuid.UUID(database_id))
    except ValueError:
        print(f"ID de banco inválido: {database_id!r}", file=sys.stderr)
        return 2

    texto = WRANGLER.read_text(encoding="utf-8")
    novo, substituicoes = re.subn(
        r'(?m)^\s*database_id\s*=\s*"[^"]*"\s*$',
        f'database_id = "{database_id}"',
        texto,
        count=1,
    )
    if substituicoes != 1:
        print("Não encontrei a linha database_id em wrangler.toml.", file=sys.stderr)
        return 1
    if novo != texto:
        WRANGLER.write_text(novo, encoding="utf-8", newline="\n")
        print("database_id atualizado em wrangler.toml.")
    else:
        print("database_id já estava configurado.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
