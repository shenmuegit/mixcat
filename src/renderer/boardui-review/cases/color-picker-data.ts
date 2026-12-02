export type ShapeColor = { hue: number; saturation: number; value: number; alpha: number };

export function colorHex({ hue, saturation, value }: ShapeColor) {
  const channel = (offset: number) => {
    const cycle = (offset + hue / 60) % 6;
    const strength = Math.max(0, Math.min(cycle, 4 - cycle, 1));
    return Math.round(255 * value / 100 * (1 - saturation / 100 * strength)).toString(16).padStart(2, '0');
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`.toUpperCase();
}

export function colorFromHex(text: string, alpha: number): ShapeColor | null {
  if (!/^#[\da-f]{6}$/i.test(text)) return null;
  const [red, green, blue] = [1, 3, 5].map(offset => Number.parseInt(text.slice(offset, offset + 2), 16) / 255);
  const value = Math.max(red, green, blue);
  const spread = value - Math.min(red, green, blue);
  const sector = !spread ? 0 : red === value ? (green - blue) / spread :
    green === value ? 2 + (blue - red) / spread : 4 + (red - green) / spread;
  return { hue: ((sector + 6) % 6) * 60, saturation: value ? spread / value * 100 : 0, value: value * 100, alpha };
}

export function visibleColor(color: ShapeColor) {
  return `${colorHex(color)}${Math.round(255 * color.alpha / 100).toString(16).padStart(2, '0')}`;
}
