"""deckhelper: tooling for agents that build and maintain Commander decks.

Data sources:
  - Scryfall  (card data, search)          -> deckhelper.scryfall
  - EDHREC    (synergy, popularity, trends) -> deckhelper.edhrec
  - Moxfield  (deck storage / sync)         -> deckhelper.moxfield

Local decks live in ./decks/*.json and are the agent's working copy.
"""

__version__ = "0.1.0"
