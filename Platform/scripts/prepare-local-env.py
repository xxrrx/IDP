#!/usr/bin/env python3
"""Create private Compose credentials without replacing an existing .env."""

import os
from pathlib import Path
import secrets


def main():
    platform = Path(__file__).resolve().parents[1]
    target = platform / ".env"
    if target.exists():
        print("Existing .env preserved; edit it privately if settings need to change.")
        return

    lines = []
    for line in (platform / ".env.example").read_text().splitlines():
        if line and not line.startswith("#") and "=" in line:
            name, value = line.split("=", 1)
            if value.startswith("replace-with-"):
                value = secrets.token_hex(24)
            line = f"{name}={value}"
        lines.append(line)

    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write("\n".join(lines) + "\n")
    print("Created private .env with unique random credentials (mode 600).")


if __name__ == "__main__":
    main()
