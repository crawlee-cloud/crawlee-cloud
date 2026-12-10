// The two WHATWG encoding classes this package uses. Node (>= 11) and edge
// runtimes both provide them as globals; the package compiles without Node
// or DOM types so nothing Node-only can slip in.
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(input?: Uint8Array): string;
}
