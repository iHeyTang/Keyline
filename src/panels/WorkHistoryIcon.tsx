const paths = {
  history: "M3 9a7 7 0 1 1 1.4 5M3 4v5h5M10 6v4l3 2",
  versions: "M6 3h10v11H6zM3 6v11h10",
  back: "m9 5-5 5 5 5M4 10h12",
  dismiss: "m6 6 8 8M6 14l8-8",
  search: "M14 8.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM13 13l4 4",
  tool: "M3 3h5.5v5.5H3zM11.5 3H17v5.5h-5.5zM3 11.5h5.5V17H3zM14.25 12v4.5M12 14.25h4.5",
  partner: "M13 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM4 16a6 5 0 0 1 12 0",
};

export function WorkHistoryIcon({ kind }: { kind: keyof typeof paths }) {
  return <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[kind]} />
  </svg>;
}
