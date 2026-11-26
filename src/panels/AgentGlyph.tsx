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
  const mark = "M6.73 4.34a.55.55 0 0 1-.4.66c-1.08.27-1.85.88-2.24 1.74h1.36c.83 0 1.5.67 1.5 1.5V9.8c0 .83-.67 1.5-1.5 1.5H3.9c-.83 0-1.5-.67-1.5-1.5V8.56c0-2.43 1.43-4.02 3.67-4.62a.55.55 0 0 1 .66.4Z";
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
    <path d={mark} />
    <path d={mark} transform="translate(6.65 0)" />
  </svg>;
}

export function AgentTopicGlyph({ create }: { create: boolean }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3h4a3.5 3.5 0 0 1 3.5 3.5v.8a3.5 3.5 0 0 1-3.5 3.5H7.15l-2.75 2v-2.24A3.5 3.5 0 0 1 2.5 7.3v-.8A3.5 3.5 0 0 1 6 3Z" />
    <path d={create ? "M8 5.4v3M6.5 6.9h3" : "M6 5.8h4M6 8h2.7"} />
  </svg>;
}
