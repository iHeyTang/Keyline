(() => {
  const parameters = new URLSearchParams(location.hash.slice(1));
  const token = parameters.get("token");
  if (window === parent || parameters.get("surface") !== "body" || !token) return;
  const channel = "keyline-extension-v1";
  const properties = {
    accent: "--desktop-accent",
    selection: "--desktop-selection",
    selectionText: "--desktop-selection-text",
    selectionShade: "--desktop-selection-shade",
  };
  addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parent || message?.channel !== channel || message.token !== token
      || message.type !== "appearance" || !["light", "dark"].includes(message.appearance)) return;
    const root = document.documentElement;
    root.dataset.keylineAppearance = message.appearance;
    for (const [key, property] of Object.entries(properties)) {
      const value = message.colors?.[key];
      if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) root.style.setProperty(property, value);
      else root.style.removeProperty(property);
    }
  });
  parent.postMessage({ channel, token, type: "appearance-ready" }, "*");
})();
