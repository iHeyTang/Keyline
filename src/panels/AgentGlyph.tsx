export function AgentGlyph({ size = 16 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 2.5c.45 3.65 2.3 5.5 5.95 5.95-3.65.45-5.5 2.3-5.95 5.95-.45-3.65-2.3-5.5-5.95-5.95C6.7 8 8.55 6.15 9 2.5Z" />
    <path d="M15.5 12.1v4.6m-2.3-2.3h4.6" />
  </svg>;
}

export function AgentBrainGlyph() {
  const hemisphere = "M10 5.3a2.4 2.4 0 0 0-4.8-.1 3 3 0 0 0-1.9 4.7 3.1 3.1 0 0 0 1.8 4.8c.2 2.9 4.9 3 4.9.2V5.3M5.2 5.2c0 .9.5 1.6 1.3 1.9M3.3 9.9a2.8 2.8 0 0 1 2-.4M5.1 14.7c.3-.8.9-1.2 1.8-1.3";
  return <svg data-step-icon="thinking" role="img" aria-label="思考" width="16" height="16" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d={hemisphere} />
    <path d={hemisphere} transform="translate(20) scale(-1 1)" />
  </svg>;
}

export function AgentQuoteGlyph() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.3 4.2C4.2 4.7 3 6.2 3 8.2v2.2h3.5V7H3.3m9.2-2.8C10.4 4.7 9.2 6.2 9.2 8.2v2.2h3.5V7H9.5" />
  </svg>;
}

export function AgentTopicGlyph({ create }: { create: boolean }) {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.3 2.8h9.4c.8 0 1.5.7 1.5 1.5v5c0 .8-.7 1.5-1.5 1.5H7.3L4 13.2v-2.4h-.7c-.8 0-1.5-.7-1.5-1.5v-5c0-.8.7-1.5 1.5-1.5Z" />
    <path d={create ? "M8 4.9v3.8M6.1 6.8h3.8" : "M5.2 5.6h5.6M5.2 8h3.7"} />
  </svg>;
}
