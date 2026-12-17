export function getCurrentWindow() {
  return {
    label: "agent-workspace",
    startDragging: async () => {},
    startResizeDragging: async () => {},
    onDragDropEvent: async () => () => {},
    onFocusChanged: async () => () => {},
    onResized: async () => () => {},
    setFocus: async () => {},
    show: async () => {},
    hide: async () => {},
    close: async () => {},
    isVisible: async () => true,
  };
}
