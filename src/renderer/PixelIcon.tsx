// Source files and adaptations are listed under PX-T01 in the pixel icons and motion spec.
const icons = {
  checklist: [24, 'M2 6h2v2H2zM4 8h2v2H4zM6 6h2v2H6zM8 4h2v2H8zM12 6h10v2H12zM2 15h2v2H2zM4 17h2v2H4zM6 15h2v2H6zM8 13h2v2H8zM12 15h10v2H12z'],
  folder: [24, "M4 4h6v2H4zm0 14h16v2H4zM20 8h2v10h-2zM2 6h2v12H2zm8 0h10v2H10z"],
  article: [24, "M8 2h12v2H8zM6 4h2v16H6zm14 0h2v16h-2zM4 20h16v2H4zm-2-9h2v9H2zm2-2h2v2H4zm6-3h8v2h-8zm0 4h8v2h-8zm0-2h2v2h-2zm6 0h2v2h-2zm-6 5h8v2h-8zm0 3h4v2h-4z"],
  note: [24, "M2 4h2v16H2zm18 0h2v12h-2zM4 2h16v2H4zm14 14h2v2h-2zm-2 2h2v2h-2zM4 20h12v2H4zm10-8h6v2h-6zm-2 2h2v6h-2z"],
  image: [24, 'M4 2h16v2H4zM4 20h16v2H4zM2 4h2v16H2zM20 4h2v16h-2zM6 6h4v4H6zM12 10h2v2h-2zM10 12h2v2h-2zM14 12h2v2h-2zM8 14h2v2H8zM16 14h2v2h-2zM6 16h2v2H6z'],
  book: [24, "M2 3h9v2H2zM1 19h10v2H1zM13 3h9v2h-9zm0 16h10v2H13zM11 5h2v18h-2zM0 5h2v14H0zm22 0h2v14h-2zm-7 2h5v2h-5zm0 4h5v2h-5zm0 4h2v2h-2z"],
  sliders: [24, "M8 14H7v6H5v-6H2v-2h6v2Zm5 6h-2V10h2v10Zm9-2h-3v2h-2v-2h-1v-2h6v2Zm-3-4h-2V4h2v10ZM7 10H5V4h2v6Zm6-4h2v2H9V6h2V4h2v2Z"],
  'folder-small': [14, 'M1 4h1V3h4v1h6v1h1v7H1zm1 1v6h10V6H6V5z'],
  drawer: [16, 'M1 2h14v1H1zm0 1h1v10H1zm13 0h1v10h-1zM1 13h14v1H1zM5 3h1v10H5zM9 5h1v1H9zM8 6h1v1H8zM7 7h6v2H7zM8 9h1v1H8zM9 10h1v1H9z'],
  'drawer-open': [16, 'M1 2h14v1H1zm0 1h1v10H1zm13 0h1v10h-1zM1 13h14v1H1zM5 3h1v10H5zM10 5h1v1h-1zM11 6h1v1h-1zM7 7h6v2H7zM11 9h1v1h-1zM10 10h1v1h-1z'],
  copy: [14, 'M2 1h7v1H2zM1 2h1v7H1zm1 7h2v1H2z', 'M5 4h7v1H5zM4 5h1v7H4zm8 0h1v7h-1zm-7 7h7v1H5z'],
  'copy-notice': [16, 'M2 1h10v1H2zM1 2h1v10H1zM2 12h2v1H2z', 'M4 3h10v1H4zM3 4h1v10H3zM14 4h1v10h-1zM4 14h10v1H4z'],
  check: [12, 'M2 6h2v2H2zm2 2h2v2H4zm2-2h2v2H6zm2-2h2v2H8zm2-2h1v2h-1z'],
  'check-notice': [16, 'M2 8h2v2H2zM4 10h2v2H4zM6 12h2v2H6zM8 10h2v2H8zM10 8h2v2h-2zM12 6h2v2h-2zM14 4h2v2h-2z'],
  flag: [12, 'M2 1h2v10H2zm2 1h6v1H4zm0 1h5v1H4zm0 1h4v1H4zm0 1h5v1H4zm0 1h6v1H4z'],
  clock: [12, 'M3 1h6v1H3zM2 2h1v1H2zm7 0h1v1H9zM1 3h1v6H1zm9 0h1v6h-1zM2 9h1v1H2zm7 0h1v1H9zm-6 1h6v1H3zm2-7h1v3h2v1H5z'],
  pause: [12, 'M3 2h2v8H3zm4 0h2v8H7z'],
  alert: [12, 'M1 1h10v1H1zm0 1h1v8H1zm9 0h1v8h-1zM1 10h10v1H1zM5 3h2v4H5zm0 5h2v1H5z'],
  'alert-notice': [16, 'M2 2h12v1H2zM2 3h1v10H2zM13 3h1v10h-1zM2 13h12v1H2zM7 4h2v5H7zM7 10h2v2H7z'],
  idle: [12, 'M4 4h4v4H4z'],
  'arrow-up': [16, 'M7 2h2v12H7zM5 4h2v2H5zM3 6h2v2H3zM9 4h2v2H9zM11 6h2v2h-2z'],
  'arrow-down': [14, 'M6 2h2v10H6zM2 6h2v2H2zM4 8h2v2H4zM10 6h2v2h-2zM8 8h2v2H8z'],
  'arrow-right': [12, 'M2 5h9v2H2zM7 2h2v2H7zM9 4h2v1H9zM9 7h2v1H9zM7 8h2v2H7z'],
  plus: [16, 'M7 2h2v5h5v2H9v5H7V9H2V7h5z'],
} as const;

export type PixelIconName = keyof typeof icons;

export function PixelIcon({ name, className }: { name: PixelIconName; className?: string }) {
  const [size, ...paths] = icons[name];
  return <svg className={className} width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="currentColor"
    shapeRendering="crispEdges" focusable="false" aria-hidden="true" data-pixel-icon={name}>
    {paths.map(path => <path key={path} d={path} />)}
  </svg>;
}
