export const MEMBER_DENSITY_RADIUS_METERS = 300;

type DensityPoint = { x: number; y: number; count: number };

export function countNearbyMembers(points: DensityPoint[], width: number, height: number, radius: number) {
  const stride = width + 1;
  const differences = new Int32Array(stride * height);
  const radiusSquared = radius * radius;

  // Each point adds its count to the span of cells covered on each row.
  for (const { x, y, count } of points) {
    const top = Math.max(0, Math.ceil(y - radius));
    const bottom = Math.min(height - 1, Math.floor(y + radius));
    for (let row = top; row <= bottom; row++) {
      const dx = Math.sqrt(Math.max(0, radiusSquared - (row - y) ** 2));
      const left = Math.max(0, Math.ceil(x - dx));
      const right = Math.min(width - 1, Math.floor(x + dx));
      if (left > right) continue;
      const offset = row * stride;
      differences[offset + left] += count;
      differences[offset + right + 1] -= count;
    }
  }

  const counts = new Int32Array(width * height);
  for (let row = 0; row < height; row++) {
    let count = 0;
    for (let col = 0; col < width; col++) {
      count += differences[row * stride + col];
      counts[row * width + col] = count;
    }
  }
  return counts;
}

const colors = [
  { stop: 0, rgb: [37, 99, 235] },
  { stop: 0.35, rgb: [37, 137, 217] },
  { stop: 0.6, rgb: [245, 205, 40] },
  { stop: 0.8, rgb: [249, 115, 22] },
  { stop: 1, rgb: [220, 38, 38] },
];

export function memberDensityColors(counts: Int32Array) {
  const frequencies = new Map<number, number>();
  let cellsWithMembers = 0;
  for (const count of counts) {
    if (!count) continue;
    frequencies.set(count, (frequencies.get(count) ?? 0) + 1);
    cellsWithMembers++;
  }
  const values = [...frequencies.keys()].sort((a, b) => a - b);
  const shades = new Map<number, number[]>();
  const firstRank = (frequencies.get(values[0]) ?? 0) / 2;
  const lastRank = cellsWithMembers - (frequencies.get(values[values.length - 1]) ?? 0) / 2;
  let lowerCells = 0;
  for (const count of values) {
    const frequency = frequencies.get(count) ?? 0;
    const rank = values.length === 1 ? 0 : (lowerCells + frequency / 2 - firstRank) / (lastRank - firstRank);
    lowerCells += frequency;
    const upper = colors.findIndex(({ stop }) => stop >= rank);
    const high = colors[upper];
    const low = colors[Math.max(0, upper - 1)];
    const mix = high.stop === low.stop ? 0 : (rank - low.stop) / (high.stop - low.stop);
    shades.set(count, [...low.rgb.map((channel, index) => channel + mix * (high.rgb[index] - channel)), 85 + rank * 100]);
  }

  const pixels = new Uint8ClampedArray(counts.length * 4);
  counts.forEach((count, index) => {
    const shade = shades.get(count);
    if (shade) pixels.set(shade, index * 4);
  });
  return pixels;
}
