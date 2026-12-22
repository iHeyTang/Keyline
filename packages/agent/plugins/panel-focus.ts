// Plugin frames do not inherit the host's CSS. Older extensions also ship
// their own outlines. Leave selected items and document previews untouched.
export const panelFocusStyle = `<style data-keyline-focus>
  :focus, :is(label, [role="search"], .keyline-input):focus-within { outline: none !important; }
  :where(button, summary, select, [role="button"]):focus-visible {
    background-color: var(--keyline-state-focus, color-mix(in srgb, currentColor 12%, transparent));
  }
  :where(a[href], button, summary, [role="button"]):focus-visible {
    text-decoration: underline;
    text-underline-offset: .2em;
  }
</style>`;
