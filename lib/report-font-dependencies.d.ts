// Runtime APIs from the pinned font and bidi libraries.
declare module "bidi-js" {
  type Embedding = { levels: Uint8Array; paragraphs: { start: number; end: number; level: number }[] };
  export default function bidiFactory(): {
    getEmbeddingLevels(text: string): Embedding;
    getReorderedIndices(text: string, embedding: Embedding): number[];
    getMirroredCharacter(character: string): string | null;
  };
}

declare module "fontkit" {
  export function openSync(path: string): { hasGlyphForCodePoint(point: number): boolean };
}
