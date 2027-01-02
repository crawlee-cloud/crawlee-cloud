/**
 * Nesting bound for JSON request bodies.
 *
 * `JSON.parse` takes any depth, but `JSON.stringify` and every recursive walk
 * over the parsed value (validation, storage, the response) overflow the
 * stack a few thousand levels down: a body nested 10,000 deep was accepted
 * and then answered 500 with a `RangeError`. Real input is a few dozen levels
 * deep, so bodies past MAX_JSON_DEPTH are refused with a 400 before parsing.
 */
export const MAX_JSON_DEPTH = 512;

/** Thrown for a JSON body nested deeper than MAX_JSON_DEPTH; the error handler answers 400. */
export class JsonTooDeepError extends Error {
  readonly statusCode = 400;
  constructor(readonly maxDepth: number = MAX_JSON_DEPTH) {
    super(`JSON must not be nested more than ${maxDepth} levels deep`);
    this.name = 'JsonTooDeepError';
  }
}

/**
 * Whether the JSON text `text` opens more than `maxDepth` arrays and objects
 * inside each other. One pass over the text, no parsing: brackets inside
 * strings don't count, and invalid JSON is left to the parser to refuse.
 */
export function jsonExceedsDepth(text: string, maxDepth: number = MAX_JSON_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c /* \ */) i++;
      else if (c === 0x22 /* " */) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x5b /* [ */ || c === 0x7b /* { */) {
      if (++depth > maxDepth) return true;
    } else if (c === 0x5d /* ] */ || c === 0x7d /* } */) {
      depth--;
    }
  }
  return false;
}

/** `JSON.parse`, but throws JsonTooDeepError first for text nested past `maxDepth`. */
export function parseJsonWithDepthLimit(text: string, maxDepth: number = MAX_JSON_DEPTH): unknown {
  if (jsonExceedsDepth(text, maxDepth)) throw new JsonTooDeepError(maxDepth);
  return JSON.parse(text);
}
