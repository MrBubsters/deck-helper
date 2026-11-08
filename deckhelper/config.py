"""Paths and settings.

Resolution order: environment variable -> .env files -> per-user XDG defaults.

Per-user locations (overridable):
  decks   $DECKHELPER_DECKS_DIR   default $XDG_DATA_HOME/deck-helper/decks   (~/.local/share/deck-helper/decks)
  cache   $DECKHELPER_CACHE_DIR   default $XDG_CACHE_HOME/deck-helper        (~/.cache/deck-helper)
  config  $DECKHELPER_CONFIG_DIR  default $XDG_CONFIG_HOME/deck-helper       (~/.config/deck-helper)

.env files are read from the project root (when running from a checkout) and from the config dir.
Already-set environment variables always win.
"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOME = Path.home()

CONFIG_DIR = Path(os.environ.get("DECKHELPER_CONFIG_DIR")
                  or Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "deck-helper")


def _load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, val = line.partition("=")
        os.environ.setdefault(key.strip(), val.strip().strip('"').strip("'"))


_load_dotenv(ROOT / ".env")
_load_dotenv(CONFIG_DIR / ".env")

DECKS_DIR = Path(os.environ.get("DECKHELPER_DECKS_DIR")
                 or Path(os.environ.get("XDG_DATA_HOME", HOME / ".local" / "share")) / "deck-helper" / "decks")
CACHE_DIR = Path(os.environ.get("DECKHELPER_CACHE_DIR")
                 or Path(os.environ.get("XDG_CACHE_HOME", HOME / ".cache")) / "deck-helper")

# Identify ourselves honestly. Scryfall requires a UA + Accept header.
USER_AGENT = os.environ.get("DECKHELPER_USER_AGENT", "deck-helper/0.2 (https://github.com/deck-helper)")

# Moxfield has no public API and blocks unknown clients. Moxfield grants approved
# User-Agent strings to developers on request; without one the text import/export path is used.
MOXFIELD_USER_AGENT = os.environ.get("MOXFIELD_USER_AGENT", "")
MOXFIELD_USERNAME = os.environ.get("MOXFIELD_USERNAME", "")

# In-app agent (web UI). Credentials resolve through the Anthropic SDK (ANTHROPIC_API_KEY, or `ant auth login`).
# Models the user can pick in the agent panel. `fallbacks`: whether the model takes the server-side
# refusal fallback parameter (Claude Haiku 5.5 has no server-side fallback).
AGENT_MODELS = [
    {"id": "claude-haiku-5-5", "label": "Haiku 5.5", "note": "fastest, cheapest", "fallbacks": False},
    {"id": "claude-sonnet-5-5", "label": "Sonnet 5.5", "note": "balanced (default)", "fallbacks": True},
    {"id": "claude-opus-5-5", "label": "Opus 5.5", "note": "strongest reasoning", "fallbacks": True},
]
AGENT_MODEL = os.environ.get("DECKHELPER_MODEL", "claude-sonnet-5-5")
AGENT_EFFORT = os.environ.get("DECKHELPER_EFFORT", "medium")
if AGENT_MODEL not in {m["id"] for m in AGENT_MODELS}:  # a custom model from the env is selectable too
    AGENT_MODELS.append({"id": AGENT_MODEL, "label": AGENT_MODEL, "note": "from DECKHELPER_MODEL", "fallbacks": False})

# Cache lifetimes in seconds.
TTL_SCRYFALL = int(os.environ.get("DECKHELPER_TTL_SCRYFALL", 7 * 24 * 3600))
TTL_EDHREC = int(os.environ.get("DECKHELPER_TTL_EDHREC", 24 * 3600))
TTL_MOXFIELD = int(os.environ.get("DECKHELPER_TTL_MOXFIELD", 0))
TTL_ARCHIDEKT = int(os.environ.get("DECKHELPER_TTL_ARCHIDEKT", 0))
TTL_SPELLBOOK = int(os.environ.get("DECKHELPER_TTL_SPELLBOOK", 24 * 3600))

# Deck JSON schema version, written into every deck file.
DECK_SCHEMA = 1


def paths() -> dict:
    return {
        "decks_dir": str(DECKS_DIR),
        "cache_dir": str(CACHE_DIR),
        "config_dir": str(CONFIG_DIR),
        "env_files": [str(p) for p in (ROOT / ".env", CONFIG_DIR / ".env") if p.exists()],
        "agent_model": AGENT_MODEL,
    }
