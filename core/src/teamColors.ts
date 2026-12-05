// Team colour checks: WCAG contrast against the office's backgrounds, OKLab distance between teams,
// and red-green colour-blindness simulation. Pure; used by the teams wizard.

/** Team colour only marks shapes (Area tint, badge, label), which also carry a text label, so the
 *  colour itself must stay visible (2:1) rather than reach text contrast. */
export const MIN_GRAPHIC_CONTRAST = 2;
const TOO_CLOSE = 0.1; // OKLab distance below which two colours read as the same
const TOO_CLOSE_CVD = 0.07;

/** Okabe-Ito based, distinct with protanopia / deuteranopia. Past these, team names carry the meaning. */
export const SUGGESTED_TEAM_COLORS = [
  '#0072B2',
  '#D55E00',
  '#009E73',
  '#CC79A7',
  '#E69F00',
  '#56B4E9',
];

export interface Background {
  name: string;
  color: string;
}

type RGB = [number, number, number];

export function hexToRgb(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const isHexColor = (s: string): boolean => /^#[0-9a-f]{6}$/i.test(s.trim());

const lin = (c: number) => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const linear = (hex: string) => hexToRgb(hex).map(lin) as RGB;
const luminance = ([r, g, b]: RGB) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(linear(a)), luminance(linear(b))].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

function oklab([r, g, b]: RGB): RGB {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

// Viénot et al. 1999 dichromat simulation in linear RGB (approximate, fine for warnings).
const CVD = {
  protan: [
    [0.11238, 0.88762, 0],
    [0.11238, 0.88762, 0],
    [0.00401, -0.00401, 1],
  ],
  deutan: [
    [0.29275, 0.70725, 0],
    [0.29275, 0.70725, 0],
    [-0.02234, 0.02234, 1],
  ],
};
const simulate = (c: RGB, m: number[][]) =>
  m.map((row) => Math.max(0, row[0] * c[0] + row[1] * c[1] + row[2] * c[2])) as RGB;
const dist = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** OKLab distance, normally and as seen with protanopia / deuteranopia. */
export function colorDistances(a: string, b: string) {
  const [la, lb] = [linear(a), linear(b)];
  return {
    normal: dist(oklab(la), oklab(lb)),
    protan: dist(oklab(simulate(la, CVD.protan)), oklab(simulate(lb, CVD.protan))),
    deutan: dist(oklab(simulate(la, CVD.deutan)), oklab(simulate(lb, CVD.deutan))),
  };
}

export interface ColorWarning {
  teamId: string;
  otherId?: string;
  kind: 'invalid' | 'low-contrast' | 'too-close' | 'too-close-cvd';
  message: string;
}

const distinct = (a: string, b: string) => {
  const d = colorDistances(a, b);
  return d.normal >= TOO_CLOSE && Math.min(d.protan, d.deutan) >= TOO_CLOSE_CVD;
};

/** Warnings for a set of team colours on the given backgrounds (e.g. light and dark theme),
 *  plus one safe suggestion per team that has a problem. Keyed by team id. */
export function checkTeamColors(
  teams: { id: string; name: string; color: string }[],
  backgrounds: Background[],
): { warnings: ColorWarning[]; suggestions: Record<string, string> } {
  const warnings: ColorWarning[] = [];
  const valid = teams.filter((t) => {
    if (isHexColor(t.color)) return true;
    warnings.push({
      teamId: t.id,
      kind: 'invalid',
      message: `${t.name}: "${t.color}" is not a #rrggbb colour.`,
    });
    return false;
  });
  for (const t of valid) {
    for (const bg of backgrounds) {
      const c = contrast(t.color, bg.color);
      if (c < MIN_GRAPHIC_CONTRAST)
        warnings.push({
          teamId: t.id,
          kind: 'low-contrast',
          message: `${t.name} is hard to see on the ${bg.name} (${c.toFixed(1)}:1, needs ${MIN_GRAPHIC_CONTRAST}:1).`,
        });
    }
  }
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const [a, b] = [valid[i], valid[j]];
      const d = colorDistances(a.color, b.color);
      if (d.normal < TOO_CLOSE)
        warnings.push({
          teamId: b.id,
          otherId: a.id,
          kind: 'too-close',
          message: `${a.name} and ${b.name} look almost the same.`,
        });
      else if (Math.min(d.protan, d.deutan) < TOO_CLOSE_CVD)
        warnings.push({
          teamId: b.id,
          otherId: a.id,
          kind: 'too-close-cvd',
          message: `${a.name} and ${b.name} look alike for people with red-green colour blindness.`,
        });
    }
  }

  const suggestions: Record<string, string> = {};
  for (const id of new Set(warnings.map((w) => w.teamId))) {
    const others = valid.filter((t) => t.id !== id).map((t) => t.color);
    const pick = SUGGESTED_TEAM_COLORS.find(
      (c) =>
        backgrounds.every((bg) => contrast(c, bg.color) >= MIN_GRAPHIC_CONTRAST) &&
        others.every((o) => distinct(c, o)),
    );
    if (pick) suggestions[id] = pick;
  }
  return { warnings, suggestions };
}
