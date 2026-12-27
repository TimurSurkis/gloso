/** Normalize the first noun's supported Polish case forms, keeping the rest of the label intact. */
export function normalizeSpokenServiceLabel(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pl')
    .replace(/^wymian[ęy](?![\p{L}\p{M}\p{N}])/u, 'wymiana');
}
