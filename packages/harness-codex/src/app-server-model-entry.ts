import { asObject, type JsonObject } from "./app-server-protocol.js";

const MODEL_LIST_PAGES = 50;

/** Read the serving app-server's model, not a preset id from its picker. */
export async function codexAppServerModelEntry(
  model: string,
  pageModelList: (params: JsonObject) => Promise<JsonObject>,
  refuse: (message: string) => Error,
): Promise<JsonObject> {
  const matches: JsonObject[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; ; page += 1) {
    if (page === MODEL_LIST_PAGES)
      throw refuse(`the serving codex model/list did not end within ${MODEL_LIST_PAGES} pages`);
    const reply = await pageModelList(cursor === null ? {} : { cursor });
    const data = reply["data"];
    const next = reply["nextCursor"];
    if (!Array.isArray(data) || (next !== null && (typeof next !== "string" || !next)))
      throw refuse("the serving codex app-server returned a malformed model/list page");
    for (const item of data) {
      const entry = asObject(item);
      if (entry?.["model"] === model) matches.push(entry);
    }
    if (next === null) break;
    if (cursors.has(next)) throw refuse("the serving codex model/list repeated a page cursor");
    cursors.add(next);
    cursor = next;
  }
  if (matches.length !== 1)
    throw refuse(
      matches.length === 0
        ? `the serving codex app-server does not serve model ${model}`
        : `the serving codex app-server lists ${matches.length} entries serving model ${model}`,
    );
  return matches[0]!;
}
