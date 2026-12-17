import { useI18n } from "../shared/i18n";

export function AgentGlyph({ size = 16 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 2.5c.45 3.65 2.3 5.5 5.95 5.95-3.65.45-5.5 2.3-5.95 5.95-.45-3.65-2.3-5.5-5.95-5.95C6.7 8 8.55 6.15 9 2.5Z" />
    <path d="M15.5 12.1v4.6m-2.3-2.3h4.6" />
  </svg>;
}

export function AgentBrainGlyph() {
  const { tr } = useI18n();
  const hemisphere = "M10 5.3a2.4 2.4 0 0 0-4.8-.1 3 3 0 0 0-1.9 4.7 3.1 3.1 0 0 0 1.8 4.8c.2 2.9 4.9 3 4.9.2V5.3M5.2 5.2c0 .9.5 1.6 1.3 1.9M3.3 9.9a2.8 2.8 0 0 1 2-.4M5.1 14.7c.3-.8.9-1.2 1.8-1.3";
  return <svg data-step-icon="thinking" role="img" aria-label={tr("思考", "Thinking")} width="16" height="16" viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d={hemisphere} />
    <path d={hemisphere} transform="translate(20) scale(-1 1)" />
  </svg>;
}

export function AgentQuoteGlyph() {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 4 2.5 7.5 6 11m-3.5-3.5H9a4.5 4.5 0 0 1 4.5 4.5v.5" />
  </svg>;
}

export function AgentFileGlyph({ size, image }: { size: number; image?: boolean }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 20 20" fill="none"
    stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 2.5H11l4.5 4.5v9a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 16V4a1.5 1.5 0 0 1 1.5-1.5Z" />
    <path d="M10.75 2.75v3A1.5 1.5 0 0 0 12.25 7.25h3" />
    <path d={image ? "m6.5 13.5 2.75-3 1.75 2 1-1 1.5 2" : "M6.75 10.5h5.75m-5.75 2.75h3.75"} />
  </svg>;
}

export function AgentTopicGlyph({ create }: { create: boolean }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.75 3v6.25a3 3 0 0 0 3 3h2.75m-2-8.5H13m-6.5 4.25H13" />
    <path d={create ? "M8.5 12.25H14m-2.75-2.75V15" : "M8.5 12.25H13"} />
  </svg>;
}
