/** Màu lấy từ biến theme của VS Code (chạy được cả sáng lẫn tối) và màu cố định theo loại node. */
export interface Theme {
  background: string;
  foreground: string;
  muted: string;
  border: string;
  focus: string;
  folderFill: string;
  fileFill: string;
  classFill: string;
  functionFill: string;
  functionText: string;
  routeFill: string;
  routeText: string;
  tableFill: string;
  tableText: string;
  callerLine: string;
  calleeLine: string;
  font: string;
  dark: boolean;
}

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Màu có độ trong suốt từ một màu CSS bất kỳ (hex hoặc rgb). */
export function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(color);
  if (hex?.[1]) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = /rgba?\(([^)]+)\)/.exec(color);
  if (rgb?.[1]) {
    const [r, g, b] = rgb[1].split(',').map((x) => x.trim());
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return color;
}

/** Độ sáng 0..1 của màu hex hoặc rgb; undefined nếu không đọc được. */
export function luminance(color: string): number | undefined {
  const parsed = /^rgba?\(([^)]+)\)/.exec(withAlpha(color, 1));
  if (!parsed?.[1]) return undefined;
  const [r, g, b] = parsed[1].split(',').map((x) => Number(x.trim()));
  if (r === undefined || g === undefined || b === undefined || [r, g, b].some(Number.isNaN)) return undefined;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export function readTheme(): Theme {
  const byClass = document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
  const rawBackground = cssVar('--vscode-editor-background', '');
  // Theo độ sáng thật của nền (theme lạ có thể không đặt class); không đọc được thì theo class.
  const lum = luminance(rawBackground);
  const dark = lum === undefined ? byClass : lum < 0.5;
  const background = rawBackground || (dark ? '#1e1e1e' : '#ffffff');
  const foreground = cssVar('--vscode-editor-foreground', dark ? '#d4d4d4' : '#1f1f1f');
  return {
    dark,
    background,
    foreground,
    muted: cssVar('--vscode-descriptionForeground', withAlpha(foreground, 0.7)),
    border: withAlpha(foreground, dark ? 0.22 : 0.28),
    focus: cssVar('--vscode-focusBorder', '#007fd4'),
    folderFill: withAlpha(foreground, dark ? 0.05 : 0.04),
    fileFill: withAlpha(foreground, dark ? 0.09 : 0.07),
    classFill: withAlpha(foreground, dark ? 0.14 : 0.1),
    functionFill: dark ? '#f2f2f2' : '#ffffff',
    functionText: '#1f2328',
    routeFill: '#f59e0b',
    routeText: '#1f1300',
    tableFill: '#3b82f6',
    tableText: '#ffffff',
    callerLine: cssVar('--vscode-charts-orange', '#d18616'),
    calleeLine: cssVar('--vscode-charts-blue', '#3794ff'),
    font: cssVar('--vscode-font-family', 'system-ui, sans-serif'),
  };
}
