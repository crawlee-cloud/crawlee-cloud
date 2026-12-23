/**
 * The additional authenticated data a sealed job spec is bound to. One definition, so the host that seals and the
 * runner that opens cannot drift apart.
 *
 *  - an offer's spec: `<runId>\n<epoch>`
 *  - a metamorph's spec: `<runId>\n<epoch>\nmetamorph:<n>`, so a metamorph envelope never opens as an offer
 *    (or as another metamorph), and an offer's never opens as a metamorph.
 */
export function offerAad(runId: string, epoch: number): string {
  return `${runId}\n${epoch}`;
}

export function metamorphAad(runId: string, epoch: number, n: number): string {
  return `${runId}\n${epoch}\nmetamorph:${n}`;
}
