/** Preloaded with `node --import` in CLI tests: answers Scryfall collection lookups for any name except "Not a card". */
globalThis.fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  if (String(url).includes("/cards/collection")) {
    const ids = JSON.parse(String(init?.body)).identifiers as Array<{ name: string }>;
    const data = ids
      .filter((i) => i.name !== "Not a card")
      .map((i) => ({ id: i.name, name: i.name, cmc: 2, type_line: "Artifact", oracle_text: "{T}: Add {C}.", legalities: { commander: "legal" }, color_identity: [], prices: { usd: "1.00" } }));
    return Response.json({ data });
  }
  return new Response("{}", { status: 404 });
};
